import * as acp from '@agentclientprotocol/sdk';
import type {
	ClientConnection,
	InitializeResponse,
	SessionNotification,
} from '@agentclientprotocol/sdk';
import { acpStdioStream } from './acp-stdio';
import { logger } from '../../utils/logger';
import { canonicalJson } from '../../../shared/canonicalJson';
import type { ProcessConfig } from '../types';
import { buildChildProcessEnv } from '../utils/envBuilder';
import { planSpawnShell } from '../utils/windowsSpawnShell';
import {
	startTurn,
	type TurnExit,
	type TurnHandle,
} from '../../../shared/maestro-lib/run/start-turn';
import {
	stopProcess,
	INTERACTIVE_STOP_GRACE_MS,
} from '../../../shared/maestro-lib/control/termination';
import {
	acpPermissionOpenRequest,
	acpPermissionResponse,
} from '../../../shared/maestro-lib/harness/acp/interactions';
import { harnessInteractionBroker } from '../../harness-control/integration';
import { ompWorkbenchRuntime } from '../../omp-workbench/OmpWorkbenchRuntime';
import { ANTIGRAVITY_READ_ONLY_SETTINGS } from '../../../shared/maestro-lib/providers/definitions';
import type {
	OmpBackgroundJob,
	OmpLiveConfigOption,
	OmpLiveModeOption,
	OmpLiveModelOption,
	OmpLiveSessionState,
	OmpSlashCommand,
	OmpSubagentPreview,
	OmpTodoTask,
} from '../../../shared/ompWorkbench';

const LOG_CONTEXT = 'WarmAcp';
const ABORT_SETTLE_GRACE_MS = 4_000;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function stripAnsi(value: string): string {
	return value.replace(ANSI_ESCAPE_RE, '');
}

function asString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export interface WarmAcpLeaseHandlers {
	onNotification: (notification: SessionNotification) => void;
	onStderr: (text: string) => void;
	onChildExit: (exit: TurnExit) => void;
	sessionId: string;
	tabId?: string;
	spawnGeneration: number;
	toolType: string;
}

export interface WarmAcpLease {
	ownerKey: string;
	agentId: string;
	provider: string;
	identity: string;
	turn: TurnHandle;
	connection: ClientConnection;
	initialized?: InitializeResponse;
	providerSessionId?: string;
	defaultModelId?: string;
	defaultEffort?: string;
	lastModelId?: string;
	lastEffort?: string;
	supportsLoadSession: boolean;
	supportsImagePrompts: boolean;
	supportsFork: boolean;
	busy: boolean;
	closed: boolean;
	activeHandlers?: WarmAcpLeaseHandlers;
	lastSessionId: string;
	lastTabId?: string;
	cwd: string;
	liveState: OmpLiveSessionState;
	readonly closedPromise: Promise<void>;
	readonly resolveClosed: () => void;
}

function leaseIdentity(config: ProcessConfig): string {
	return canonicalJson({
		toolType: config.toolType,
		cwd: config.cwd,
		command: config.command,
		nativeAcpArgs: config.nativeAcpArgs ?? [],
		permissionMode: config.permissionMode ?? 'full',
		env: config.customEnvVars ?? {},
		shellEnv: config.shellEnvVars ?? {},
	});
}

export function parseAcpAvailableCommands(raw: unknown): OmpSlashCommand[] {
	if (!Array.isArray(raw)) return [];
	const results: OmpSlashCommand[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue;
		const obj = item as Record<string, unknown>;
		const rawName = asString(obj.name)?.trim();
		if (!rawName) continue;
		const normalized = rawName.startsWith('/') ? rawName : `/${rawName}`;
		const key = normalized.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const inputObj =
			obj.input && typeof obj.input === 'object'
				? (obj.input as Record<string, unknown>)
				: undefined;
		results.push({
			name: normalized,
			description: asString(obj.description),
			hint: asString(inputObj?.hint),
			source: 'acp',
		});
	}
	return results;
}

export function parseAcpSessionBootstrap(
	raw: unknown,
	provider: string,
	supportsFork: boolean
): OmpLiveSessionState {
	const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const state: OmpLiveSessionState = { provider, supportsFork };

	if (obj.models && typeof obj.models === 'object') {
		const modelsObj = obj.models as Record<string, unknown>;
		const currentModelId = asString(modelsObj.currentModelId);
		if (currentModelId) state.modelId = currentModelId;
		if (Array.isArray(modelsObj.availableModels)) {
			const availableModels: OmpLiveModelOption[] = [];
			for (const entry of modelsObj.availableModels) {
				if (!entry || typeof entry !== 'object') continue;
				const m = entry as Record<string, unknown>;
				const id = asString(m.modelId) ?? asString(m.id);
				if (!id) continue;
				availableModels.push({ id, name: asString(m.name) ?? id });
			}
			if (availableModels.length > 0) state.availableModels = availableModels;
		}
	}

	if (obj.modes && typeof obj.modes === 'object') {
		const modesObj = obj.modes as Record<string, unknown>;
		const currentModeId = asString(modesObj.currentModeId);
		if (currentModeId) state.currentModeId = currentModeId;
		if (Array.isArray(modesObj.availableModes)) {
			const availableModes: OmpLiveModeOption[] = [];
			for (const entry of modesObj.availableModes) {
				if (!entry || typeof entry !== 'object') continue;
				const m = entry as Record<string, unknown>;
				const id = asString(m.id);
				if (!id) continue;
				availableModes.push({
					id,
					name: asString(m.name) ?? id,
					description: asString(m.description),
				});
			}
			if (availableModes.length > 0) state.availableModes = availableModes;
		}
	}

	if (Array.isArray(obj.configOptions)) {
		const configOptions = parseAcpConfigOptions(obj.configOptions);
		if (configOptions.length > 0) {
			state.configOptions = configOptions;
			const thoughtOpt = configOptions.find(
				(o) =>
					o.category === 'thought_level' ||
					o.id.includes('effort') ||
					o.id.includes('thinking') ||
					o.id.includes('reasoning')
			);
			if (thoughtOpt) {
				state.thinkingLevel = thoughtOpt.currentValue;
				state.thinkingLevels = thoughtOpt.options.map((o) => o.value);
			}
		}
	}

	return state;
}

export function parseAcpConfigOptions(raw: unknown): OmpLiveConfigOption[] {
	if (!Array.isArray(raw)) return [];
	const out: OmpLiveConfigOption[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const c = entry as Record<string, unknown>;
		const id = asString(c.id);
		const currentValue = asString(c.currentValue);
		if (!id || !currentValue) continue;
		const optionsRaw = Array.isArray(c.options) ? c.options : [];
		const options: Array<{ value: string; name: string }> = [];
		for (const opt of optionsRaw) {
			if (!opt || typeof opt !== 'object') continue;
			const o = opt as Record<string, unknown>;
			if (typeof o.value === 'string') {
				options.push({ value: o.value, name: asString(o.name) ?? o.value });
			} else if (Array.isArray(o.options)) {
				// Grouped ACP config options
				for (const nested of o.options) {
					if (!nested || typeof nested !== 'object') continue;
					const n = nested as Record<string, unknown>;
					if (typeof n.value === 'string') {
						options.push({ value: n.value, name: asString(n.name) ?? n.value });
					}
				}
			}
		}
		if (options.length > 0) {
			out.push({
				id,
				name: asString(c.name) ?? id,
				category: asString(c.category),
				currentValue,
				options,
			});
		}
	}
	return out;
}

export function buildAntigravityAcpArgs(
	permissionMode?: 'full' | 'standard' | 'readonly',
	additionalDirectories?: string[]
): string[] {
	const args = ['acp', '--stdio'];
	if (permissionMode === 'full') {
		args.push('--dangerously-skip-permissions');
	} else if (permissionMode === 'readonly') {
		// Use Antigravity's canonical CLI-enforced permission deny list (never `--sandbox`,
		// which is documented in definitions.ts as NOT a write fence).
		args.push('--settings', ANTIGRAVITY_READ_ONLY_SETTINGS);
	}
	for (const dir of additionalDirectories ?? []) {
		if (dir && dir.trim()) {
			args.push('--add-dir', dir.trim());
		}
	}
	return args;
}

function extractAcpToolPreview(update: Record<string, unknown>): string {
	const chunks: string[] = [];
	if (Array.isArray(update.content)) {
		for (const item of update.content) {
			if (!item || typeof item !== 'object') continue;
			const c = item as Record<string, unknown>;
			if (c.content && typeof c.content === 'object') {
				const inner = c.content as Record<string, unknown>;
				if (typeof inner.text === 'string' && inner.text.trim()) {
					chunks.push(inner.text);
				}
			} else if (typeof c.text === 'string' && c.text.trim()) {
				chunks.push(c.text);
			}
		}
	}
	if (chunks.length > 0) return stripAnsi(chunks.join('\n')).slice(0, 4_000);
	if (update.rawOutput) {
		if (typeof update.rawOutput === 'string') return stripAnsi(update.rawOutput).slice(0, 4_000);
		if (typeof update.rawOutput === 'object') {
			const ro = update.rawOutput as Record<string, unknown>;
			const text =
				asString(ro.output) ?? asString(ro.stdout) ?? asString(ro.stderr) ?? asString(ro.text);
			if (text) return stripAnsi(text).slice(0, 4_000);
		}
	}
	return '';
}

function isSubagentToolName(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		lower.includes('subagent') ||
		lower === 'task' ||
		lower === 'agent' ||
		lower.includes('delegate') ||
		lower.includes('swarm')
	);
}

function isJobToolName(name: string, kind?: string): boolean {
	if (kind === 'execute') return true;
	const lower = name.toLowerCase();
	return (
		lower.includes('bash') ||
		lower.includes('command') ||
		lower.includes('shell') ||
		lower.includes('terminal') ||
		lower === 'eval' ||
		lower === 'run_command'
	);
}

/**
 * Returns true when an existing warm ACP lease must be recycled rather than
 * reused because the user cleared a previous model/effort override back to
 * Default and we do not have a known default value to restore via RPC.
 */
export function shouldRecycleWarmAcpLeaseForSelection(
	existing: Pick<WarmAcpLease, 'defaultModelId' | 'defaultEffort' | 'lastModelId' | 'lastEffort'>,
	config: Pick<ProcessConfig, 'modelId' | 'effort'>
): boolean {
	const modelClearedWithoutKnownDefault =
		!config.modelId &&
		Boolean(existing.lastModelId) &&
		existing.lastModelId !== existing.defaultModelId &&
		!existing.defaultModelId;
	const effortClearedWithoutKnownDefault =
		!config.effort &&
		Boolean(existing.lastEffort) &&
		existing.lastEffort !== existing.defaultEffort &&
		!existing.defaultEffort;
	return modelClearedWithoutKnownDefault || effortClearedWithoutKnownDefault;
}

/**
 * Persistent per-tab manager for warm ACP v1 stdio children (`antigravity`,
 * `grok`, `qwen3-coder`, `factory-droid`).
 *
 * Keeps one ACP process warm per tab across turns, translates pre-prompt and
 * in-turn ACP notifications (`available_commands_update`, `plan`,
 * `current_mode_update`, `config_option_update`, `tool_call`/`tool_call_update`)
 * into `ompWorkbenchRuntime`, and handles Stop as non-destructive `session/cancel`.
 */
export class WarmAcpSessionManager {
	private readonly leases = new Map<string, WarmAcpLease>();
	private readonly commandPreloadInflight = new Map<string, Promise<OmpSlashCommand[]>>();

	constructor() {
		// ACP v1 only supports whole-session `session/cancel`, not targeted per-job
		// or per-subagent cancellation. Do NOT register `cancelActiveTurnBySession`
		// as a per-item cancel handler; callers use explicit whole-turn `abort`.
	}

	private ownerKeyFor(config: Pick<ProcessConfig, 'sessionId' | 'tabId'>): string {
		return config.tabId ?? config.sessionId;
	}

	private agentIdFor(sessionId: string): string {
		return sessionId.replace(/-ai(?:-.+)?$/, '');
	}

	getLeaseBySessionOrTab(sessionId: string, tabId?: string): WarmAcpLease | undefined {
		if (tabId && this.leases.has(tabId)) return this.leases.get(tabId);
		if (this.leases.has(sessionId)) return this.leases.get(sessionId);
		for (const lease of this.leases.values()) {
			if (lease.lastSessionId === sessionId || (tabId && lease.lastTabId === tabId)) {
				return lease;
			}
		}
		return undefined;
	}

	async acquire(
		config: ProcessConfig,
		handlers: WarmAcpLeaseHandlers,
		clientVersion = '0.0.0'
	): Promise<{ lease: WarmAcpLease; reused: boolean }> {
		const ownerKey = this.ownerKeyFor(config);
		const identity = leaseIdentity(config);
		const existing = this.leases.get(ownerKey);

		if (existing && !existing.closed) {
			const sameSession =
				!config.agentSessionId ||
				!existing.providerSessionId ||
				existing.providerSessionId === config.agentSessionId;
			const mustRecycleForDefault = shouldRecycleWarmAcpLeaseForSelection(existing, config);
			if (
				!existing.busy &&
				existing.identity === identity &&
				sameSession &&
				!mustRecycleForDefault
			) {
				existing.busy = true;
				existing.activeHandlers = handlers;
				existing.lastSessionId = config.sessionId;
				existing.lastTabId = config.tabId;
				return { lease: existing, reused: true };
			}
			await this.closeLease(existing, {
				reason: mustRecycleForDefault ? 'selection-reset-default' : 'replaced',
			});
		}

		const spawnPlan = planSpawnShell(config.command, config.nativeAcpArgs!, {
			runInShell: config.runInShell,
			shell: config.shell,
		});
		const env = buildChildProcessEnv(
			config.customEnvVars,
			!!config.agentSessionId,
			config.shellEnvVars,
			config.extraPathDirs,
			config.querySource
		);

		const closedResolvers = Promise.withResolvers<void>();
		const leaseHolder: { current?: WarmAcpLease } = {};

		const turn = startTurn(
			{
				command: spawnPlan.command,
				args: spawnPlan.args,
				cwd: config.cwd,
				env,
				shell: spawnPlan.shell,
			},
			{
				onStderr: (text) => {
					leaseHolder.current?.activeHandlers?.onStderr(text);
				},
				onStdinError: (error) => {
					logger.debug('[WarmAcpSessionManager] stdin error', LOG_CONTEXT, {
						ownerKey,
						error: String(error),
					});
				},
			},
			{
				stopGraceMs: INTERACTIVE_STOP_GRACE_MS,
				keepStdinOpen: true,
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				sessionId: config.sessionId,
				label: `warm-acp-${config.toolType}`,
			}
		);

		const child = turn.child;
		if (!child.stdin || !child.stdout) {
			throw new Error('Warm ACP child requires stdin and stdout');
		}
		const stream = acpStdioStream(child);
		const connectionStream = acp.ndJsonStream(stream.writable, stream.readable);

		const app = acp
			.client({ name: 'maestro' })
			.onRequest(acp.methods.client.session.requestPermission, async ({ params }) => {
				const current = leaseHolder.current;
				if (!current || current.closed || !current.activeHandlers) {
					return { outcome: { outcome: 'cancelled' as const } };
				}
				if (current.providerSessionId && params.sessionId !== current.providerSessionId) {
					return { outcome: { outcome: 'cancelled' as const } };
				}
				const opened = harnessInteractionBroker.open(
					acpPermissionOpenRequest(params, {
						sessionId: current.activeHandlers.sessionId,
						tabId: current.activeHandlers.tabId,
						spawnGeneration: current.activeHandlers.spawnGeneration,
						provider: current.activeHandlers.toolType,
					})
				);
				return acpPermissionResponse(await opened.completion);
			})
			.onNotification(acp.methods.client.session.update, ({ params }) => {
				const current = leaseHolder.current;
				if (!current || current.closed) return;
				this.observeNotification(current, params);
				current.activeHandlers?.onNotification(params);
			});

		const connection = app.connect(connectionStream);

		const lease: WarmAcpLease = {
			ownerKey,
			agentId: this.agentIdFor(config.sessionId),
			provider: config.toolType,
			identity,
			turn,
			connection,
			supportsLoadSession: false,
			supportsImagePrompts: false,
			supportsFork: false,
			busy: true,
			closed: false,
			activeHandlers: handlers,
			lastSessionId: config.sessionId,
			lastTabId: config.tabId,
			cwd: config.cwd,
			liveState: { provider: config.toolType },
			closedPromise: closedResolvers.promise,
			resolveClosed: closedResolvers.resolve,
		};
		leaseHolder.current = lease;
		this.leases.set(ownerKey, lease);

		void turn.done.then((exit) => {
			this.handleChildExit(lease, exit);
		});

		const initialized = await connection.agent.request(acp.methods.agent.initialize, {
			protocolVersion: acp.PROTOCOL_VERSION,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo: { name: 'maestro', version: clientVersion },
		});
		if (initialized.protocolVersion !== 1) {
			await this.closeLease(lease, { reason: 'unsupported-version' });
			throw new Error(
				`ACP agent selected unsupported protocol version ${initialized.protocolVersion}`
			);
		}
		lease.initialized = initialized;
		const caps = initialized.agentCapabilities as Record<string, unknown> | undefined;
		const sessionCaps = (caps?.sessionCapabilities ?? caps?.session_capabilities) as
			| Record<string, unknown>
			| undefined;
		lease.supportsLoadSession = initialized.agentCapabilities?.loadSession === true;
		lease.supportsImagePrompts = initialized.agentCapabilities?.promptCapabilities?.image === true;
		lease.supportsFork = Boolean(sessionCaps && 'fork' in sessionCaps);

		ompWorkbenchRuntime.emit({
			sessionId: config.sessionId,
			tabId: config.tabId,
			provider: config.toolType,
			kind: 'warm_state',
			timestamp: Date.now(),
			warm: true,
		});

		return { lease, reused: false };
	}

	async ensureSession(lease: WarmAcpLease, config: ProcessConfig): Promise<string> {
		if (lease.providerSessionId) {
			return lease.providerSessionId;
		}
		const useLoad = Boolean(config.agentSessionId && lease.supportsLoadSession);
		const rawSession = useLoad
			? await lease.connection.agent.request(acp.methods.agent.session.load, {
					sessionId: config.agentSessionId!,
					cwd: config.cwd,
					mcpServers: [],
				})
			: await lease.connection.agent.request(acp.methods.agent.session.new, {
					cwd: config.cwd,
					mcpServers: [],
				});

		const sessionObj = (rawSession && typeof rawSession === 'object' ? rawSession : {}) as Record<
			string,
			unknown
		>;
		const sessionId = asString(sessionObj.sessionId) ?? config.agentSessionId;
		if (!sessionId) {
			throw new Error('ACP session did not return a sessionId');
		}
		lease.providerSessionId = sessionId;

		const bootstrapped = parseAcpSessionBootstrap(rawSession, lease.provider, lease.supportsFork);
		lease.liveState = { ...lease.liveState, ...bootstrapped };
		if (bootstrapped.modelId) {
			lease.defaultModelId ??= bootstrapped.modelId;
			lease.lastModelId = bootstrapped.modelId;
		}
		if (bootstrapped.thinkingLevel) {
			lease.defaultEffort ??= bootstrapped.thinkingLevel;
			lease.lastEffort = bootstrapped.thinkingLevel;
		}

		ompWorkbenchRuntime.emit({
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: lease.liveState,
		});
		if (bootstrapped.currentModeId) {
			ompWorkbenchRuntime.emit({
				sessionId: lease.lastSessionId,
				tabId: lease.lastTabId,
				provider: lease.provider,
				kind: 'mode',
				timestamp: Date.now(),
				mode: bootstrapped.currentModeId,
			});
		}

		return sessionId;
	}

	async applyTurnSelection(lease: WarmAcpLease, config: ProcessConfig): Promise<void> {
		if (!lease.providerSessionId || lease.closed) return;
		const desiredModelId = config.modelId || lease.defaultModelId;
		if (desiredModelId && desiredModelId !== lease.lastModelId) {
			try {
				await this.setModel(lease, desiredModelId);
			} catch (error) {
				// If the user explicitly cleared an override back to Default and the
				// provider refused to switch back, propagate so the caller falls back
				// or recycles the lease instead of silently keeping the old model.
				if (!config.modelId) {
					throw error;
				}
				logger.debug('[WarmAcpSessionManager] setModel skipped', LOG_CONTEXT, {
					provider: lease.provider,
					modelId: desiredModelId,
					error: String(error),
				});
			}
		}
		const desiredEffort = config.effort || lease.defaultEffort;
		if (desiredEffort && desiredEffort !== lease.lastEffort) {
			const effortOpt = lease.liveState.configOptions?.find(
				(o) =>
					o.category === 'thought_level' ||
					o.id.includes('effort') ||
					o.id.includes('thinking') ||
					o.id.includes('reasoning')
			);
			if (effortOpt) {
				try {
					await this.setConfigOption(lease, effortOpt.id, desiredEffort);
				} catch (error) {
					if (!config.effort) {
						throw error;
					}
					logger.debug('[WarmAcpSessionManager] setEffort skipped', LOG_CONTEXT, {
						provider: lease.provider,
						effort: desiredEffort,
						error: String(error),
					});
				}
			} else if (!config.effort) {
				throw new Error(
					'Cannot restore default thinking level without an advertised effort option'
				);
			}
		}
	}

	private observeNotification(lease: WarmAcpLease, notification: SessionNotification): void {
		const update = notification.update as unknown as Record<string, unknown>;
		const kind = asString(update?.sessionUpdate);
		if (!kind) return;
		const now = Date.now();
		const sessionId = lease.lastSessionId;
		const tabId = lease.lastTabId;

		if (kind === 'available_commands_update') {
			const commands = parseAcpAvailableCommands(update.availableCommands);
			if (commands.length > 0) {
				ompWorkbenchRuntime.emit({
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'commands',
					timestamp: now,
					commands,
				});
			}
			return;
		}

		if (kind === 'current_mode_update') {
			const modeId = asString(update.currentModeId) ?? asString(update.modeId) ?? 'default';
			lease.liveState = { ...lease.liveState, currentModeId: modeId };
			ompWorkbenchRuntime.emit({
				sessionId,
				tabId,
				provider: lease.provider,
				kind: 'mode',
				timestamp: now,
				mode: modeId,
			});
			ompWorkbenchRuntime.emit({
				sessionId,
				tabId,
				provider: lease.provider,
				kind: 'state',
				timestamp: now,
				liveState: { currentModeId: modeId },
			});
			return;
		}

		if (kind === 'config_option_update') {
			const configOptions = parseAcpConfigOptions(update.configOptions);
			if (configOptions.length > 0) {
				const modelOpt = configOptions.find((o) => o.category === 'model' || o.id === 'model');
				const thoughtOpt = configOptions.find(
					(o) =>
						o.category === 'thought_level' || o.id.includes('effort') || o.id.includes('thinking')
				);
				const patch: OmpLiveSessionState = {
					configOptions,
					...(modelOpt ? { modelId: modelOpt.currentValue } : {}),
					...(thoughtOpt
						? {
								thinkingLevel: thoughtOpt.currentValue,
								thinkingLevels: thoughtOpt.options.map((o) => o.value),
							}
						: {}),
				};
				lease.liveState = { ...lease.liveState, ...patch };
				ompWorkbenchRuntime.emit({
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'state',
					timestamp: now,
					liveState: patch,
				});
			}
			return;
		}

		if (kind === 'plan' && Array.isArray(update.entries)) {
			const tasks: OmpTodoTask[] = [];
			for (let i = 0; i < update.entries.length; i++) {
				const rawEntry = update.entries[i];
				if (!rawEntry || typeof rawEntry !== 'object') continue;
				const entry = rawEntry as Record<string, unknown>;
				const content = asString(entry.content);
				if (!content) continue;
				const rawStatus = asString(entry.status);
				const status: OmpTodoTask['status'] =
					rawStatus === 'completed' || rawStatus === 'done'
						? 'completed'
						: rawStatus === 'in_progress'
							? 'in_progress'
							: 'pending';
				tasks.push({ id: `acp-plan-${i}`, content, status });
			}
			const todoPhases = tasks.length > 0 ? [{ name: 'Plan', tasks }] : [];
			lease.liveState = { ...lease.liveState, todoPhases };
			ompWorkbenchRuntime.emit({
				sessionId,
				tabId,
				provider: lease.provider,
				kind: 'state',
				timestamp: now,
				liveState: { todoPhases },
			});
			return;
		}

		if (kind === 'tool_call' || kind === 'tool_call_update') {
			const toolCallId = asString(update.toolCallId);
			if (!toolCallId) return;
			const toolName =
				asString(update.title) ?? asString(update.name) ?? asString(update.kind) ?? 'tool';
			const toolKind = asString(update.kind);
			const rawStatus = asString(update.status) ?? 'in_progress';
			const status: OmpBackgroundJob['status'] =
				rawStatus === 'completed'
					? 'completed'
					: rawStatus === 'failed' || rawStatus === 'error'
						? 'failed'
						: rawStatus === 'cancelled'
							? 'cancelled'
							: 'running';

			if (isSubagentToolName(toolName)) {
				const rawInput =
					update.rawInput && typeof update.rawInput === 'object'
						? (update.rawInput as Record<string, unknown>)
						: undefined;
				const subagent: OmpSubagentPreview = {
					id: toolCallId,
					sessionId,
					tabId,
					label:
						asString(rawInput?.Role) ??
						asString(rawInput?.role) ??
						asString(rawInput?.description) ??
						toolName,
					model: asString(rawInput?.Model) ?? asString(rawInput?.model),
					status,
					latestActivity: extractAcpToolPreview(update) || asString(update.title),
					startedAt: now,
					...(status !== 'running' ? { endedAt: now } : {}),
				};
				ompWorkbenchRuntime.emit({
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'subagent',
					timestamp: now,
					subagent,
				});
			} else if (isJobToolName(toolName, toolKind)) {
				const rawInput =
					update.rawInput && typeof update.rawInput === 'object'
						? (update.rawInput as Record<string, unknown>)
						: undefined;
				const command =
					asString(rawInput?.CommandLine) ??
					asString(rawInput?.command) ??
					asString(rawInput?.script) ??
					asString(update.title);
				const job: OmpBackgroundJob = {
					id: toolCallId,
					sessionId,
					tabId,
					type: toolKind ?? 'execute',
					label:
						asString(rawInput?.toolSummary) ??
						asString(update.title) ??
						command?.slice(0, 120) ??
						toolName,
					command,
					cwd: asString(rawInput?.cwd) ?? lease.cwd,
					status,
					startedAt: now,
					...(status !== 'running' ? { endedAt: now } : {}),
					outputTail: extractAcpToolPreview(update),
				};
				ompWorkbenchRuntime.emit({
					sessionId,
					tabId,
					provider: lease.provider,
					kind: 'job',
					timestamp: now,
					job,
				});
			}
		}
	}

	release(lease: WarmAcpLease): void {
		lease.busy = false;
		lease.activeHandlers = undefined;
	}

	async abortActiveTurn(lease: WarmAcpLease, settledPromise: Promise<void>): Promise<void> {
		if (lease.closed || !lease.providerSessionId) return;
		try {
			await lease.connection.agent.notify(acp.methods.agent.session.cancel, {
				sessionId: lease.providerSessionId,
			});
		} catch {
			await this.closeLease(lease, { reason: 'cancel-failed' });
			return;
		}
		const settled = await Promise.race([
			settledPromise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ABORT_SETTLE_GRACE_MS)),
		]);
		if (!settled && !lease.closed) {
			await this.closeLease(lease, { reason: 'cancel-timeout' });
		}
	}

	async setMode(lease: WarmAcpLease, modeId: string): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		const res = await lease.connection.agent.request(acp.methods.agent.session.setMode, {
			sessionId: lease.providerSessionId,
			modeId,
		});
		lease.liveState = { ...lease.liveState, currentModeId: modeId };
		ompWorkbenchRuntime.emit({
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'mode',
			timestamp: Date.now(),
			mode: modeId,
		});
		ompWorkbenchRuntime.emit({
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: { currentModeId: modeId },
		});
		return res;
	}

	async setModel(lease: WarmAcpLease, modelId: string): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		let res: unknown;
		try {
			res = await (
				lease.connection.agent.request as (method: string, params: unknown) => Promise<unknown>
			)('session/set_model', { sessionId: lease.providerSessionId, modelId });
		} catch {
			res = await this.setConfigOption(lease, 'model', modelId);
		}
		lease.lastModelId = modelId;
		lease.liveState = { ...lease.liveState, modelId };
		ompWorkbenchRuntime.emit({
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: { modelId },
		});
		return res;
	}

	async setConfigOption(lease: WarmAcpLease, configId: string, value: string): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		const res = await lease.connection.agent.request(acp.methods.agent.session.setConfigOption, {
			sessionId: lease.providerSessionId,
			configId,
			value,
		});
		if (
			configId.includes('effort') ||
			configId.includes('thinking') ||
			configId.includes('reasoning')
		) {
			lease.lastEffort = value;
			lease.liveState = { ...lease.liveState, thinkingLevel: value };
		}
		if (
			res &&
			typeof res === 'object' &&
			Array.isArray((res as Record<string, unknown>).configOptions)
		) {
			const parsed = parseAcpConfigOptions((res as Record<string, unknown>).configOptions);
			if (parsed.length > 0) {
				lease.liveState = { ...lease.liveState, configOptions: parsed };
			}
		}
		ompWorkbenchRuntime.emit({
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'state',
			timestamp: Date.now(),
			liveState: lease.liveState,
		});
		return res;
	}

	async forkSession(lease: WarmAcpLease): Promise<unknown> {
		if (!lease.providerSessionId) throw new Error('ACP session is not initialized yet.');
		const res = await (
			lease.connection.agent.request as (method: string, params: unknown) => Promise<unknown>
		)('session/fork', { sessionId: lease.providerSessionId, cwd: lease.cwd });
		if (res && typeof res === 'object') {
			const newId = asString((res as Record<string, unknown>).sessionId);
			if (newId) {
				lease.providerSessionId = newId;
				return { ...(res as Record<string, unknown>), sessionId: newId };
			}
		}
		return res;
	}

	async sendCommand(
		sessionId: string,
		tabId: string | undefined,
		method: string,
		params?: Record<string, unknown>
	): Promise<unknown> {
		const lease = this.getLeaseBySessionOrTab(sessionId, tabId);
		if (!lease || lease.closed) {
			throw new Error('No warm ACP session is active for this tab.');
		}
		switch (method) {
			case 'set_mode': {
				const modeId = asString(params?.modeId) ?? asString(params?.mode);
				if (!modeId) throw new Error('modeId is required');
				return this.setMode(lease, modeId);
			}
			case 'set_model': {
				const modelId =
					asString(params?.modelId) ??
					asString(params?.model) ??
					(asString(params?.provider) && asString(params?.modelId)
						? `${params?.provider}/${params?.modelId}`
						: undefined);
				if (!modelId) throw new Error('modelId is required');
				return this.setModel(lease, modelId);
			}
			case 'set_config_option': {
				const configId = asString(params?.configId);
				const value = asString(params?.value);
				if (!configId || !value) throw new Error('configId and value are required');
				return this.setConfigOption(lease, configId, value);
			}
			case 'set_thinking_level': {
				const level = asString(params?.level);
				if (!level) throw new Error('level is required');
				const thoughtOpt = lease.liveState.configOptions?.find(
					(o) =>
						o.category === 'thought_level' ||
						o.id.includes('effort') ||
						o.id.includes('thinking') ||
						o.id.includes('reasoning')
				);
				if (!thoughtOpt)
					throw new Error('This ACP agent does not advertise a thinking level option.');
				return this.setConfigOption(lease, thoughtOpt.id, level);
			}
			case 'fork':
				return this.forkSession(lease);
			case 'abort':
				if (!lease.providerSessionId) return { ok: true };
				await lease.connection.agent.notify(acp.methods.agent.session.cancel, {
					sessionId: lease.providerSessionId,
				});
				ompWorkbenchRuntime.markAllRunningCancelled(lease.lastSessionId);
				return { ok: true };
			default:
				throw new Error(`Unsupported ACP live method: ${method}`);
		}
	}

	/**
	 * Preload an ACP provider's full slash-command catalog (`available_commands_update`)
	 * with a single short-lived probe so cold tabs autocomplete immediately on `/`.
	 */
	async preloadCommands(options: {
		provider: string;
		command: string;
		args: string[];
		cwd?: string;
		force?: boolean;
		clientVersion?: string;
	}): Promise<OmpSlashCommand[]> {
		const cached = ompWorkbenchRuntime.getGlobalCommands(options.provider);
		if (!options.force && cached.length > 0) {
			return cached;
		}
		const inflight = this.commandPreloadInflight.get(options.provider);
		if (inflight) return inflight;

		const run = (async (): Promise<OmpSlashCommand[]> => {
			const spawnPlan = planSpawnShell(options.command, options.args, {});
			const env = buildChildProcessEnv(undefined, false, undefined, undefined, 'user');
			const cwd = options.cwd || process.cwd();
			const resolved = Promise.withResolvers<OmpSlashCommand[]>();
			let settled = false;
			let sessionId: string | undefined;

			let postSessionTimeout: ReturnType<typeof setTimeout> | undefined;
			const finish = (commands: OmpSlashCommand[]) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				if (postSessionTimeout) clearTimeout(postSessionTimeout);
				resolved.resolve(commands);
			};

			// Generous overall cap for cold ACP daemon boot, applied to the ENTIRE
			// initialize + session/new + discovery pipeline (and bounded cleanup).
			let timedOut = false;
			const deadlinePromise = new Promise<OmpSlashCommand[]>((resolve) => {
				// Resolved by `timeout` below so Promise.race breaks out of hung initialize/session/new.
				deadlineResolve = resolve;
			});
			let deadlineResolve!: (value: OmpSlashCommand[]) => void;
			const timeout = setTimeout(() => {
				timedOut = true;
				finish([]);
				deadlineResolve([]);
			}, 20_000);
			let turn: TurnHandle | undefined;
			let connection: ClientConnection | undefined;

			try {
				turn = startTurn(
					{
						command: spawnPlan.command,
						args: spawnPlan.args,
						cwd,
						env,
						shell: spawnPlan.shell,
					},
					{
						onStderr: () => undefined,
						onStdinError: () => undefined,
					},
					{
						stopGraceMs: 1_500,
						keepStdinOpen: true,
						stdoutTailLimit: 0,
						stderrTailLimit: 0,
						sessionId: `acp-preload-${options.provider}`,
						label: `acp-preload-${options.provider}`,
					}
				);

				if (!turn.child.stdin || !turn.child.stdout) return [];
				const stream = acpStdioStream(turn.child);
				const connectionStream = acp.ndJsonStream(stream.writable, stream.readable);
				const app = acp
					.client({ name: 'maestro' })
					.onRequest(acp.methods.client.session.requestPermission, async () => ({
						outcome: { outcome: 'cancelled' as const },
					}))
					.onNotification(acp.methods.client.session.update, ({ params }) => {
						const upd = params.update as unknown as Record<string, unknown>;
						if (upd?.sessionUpdate === 'available_commands_update') {
							const commands = parseAcpAvailableCommands(upd.availableCommands);
							if (commands.length > 0) {
								finish(commands);
							}
						}
					});
				connection = app.connect(connectionStream);
				void turn.done.then(() => finish([]));

				const initOk = await Promise.race([
					connection.agent
						.request(acp.methods.agent.initialize, {
							protocolVersion: acp.PROTOCOL_VERSION,
							clientCapabilities: {
								fs: { readTextFile: false, writeTextFile: false },
								terminal: false,
							},
							clientInfo: { name: 'maestro', version: options.clientVersion ?? '0.0.0' },
						})
						.then(() => true),
					deadlinePromise.then(() => false),
				]);
				if (!initOk || timedOut) return [];

				const session = await Promise.race([
					connection.agent.request(acp.methods.agent.session.new, {
						cwd,
						mcpServers: [],
					}) as Promise<{ sessionId?: string }>,
					deadlinePromise.then(() => null),
				]);
				if (!session || timedOut) return [];
				sessionId = session?.sessionId;
				if (!settled) {
					postSessionTimeout = setTimeout(() => finish([]), 4_000);
				}

				const commands = await Promise.race([resolved.promise, deadlinePromise]);
				if (commands.length > 0) {
					ompWorkbenchRuntime.setGlobalCommands(commands, options.provider);
				}
				return commands;
			} catch (error) {
				logger.debug('[WarmAcpSessionManager] command preload failed', LOG_CONTEXT, {
					provider: options.provider,
					error: String(error),
				});
				return [];
			} finally {
				clearTimeout(timeout);
				if (postSessionTimeout) clearTimeout(postSessionTimeout);
				if (connection && sessionId && !timedOut) {
					// Bound graceful close so an unresponsive provider cannot hold the preload slot forever.
					let closeTimer: ReturnType<typeof setTimeout> | undefined;
					try {
						await Promise.race([
							(connection.agent.request as (m: string, p: unknown) => Promise<unknown>)(
								'session/close',
								{ sessionId }
							),
							new Promise<void>((resolve) => {
								closeTimer = setTimeout(resolve, 1_500);
							}),
						]);
					} catch {
						// Best-effort close
					} finally {
						if (closeTimer) clearTimeout(closeTimer);
					}
				}
				if (turn) {
					try {
						turn.child.stdin?.end();
					} catch {
						// Ignore already closed stdin
					}
					stopProcess(
						{ child: turn.child },
						{
							from: 'terminate',
							upTo: 'kill',
							graceMs: 1_000,
							immediate: true,
							sessionId: `acp-preload-${options.provider}`,
							label: `acp-preload-cleanup-${options.provider}`,
						}
					);
				}
			}
		})().finally(() => {
			this.commandPreloadInflight.delete(options.provider);
		});

		this.commandPreloadInflight.set(options.provider, run);
		return run;
	}

	async closeLease(
		lease: WarmAcpLease,
		options?: { sync?: boolean; shutdown?: boolean; reason?: string }
	): Promise<void> {
		if (lease.closed) return;
		lease.closed = true;
		lease.busy = false;
		if (this.leases.get(lease.ownerKey) === lease) {
			this.leases.delete(lease.ownerKey);
		}
		ompWorkbenchRuntime.emit({
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'warm_state',
			timestamp: Date.now(),
			warm: false,
		});
		if (lease.providerSessionId) {
			void (lease.connection.agent.request as (m: string, p: unknown) => Promise<unknown>)(
				'session/close',
				{ sessionId: lease.providerSessionId }
			).catch(() => undefined);
		}
		try {
			lease.turn.child.stdin?.end();
		} catch {
			// Ignore already closed stdin
		}
		stopProcess(
			{ child: lease.turn.child },
			{
				from: 'terminate',
				upTo: options?.shutdown ? 'terminate' : 'kill',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				immediate: options?.shutdown,
				blocking: options?.sync,
				sessionId: lease.lastSessionId,
				label: options?.reason ?? 'warm-acp-close',
			}
		);
		lease.resolveClosed();
	}

	async closeTab(tabId: string): Promise<void> {
		const lease = this.leases.get(tabId);
		if (lease) {
			await this.closeLease(lease, { reason: 'tab-closed' });
		}
	}

	async closeAgent(agentId: string): Promise<void> {
		const matches = [...this.leases.values()].filter((lease) => lease.agentId === agentId);
		await Promise.all(matches.map((lease) => this.closeLease(lease, { reason: 'agent-closed' })));
	}

	async closeAll(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		const all = [...this.leases.values()];
		await Promise.all(
			all.map((lease) => this.closeLease(lease, { ...options, reason: 'shutdown' }))
		);
		this.leases.clear();
	}

	private handleChildExit(lease: WarmAcpLease, exit: TurnExit): void {
		const handlers = lease.activeHandlers;
		if (!lease.closed) {
			lease.closed = true;
			lease.busy = false;
			if (this.leases.get(lease.ownerKey) === lease) {
				this.leases.delete(lease.ownerKey);
			}
			ompWorkbenchRuntime.emit({
				sessionId: lease.lastSessionId,
				tabId: lease.lastTabId,
				provider: lease.provider,
				kind: 'warm_state',
				timestamp: Date.now(),
				warm: false,
			});
			lease.resolveClosed();
		}
		handlers?.onChildExit(exit);
	}
}

export const warmAcpSessionManager = new WarmAcpSessionManager();
