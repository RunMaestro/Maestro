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
	NdJsonConnection,
	type NdJsonRecord,
	type NdJsonServerResponse,
} from '../../../shared/maestro-lib/harness/rpc/connection';
import { answerRpcExtensionRequest } from '../../harness-control/rpc-interactions';
import { ompWorkbenchRuntime } from '../../omp-workbench/OmpWorkbenchRuntime';
import type {
	OmpBackgroundJob,
	OmpLiveSessionState,
	OmpSlashCommand,
	OmpSubagentPreview,
	OmpTodoPhase,
} from '../../../shared/ompWorkbench';

const LOG_CONTEXT = 'OmpWarmRpc';
const ABORT_SETTLE_GRACE_MS = 4_000;

export function parseAvailableCommandsUpdate(raw: unknown): OmpSlashCommand[] {
	if (!Array.isArray(raw)) return [];
	const results: OmpSlashCommand[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue;
		const obj = item as Record<string, unknown>;
		if (typeof obj.name !== 'string' || !obj.name.trim()) continue;
		const rawName = obj.name.trim();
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
			description: typeof obj.description === 'string' ? obj.description : undefined,
			hint: typeof inputObj?.hint === 'string' ? inputObj.hint : undefined,
			aliases: Array.isArray(obj.aliases)
				? obj.aliases.filter((a): a is string => typeof a === 'string')
				: undefined,
			source: typeof obj.source === 'string' ? obj.source : undefined,
		});
	}
	return results;
}

export function parseOmpGetStateResponse(raw: unknown): OmpLiveSessionState | null {
	if (!raw || typeof raw !== 'object') return null;
	const data = raw as Record<string, unknown>;
	const modelObj =
		data.model && typeof data.model === 'object'
			? (data.model as Record<string, unknown>)
			: undefined;
	const rawPhases = Array.isArray(data.todoPhases) ? data.todoPhases : undefined;
	let todoPhases: OmpTodoPhase[] | undefined;
	if (rawPhases) {
		todoPhases = [];
		for (const phase of rawPhases) {
			if (!phase || typeof phase !== 'object') continue;
			const p = phase as Record<string, unknown>;
			const tasksRaw = Array.isArray(p.tasks) ? p.tasks : [];
			const tasks: OmpTodoPhase['tasks'] = [];
			for (const t of tasksRaw) {
				if (!t || typeof t !== 'object') continue;
				const task = t as Record<string, unknown>;
				if (typeof task.content !== 'string') continue;
				const status =
					task.status === 'completed' || task.status === 'in_progress' ? task.status : 'pending';
				tasks.push({
					...(typeof task.id === 'string' ? { id: task.id } : {}),
					content: task.content,
					status,
					...(typeof task.activeForm === 'string' ? { activeForm: task.activeForm } : {}),
				});
			}
			todoPhases.push({
				...(typeof p.id === 'string' ? { id: p.id } : {}),
				name: typeof p.name === 'string' ? p.name : 'Tasks',
				tasks,
			});
		}
	}
	const thinkingLevels = Array.isArray(data.thinkingLevels)
		? data.thinkingLevels.filter((v): v is string => typeof v === 'string')
		: undefined;
	return {
		modelId: typeof modelObj?.id === 'string' ? modelObj.id : undefined,
		modelProvider: typeof modelObj?.provider === 'string' ? modelObj.provider : undefined,
		modelName: typeof modelObj?.name === 'string' ? modelObj.name : undefined,
		thinkingLevel: typeof data.thinkingLevel === 'string' ? data.thinkingLevel : undefined,
		thinkingLevels,
		fastModeActive: typeof data.fastModeActive === 'boolean' ? data.fastModeActive : undefined,
		fastModeEnabled: typeof data.fastModeEnabled === 'boolean' ? data.fastModeEnabled : undefined,
		slowModeSupported:
			typeof data.slowModeSupported === 'boolean' ? data.slowModeSupported : undefined,
		slowModeEnabled: typeof data.slowModeEnabled === 'boolean' ? data.slowModeEnabled : undefined,
		goal: typeof data.goal === 'string' ? data.goal : data.goal === null ? null : undefined,
		tokensPerSecond:
			typeof data.tokensPerSecond === 'number' && Number.isFinite(data.tokensPerSecond)
				? data.tokensPerSecond
				: undefined,
		todoPhases,
		sessionFile: typeof data.sessionFile === 'string' ? data.sessionFile : undefined,
	};
}

export interface WarmOmpLeaseHandlers {
	onNotification: (record: NdJsonRecord) => void;
	onStderr: (text: string) => void;
	onChildExit: (exit: TurnExit) => void;
	sessionId: string;
	tabId?: string;
	spawnGeneration: number;
	toolType: string;
}

export interface WarmOmpRpcLease {
	ownerKey: string;
	agentId: string;
	provider: string;
	identity: string;
	turn: TurnHandle;
	connection: NdJsonConnection;
	providerSessionId?: string;
	lastModelId?: string;
	lastEffort?: string;
	busy: boolean;
	closed: boolean;
	activeHandlers?: WarmOmpLeaseHandlers;
	lastSessionId: string;
	lastTabId?: string;
	cwd: string;
	readonly closedPromise: Promise<void>;
	readonly resolveClosed: () => void;
}

function leaseIdentity(config: ProcessConfig): string {
	return canonicalJson({
		cwd: config.cwd,
		command: config.command,
		nativeRpcArgs: config.nativeRpcArgs ?? [],
		permissionMode: config.permissionMode ?? 'full',
		env: config.customEnvVars ?? {},
		shellEnv: config.shellEnvVars ?? {},
	});
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function stripAnsi(value: string): string {
	return value.replace(ANSI_ESCAPE_RE, '');
}

function asString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function extractTextPreview(value: unknown): string {
	if (typeof value === 'string') return stripAnsi(value);
	if (!value || typeof value !== 'object') return '';
	const obj = value as Record<string, unknown>;
	if (typeof obj.text === 'string' && obj.text.trim()) return stripAnsi(obj.text);
	if (Array.isArray(obj.content)) {
		const joined = obj.content
			.map((block) =>
				block &&
				typeof block === 'object' &&
				typeof (block as Record<string, unknown>).text === 'string'
					? String((block as Record<string, unknown>).text)
					: ''
			)
			.filter(Boolean)
			.join('\n');
		if (joined.trim()) return stripAnsi(joined);
	}
	if (typeof obj.output === 'string' && obj.output.trim()) return stripAnsi(obj.output);
	if (typeof obj.stdout === 'string' && obj.stdout.trim()) return stripAnsi(obj.stdout);
	if (typeof obj.stderr === 'string' && obj.stderr.trim()) return stripAnsi(obj.stderr);
	if (typeof obj.message === 'string' && obj.message.trim()) return stripAnsi(obj.message);
	if (obj.details && typeof obj.details === 'object') {
		const details = obj.details as Record<string, unknown>;
		const detailText =
			(typeof details.output === 'string' && details.output) ||
			(typeof details.stdout === 'string' && details.stdout) ||
			(typeof details.stderr === 'string' && details.stderr) ||
			(typeof details.text === 'string' && details.text) ||
			(typeof details.result === 'string' && details.result) ||
			'';
		if (detailText.trim()) return stripAnsi(detailText);
	}
	try {
		return stripAnsi(JSON.stringify(value).slice(0, 800));
	} catch {
		return '';
	}
}

/**
 * Persistent per-tab manager for warm `omp --mode rpc-ui` children (gated by
 * the OMP Workbench first-party Encore plugin).
 *
 * Keeps the child alive across turns so OMP's stateful `eval` kernel,
 * background jobs, async notifications, and live subagents survive between
 * prompts, and handles Stop as a non-destructive RPC `abort` instead of
 * killing the process tree.
 */
export class OmpRpcSessionManager {
	private readonly leases = new Map<string, WarmOmpRpcLease>();
	private commandPreloadInflight?: Promise<OmpSlashCommand[]>;

	constructor() {
		ompWorkbenchRuntime.setJobCancelHandler((sessionId, jobId) =>
			this.cancelBackgroundJob(sessionId, jobId)
		);
		ompWorkbenchRuntime.setSubagentCancelHandler((sessionId, subagentId) =>
			this.cancelSubagent(sessionId, subagentId)
		);
	}

	private ownerKeyFor(config: Pick<ProcessConfig, 'sessionId' | 'tabId'>): string {
		return config.tabId ?? config.sessionId;
	}

	private agentIdFor(sessionId: string): string {
		return sessionId.replace(/-ai(?:-.+)?$/, '');
	}

	getLeaseBySessionOrTab(sessionId: string, tabId?: string): WarmOmpRpcLease | undefined {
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
		handlers: WarmOmpLeaseHandlers
	): Promise<{ lease: WarmOmpRpcLease; reused: boolean }> {
		const ownerKey = this.ownerKeyFor(config);
		const identity = leaseIdentity(config);
		const existing = this.leases.get(ownerKey);

		if (existing && !existing.closed) {
			const sameSession =
				!config.agentSessionId ||
				!existing.providerSessionId ||
				existing.providerSessionId === config.agentSessionId;
			if (!existing.busy && existing.identity === identity && sameSession) {
				existing.busy = true;
				existing.activeHandlers = handlers;
				existing.lastSessionId = config.sessionId;
				existing.lastTabId = config.tabId;
				return { lease: existing, reused: true };
			}
			await this.closeLease(existing, { reason: 'replaced' });
		}

		const spawnPlan = planSpawnShell(config.command, config.nativeRpcArgs!, {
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
		const leaseHolder: { current?: WarmOmpRpcLease } = {};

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
					logger.debug('[OmpRpcSessionManager] stdin error', LOG_CONTEXT, {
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
				label: 'omp-warm-rpc',
			}
		);

		const connection = new NdJsonConnection(turn.child, {
			protocol: 'pi',
			negotiateV2: config.nativeRpcProtocol === 'omp-rpc',
			onNotification: (record) => {
				const currentLease = leaseHolder.current;
				if (!currentLease || currentLease.closed) return;
				this.observeNotification(currentLease, record);
				currentLease.activeHandlers?.onNotification(record);
			},
			onServerRequest: (record) => {
				const currentLease = leaseHolder.current;
				if (!currentLease || currentLease.closed) {
					return Promise.resolve({ kind: 'ignore' } satisfies NdJsonServerResponse);
				}
				return this.handleServerRequest(currentLease, record);
			},
		});

		const lease: WarmOmpRpcLease = {
			ownerKey,
			agentId: this.agentIdFor(config.sessionId),
			provider: config.toolType,
			identity,
			turn,
			connection,
			busy: true,
			closed: false,
			activeHandlers: handlers,
			lastSessionId: config.sessionId,
			lastTabId: config.tabId,
			cwd: config.cwd,
			closedPromise: closedResolvers.promise,
			resolveClosed: closedResolvers.resolve,
		};
		leaseHolder.current = lease;
		this.leases.set(ownerKey, lease);

		ompWorkbenchRuntime.emit({
			sessionId: config.sessionId,
			tabId: config.tabId,
			provider: config.toolType,
			kind: 'warm_state',
			timestamp: Date.now(),
			warm: true,
		});

		void turn.done.then((exit) => {
			this.handleChildExit(lease, exit);
		});

		// Best-effort subscription to OMP subagent streams & live slash command catalog
		void this.bootstrapWarmCapabilities(lease);

		return { lease, reused: false };
	}

	private async bootstrapWarmCapabilities(lease: WarmOmpRpcLease): Promise<void> {
		try {
			await lease.connection.request('set_subagent_subscription', { level: 'events' });
		} catch {
			// Older OMP builds may not expose set_subagent_subscription; safe to ignore.
		}
		await this.syncLiveState(lease);
		await this.syncSubagents(lease);
	}

	async syncLiveState(lease: WarmOmpRpcLease): Promise<void> {
		if (lease.closed) return;
		try {
			const raw = await lease.connection.request('get_state');
			if (lease.closed) return;
			const liveState = parseOmpGetStateResponse(raw);
			if (!liveState) return;
			if (liveState.modelProvider && liveState.modelId) {
				lease.lastModelId = `${liveState.modelProvider}/${liveState.modelId}`;
			} else if (liveState.modelId) {
				lease.lastModelId = liveState.modelId;
			}
			if (liveState.thinkingLevel) {
				lease.lastEffort = liveState.thinkingLevel;
			}
			ompWorkbenchRuntime.emit({
				sessionId: lease.lastSessionId,
				tabId: lease.lastTabId,
				provider: lease.provider,
				kind: 'state',
				timestamp: Date.now(),
				liveState: { ...liveState, provider: lease.provider },
			});
			if (liveState.goal) {
				ompWorkbenchRuntime.emit({
					sessionId: lease.lastSessionId,
					tabId: lease.lastTabId,
					kind: 'mode',
					timestamp: Date.now(),
					mode: 'goal',
				});
			}
		} catch {
			// Best-effort state sync.
		}
	}

	private async syncSubagents(lease: WarmOmpRpcLease): Promise<void> {
		if (lease.closed) return;
		try {
			const raw = (await lease.connection.request('get_subagents')) as
				| { subagents?: Array<Record<string, unknown>> }
				| undefined;
			if (lease.closed || !Array.isArray(raw?.subagents)) return;
			const now = Date.now();
			for (const entry of raw.subagents) {
				const id = asString(entry.subagentId) ?? asString(entry.id);
				if (!id) continue;
				const rawStatus = asString(entry.status) ?? asString(entry.state) ?? 'running';
				const status: OmpSubagentPreview['status'] =
					rawStatus === 'completed' || rawStatus === 'done'
						? 'completed'
						: rawStatus === 'failed' || rawStatus === 'error'
							? 'failed'
							: rawStatus === 'cancelled' || rawStatus === 'aborted'
								? 'cancelled'
								: 'running';
				ompWorkbenchRuntime.emit({
					sessionId: lease.lastSessionId,
					tabId: lease.lastTabId,
					kind: 'subagent',
					timestamp: now,
					subagent: {
						id,
						sessionId: lease.lastSessionId,
						tabId: lease.lastTabId,
						label: asString(entry.label) ?? asString(entry.name) ?? asString(entry.role) ?? id,
						model: asString(entry.model),
						status,
						latestActivity:
							asString(entry.latestActivity) ?? asString(entry.summary) ?? asString(entry.activity),
						startedAt: typeof entry.startedAt === 'number' ? entry.startedAt : now,
						...(status !== 'running' ? { endedAt: now } : {}),
					},
				});
			}
		} catch {
			// Best-effort subagent hydration.
		}
	}

	private async handleServerRequest(
		lease: WarmOmpRpcLease,
		record: NdJsonRecord
	): Promise<NdJsonServerResponse> {
		if (record.type === 'extension_ui_request' && typeof record.method === 'string') {
			const method = record.method;
			if (method === 'notify') {
				const message = asString(record.message) ?? asString(record.text) ?? asString(record.title);
				const rawLevel = asString(record.level) ?? asString(record.notifyType);
				const level =
					rawLevel === 'error' || rawLevel === 'warning' || rawLevel === 'info' ? rawLevel : 'info';
				if (message) {
					ompWorkbenchRuntime.emit({
						sessionId: lease.lastSessionId,
						tabId: lease.lastTabId,
						kind: 'notify',
						timestamp: Date.now(),
						level,
						text: stripAnsi(message),
					});
				}
				return { kind: 'extension', value: { acknowledged: true } };
			}
			if (method === 'setStatus' || method === 'setWidget') {
				const key =
					asString(record.statusKey) ??
					asString(record.widgetKey) ??
					asString(record.key) ??
					asString(record.id) ??
					method;
				const lines = Array.isArray(record.widgetLines)
					? record.widgetLines
					: Array.isArray(record.lines)
						? record.lines
						: null;
				const text = stripAnsi(
					asString(record.statusText) ??
						asString(record.text) ??
						asString(record.value) ??
						(lines ? lines.filter((l): l is string => typeof l === 'string').join(' | ') : '')
				);
				ompWorkbenchRuntime.emit({
					sessionId: lease.lastSessionId,
					tabId: lease.lastTabId,
					kind: method === 'setStatus' ? 'status' : 'widget',
					timestamp: Date.now(),
					key,
					text,
				});
				return { kind: 'extension', value: { acknowledged: true } };
			}
		}

		const active = lease.activeHandlers;
		if (!active) {
			return { kind: 'extension', value: { cancelled: true } };
		}
		return answerRpcExtensionRequest(record, {
			sessionId: active.sessionId,
			tabId: active.tabId,
			spawnGeneration: active.spawnGeneration,
			provider: active.toolType,
		});
	}

	private observeNotification(lease: WarmOmpRpcLease, record: NdJsonRecord): void {
		const type = asString(record.type);
		if (!type) return;
		const now = Date.now();
		const sessionId = lease.lastSessionId;
		const tabId = lease.lastTabId;

		if (type === 'available_commands_update') {
			const commands = parseAvailableCommandsUpdate(record.commands);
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

		if (type === 'agent_settled' || type === 'session_settled') {
			void this.syncLiveState(lease);
			return;
		}

		if (type === 'mode_change' || type === 'goal_updated') {
			const mode =
				asString(record.mode) ??
				asString(record.to) ??
				(type === 'goal_updated' ? 'goal' : undefined) ??
				'none';
			ompWorkbenchRuntime.emit({
				sessionId,
				tabId,
				kind: 'mode',
				timestamp: now,
				mode,
			});
			return;
		}

		if (
			type === 'auto_compaction_start' ||
			type === 'auto_compaction_end' ||
			type === 'manual_compaction_start' ||
			type === 'manual_compaction_end' ||
			type === 'compaction'
		) {
			ompWorkbenchRuntime.emit({
				sessionId,
				tabId,
				kind: 'compaction',
				timestamp: now,
				text:
					type === 'auto_compaction_start' || type === 'manual_compaction_start'
						? 'Compacting context...'
						: 'Context compacted',
			});
			return;
		}

		if (
			type === 'subagent_lifecycle' ||
			type === 'subagent_progress' ||
			type === 'subagent_event'
		) {
			const id =
				asString(record.subagentId) ??
				asString(record.agentId) ??
				asString(record.id) ??
				'subagent';
			const rawStatus = asString(record.status) ?? asString(record.state) ?? 'running';
			const status: OmpSubagentPreview['status'] =
				rawStatus === 'completed' || rawStatus === 'done'
					? 'completed'
					: rawStatus === 'failed' || rawStatus === 'error'
						? 'failed'
						: rawStatus === 'cancelled' || rawStatus === 'aborted'
							? 'cancelled'
							: 'running';
			const preview: OmpSubagentPreview = {
				id,
				sessionId,
				tabId,
				label: asString(record.label) ?? asString(record.name) ?? asString(record.role) ?? id,
				model: asString(record.model),
				status,
				latestActivity:
					asString(record.message) ??
					asString(record.activity) ??
					asString(record.summary) ??
					asString(record.toolName),
				startedAt: now,
				...(status !== 'running' ? { endedAt: now } : {}),
			};
			ompWorkbenchRuntime.emit({
				sessionId,
				tabId,
				kind: 'subagent',
				timestamp: now,
				subagent: preview,
			});
			return;
		}

		// Track long-running bash/eval/job tool calls and async job updates for /bgjobs drawer
		if (type === 'tool_execution_start') {
			const toolName = asString(record.toolName);
			const toolCallId = asString(record.toolCallId);
			if (toolCallId && (toolName === 'bash' || toolName === 'eval' || toolName === 'job')) {
				const args = (
					record.args && typeof record.args === 'object'
						? (record.args as Record<string, unknown>)
						: {}
				) as Record<string, unknown>;
				const command = asString(args.command) ?? asString(args.code) ?? asString(args.script);
				const job: OmpBackgroundJob = {
					id: toolCallId,
					sessionId,
					tabId,
					type: toolName,
					label:
						asString(args.intent) ??
						asString(args.description) ??
						command?.split('\n')[0]?.slice(0, 120) ??
						toolName,
					command,
					cwd: asString(args.cwd) ?? lease.cwd,
					status: 'running',
					startedAt: now,
					outputTail: '',
				};
				ompWorkbenchRuntime.emit({ sessionId, tabId, kind: 'job', timestamp: now, job });
			}
			return;
		}

		if (type === 'tool_execution_update') {
			const toolName = asString(record.toolName);
			const toolCallId = asString(record.toolCallId);
			if (toolCallId && (toolName === 'bash' || toolName === 'eval' || toolName === 'job')) {
				const preview = extractTextPreview(record.partialResult);
				if (preview) {
					const job: OmpBackgroundJob = {
						id: toolCallId,
						sessionId,
						tabId,
						type: toolName,
						label: toolName,
						cwd: lease.cwd,
						status: 'running',
						startedAt: now,
						outputTail: preview,
					};
					ompWorkbenchRuntime.emit({ sessionId, tabId, kind: 'job', timestamp: now, job });
				}
			}
			return;
		}

		if (type === 'tool_execution_end') {
			const toolName = asString(record.toolName);
			const toolCallId = asString(record.toolCallId);
			if (toolCallId && (toolName === 'bash' || toolName === 'eval' || toolName === 'job')) {
				const preview = extractTextPreview(record.result);
				const job: OmpBackgroundJob = {
					id: toolCallId,
					sessionId,
					tabId,
					type: toolName,
					label: toolName,
					cwd: lease.cwd,
					status: record.isError === true ? 'failed' : 'completed',
					startedAt: now,
					endedAt: now,
					outputTail: preview,
				};
				ompWorkbenchRuntime.emit({ sessionId, tabId, kind: 'job', timestamp: now, job });
			}
			return;
		}

		if (
			type === 'async_job_update' ||
			type === 'job_update' ||
			type === 'async-result' ||
			type === 'async-notify'
		) {
			const id = asString(record.jobId) ?? asString(record.id) ?? `async-${now}`;
			const rawStatus =
				asString(record.status) ?? (type === 'async-result' ? 'completed' : 'running');
			const status: OmpBackgroundJob['status'] =
				rawStatus === 'completed' || rawStatus === 'done'
					? 'completed'
					: rawStatus === 'failed' || rawStatus === 'error'
						? 'failed'
						: rawStatus === 'cancelled' || rawStatus === 'aborted'
							? 'cancelled'
							: 'running';
			const job: OmpBackgroundJob = {
				id,
				sessionId,
				tabId,
				type: asString(record.jobType) ?? 'async',
				label: asString(record.label) ?? asString(record.intent) ?? asString(record.command) ?? id,
				command: asString(record.command),
				cwd: asString(record.cwd) ?? lease.cwd,
				status,
				startedAt: now,
				...(status !== 'running' ? { endedAt: now } : {}),
				outputTail: extractTextPreview(
					record.output ?? record.result ?? record.message ?? record.text
				),
			};
			ompWorkbenchRuntime.emit({ sessionId, tabId, kind: 'job', timestamp: now, job });
		}
	}

	release(lease: WarmOmpRpcLease): void {
		lease.busy = false;
		lease.activeHandlers = undefined;
	}

	/**
	 * Non-destructive turn abort: asks the warm OMP process to abort only the
	 * current turn and waits briefly for settlement. Escalates to closing the
	 * child only if OMP fails to settle within ABORT_SETTLE_GRACE_MS.
	 */
	async abortActiveTurn(lease: WarmOmpRpcLease, settledPromise: Promise<void>): Promise<void> {
		if (lease.closed) return;
		try {
			await lease.connection.request('abort');
		} catch (error) {
			logger.debug(
				'[OmpRpcSessionManager] RPC abort request failed; closing warm lease',
				LOG_CONTEXT,
				{
					ownerKey: lease.ownerKey,
					error: String(error),
				}
			);
			await this.closeLease(lease, { reason: 'abort-failed' });
			return;
		}
		const settled = await Promise.race([
			settledPromise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ABORT_SETTLE_GRACE_MS)),
		]);
		if (!settled && !lease.closed) {
			logger.warn(
				'[OmpRpcSessionManager] Warm OMP turn did not settle after abort; terminating child',
				LOG_CONTEXT,
				{
					ownerKey: lease.ownerKey,
				}
			);
			await this.closeLease(lease, { reason: 'abort-timeout' });
		}
	}

	async sendRpcCommand(
		sessionId: string,
		tabId: string | undefined,
		method: string,
		params?: Record<string, unknown>
	): Promise<unknown> {
		const lease = this.getLeaseBySessionOrTab(sessionId, tabId);
		if (!lease || lease.closed) {
			throw new Error('No warm OMP session is active for this tab.');
		}
		const result = await lease.connection.request(method, params);
		if (method === 'abort') {
			ompWorkbenchRuntime.markAllRunningCancelled(lease.lastSessionId);
		}
		if (
			method === 'set_todos' ||
			method === 'set_model' ||
			method === 'set_thinking_level' ||
			method === 'set_fast_mode' ||
			method === 'set_slow_mode' ||
			method === 'navigate_tree' ||
			method === 'fork'
		) {
			void this.syncLiveState(lease);
		}
		return result;
	}

	async cancelBackgroundJob(sessionId: string, jobId: string): Promise<boolean> {
		const lease = this.getLeaseBySessionOrTab(sessionId);
		if (!lease || lease.closed) return false;
		// OMP RPC only exposes `abort_bash` (active foreground bash command), not
		// targeted per-job cancellation. Refuse to silently escalate to whole-turn
		// `abort` when multiple jobs or non-bash jobs are active so unrelated work
		// is never interrupted unexpectedly.
		const runningJobs = ompWorkbenchRuntime.getRunningJobsForSession(sessionId);
		const target = runningJobs.find((job) => job.id === jobId);
		if (target && (target.type !== 'bash' || runningJobs.length > 1)) {
			return false;
		}
		try {
			await lease.connection.request('abort_bash');
			return true;
		} catch {
			return false;
		}
	}

	async cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
		const lease = this.getLeaseBySessionOrTab(sessionId);
		if (!lease || lease.closed) return false;
		try {
			await lease.connection.request('cancel_subagent', { subagentId });
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Preload OMP's full live slash-command catalog (`available_commands_update`)
	 * using a short-lived `omp --mode rpc-ui --no-session` probe so cold tabs
	 * immediately autocomplete every builtin, skill, and extension command on
	 * the very first `/` keystroke.
	 */
	async preloadCommands(options: {
		command: string;
		provider?: string;
		args?: string[];
		cwd?: string;
		force?: boolean;
	}): Promise<OmpSlashCommand[]> {
		const provider = options.provider ?? 'omp';
		const cached = ompWorkbenchRuntime.getGlobalCommands(provider);
		if (!options.force && cached.length > 0) {
			return cached;
		}
		if (this.commandPreloadInflight && provider === 'omp') {
			return this.commandPreloadInflight;
		}

		const rpcArgs =
			options.args ??
			(provider === 'pi'
				? ['--mode', 'rpc', '--no-session']
				: ['--mode', 'rpc-ui', '--no-session']);
		const run = (async (): Promise<OmpSlashCommand[]> => {
			const spawnPlan = planSpawnShell(options.command, rpcArgs, {});
			const env = buildChildProcessEnv(undefined, false, undefined, undefined, 'user');
			const cwd = options.cwd || process.cwd();
			const resolved = Promise.withResolvers<OmpSlashCommand[]>();
			let settled = false;

			const finish = (commands: OmpSlashCommand[]) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				resolved.resolve(commands);
			};

			const timeout = setTimeout(() => finish([]), 8_000);

			let turn: TurnHandle | undefined;
			let connection: NdJsonConnection | undefined;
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
						sessionId: `rpc-command-preload-${provider}`,
						label: `rpc-command-preload-${provider}`,
					}
				);

				connection = new NdJsonConnection(turn.child, {
					protocol: 'pi',
					negotiateV2: provider === 'omp',
					onNotification: (record) => {
						if (record.type === 'available_commands_update') {
							const commands = parseAvailableCommandsUpdate(record.commands);
							if (commands.length > 0) {
								finish(commands);
							}
						}
					},
					onServerRequest: () =>
						Promise.resolve({ kind: 'extension', value: { acknowledged: true } }),
				});

				void turn.done.then(() => finish([]));

				const commands = await resolved.promise;
				if (commands.length > 0) {
					ompWorkbenchRuntime.setGlobalCommands(commands, provider);
				}
				return commands;
			} catch (error) {
				logger.debug('[OmpRpcSessionManager] command preload failed', LOG_CONTEXT, {
					provider,
					error: String(error),
				});
				return [];
			} finally {
				clearTimeout(timeout);
				connection?.close();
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
							sessionId: `rpc-command-preload-${provider}`,
							label: `rpc-command-preload-cleanup-${provider}`,
						}
					);
				}
			}
		})().finally(() => {
			if (provider === 'omp') {
				this.commandPreloadInflight = undefined;
			}
		});

		if (provider === 'omp') {
			this.commandPreloadInflight = run;
		}
		return run;
	}

	async closeLease(
		lease: WarmOmpRpcLease,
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
			kind: 'warm_state',
			timestamp: Date.now(),
			warm: false,
		});
		void lease.connection.request('abort').catch(() => undefined);
		lease.connection.close();
		try {
			lease.turn.child.stdin?.end();
		} catch {
			// Ignore already-closed stdin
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
				label: options?.reason ?? 'omp-warm-close',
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
		ompWorkbenchRuntime.clearAll();
	}

	private handleChildExit(lease: WarmOmpRpcLease, exit: TurnExit): void {
		const handlers = lease.activeHandlers;
		if (!lease.closed) {
			lease.closed = true;
			lease.busy = false;
			if (this.leases.get(lease.ownerKey) === lease) {
				this.leases.delete(lease.ownerKey);
			}
			lease.connection.close();
			ompWorkbenchRuntime.emit({
				sessionId: lease.lastSessionId,
				tabId: lease.lastTabId,
				kind: 'warm_state',
				timestamp: Date.now(),
				warm: false,
			});
			lease.resolveClosed();
		}
		handlers?.onChildExit(exit);
	}
}

export const ompRpcSessionManager = new OmpRpcSessionManager();
