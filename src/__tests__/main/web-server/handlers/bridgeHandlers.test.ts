/**
 * Tests for the bridge.invoke dispatcher.
 *
 * The bridge is the entry point that exposes ipcMain.handle() registrations
 * to the web-desktop bundle, the default browser interface. These tests assert
 * the three failure modes plus the happy path:
 *
 *  1. Missing/empty channel → ok:false, never touches ipcMain.
 *  2. Unknown channel → ok:false with a clear message.
 *  3. Handler throws → ok:false carrying the error message.
 *  4. Handler resolves → ok:true with the result.
 *
 * The Electron `ipcMain._invokeHandlers` private Map is stubbed by mocking the
 * `electron` module so the test doesn't need a real Electron runtime.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AGENT_ENV_CHANNEL } from '../../../../shared/maestro-lib/client/bridge-frames';
import fsp from 'node:fs/promises';
import { ipcRenderer } from 'electron';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

// Mock electron so we can drive the internal _invokeHandlers Map directly.
// `vi.hoisted` runs before the module factory so the map is initialized in
// time for vi.mock - top-level consts would be in the temporal dead zone
// at hoist time and the mock factory would throw.
const { invokeHandlers, sendListeners } = vi.hoisted(() => ({
	invokeHandlers: new Map<string, Handler>(),
	// `ipcMain.on` listeners - the OTHER renderer->main direction. These are
	// ordinary EventEmitter listeners and never appear in `_invokeHandlers`.
	sendListeners: new Map<string, Handler>(),
}));

vi.mock('electron', () => ({
	ipcRenderer: { invoke: vi.fn() },
	ipcMain: {
		_invokeHandlers: invokeHandlers,
		listenerCount: (channel: string) => (sendListeners.has(channel) ? 1 : 0),
		emit: (channel: string, event: unknown, ...args: unknown[]) => {
			const listener = sendListeners.get(channel);
			if (!listener) return false;
			listener(event, ...args);
			return true;
		},
	},
}));

import {
	broadcastBridgeEvent,
	broadcastBridgeEventToSessionSubscribers,
	hasBridgeSubscribers,
	isBridgeSessionOwner,
	handleBridgeInvoke,
	handleBridgeSend,
	installWebContentsBridgeHook,
	uninstallWebContentsBridgeHook,
} from '../../../../main/web-server/handlers/bridgeHandlers';
import { hostCallerRuns } from '../../../../main/agent-run/caller-identity';
import { getActingUser } from '../../../../main/web-server/auth/acting-user';
import {
	__resetDesktopOnlyChannelsForTests,
	markDesktopOnlyChannel,
} from '../../../../main/ipc/desktop-only-channels';
import { setBridgeGuardContextProvider } from '../../../../main/web-server/handlers/bridgePathGuard';
import {
	isRemoteEventAllowed,
	isRemoteMethodAllowed,
	isRemoteSettingWritable,
} from '../../../../main/web-server/handlers/bridgeDenyList';
import { createWebApi } from '../../../../main/preload/web';
import type { LocalModelTaskReadiness } from '../../../../shared/local-models/task-readiness';
import { setRemoteSpawnSessionsProvider } from '../../../../main/web-server/handlers/remoteSpawnEnv';
import { BroadcastService } from '../../../../main/web-server/services/broadcastService';
import type { StoredSession } from '../../../../main/stores/types';

const storedSessions: StoredSession[] = [];
setRemoteSpawnSessionsProvider(() => storedSessions);

function makeClient(user?: { id: string; username: string; displayName: string }) {
	return {
		id: 'test-client',
		socket: { readyState: 1, send: vi.fn() } as unknown as WebSocket,
		connectedAt: Date.now(),
		...(user ? { user } : {}),
	};
}

function lastSend(client: ReturnType<typeof makeClient>): Record<string, unknown> {
	const send = client.socket.send as unknown as ReturnType<typeof vi.fn>;
	expect(send).toHaveBeenCalled();
	const last = send.mock.calls[send.mock.calls.length - 1][0] as string;
	return JSON.parse(last);
}

beforeEach(() => {
	invokeHandlers.clear();
	sendListeners.clear();
	__resetDesktopOnlyChannelsForTests();
});

describe('handleBridgeInvoke', () => {
	it.each([false, true])('stamps generic bridge spawns as unattended (cli=%s)', async (cli) => {
		const handler = vi.fn().mockResolvedValue({ success: true });
		invokeHandlers.set('process:spawn', handler);
		for (const querySource of ['user', 'auto', undefined]) {
			const config = { sessionId: 'fixture-ai-tab', prompt: 'Read authorized mail', querySource };
			await handleBridgeInvoke(
				{ ...makeClient(), cli },
				{ type: 'bridge.invoke', requestId: 'spawn', channel: 'process:spawn', args: [config] },
				vi.fn()
			);
			expect(handler).toHaveBeenLastCalledWith(expect.anything(), {
				...config,
				querySource: 'auto',
			});
			expect(config.querySource).toBe(querySource);
		}
	});

	it("restores the agent's saved env vars on a browser spawn (#2088)", async () => {
		const handler = vi.fn().mockResolvedValue({ success: true });
		invokeHandlers.set('process:spawn', handler);
		storedSessions.splice(0, storedSessions.length, {
			id: 'agent',
			name: 'agent',
			toolType: 'codex',
			cwd: '/w',
			projectRoot: '/w',
			customEnvVars: { CODEX_HOME: '/profiles/a', SHARED: 'saved' },
		});
		try {
			// The browser's copy of the agent has no customEnvVars (stripped from
			// every reply), so its spawn arrives without the agent's profile.
			await handleBridgeInvoke(
				makeClient(),
				{
					type: 'bridge.invoke',
					requestId: 'spawn',
					channel: 'process:spawn',
					args: [{ sessionId: 'agent-ai-tab', sessionCustomEnvVars: { SHARED: 'sent' } }],
				},
				vi.fn()
			);
			expect(handler).toHaveBeenLastCalledWith(expect.anything(), {
				sessionId: 'agent-ai-tab',
				sessionCustomEnvVars: { CODEX_HOME: '/profiles/a', SHARED: 'sent' },
				querySource: 'auto',
			});
		} finally {
			storedSessions.length = 0;
		}
	});

	it.each([{ args: [] }, { args: [null] }, { args: [[]] }, { args: [{}, 'user'] }])(
		'rejects malformed remote spawn arguments %j',
		async ({ args }) => {
			const handler = vi.fn();
			invokeHandlers.set('process:spawn', handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: 'invalid', channel: 'process:spawn', args },
				send
			);
			expect(handler).not.toHaveBeenCalled();
			expect(send.mock.calls[0][1]).toMatchObject({ ok: false });
		}
	);

	it('allows remote conversation close/reopen and prompt context without transferring run ownership', async () => {
		const tabs = new Set(['keep', 'close']);
		let ownerClaims = 0;
		invokeHandlers.set(
			'web:requestCloseTab',
			(_event, agentId, tabId) => agentId === 'agent' && tabs.delete(String(tabId))
		);
		invokeHandlers.set('web:requestReopenTab', (_event, agentId, tabId) => {
			if (agentId !== 'agent') return null;
			tabs.add(String(tabId));
			return { tabId };
		});
		invokeHandlers.set('prompts:getSystemPromptPaths', () => ({
			success: true,
			computerHistoryDir: '/host/computer-history',
		}));
		invokeHandlers.set('web:takeOrphanedAutoRuns', () => {
			ownerClaims++;
			return [];
		});
		const client = makeClient();
		const send = vi.fn();
		await handleBridgeInvoke(
			client,
			{
				type: 'bridge.invoke',
				requestId: 1,
				channel: 'web:requestCloseTab',
				args: ['agent', 'close'],
			},
			send
		);
		expect(tabs).toEqual(new Set(['keep']));
		expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ ok: true, result: true });
		await handleBridgeInvoke(
			client,
			{
				type: 'bridge.invoke',
				requestId: 2,
				channel: 'web:requestReopenTab',
				args: ['agent', 'close'],
			},
			send
		);
		expect(tabs).toEqual(new Set(['keep', 'close']));
		expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ ok: true, result: { tabId: 'close' } });
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 3, channel: 'prompts:getSystemPromptPaths', args: [] },
			send
		);
		expect(send.mock.calls.at(-1)?.[1]).toMatchObject({
			ok: true,
			result: { computerHistoryDir: '/host/computer-history' },
		});
		await handleBridgeInvoke(
			client,
			{
				type: 'bridge.invoke',
				requestId: 4,
				channel: 'web:takeOrphanedAutoRuns',
				args: ['remote'],
			},
			send
		);
		expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ ok: false });
		expect(ownerClaims).toBe(0);
	});

	it('rejects empty/non-string channel without touching ipcMain', async () => {
		const send = vi.fn();
		const client = makeClient();
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 1, channel: '' as unknown as string },
			send
		);
		expect(send).toHaveBeenCalledTimes(1);
		const payload = send.mock.calls[0][1] as Record<string, unknown>;
		expect(payload.ok).toBe(false);
		expect(String(payload.error)).toMatch(/channel string/);
	});

	it('returns ok:false when channel is unknown', async () => {
		const send = vi.fn();
		const client = makeClient();
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 7, channel: 'fs:does-not-exist' },
			send
		);
		const payload = send.mock.calls[0][1] as Record<string, unknown>;
		expect(payload).toMatchObject({
			type: 'bridge.response',
			requestId: 7,
			ok: false,
		});
	});

	/**
	 * `ipcRenderer.send` is fire-and-forget and pairs with `ipcMain.on`, not
	 * `ipcMain.handle`. The web shim has only one frame type, so it routes both
	 * directions through `bridge.invoke` - which used to mean every send-style
	 * API was a silent no-op in a browser: the server answered "No ipcMain
	 * handler registered" and the shim's send wrapper, which cannot throw at its
	 * caller, logged it and swallowed it.
	 */
	it('dispatches a send-style channel to its ipcMain.on listener', async () => {
		const received: unknown[][] = [];
		sendListeners.set('tabs:aiTabClosed', (_event, ...args) => {
			received.push(args);
		});

		const send = vi.fn();
		const client = makeClient();
		await handleBridgeInvoke(
			client,
			{
				type: 'bridge.invoke',
				requestId: 11,
				channel: 'tabs:aiTabClosed',
				args: ['agent-1', 'tab-1'],
			},
			send
		);

		expect(received).toEqual([['agent-1', 'tab-1']]);
		expect(send.mock.calls[0][1]).toMatchObject({
			type: 'bridge.response',
			requestId: 11,
			ok: true,
		});
	});

	it('reports a throwing send listener rather than hanging the caller', async () => {
		sendListeners.set('tabs:aiTabClosed', () => {
			throw new Error('listener exploded');
		});

		const send = vi.fn();
		const client = makeClient();
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 12, channel: 'tabs:aiTabClosed', args: [] },
			send
		);

		const payload = send.mock.calls[0][1] as Record<string, unknown>;
		expect(payload).toMatchObject({ requestId: 12, ok: false });
		expect(String(payload.error)).toMatch(/listener exploded/);
	});

	it('returns the handler result on success', async () => {
		invokeHandlers.set('settings:get', async (_event, key: string) => {
			if (key === 'theme') return 'dracula';
			return null;
		});

		const send = vi.fn();
		const client = makeClient();
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 42, channel: 'settings:get', args: ['theme'] },
			send
		);

		const payload = send.mock.calls[0][1] as Record<string, unknown>;
		expect(payload).toEqual({
			type: 'bridge.response',
			requestId: 42,
			ok: true,
			result: 'dracula',
		});
	});

	it('surfaces handler errors as ok:false with the message', async () => {
		invokeHandlers.set('fs:readFile', async () => {
			throw new Error('ENOENT: no such file');
		});

		const send = vi.fn();
		const client = makeClient();
		await handleBridgeInvoke(
			client,
			{
				type: 'bridge.invoke',
				requestId: 99,
				channel: 'fs:readFile',
				args: ['/missing'],
			},
			send
		);

		const payload = send.mock.calls[0][1] as Record<string, unknown>;
		expect(payload).toMatchObject({
			type: 'bridge.response',
			requestId: 99,
			ok: false,
			error: 'ENOENT: no such file',
		});
	});

	it('passes args through in order to the registered handler', async () => {
		const spy = vi.fn().mockResolvedValue('ok');
		invokeHandlers.set('process:write', spy);

		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 1,
				channel: 'process:write',
				args: ['session-123', 'echo hello'],
			},
			send
		);

		expect(spy).toHaveBeenCalledTimes(1);
		// First arg is the FAKE_EVENT object, then the user args.
		const callArgs = spy.mock.calls[0];
		expect(callArgs.slice(1)).toEqual(['session-123', 'echo hello']);
	});

	void lastSend; // helper kept available for future tests; tsc would warn if unused.
});

describe('browser conversation operations through the bridge', () => {
	beforeEach(() => {
		// Web-desktop runs the real preload API with ipcRenderer.invoke carried
		// as bridge.invoke. Do not mock requestCloseTab itself: that skips the
		// remote method inventory that distinguishes this path from CLI close_tab.
		vi.mocked(ipcRenderer.invoke).mockImplementation(async (channel, ...args) => {
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: 1, channel, args },
				send
			);
			const response = send.mock.calls[0][1] as {
				ok: boolean;
				result?: unknown;
				error?: string;
			};
			if (!response.ok) throw new Error(response.error);
			return response.result;
		});
	});

	it.each([true, false])('waits for the owner close acknowledgement %s', async (closed) => {
		let acknowledge!: (result: boolean) => void;
		let handlerEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			handlerEntered = resolve;
		});
		const handler = vi.fn(() => {
			handlerEntered();
			return new Promise<boolean>((resolve) => {
				acknowledge = resolve;
			});
		});
		invokeHandlers.set('web:requestCloseTab', handler);

		let settled = false;
		const pending = createWebApi()
			.requestCloseTab('agent-1', 'inactive-tab')
			.then(
				(result) => ({ result }),
				(error: unknown) => ({ error })
			)
			.finally(() => {
				settled = true;
			});
		await entered;
		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler.mock.calls[0].slice(1)).toEqual(['agent-1', 'inactive-tab']);
		expect(settled).toBe(false);
		acknowledge(closed);
		await expect(pending).resolves.toEqual({ result: closed });
	});

	it.each([{ tabId: 'desktop-restored-tab' }, null])(
		'forwards the owner reopen result %j',
		async (reopened) => {
			const handler = vi.fn().mockResolvedValue(reopened);
			invokeHandlers.set('web:requestReopenTab', handler);

			await expect(createWebApi().requestReopenTab('agent-1', 'closed-tab')).resolves.toEqual(
				reopened
			);
			expect(handler).toHaveBeenCalledTimes(1);
			expect(handler.mock.calls[0].slice(1)).toEqual(['agent-1', 'closed-tab']);
		}
	);

	it.each([
		'remote:closeTab',
		'remote:closeTab:response:private',
		'remote:reopenTab',
		'remote:reopenTab:response:private',
	])('keeps the trusted owner channel %s private', async (channel) => {
		const handler = vi.fn();
		invokeHandlers.set(channel, handler);
		await expect(ipcRenderer.invoke(channel, 'agent-1', 'tab-1')).rejects.toThrow(
			'not available over the web interface'
		);
		expect(handler).not.toHaveBeenCalled();
	});
});

describe('agent env for a Federation conductor', () => {
	const raw = {
		id: 'agent',
		name: 'Agent',
		toolType: 'claude-code',
		customEnvVars: { CLAUDE_CONFIG_DIR: '~/.claude-work', API_TOKEN: 'sk-secret' },
	};

	it.each([
		['a browser', {}, false],
		['the CLI', { cliAuthenticated: true }, true],
		['a peer', { federationPeer: true }, true],
	])('answers the bootstrap of %s', async (_who, flags, readsEnv) => {
		invokeHandlers.set('sessions:getBootstrap', async () => [raw]);
		const send = vi.fn();
		await handleBridgeInvoke(
			{ ...makeClient(), ...flags },
			{ type: 'bridge.invoke', requestId: 'r', channel: 'sessions:getBootstrap', args: [] },
			send
		);
		const [record] = send.mock.calls[0][1].result as Record<string, unknown>[];
		expect(record.name).toBe('Agent');
		if (readsEnv) {
			expect(record.customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '~/.claude-work' });
			expect(record.customEnvVarsWithheld).toEqual(['API_TOKEN']);
		} else {
			expect(record).not.toHaveProperty('customEnvVars');
			expect(record).not.toHaveProperty('customEnvVarsWithheld');
		}
		expect(JSON.stringify(send.mock.calls)).not.toContain('sk-secret');
	});

	it('sends a live change to conductors in a frame of its own, never to a browser', () => {
		const service = new BroadcastService();
		const browser = { ...makeClient(), bridgeClient: true };
		const conductor = { ...makeClient(), cliAuthenticated: true };
		const peer = { ...makeClient(), federationPeer: true };
		service.setGetWebClientsCallback(
			() =>
				new Map<string, ReturnType<typeof makeClient>>([
					['browser', browser],
					['conductor', conductor],
					['peer', peer],
				])
		);
		const frames = (client: ReturnType<typeof makeClient>) =>
			vi
				.mocked(client.socket.send)
				.mock.calls.map(
					([frame]) => JSON.parse(frame as string) as { channel: string; args: unknown[] }
				);
		installWebContentsBridgeHook(service);
		try {
			broadcastBridgeEvent('sessions:lifecycleSync', [{ updated: [raw] }]);
			expect(frames(browser).map((frame) => frame.channel)).toEqual(['sessions:lifecycleSync']);
			expect(JSON.stringify(frames(browser))).not.toMatch(/customEnvVars|claude-work/);
			for (const client of [conductor, peer]) {
				expect(frames(client).map((frame) => frame.channel)).toEqual([
					'sessions:lifecycleSync',
					'sessions:agentEnv',
				]);
				expect(frames(client)[1].args).toEqual([
					{
						agents: [
							{
								id: 'agent',
								customEnvVars: { CLAUDE_CONFIG_DIR: '~/.claude-work' },
								customEnvVarsWithheld: ['API_TOKEN'],
							},
						],
					},
				]);
				expect(JSON.stringify(frames(client))).not.toContain('sk-secret');
			}
			// A browser that reconnects is not replayed one either.
			const replay = service.resumeBridgeClient(
				service.bridgeEpoch,
				0,
				undefined,
				false,
				false,
				true,
				false
			);
			expect(JSON.stringify(replay)).not.toContain('agentEnv');
		} finally {
			uninstallWebContentsBridgeHook();
		}
	});
});

describe('broadcastBridgeEvent', () => {
	it('is a no-op when the hook is not installed', () => {
		uninstallWebContentsBridgeHook();
		expect(() => broadcastBridgeEvent('any-channel', [1, 2, 3])).not.toThrow();
	});

	it('fans out installed broadcastService calls to all clients', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		broadcastBridgeEvent('process:data', ['session-1', 'hello']);

		expect(broadcastToAll).toHaveBeenCalledTimes(1);
		const payload = broadcastToAll.mock.calls[0][0] as Record<string, unknown>;
		expect(payload).toMatchObject({
			type: 'bridge.event',
			channel: 'process:data',
			args: ['session-1', 'hello'],
		});
		expect(typeof payload.timestamp).toBe('number');

		uninstallWebContentsBridgeHook();
	});

	// A Director's Notes synopsis may read Computer History, which no browser may.
	it.each([
		'process:data',
		'process:thinking-chunk',
		'process:tool-execution',
		'process:stderr',
		'process:exit',
		'agent:error',
	])('never fans out %s of a background turn', (channel) => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		broadcastBridgeEvent(channel, ['groomer-1234', 'what the digest said']);

		expect(broadcastToAll).not.toHaveBeenCalled();
		uninstallWebContentsBridgeHook();
	});

	it('delivers and replays the right lifecycle projection for each client', () => {
		const service = new BroadcastService();
		const legacyBrowser = { ...makeClient(), bridgeClient: true };
		const sparseBrowser = { ...makeClient(), bridgeClient: true, sparseLifecycle: true };
		const cli = { ...makeClient(), cliAuthenticated: true };
		service.setGetWebClientsCallback(
			() =>
				new Map([
					['legacy', legacyBrowser],
					['sparse', sparseBrowser],
					['cli', cli],
				])
		);
		installWebContentsBridgeHook(service);
		try {
			const channel = 'sessions:lifecycleSync';
			const hostArgs = [{ updated: [{ id: 'local', name: 'Local', toolType: 'codex' }] }];
			const browserArgs = [
				{
					updated: [...hostArgs[0].updated, { id: 'station', name: 'Station', toolType: 'codex' }],
				},
			];
			const sparseArgs = [
				{
					updated: [
						{ id: 'local', name: 'Local' },
						{ id: 'station', name: 'Station' },
					],
				},
			];
			broadcastBridgeEvent(channel, browserArgs, sparseArgs, 'browser');
			broadcastBridgeEvent(channel, hostArgs, undefined, 'cli');

			expect(legacyBrowser.socket.send).toHaveBeenCalledOnce();
			expect(sparseBrowser.socket.send).toHaveBeenCalledOnce();
			// A conductor gets the env report as a second frame, which no browser is sent.
			expect(cli.socket.send).toHaveBeenCalledTimes(2);
			const frames = (client: typeof cli) =>
				vi.mocked(client.socket.send).mock.calls.map(([frame]) => JSON.parse(String(frame)));
			expect(frames(cli).map((frame) => frame.channel)).toEqual([channel, AGENT_ENV_CHANNEL]);
			const epoch = service.bridgeEpoch;
			for (const { client, args, replay } of [
				{
					client: legacyBrowser,
					args: browserArgs,
					replay: service.resumeBridgeClient(epoch, 0, undefined, false, false, true, false),
				},
				{
					client: sparseBrowser,
					args: sparseArgs,
					replay: service.resumeBridgeClient(epoch, 0, undefined, false, false, true, true),
				},
				{
					client: cli,
					args: hostArgs,
					replay: service.resumeBridgeClient(epoch, 0, undefined, true),
				},
			]) {
				const sent = frames(client);
				expect(sent[0]).toMatchObject({ channel, args });
				expect(replay?.map((message) => JSON.parse(message))).toEqual(sent);
			}
		} finally {
			uninstallWebContentsBridgeHook();
		}
	});

	it('targets private interactions to session subscribers and checks the same owner scope', () => {
		const broadcastToAll = vi.fn();
		const broadcastToSubscribers = vi.fn(() => true);
		const isClientSubscribed = vi.fn(() => true);
		installWebContentsBridgeHook({
			broadcastToAll,
			broadcastToSubscribers,
			isClientSubscribed,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		expect(
			broadcastBridgeEventToSessionSubscribers(
				'process:harness-interaction-request',
				[{ requestId: 'request-a' }],
				'agent-a'
			)
		).toBe(true);
		expect(broadcastToSubscribers).toHaveBeenCalledWith(
			'agent-a',
			expect.objectContaining({
				type: 'bridge.event',
				channel: 'process:harness-interaction-request',
			})
		);
		expect(isBridgeSessionOwner('browser-a', 'agent-a')).toBe(true);
		expect(isClientSubscribed).toHaveBeenCalledWith('browser-a', 'agent-a');
		expect(broadcastToAll).not.toHaveBeenCalled();

		uninstallWebContentsBridgeHook();
		expect(isBridgeSessionOwner('browser-a', 'agent-a')).toBe(false);
	});

	it('never fans out a denied channel (Computer History status push)', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		broadcastBridgeEvent('computerHistory:statusChanged', [{ state: 'recording' }]);
		expect(broadcastToAll).not.toHaveBeenCalled();

		uninstallWebContentsBridgeHook();
	});

	it.each([
		'localModels:progress',
		'localModels:runtimes:progress',
		'localModels:semanticIndex:progress',
		'localModels:server:changed',
		'localModels:server:progress',
		'localModels:systemOne:changed',
		'localModels:userModels:changed',
	])('fans out the Local Models push %s, so a browser sees downloads land', (channel) => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		broadcastBridgeEvent(channel, [{ phase: 'downloading' }]);
		// The second argument is the sparse payload; a whole push carries none.
		expect(broadcastToAll).toHaveBeenCalledWith(expect.objectContaining({ channel }), undefined);

		uninstallWebContentsBridgeHook();
	});

	it.each(['stats:indexingUpdate'])(
		'fans out %s, so a browser shows a long scan in progress',
		(channel) => {
			const broadcastToAll = vi.fn();
			installWebContentsBridgeHook({
				broadcastToAll,
			} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

			broadcastBridgeEvent(channel, [{ active: [] }]);
			// The second argument is the sparse payload; a whole push carries none.
			expect(broadcastToAll).toHaveBeenCalledWith(expect.objectContaining({ channel }), undefined);

			uninstallWebContentsBridgeHook();
		}
	);

	it('never fans out a dictation interruption, which belongs to the one window recording', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		broadcastBridgeEvent('localModels:dictation:interrupted', [{ code: 'device-lost' }]);
		expect(broadcastToAll).not.toHaveBeenCalled();

		uninstallWebContentsBridgeHook();
	});

	it('fans out notification:historyChanged so a browser inbox follows the host', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		broadcastBridgeEvent('notification:historyChanged', [{ success: true, revision: 1 }]);
		expect(broadcastToAll).toHaveBeenCalledTimes(1);

		uninstallWebContentsBridgeHook();
	});

	it('stops broadcasting after uninstall', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);
		uninstallWebContentsBridgeHook();

		broadcastBridgeEvent('process:data', ['session-1', 'hello']);
		expect(broadcastToAll).not.toHaveBeenCalled();
	});
});

/**
 * Web Login: who a bridge call is acting as, and what it may not call.
 *
 * Most handlers strip the event (`withIpcErrorLogging`) and every bridge call
 * carries the same shared FAKE_EVENT, so nothing in a handler's arguments says
 * which account asked. Rather than threading a user through hundreds of handler
 * signatures, the dispatch runs inside an AsyncLocalStorage context.
 */
describe('handleBridgeInvoke acting user', () => {
	it('makes the client account visible to the handler it dispatches', async () => {
		let seen: unknown;
		invokeHandlers.set('history:add', async () => {
			seen = getActingUser();
			return 'ok';
		});

		const client = makeClient({ id: 'u1', username: 'ada', displayName: 'Ada' });
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 1, channel: 'history:add' },
			vi.fn()
		);

		expect(seen).toEqual({ id: 'u1', username: 'ada', displayName: 'Ada' });
	});

	it('survives an await inside the handler', async () => {
		// The whole reason this is AsyncLocalStorage rather than a module-level
		// variable: a handler that awaits must still read the same account after
		// the continuation, and two clients can be in flight at once.
		let seen: unknown;
		invokeHandlers.set('history:add', async () => {
			await new Promise((r) => setTimeout(r, 1));
			seen = getActingUser();
		});

		await handleBridgeInvoke(
			makeClient({ id: 'u2', username: 'grace', displayName: 'Grace' }),
			{ type: 'bridge.invoke', requestId: 2, channel: 'history:add' },
			vi.fn()
		);

		expect(seen).toMatchObject({ username: 'grace' });
	});

	it('reads undefined for a client with no account, which means the desktop', async () => {
		// Loopback callers (maestro-cli) and every client while the gate is off.
		let seen: unknown = 'unset';
		invokeHandlers.set('history:add', async () => {
			seen = getActingUser();
		});

		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 3, channel: 'history:add' },
			vi.fn()
		);

		expect(seen).toBeUndefined();
	});

	it('carries the account into a send-style listener too', async () => {
		let seen: unknown;
		sendListeners.set('tabs:aiTabClosed', () => {
			seen = getActingUser();
		});

		await handleBridgeInvoke(
			makeClient({ id: 'u1', username: 'ada', displayName: 'Ada' }),
			{ type: 'bridge.invoke', requestId: 4, channel: 'tabs:aiTabClosed' },
			vi.fn()
		);

		expect(seen).toMatchObject({ username: 'ada' });
	});

	it('leaves no context behind for the next call', async () => {
		invokeHandlers.set('history:add', async () => undefined);
		await handleBridgeInvoke(
			makeClient({ id: 'u1', username: 'ada', displayName: 'Ada' }),
			{ type: 'bridge.invoke', requestId: 5, channel: 'history:add' },
			vi.fn()
		);

		expect(getActingUser()).toBeUndefined();
	});
});

/**
 * Account administration cannot ride the bridge. The desktop is the
 * administrator: a browser that could call `webLogin:createUser` could mint
 * itself a second account from inside the session the gate was meant to
 * constrain, and the same channels read the file holding every password hash.
 */
describe('handleBridgeInvoke denied channels', () => {
	it('refuses a webLogin channel without dispatching it', async () => {
		const handler = vi.fn(async () => ['everyone']);
		invokeHandlers.set('webLogin:listUsers', handler);

		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient({ id: 'u1', username: 'ada', displayName: 'Ada' }),
			{ type: 'bridge.invoke', requestId: 9, channel: 'webLogin:listUsers' },
			send
		);

		expect(handler).not.toHaveBeenCalled();
		const payload = send.mock.calls[0][1] as Record<string, unknown>;
		expect(payload).toMatchObject({ requestId: 9, ok: false });
	});

	it('refuses every channel in the namespace, including ones added later', async () => {
		// Matching is by PREFIX so a new webLogin channel is denied the moment it
		// is registered, rather than being exposed until somebody extends a list.
		for (const channel of ['webLogin:createUser', 'webLogin:deleteUser', 'webLogin:somethingNew']) {
			const handler = vi.fn(async () => 'leaked');
			invokeHandlers.set(channel, handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: channel, channel },
				send
			);
			expect(handler).not.toHaveBeenCalled();
			expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
		}
	});

	it('refuses every computerHistory channel (D15: a browser must not read screen history)', async () => {
		for (const channel of [
			'computerHistory:query',
			'computerHistory:status',
			'computerHistory:clear',
			'computerHistory:somethingNew',
		]) {
			const handler = vi.fn(async () => 'leaked');
			invokeHandlers.set(channel, handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient({ id: 'u1', username: 'ada', displayName: 'Ada' }),
				{ type: 'bridge.invoke', requestId: channel, channel },
				send
			);
			expect(handler).not.toHaveBeenCalled();
			expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
		}
	});

	it('lets a browser record and read its User Journey', async () => {
		for (const channel of ['journey:append', 'journey:read', 'journey:path']) {
			const handler = vi.fn(async () => 'ok');
			invokeHandlers.set(channel, handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: channel, channel, args: ['agent-1'] },
				send
			);
			expect(handler).toHaveBeenCalled();
			expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(true);
		}
	});

	it('refuses windows:setPanelState (a browser has no window of its own to persist)', async () => {
		const handler = vi.fn();
		invokeHandlers.set('windows:setPanelState', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 11,
				channel: 'windows:setPanelState',
				args: [{ rightPanelCollapsed: true }],
			},
			send
		);
		expect(handler).not.toHaveBeenCalled();
		expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
	});

	it('answers maestroRun:readyPath, which a browser spawn needs for its system prompt', async () => {
		invokeHandlers.set('maestroRun:readyPath', async () => '/opt/maestro-run');
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 12, channel: 'maestroRun:readyPath' },
			send
		);
		expect(send.mock.calls[0][1]).toMatchObject({
			requestId: 12,
			ok: true,
			result: '/opt/maestro-run',
		});
	});

	// #1862: a browser claims and releases its own Auto Run starts, and marks its
	// inbox read, through these. Refusing the claim aborted every browser start.
	// Orphan reclaim stays desktop-owned (see the ownership test above).
	it.each(['web:claimAutoRunStart', 'web:releaseAutoRunStartClaim', 'notification:changeHistory'])(
		'answers %s, which a browser client calls on its own',
		async (channel) => {
			const handler = vi.fn(async () => 'ok');
			invokeHandlers.set(channel, handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: 13, channel, args: ['agent-1'] },
				send
			);
			expect(handler).toHaveBeenCalledTimes(1);
			expect(send.mock.calls[0][1]).toMatchObject({ requestId: 13, ok: true, result: 'ok' });
		}
	);

	it('refuses every promptLinks channel: a browser may not mint, list, or revoke a link', async () => {
		// A link would let a browser keep the power to prompt an agent after it
		// disconnects or its account is disabled, and listing hands it every prompt.
		for (const channel of [
			'promptLinks:create',
			'promptLinks:list',
			'promptLinks:revoke',
			'promptLinks:rendererReady',
		]) {
			const handler = vi.fn(async () => 'leaked');
			invokeHandlers.set(channel, handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: channel, channel },
				send
			);
			expect(handler).not.toHaveBeenCalled();
			expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
		}
	});

	it('refuses a denied send-style channel too', async () => {
		const listener = vi.fn();
		sendListeners.set('webLogin:notify', listener);

		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 10, channel: 'webLogin:notify' },
			send
		);

		expect(listener).not.toHaveBeenCalled();
		expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
	});
});

/**
 * Computer History behind the generic handlers: a browser must not reach the
 * store or the CLI secret through `fs:*`, nor flip the flag through
 * `settings:set`. maestro-cli (client.cli) is exempt.
 */
describe('handleBridgeInvoke argument guard', () => {
	const userData = '/guard-test-user-data';
	const storeFile = `${userData}/computer-history/index.jsonl`;

	beforeEach(() => {
		setBridgeGuardContextProvider(() => ({
			userDataDir: userData,
			encoreFeatures: { computerHistory: true },
			platform: 'linux',
		}));
	});

	it('refuses a browser reading the store through fs:readFile', async () => {
		const handler = vi.fn(async () => 'leaked');
		invokeHandlers.set('fs:readFile', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 'g1', channel: 'fs:readFile', args: [storeFile] },
			send
		);
		expect(handler).not.toHaveBeenCalled();
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 'g1', ok: false });
	});

	it('refuses the same on the ipcMain.emit fallback path', async () => {
		const listener = vi.fn();
		sendListeners.set('fs:sendStyleWrite', listener);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 'g2',
				channel: 'fs:sendStyleWrite',
				args: [{ target: `${userData}/cli-server.json` }],
			},
			send
		);
		expect(listener).not.toHaveBeenCalled();
		expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
	});

	it('refuses a browser turning Computer History off through settings:set', async () => {
		const handler = vi.fn(async () => true);
		invokeHandlers.set('settings:set', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 'g3',
				channel: 'settings:set',
				args: ['encoreFeatures', { computerHistory: false }],
			},
			send
		);
		expect(handler).not.toHaveBeenCalled();
		expect((send.mock.calls[0][1] as Record<string, unknown>).ok).toBe(false);
	});

	it('lets maestro-cli through and leaves unrelated calls alone', async () => {
		const handler = vi.fn(async () => 'contents');
		invokeHandlers.set('fs:readFile', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			{ ...makeClient(), cli: true },
			{ type: 'bridge.invoke', requestId: 'g4', channel: 'fs:readFile', args: [storeFile] },
			send
		);
		expect(handler).toHaveBeenCalledTimes(1);
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 'g5', channel: 'fs:readFile', args: ['/tmp/notes.md'] },
			send
		);
		expect(handler).toHaveBeenCalledTimes(2);
		setBridgeGuardContextProvider(null);
	});
});

/** Desktop-only registrations override the explicit remote inventory. */
describe('handleBridgeInvoke desktop-only channels', () => {
	/** The whole answer the bridge gives for `channel`. */
	async function answerFor(
		channel: string,
		client = makeClient()
	): Promise<Record<string, unknown>> {
		const send = vi.fn();
		await handleBridgeInvoke(
			client,
			{ type: 'bridge.invoke', requestId: 'd1', channel, args: ['agent-1'] },
			send
		);
		expect(send).toHaveBeenCalledTimes(1);
		return send.mock.calls[0][1] as Record<string, unknown>;
	}

	it('does not run a send-style listener of a marked channel either', async () => {
		const listener = vi.fn();
		sendListeners.set('tabs:aiTabClosed', listener);
		markDesktopOnlyChannel('tabs:aiTabClosed');

		expect(await answerFor('tabs:aiTabClosed')).toMatchObject({ ok: false });
		expect(listener).not.toHaveBeenCalled();
	});

	it('keeps a marked channel from maestro-cli as well', async () => {
		const handler = vi.fn().mockResolvedValue('secret');
		invokeHandlers.set('sessions:getAll', handler);
		markDesktopOnlyChannel('sessions:getAll');

		const cli = { ...makeClient(), cli: true };
		expect(await answerFor('sessions:getAll', cli)).toMatchObject({ ok: false });
		expect(handler).not.toHaveBeenCalled();
	});

	it('never fans out an event pushed on a marked channel', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);
		markDesktopOnlyChannel('sessions:lifecycleSync');

		broadcastBridgeEvent('sessions:lifecycleSync', [{ added: [] }]);
		expect(broadcastToAll).not.toHaveBeenCalled();

		uninstallWebContentsBridgeHook();
	});
});

describe('local model task readiness over the bridge', () => {
	it.each([{ args: [] }, { args: ['git-drafts'] }])(
		'returns host readiness for $args',
		async ({ args }) => {
			const readiness: LocalModelTaskReadiness[] = [
				{
					taskId: 'git-drafts',
					label: 'Git drafts',
					needs: 'text-gen',
					assignment: { type: 'off' },
					state: 'off',
					detail: 'This task is switched off.',
				},
			];
			const handler = vi.fn(async () => readiness);
			invokeHandlers.set('localModels:taskReadiness', handler);
			const send = vi.fn();

			await handleBridgeInvoke(
				makeClient(),
				{
					type: 'bridge.invoke',
					requestId: 'readiness',
					channel: 'localModels:taskReadiness',
					args,
				},
				send
			);

			expect(handler).toHaveBeenCalledWith(expect.objectContaining({ type: 'bridge' }), ...args);
			expect(send.mock.calls[0][1]).toMatchObject({
				requestId: 'readiness',
				ok: true,
				result: readiness,
			});
		}
	);

	it.each([
		'download',
		'runTask',
		'server:start',
		'systemOne:set',
		'hf:add',
		'userModels',
		'dictation:transcribe',
		'dictation:cancel',
		'semanticIndex:clear',
	])('serves localModels:%s to the web interface', async (operation) => {
		const channel = `localModels:${operation}`;
		const handler = vi.fn(async () => 'host answer');
		invokeHandlers.set(channel, handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 'served', channel, args: ['arg'] },
			send
		);
		expect(handler).toHaveBeenCalledWith(expect.objectContaining({ type: 'bridge' }), 'arg');
		expect(send.mock.calls[0][1]).toMatchObject({ ok: true, result: 'host answer' });
	});

	// Credentials stay on the host, and the host's microphone is not where a
	// browser user is speaking.
	it.each([
		'server:key',
		'systemOne:setKey',
		'systemOne:clearKey',
		'dictation:start',
		'dictation:stop',
	])('keeps localModels:%s private', async (operation) => {
		const channel = `localModels:${operation}`;
		const handler = vi.fn();
		invokeHandlers.set(channel, handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 'private', channel, args: [] },
			send
		);
		expect(handler).not.toHaveBeenCalled();
		expect(send.mock.calls[0][1]).toMatchObject({ ok: false });
	});
});

describe('browser surfaces that were refused before', () => {
	// Each of these is reached by the shared renderer in a browser; a refusal
	// broke the surface and, for a non-read, raised a "Submission rejected" banner.
	it.each([
		['codexVisualization:load', [{ sessionId: 's', path: '/tmp/v.html' }]],
		['stats:get-indexing-state', []],
		['tabs:aiTabRetryState', ['agent-1', 'tab-1', true]],
	])('serves %s', async (channel, args) => {
		const handler = vi.fn(async () => 'host answer');
		invokeHandlers.set(channel, handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{ type: 'bridge.invoke', requestId: 'served', channel, args },
			send
		);
		expect(handler).toHaveBeenCalledWith(expect.objectContaining({ type: 'bridge' }), ...args);
		expect(send.mock.calls[0][1]).toMatchObject({ ok: true });
	});

	it.each(['shell:openExternal', 'shell:openPath', 'shell:showItemInFolder'])(
		"keeps %s on the host: it acts on the host's desktop, not the browser's",
		async (channel) => {
			const handler = vi.fn();
			invokeHandlers.set(channel, handler);
			const send = vi.fn();
			await handleBridgeInvoke(
				makeClient(),
				{ type: 'bridge.invoke', requestId: 'host', channel, args: ['/x'] },
				send
			);
			expect(handler).not.toHaveBeenCalled();
			expect(send.mock.calls[0][1]).toMatchObject({ ok: false });
		}
	);
});

describe('notification history over the bridge', () => {
	it.each([
		{ action: 'migrate', records: [] },
		{ action: 'read', ids: ['host-notification'] },
	])('returns the host history snapshot for a $action change', async (change) => {
		const snapshot = {
			success: true,
			records: [
				{
					id: 'host-notification',
					title: 'Completed',
					message: 'Done',
					timestamp: 1,
					read: change.action === 'read',
					color: 'green',
					type: 'success',
				},
			],
			revision: 1,
		};
		const handler = vi.fn(async () => snapshot);
		invokeHandlers.set('notification:changeHistory', handler);
		const send = vi.fn();

		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 22,
				channel: 'notification:changeHistory',
				args: [change],
			},
			send
		);

		expect(handler).toHaveBeenCalledWith(expect.objectContaining({ type: 'bridge' }), change);
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 22, ok: true, result: snapshot });
	});

	it('fans committed history snapshots out to browsers', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);
		const snapshot = { success: true, records: [], revision: 2 };
		try {
			broadcastBridgeEvent('notification:historyChanged', [snapshot]);
			expect(broadcastToAll.mock.calls[0][0]).toMatchObject({
				type: 'bridge.event',
				channel: 'notification:historyChanged',
				args: [snapshot],
			});
		} finally {
			uninstallWebContentsBridgeHook();
		}
	});

	it('keeps host notification delivery and trusted renderer activation private', () => {
		for (const operation of ['show', 'speak', 'stopSpeak', 'ready', 'navigateToSource']) {
			expect(isRemoteMethodAllowed(`notification:${operation}`)).toBe(false);
		}
		expect(isRemoteEventAllowed('notification:activateAction')).toBe(false);
	});

	it("keeps the host's Cue visibility flag out of a browser's reach", () => {
		// One host-wide flag: a phone locking would pause the host's scanners.
		expect(isRemoteMethodAllowed('cue:setActive')).toBe(false);
		expect(isRemoteMethodAllowed('cue:getStatus')).toBe(true);
	});
});

/**
 * Dataview DQL runs in the browser build too (DV-14): its four channels and the change push are on the
 * remote allowlist, while the DataviewJS settings stay out of a browser's reach.
 */
describe('Dataview over the bridge', () => {
	it('answers dataview:query', async () => {
		const answer = { root: '/vault', revision: 1, result: { kind: 'list', items: [] } };
		const handler = vi.fn(async () => answer);
		invokeHandlers.set('dataview:query', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 21,
				channel: 'dataview:query',
				args: [{ filePath: '/vault/A.md', source: 'LIST', agentId: 'a' }],
			},
			send
		);
		expect(handler).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 21, ok: true, result: answer });
	});

	it('allows every Dataview request channel and the change push', () => {
		for (const operation of ['query', 'queryInline', 'status', 'rebuild']) {
			expect(isRemoteMethodAllowed(`dataview:${operation}`)).toBe(true);
		}
		expect(isRemoteEventAllowed('dataview:changed')).toBe(true);
	});

	it('fans dataview:changed out to bridge clients', () => {
		const broadcastToAll = vi.fn();
		installWebContentsBridgeHook({
			broadcastToAll,
		} as unknown as Parameters<typeof installWebContentsBridgeHook>[0]);

		const event = { root: '/vault', sshRemoteId: null, revision: 2, changedPaths: ['A.md'] };
		broadcastBridgeEvent('dataview:changed', [event]);
		expect(broadcastToAll.mock.calls[0][0]).toMatchObject({
			type: 'bridge.event',
			channel: 'dataview:changed',
			args: [event],
		});

		uninstallWebContentsBridgeHook();
	});

	it('refuses browser writes to the DataviewJS settings', () => {
		expect(isRemoteSettingWritable('dataviewJsEnabled')).toBe(false);
		expect(isRemoteSettingWritable('dataviewJsTrustedRoots')).toBe(false);
	});
});

describe('Settings that let something answer for the owner, over the bridge', () => {
	it.each(['pianolaReader', 'hostPianolaEnabled', 'hostAutoDriveEnabled'])(
		'refuses a generic write of %s, from a browser and from the CLI',
		async (key) => {
			const handler = vi.fn(async () => true);
			invokeHandlers.set('settings:set', handler);
			for (const cli of [false, true]) {
				const send = vi.fn();
				await handleBridgeInvoke(
					{ ...makeClient(), cli },
					{
						type: 'bridge.invoke',
						requestId: 21,
						channel: 'settings:set',
						args: [key, true],
					},
					send
				);
				expect(send.mock.calls[0][1]).toMatchObject({ requestId: 21, ok: false });
			}
			expect(handler).not.toHaveBeenCalled();
		}
	);

	it('still lets the CLI ask the owner for another reader', async () => {
		const handler = vi.fn(async () => ({}));
		invokeHandlers.set('pianola:set-reader', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			{ ...makeClient(), cli: true },
			{
				type: 'bridge.invoke',
				requestId: 23,
				channel: 'pianola:set-reader',
				args: [{ mode: 'small' }],
			},
			send
		);
		expect(handler).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 23, ok: true });
	});

	it('refuses CLI dismissal of Pianola attention items', async () => {
		const handler = vi.fn(async () => ({}));
		invokeHandlers.set('pianola:note-attention', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			{ ...makeClient(), cli: true },
			{
				type: 'bridge.invoke',
				requestId: 24,
				channel: 'pianola:note-attention',
				args: [{ dismissMany: ['chat:t1:m1'] }],
			},
			send
		);
		expect(handler).not.toHaveBeenCalled();
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 24, ok: false });
	});
});

describe('Pianola memory over the bridge', () => {
	it('allows CLI memory requests to reach the desktop IPC handler', async () => {
		const status = { config: { enabled: false }, progress: {} };
		const handler = vi.fn(async () => status);
		invokeHandlers.set('pianola:memory', handler);
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 22,
				channel: 'pianola:memory',
				args: [{ action: 'status' }],
			},
			send
		);
		expect(handler).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 22, ok: true, result: status });
	});

	it('allows the portfolio read and recovery channels', () => {
		for (const channel of [
			'pianola:get-programs',
			'pianola:get-asks',
			'pianola:get-brief',
			'pianola:supervise-program',
			'pianola:set-program-status',
			'pianola:resolve-ask',
			'pianola:dismiss-ask',
			'pianola:revise-plan-task',
			'pianola:skip-plan-task',
		]) {
			expect(isRemoteMethodAllowed(channel)).toBe(true);
		}
	});

	it('restores interior undefined arguments indicated by undefinedArgIndices', async () => {
		const receivedArgs: unknown[] = [];
		invokeHandlers.set('agentSessions:read', (_event, ...args) => {
			receivedArgs.push(...args);
			return { messages: [], total: 0, hasMore: false };
		});
		const send = vi.fn();
		await handleBridgeInvoke(
			makeClient(),
			{
				type: 'bridge.invoke',
				requestId: 'undef-1',
				channel: 'agentSessions:read',
				args: ['antigravity', null, 'session-1', null],
				undefinedArgIndices: [1, 3],
			},
			send
		);
		expect(receivedArgs).toEqual(['antigravity', undefined, 'session-1', undefined]);
		expect(send.mock.calls[0][1]).toMatchObject({ requestId: 'undef-1', ok: true });
	});

	it('reports hasBridgeSubscribers accurately and bypasses lifecycle sanitization with 0 clients', () => {
		uninstallWebContentsBridgeHook();
		expect(hasBridgeSubscribers()).toBe(false);

		const service = new BroadcastService();
		const clients = new Map();
		service.setGetWebClientsCallback(() => clients);
		installWebContentsBridgeHook(service);
		try {
			expect(hasBridgeSubscribers()).toBe(false);
			// A throwing getter inside the payload proves sanitizeRemoteConfiguration was skipped.
			const guardedPayload = [
				{
					get secret() {
						throw new Error('should not be visited with 0 subscribers');
					},
				},
			];
			expect(() => broadcastBridgeEvent('sessions:lifecycleSync', guardedPayload)).not.toThrow();
			expect(service.getBridgeSeq()).toBe(1);

			clients.set('c1', makeClient());
			expect(hasBridgeSubscribers()).toBe(true);
		} finally {
			uninstallWebContentsBridgeHook();
		}
		expect(hasBridgeSubscribers()).toBe(false);
	});

	it('dispatches one-way bridge.send through ipcMain.on and enforces allowlist without replying', async () => {
		const received: unknown[][] = [];
		sendListeners.set('logger:log', (_event, ...args) => {
			received.push(args);
		});
		const denied = vi.fn();
		sendListeners.set('updates:rollback', denied);

		await handleBridgeSend(makeClient(), {
			type: 'bridge.send',
			channel: 'logger:log',
			args: ['info', 'hello', 'Ctx', null],
			undefinedArgIndices: [3],
		});
		expect(received).toEqual([['info', 'hello', 'Ctx', undefined]]);

		// Denied channel must never reach ipcMain.
		await handleBridgeSend(makeClient(), {
			type: 'bridge.send',
			channel: 'updates:rollback',
			args: [],
		});
		expect(denied).not.toHaveBeenCalled();
	});
});

describe('bridge async path guard dispatch ordering', () => {
	async function flushMicrotasks(turns = 10): Promise<void> {
		for (let i = 0; i < turns; i++) {
			await Promise.resolve();
		}
	}

	it('delivers consecutive process:write calls in FIFO order when the first guard resolves slower', async () => {
		const received: Array<[string, string]> = [];
		invokeHandlers.set('process:write', (_event, sessionId: string, data: string) => {
			received.push([sessionId, data]);
			return true;
		});

		const origLstat = fsp.lstat.bind(fsp);
		let releaseFirstGuard!: () => void;
		let firstGuardReached!: () => void;
		let secondGuardCompleted!: () => void;
		let session1LstatSettled = 0;
		const firstGuardEntered = new Promise<void>((resolve) => {
			firstGuardReached = resolve;
		});
		const firstGuardGate = new Promise<void>((resolve) => {
			releaseFirstGuard = resolve;
		});
		const secondGuardSettled = new Promise<void>((resolve) => {
			secondGuardCompleted = resolve;
		});

		const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation(async (targetPath, options) => {
			if (String(targetPath).endsWith('ls')) {
				firstGuardReached();
				await firstGuardGate;
			}
			try {
				return await origLstat(targetPath, options);
			} finally {
				if (String(targetPath).endsWith('session-1')) {
					session1LstatSettled += 1;
					if (session1LstatSettled === 2) {
						secondGuardCompleted();
					}
				}
			}
		});

		try {
			const client = makeClient();
			const send = vi.fn();

			const first = handleBridgeInvoke(
				client,
				{
					type: 'bridge.invoke',
					requestId: 'w1',
					channel: 'process:write',
					args: ['session-1', 'ls'],
				},
				send
			);
			const second = handleBridgeInvoke(
				client,
				{
					type: 'bridge.invoke',
					requestId: 'w2',
					channel: 'process:write',
					args: ['session-1', '\r'],
				},
				send
			);

			// Wait until the first guard is parked on its gate AND the second guard's lstat has settled.
			await Promise.all([firstGuardEntered, secondGuardSettled]);
			await flushMicrotasks();
			expect(received).toEqual([]);

			releaseFirstGuard();
			await Promise.all([first, second]);

			expect(received).toEqual([
				['session-1', 'ls'],
				['session-1', '\r'],
			]);
			expect(send).toHaveBeenCalledTimes(2);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it('orders write -> resize -> write -> interrupt on one session without blocking other sessions or fs reads', async () => {
		const events: string[] = [];
		invokeHandlers.set('process:write', (_event, sid: string, data: string) => {
			events.push(`write:${sid}:${data}`);
			return true;
		});
		invokeHandlers.set('process:resize', (_event, sid: string, cols: number, rows: number) => {
			events.push(`resize:${sid}:${cols}x${rows}`);
			return true;
		});
		invokeHandlers.set('process:interrupt', (_event, sid: string) => {
			events.push(`interrupt:${sid}`);
			return true;
		});
		invokeHandlers.set('fs:readFile', (_event, filePath: string) => {
			events.push(`read:${filePath}`);
			return 'ok';
		});

		const origLstat = fsp.lstat.bind(fsp);
		let releaseSlow!: () => void;
		let slowEnteredResolve!: () => void;
		const slowEntered = new Promise<void>((resolve) => {
			slowEnteredResolve = resolve;
		});
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});

		const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation(async (targetPath, options) => {
			if (String(targetPath).endsWith('ls')) {
				slowEnteredResolve();
				await slowGate;
			}
			return origLstat(targetPath, options);
		});

		try {
			const client = makeClient();
			const send = vi.fn();

			const p1 = handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 1, channel: 'process:write', args: ['s1', 'ls'] },
				send
			);
			const p2 = handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 2, channel: 'process:resize', args: ['s1', 120, 40] },
				send
			);
			const p3 = handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 3, channel: 'process:write', args: ['s1', '\r'] },
				send
			);
			const p4 = handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 4, channel: 'process:interrupt', args: ['s1'] },
				send
			);
			const pOtherSession = handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 5, channel: 'process:write', args: ['s2', 'pwd'] },
				send
			);
			const pRead = handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 6, channel: 'fs:readFile', args: ['/tmp/readme.md'] },
				send
			);

			await slowEntered;
			// Unrelated session and fs:readFile must complete without waiting on s1's slow guard.
			await Promise.all([pOtherSession, pRead]);
			expect(events).toContain('write:s2:pwd');
			expect(events).toContain('read:/tmp/readme.md');
			expect(events.filter((e) => e.includes(':s1'))).toEqual([]);

			releaseSlow();
			await Promise.all([p1, p2, p3, p4]);

			expect(events.filter((e) => e.includes(':s1'))).toEqual([
				'write:s1:ls',
				'resize:s1:120x40',
				'write:s1:\r',
				'interrupt:s1',
			]);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it('preserves FIFO ordering for consecutive bridge.send calls under out-of-order async guards', async () => {
		const received: string[] = [];
		sendListeners.set('logger:log', (_event, _level: string, msg: string) => {
			received.push(msg);
		});

		const origLstat = fsp.lstat.bind(fsp);
		let releaseFirst!: () => void;
		let firstEnteredResolve!: () => void;
		let secondInfoCompleted!: () => void;
		let secondMsgCompleted!: () => void;
		let infoLstatSettled = 0;
		const firstEntered = new Promise<void>((resolve) => {
			firstEnteredResolve = resolve;
		});
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const secondInfoSettled = new Promise<void>((resolve) => {
			secondInfoCompleted = resolve;
		});
		const secondMsgSettled = new Promise<void>((resolve) => {
			secondMsgCompleted = resolve;
		});

		const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation(async (targetPath, options) => {
			if (String(targetPath).endsWith('first-msg')) {
				firstEnteredResolve();
				await firstGate;
			}
			try {
				return await origLstat(targetPath, options);
			} finally {
				if (String(targetPath).endsWith('info')) {
					infoLstatSettled += 1;
					if (infoLstatSettled === 2) {
						secondInfoCompleted();
					}
				} else if (String(targetPath).endsWith('second-msg')) {
					secondMsgCompleted();
				}
			}
		});

		try {
			const client = makeClient();
			const s1 = handleBridgeSend(client, {
				type: 'bridge.send',
				channel: 'logger:log',
				args: ['info', 'first-msg'],
			});
			const s2 = handleBridgeSend(client, {
				type: 'bridge.send',
				channel: 'logger:log',
				args: ['info', 'second-msg'],
			});

			// Wait until the first guard is parked on its gate AND both of s2's lstat calls have settled.
			await Promise.all([firstEntered, secondInfoSettled, secondMsgSettled]);
			await flushMicrotasks();
			expect(received).toEqual([]);

			releaseFirst();
			await Promise.all([s1, s2]);

			expect(received).toEqual(['first-msg', 'second-msg']);
		} finally {
			lstatSpy.mockRestore();
		}
	});

	it('drops queued bridge.invoke and bridge.send calls if client authorization is revoked or socket closes during async guard', async () => {
		const writes: string[] = [];
		const sentLogs: string[] = [];
		invokeHandlers.set('process:write', (_event, _sid: string, data: string) => {
			writes.push(data);
			return true;
		});
		sendListeners.set('logger:log', (_event, _level: string, msg: string) => {
			sentLogs.push(msg);
		});

		const origLstat = fsp.lstat.bind(fsp);
		let releaseInvokeGuard!: () => void;
		let invokeGuardEnteredResolve!: () => void;
		const invokeGuardEntered = new Promise<void>((resolve) => {
			invokeGuardEnteredResolve = resolve;
		});
		const invokeGate = new Promise<void>((resolve) => {
			releaseInvokeGuard = resolve;
		});

		let releaseSendGuard!: () => void;
		let sendGuardEnteredResolve!: () => void;
		const sendGuardEntered = new Promise<void>((resolve) => {
			sendGuardEnteredResolve = resolve;
		});
		const sendGate = new Promise<void>((resolve) => {
			releaseSendGuard = resolve;
		});

		const lstatSpy = vi.spyOn(fsp, 'lstat').mockImplementation(async (targetPath, options) => {
			const s = String(targetPath);
			if (s.endsWith('revoked-cmd')) {
				invokeGuardEnteredResolve();
				await invokeGate;
			} else if (s.endsWith('closed-msg')) {
				sendGuardEnteredResolve();
				await sendGate;
			}
			return origLstat(targetPath, options);
		});

		try {
			// Case 1: authorization revoked while bridge.invoke waits on async guard
			let authorized = true;
			const revokedClient = { ...makeClient(), isAuthorized: () => authorized };
			const send = vi.fn();
			const invokePromise = handleBridgeInvoke(
				revokedClient,
				{
					type: 'bridge.invoke',
					requestId: 99,
					channel: 'process:write',
					args: ['s1', 'revoked-cmd'],
				},
				send
			);
			await invokeGuardEntered;
			authorized = false;
			releaseInvokeGuard();
			await invokePromise;
			expect(writes).toEqual([]);
			expect(send).not.toHaveBeenCalled();

			// Case 2: socket closed while bridge.send waits on async guard
			const closingClient = { ...makeClient(), isAuthorized: () => true };
			const sendPromise = handleBridgeSend(closingClient, {
				type: 'bridge.send',
				channel: 'logger:log',
				args: ['info', 'closed-msg'],
			});
			await sendGuardEntered;
			(closingClient.socket as unknown as { readyState: number }).readyState = 3;
			releaseSendGuard();
			await sendPromise;
			expect(sentLogs).toEqual([]);
		} finally {
			lstatSpy.mockRestore();
		}
	});
});

describe('bridge.invoke and bridge.send refuse the same calls', () => {
	const override = { reposDirOverride: '/tmp/x' };
	const cases = [
		{
			name: 'a Crew control call by an agent',
			channel: 'crew:posture-set',
			args: ['high'],
			run: true,
		},
		{ name: 'a Crew folder override', channel: 'crew:settings-set', args: [override] },
		{
			name: 'a Crew folder override from the CLI',
			channel: 'crew:settings-set',
			args: [{ configDirOverride: '/tmp/x' }],
			cli: true,
		},
		{
			name: 'a Crew inference endpoint from a browser',
			channel: 'crew:settings-set',
			args: [{ localInference: { endpoint: 'http://127.0.0.1:1' } }],
		},
		{
			name: 'a setting that is not writable',
			channel: 'settings:set',
			args: ['webAuthToken', 'x'],
		},
		{ name: 'a channel that is not offered', channel: 'updates:rollback', args: [] },
		{
			name: 'a new Storage Location, which copies the stores there',
			channel: 'sync:setCustomPath',
			args: ['/tmp/x'],
		},
		{ name: 'the default Storage Location', channel: 'sync:setCustomPath', args: [null] },
	];

	it.each(cases)('$name', async ({ channel, args, run, cli }) => {
		const reached = vi.fn();
		invokeHandlers.set(channel, reached);
		sendListeners.set(channel, reached);
		const isRunClient = vi.spyOn(hostCallerRuns, 'isRunClient').mockReturnValue(run === true);
		try {
			const client = { ...makeClient(), ...(cli || run ? { cli: true } : {}) };
			await handleBridgeSend(client, { type: 'bridge.send', channel, args });
			const responses: Array<Record<string, unknown>> = [];
			await handleBridgeInvoke(
				client,
				{ type: 'bridge.invoke', requestId: 'r', channel, args },
				(_client, payload) => responses.push(payload as Record<string, unknown>)
			);
			expect(responses).toEqual([expect.objectContaining({ ok: false })]);
			expect(reached).not.toHaveBeenCalled();
		} finally {
			isRunClient.mockRestore();
			invokeHandlers.delete(channel);
			sendListeners.delete(channel);
		}
	});
});
