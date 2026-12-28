import { ipcMain } from 'electron';
import type { MaestroRemoteHandshake } from '../../shared/maestroRemote';
import { isDesktopOnlyChannel } from '../ipc/desktop-only-channels';
import type { WebClient } from './types';
import { handleBridgeInvoke } from './handlers/bridgeHandlers';
import { isRemoteEventAllowed, isRemoteMethodAllowed } from './handlers/bridgeDenyList';

type Capabilities = MaestroRemoteHandshake['capabilities'];
type Workflow = keyof Capabilities;

/** Required operations, not a proxy based on a handful of startup handlers. */
export const REMOTE_WORKFLOWS = {
	sessions: {
		methods: [
			'sessions:getBootstrap',
			'sessions:getDeferredContent',
			'sessions:setMany',
			'groups:getAll',
			'groups:setAll',
			'agents:detect',
			'agents:getCapabilities',
			'agents:getConfig',
			'process:spawn',
			'process:cancelCommand',
			'process:interrupt',
			'prompts:getAll',
			'prompts:getSystemPromptPaths',
			'settings:getAll',
			'settings:set',
			'web:requestNewTab',
			'web:requestCloseTab',
			'web:requestReopenTab',
			'git:status',
			'git:diff',
			'git:runCommand',
			'autorun:listDocs',
			'autorun:countTasks',
			'autorun:readDoc',
			'autorun:writeDoc',
			'web:startAutoRun',
			'web:controlAutoRun',
			'web:getAutoRunStates',
		],
		events: [
			'sessions:lifecycleSync',
			'sessions:transcriptSync',
			'settings:externalChange',
			'process:data',
			'process:exit',
			'process:command-exit',
			'process:usage',
			'process:permission-request',
			'remote:autoRunStateMirror',
			'autorun:statusChanged',
			'git:commandOutput',
		],
	},
	terminal: {
		methods: [
			'process:spawnTerminalTab',
			'process:write',
			'process:resize',
			'process:kill',
			'process:getActiveProcesses',
		],
		events: ['process:data', 'process:exit'],
	},
	files: {
		methods: [
			'fs:homeDir',
			'fs:directoryInfo',
			'fs:readDir',
			'fs:readFile',
			'fs:writeFile',
			'attachments:save',
			'attachments:load',
		],
		events: [],
	},
	browserRelay: {
		methods: [
			'browser:relayOpen',
			'browser:relayFrame',
			'browser:relayInput',
			'browser:relayAction',
			'browser:relayClose',
		],
		events: [],
	},
} as const;

const record = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);
const READ_PROBES: Partial<
	Record<
		Workflow,
		Array<{ channel: string; args?: unknown[]; accepts: (value: unknown) => boolean }>
	>
> = {
	sessions: [
		{
			channel: 'sessions:getBootstrap',
			args: [{ includeLiveTranscripts: false }],
			accepts: Array.isArray,
		},
		{ channel: 'groups:getAll', accepts: Array.isArray },
		{ channel: 'web:getAutoRunStates', accepts: record },
		{ channel: 'settings:getAll', accepts: record },
		{
			channel: 'prompts:getSystemPromptPaths',
			accepts: (value) =>
				record(value) && value.success === true && typeof value.computerHistoryDir === 'string',
		},
	],
	terminal: [
		{
			channel: 'process:getActiveProcesses',
			args: [{ includeChildProcesses: false }],
			accepts: Array.isArray,
		},
	],
	files: [
		{ channel: 'fs:homeDir', accepts: (value) => typeof value === 'string' && value.length > 0 },
	],
};

const probesInFlight = new Map<string, Promise<boolean>>();
const QUALIFICATION_CACHE_TTL_MS = 60_000;
const qualificationCache = new Map<
	string,
	{
		expiresAt: number;
		result: { capabilities: Capabilities; failures: string[]; temporarilyUnavailable: boolean };
	}
>();

function probeRead(
	client: Pick<WebClient, 'id' | 'user' | 'cli'>,
	channel: string,
	accepts: (value: unknown) => boolean,
	args: unknown[] = []
): Promise<boolean> {
	const key = `${client.user?.id ?? 'anon'}|${client.cli ? 'cli' : 'web'}|${channel}`;
	const existing = probesInFlight.get(key);
	if (existing) return existing;
	const { promise, resolve } = Promise.withResolvers<boolean>();
	probesInFlight.set(key, promise);
	let settled = false;
	const finish = (result: boolean) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		if (probesInFlight.get(key) === promise) probesInFlight.delete(key);
		resolve(result);
	};
	const timer = setTimeout(() => finish(false), 3000);
	// Use the real dispatcher, including acting-user attribution, path guards,
	// desktop-only restrictions and result filtering. Never probe a mutation.
	void handleBridgeInvoke(
		client,
		{ type: 'bridge.invoke', requestId: channel, channel, args },
		(_client, payload) => finish(record(payload) && payload.ok === true && accepts(payload.result))
	).catch(() => finish(false));
	return promise;
}

export async function qualifyRemoteWorkflows(
	available: Capabilities,
	client: Pick<WebClient, 'id' | 'user' | 'cli'>,
	options?: { allowCached?: boolean }
): Promise<{ capabilities: Capabilities; failures: string[]; temporarilyUnavailable: boolean }> {
	const rawHandlers = Reflect.get(ipcMain, '_invokeHandlers');
	const handlers = rawHandlers instanceof Map ? rawHandlers : undefined;
	const cacheKey = `${client.user?.id ?? 'anon'}|${client.cli ? 'cli' : 'web'}|${available.sessions ? 1 : 0}${available.terminal ? 1 : 0}${available.files ? 1 : 0}${available.browserRelay ? 1 : 0}|${handlers?.size ?? 0}`;
	if (options?.allowCached) {
		const cached = qualificationCache.get(cacheKey);
		if (cached && Date.now() < cached.expiresAt) {
			return {
				capabilities: { ...cached.result.capabilities },
				failures: [...cached.result.failures],
				temporarilyUnavailable: cached.result.temporarilyUnavailable,
			};
		}
	}
	const capabilities = { sessions: false, terminal: false, files: false, browserRelay: false };
	const failures: string[] = [];
	let temporarilyUnavailable = false;
	let incompatible = !available.sessions || !available.terminal || !available.files;
	await Promise.all(
		(Object.keys(REMOTE_WORKFLOWS) as Workflow[]).map(async (workflow) => {
			if (!available[workflow]) return;
			const inventory = REMOTE_WORKFLOWS[workflow];
			const missing = [
				...inventory.methods.filter(
					(channel) =>
						!isRemoteMethodAllowed(channel) ||
						isDesktopOnlyChannel(channel) ||
						!(handlers?.has(channel) || ipcMain.listenerCount(channel) > 0)
				),
				...inventory.events.filter(
					(channel) => !isRemoteEventAllowed(channel) || isDesktopOnlyChannel(channel)
				),
			];
			if (missing.length) {
				if (workflow !== 'browserRelay') incompatible = true;
				failures.push(workflow + ' unavailable: ' + missing.join(', '));
				return;
			}
			const reads = READ_PROBES[workflow] ?? [];
			const results = await Promise.all(
				reads.map((probe) => probeRead(client, probe.channel, probe.accepts, probe.args))
			);
			const failed = reads.filter((_probe, index) => !results[index]).map((probe) => probe.channel);
			if (failed.length) {
				temporarilyUnavailable = true;
				failures.push(workflow + ' read checks failed: ' + failed.join(', '));
			} else capabilities[workflow] = true;
		})
	);
	const result = {
		capabilities,
		failures: failures.sort(),
		temporarilyUnavailable: temporarilyUnavailable && !incompatible,
	};
	if (!result.temporarilyUnavailable && result.failures.length === 0) {
		if (qualificationCache.size >= 32) qualificationCache.clear();
		qualificationCache.set(cacheKey, {
			expiresAt: Date.now() + QUALIFICATION_CACHE_TTL_MS,
			result: {
				capabilities: { ...result.capabilities },
				failures: [...result.failures],
				temporarilyUnavailable: result.temporarilyUnavailable,
			},
		});
	} else {
		qualificationCache.delete(cacheKey);
	}
	return result;
}
