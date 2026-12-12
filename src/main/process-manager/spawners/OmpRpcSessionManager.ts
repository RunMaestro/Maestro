import { canonicalJson } from '../../../shared/canonicalJson';
import { stripAnsiCodes } from '../../../shared/stringUtils';
import type { ProcessConfig } from '../types';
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
import {
	asNonEmptyString,
	normalizeWorkbenchStatus,
	parseSlashCommands,
	WarmSessionManagerBase,
	type WarmLeaseBase,
	type WarmLeaseHandlersBase,
} from './WarmSessionManagerBase';

const LOG_CONTEXT = 'OmpWarmRpc';

export function parseAvailableCommandsUpdate(raw: unknown): OmpSlashCommand[] {
	return parseSlashCommands(raw);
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

export interface WarmOmpLeaseHandlers extends WarmLeaseHandlersBase {
	onNotification: (record: NdJsonRecord) => void;
}

export interface WarmOmpRpcLease extends WarmLeaseBase<WarmOmpLeaseHandlers> {
	connection: NdJsonConnection;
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

function extractTextPreview(value: unknown): string {
	if (typeof value === 'string') return stripAnsiCodes(value);
	if (!value || typeof value !== 'object') return '';
	const obj = value as Record<string, unknown>;
	if (typeof obj.text === 'string' && obj.text.trim()) return stripAnsiCodes(obj.text);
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
		if (joined.trim()) return stripAnsiCodes(joined);
	}
	if (typeof obj.output === 'string' && obj.output.trim()) return stripAnsiCodes(obj.output);
	if (typeof obj.stdout === 'string' && obj.stdout.trim()) return stripAnsiCodes(obj.stdout);
	if (typeof obj.stderr === 'string' && obj.stderr.trim()) return stripAnsiCodes(obj.stderr);
	if (typeof obj.message === 'string' && obj.message.trim()) return stripAnsiCodes(obj.message);
	if (obj.details && typeof obj.details === 'object') {
		const details = obj.details as Record<string, unknown>;
		const detailText =
			(typeof details.output === 'string' && details.output) ||
			(typeof details.stdout === 'string' && details.stdout) ||
			(typeof details.stderr === 'string' && details.stderr) ||
			(typeof details.text === 'string' && details.text) ||
			(typeof details.result === 'string' && details.result) ||
			'';
		if (detailText.trim()) return stripAnsiCodes(detailText);
	}
	try {
		return stripAnsiCodes(JSON.stringify(value).slice(0, 800));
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
export class OmpRpcSessionManager extends WarmSessionManagerBase<
	WarmOmpRpcLease,
	WarmOmpLeaseHandlers
> {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly logTag = '[OmpRpcSessionManager]';
	protected readonly defaultCloseLabel = 'omp-warm-close';

	constructor() {
		super();
		ompWorkbenchRuntime.setJobCancelHandler((sessionId, jobId) =>
			this.cancelBackgroundJob(sessionId, jobId)
		);
		ompWorkbenchRuntime.setSubagentCancelHandler((sessionId, subagentId) =>
			this.cancelSubagent(sessionId, subagentId)
		);
	}

	async acquire(
		config: ProcessConfig,
		handlers: WarmOmpLeaseHandlers
	): Promise<{ lease: WarmOmpRpcLease; reused: boolean }> {
		const ownerKey = this.ownerKeyFor(config);
		const identity = leaseIdentity(config);
		const reused = await this.tryReuseLease(ownerKey, identity, config, handlers);
		if (reused) {
			return { lease: reused, reused: true };
		}

		const closedResolvers = Promise.withResolvers<void>();
		const leaseHolder: { current?: WarmOmpRpcLease } = {};

		const turn = this.spawnWarmProcess(
			config,
			config.nativeRpcArgs!,
			ownerKey,
			'omp-warm-rpc',
			leaseHolder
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
				const id = asNonEmptyString(entry.subagentId) ?? asNonEmptyString(entry.id);
				if (!id) continue;
				const status = normalizeWorkbenchStatus(
					asNonEmptyString(entry.status) ?? asNonEmptyString(entry.state)
				);
				ompWorkbenchRuntime.emit({
					sessionId: lease.lastSessionId,
					tabId: lease.lastTabId,
					kind: 'subagent',
					timestamp: now,
					subagent: {
						id,
						sessionId: lease.lastSessionId,
						tabId: lease.lastTabId,
						label:
							asNonEmptyString(entry.label) ??
							asNonEmptyString(entry.name) ??
							asNonEmptyString(entry.role) ??
							id,
						model: asNonEmptyString(entry.model),
						status,
						latestActivity:
							asNonEmptyString(entry.latestActivity) ??
							asNonEmptyString(entry.summary) ??
							asNonEmptyString(entry.activity),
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
				const message =
					asNonEmptyString(record.message) ??
					asNonEmptyString(record.text) ??
					asNonEmptyString(record.title);
				const rawLevel = asNonEmptyString(record.level) ?? asNonEmptyString(record.notifyType);
				const level =
					rawLevel === 'error' || rawLevel === 'warning' || rawLevel === 'info' ? rawLevel : 'info';
				if (message) {
					ompWorkbenchRuntime.emit({
						sessionId: lease.lastSessionId,
						tabId: lease.lastTabId,
						kind: 'notify',
						timestamp: Date.now(),
						level,
						text: stripAnsiCodes(message),
					});
				}
				return { kind: 'extension', value: { acknowledged: true } };
			}
			if (method === 'setStatus' || method === 'setWidget') {
				const key =
					asNonEmptyString(record.statusKey) ??
					asNonEmptyString(record.widgetKey) ??
					asNonEmptyString(record.key) ??
					asNonEmptyString(record.id) ??
					method;
				const lines = Array.isArray(record.widgetLines)
					? record.widgetLines
					: Array.isArray(record.lines)
						? record.lines
						: null;
				const text = stripAnsiCodes(
					asNonEmptyString(record.statusText) ??
						asNonEmptyString(record.text) ??
						asNonEmptyString(record.value) ??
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
		const type = asNonEmptyString(record.type);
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
				asNonEmptyString(record.mode) ??
				asNonEmptyString(record.to) ??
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
				asNonEmptyString(record.subagentId) ??
				asNonEmptyString(record.agentId) ??
				asNonEmptyString(record.id) ??
				'subagent';
			const status = normalizeWorkbenchStatus(
				asNonEmptyString(record.status) ?? asNonEmptyString(record.state)
			);
			const preview: OmpSubagentPreview = {
				id,
				sessionId,
				tabId,
				label:
					asNonEmptyString(record.label) ??
					asNonEmptyString(record.name) ??
					asNonEmptyString(record.role) ??
					id,
				model: asNonEmptyString(record.model),
				status,
				latestActivity:
					asNonEmptyString(record.message) ??
					asNonEmptyString(record.activity) ??
					asNonEmptyString(record.summary) ??
					asNonEmptyString(record.toolName),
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
			const toolName = asNonEmptyString(record.toolName);
			const toolCallId = asNonEmptyString(record.toolCallId);
			if (toolCallId && (toolName === 'bash' || toolName === 'eval' || toolName === 'job')) {
				const args = (
					record.args && typeof record.args === 'object'
						? (record.args as Record<string, unknown>)
						: {}
				) as Record<string, unknown>;
				const command =
					asNonEmptyString(args.command) ??
					asNonEmptyString(args.code) ??
					asNonEmptyString(args.script);
				const job: OmpBackgroundJob = {
					id: toolCallId,
					sessionId,
					tabId,
					type: toolName,
					label:
						asNonEmptyString(args.intent) ??
						asNonEmptyString(args.description) ??
						command?.split('\n')[0]?.slice(0, 120) ??
						toolName,
					command,
					cwd: asNonEmptyString(args.cwd) ?? lease.cwd,
					status: 'running',
					startedAt: now,
					outputTail: '',
				};
				ompWorkbenchRuntime.emit({ sessionId, tabId, kind: 'job', timestamp: now, job });
			}
			return;
		}

		if (type === 'tool_execution_update') {
			const toolName = asNonEmptyString(record.toolName);
			const toolCallId = asNonEmptyString(record.toolCallId);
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
			const toolName = asNonEmptyString(record.toolName);
			const toolCallId = asNonEmptyString(record.toolCallId);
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
			const id = asNonEmptyString(record.jobId) ?? asNonEmptyString(record.id) ?? `async-${now}`;
			const status = normalizeWorkbenchStatus(
				asNonEmptyString(record.status) ?? (type === 'async-result' ? 'completed' : 'running')
			);
			const job: OmpBackgroundJob = {
				id,
				sessionId,
				tabId,
				type: asNonEmptyString(record.jobType) ?? 'async',
				label:
					asNonEmptyString(record.label) ??
					asNonEmptyString(record.intent) ??
					asNonEmptyString(record.command) ??
					id,
				command: asNonEmptyString(record.command),
				cwd: asNonEmptyString(record.cwd) ?? lease.cwd,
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

	protected override async sendTurnAbort(lease: WarmOmpRpcLease): Promise<void> {
		await lease.connection.request('abort');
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
		const rpcArgs =
			options.args ??
			(provider === 'pi'
				? ['--mode', 'rpc', '--no-session']
				: ['--mode', 'rpc-ui', '--no-session']);
		return this.runPreloadProbe({
			provider,
			command: options.command,
			args: rpcArgs,
			cwd: options.cwd,
			force: options.force,
			timeoutMs: 8_000,
			probeLabel: `rpc-command-preload-${provider}`,
			probe: async (ctx) => {
				const connection = new NdJsonConnection(ctx.turn.child, {
					protocol: 'pi',
					negotiateV2: provider === 'omp',
					onNotification: (record) => {
						if (record.type === 'available_commands_update') {
							const commands = parseAvailableCommandsUpdate(record.commands);
							if (commands.length > 0) {
								ctx.finish(commands);
							}
						}
					},
					onServerRequest: () =>
						Promise.resolve({ kind: 'extension', value: { acknowledged: true } }),
				});
				ctx.registerCleanup(() => connection.close());
				return ctx.resolvedPromise;
			},
		});
	}

	protected override onLeaseClosing(lease: WarmOmpRpcLease): void {
		void lease.connection.request('abort').catch(() => undefined);
		lease.connection.close();
	}

	protected override onChildExited(lease: WarmOmpRpcLease): void {
		lease.connection.close();
	}

	override async closeAll(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		await super.closeAll(options);
		ompWorkbenchRuntime.clearAll();
	}
}

export const ompRpcSessionManager = new OmpRpcSessionManager();
