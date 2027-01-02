import { logger } from '../../utils/logger';
import type { ProcessConfig } from '../types';
import { buildChildProcessEnv } from '../utils/envBuilder';
import { planSpawnShell } from '../utils/windowsSpawnShell';
import {
	startTurn,
	type TurnExit,
	type TurnHandle,
} from '../../../shared/maestro-lib/run/start-turn';
import {
	INTERACTIVE_STOP_GRACE_MS,
	stopProcess,
} from '../../../shared/maestro-lib/control/termination';
import { ompWorkbenchRuntime } from '../../omp-workbench/OmpWorkbenchRuntime';
import type { OmpSlashCommand, OmpWorkbenchRuntimeEvent } from '../../../shared/ompWorkbench';

const ABORT_SETTLE_GRACE_MS = 4_000;

export type WorkbenchItemStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export function asNonEmptyString(value: unknown): string | undefined {
	return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function normalizeWorkbenchStatus(rawStatus: string | undefined): WorkbenchItemStatus {
	if (rawStatus === 'completed' || rawStatus === 'done') return 'completed';
	if (rawStatus === 'failed' || rawStatus === 'error') return 'failed';
	if (rawStatus === 'cancelled' || rawStatus === 'aborted') return 'cancelled';
	return 'running';
}

export interface ParseSlashCommandsOptions {
	/** Fixed source tag (e.g. `'acp'`); when omitted, reads `item.source` and includes `aliases`. */
	fixedSource?: string;
}

export function parseSlashCommands(
	raw: unknown,
	options: ParseSlashCommandsOptions = {}
): OmpSlashCommand[] {
	if (!Array.isArray(raw)) return [];
	const results: OmpSlashCommand[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (!item || typeof item !== 'object') continue;
		const obj = item as Record<string, unknown>;
		const rawName = asNonEmptyString(obj.name)?.trim();
		if (!rawName) continue;
		const normalized = rawName.startsWith('/') ? rawName : `/${rawName}`;
		const key = normalized.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		const inputObj =
			obj.input && typeof obj.input === 'object'
				? (obj.input as Record<string, unknown>)
				: undefined;
		if (options.fixedSource !== undefined) {
			results.push({
				name: normalized,
				description: asNonEmptyString(obj.description),
				hint: asNonEmptyString(inputObj?.hint),
				source: options.fixedSource,
			});
		} else {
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
	}
	return results;
}

export interface WarmLeaseHandlersBase {
	onStderr: (text: string) => void;
	onChildExit: (exit: TurnExit) => void;
	sessionId: string;
	tabId?: string;
	spawnGeneration: number;
	toolType: string;
}

export interface WarmLeaseBase<THandlers extends WarmLeaseHandlersBase = WarmLeaseHandlersBase> {
	ownerKey: string;
	agentId: string;
	provider: string;
	identity: string;
	turn: TurnHandle;
	providerSessionId?: string;
	lastModelId?: string;
	lastEffort?: string;
	busy: boolean;
	closed: boolean;
	activeHandlers?: THandlers;
	lastSessionId: string;
	lastTabId?: string;
	cwd: string;
	readonly closedPromise: Promise<void>;
	readonly resolveClosed: () => void;
}

export interface PreloadProbeContext {
	turn: TurnHandle;
	cwd: string;
	finish: (commands: OmpSlashCommand[]) => void;
	resolvedPromise: Promise<OmpSlashCommand[]>;
	deadlinePromise: Promise<OmpSlashCommand[]>;
	isTimedOut: () => boolean;
	isSettled: () => boolean;
	registerCleanup: (cleanup: () => Promise<void> | void) => void;
}

export interface RunPreloadProbeOptions {
	provider: string;
	command: string;
	args: string[];
	cwd?: string;
	force?: boolean;
	timeoutMs: number;
	probeLabel: string;
	probe: (ctx: PreloadProbeContext) => Promise<OmpSlashCommand[]>;
}

export abstract class WarmSessionManagerBase<
	TLease extends WarmLeaseBase<THandlers>,
	THandlers extends WarmLeaseHandlersBase,
> {
	protected readonly leases = new Map<string, TLease>();
	private readonly commandPreloadInflight = new Map<string, Promise<OmpSlashCommand[]>>();

	protected abstract readonly logContext: string;
	protected abstract readonly logTag: string;
	protected abstract readonly defaultCloseLabel: string;
	protected readonly abortFailReason: string = 'abort-failed';
	protected readonly abortTimeoutReason: string = 'abort-timeout';

	protected ownerKeyFor(config: Pick<ProcessConfig, 'sessionId' | 'tabId'>): string {
		return config.tabId ?? config.sessionId;
	}

	protected agentIdFor(sessionId: string): string {
		return sessionId.replace(/-ai(?:-.+)?$/, '');
	}

	getLeaseBySessionOrTab(sessionId: string, tabId?: string): TLease | undefined {
		if (tabId && this.leases.has(tabId)) return this.leases.get(tabId);
		if (this.leases.has(sessionId)) return this.leases.get(sessionId);
		for (const lease of this.leases.values()) {
			if (lease.lastSessionId === sessionId || (tabId && lease.lastTabId === tabId)) {
				return lease;
			}
		}
		return undefined;
	}

	protected async tryReuseLease(
		ownerKey: string,
		identity: string,
		config: ProcessConfig,
		handlers: THandlers,
		shouldRecycle?: (existing: TLease) => string | undefined
	): Promise<TLease | undefined> {
		const existing = this.leases.get(ownerKey);
		if (!existing || existing.closed) return undefined;
		const sameSession =
			!config.agentSessionId ||
			!existing.providerSessionId ||
			existing.providerSessionId === config.agentSessionId;
		const recycleReason = shouldRecycle?.(existing);
		if (!existing.busy && existing.identity === identity && sameSession && !recycleReason) {
			existing.busy = true;
			existing.activeHandlers = handlers;
			existing.lastSessionId = config.sessionId;
			existing.lastTabId = config.tabId;
			return existing;
		}
		await this.closeLease(existing, { reason: recycleReason ?? 'replaced' });
		return undefined;
	}

	protected spawnWarmProcess(
		config: ProcessConfig,
		args: string[],
		ownerKey: string,
		label: string,
		leaseHolder: { current?: TLease }
	): TurnHandle {
		const spawnPlan = planSpawnShell(config.command, args, {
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
		return startTurn(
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
					logger.debug(`${this.logTag} stdin error`, this.logContext, {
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
				label,
			}
		);
	}

	release(lease: TLease): void {
		lease.busy = false;
		lease.activeHandlers = undefined;
	}

	protected canAbortTurn(_lease: TLease): boolean {
		return true;
	}

	protected abstract sendTurnAbort(lease: TLease): Promise<void>;

	async abortActiveTurn(lease: TLease, settledPromise: Promise<void>): Promise<void> {
		if (lease.closed || !this.canAbortTurn(lease)) return;
		try {
			await this.sendTurnAbort(lease);
		} catch (error) {
			logger.debug(`${this.logTag} abort request failed; closing warm lease`, this.logContext, {
				ownerKey: lease.ownerKey,
				error: String(error),
			});
			await this.closeLease(lease, { reason: this.abortFailReason });
			return;
		}
		const settled = await Promise.race([
			settledPromise.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ABORT_SETTLE_GRACE_MS)),
		]);
		if (!settled && !lease.closed) {
			logger.warn(
				`${this.logTag} warm turn did not settle after abort; terminating child`,
				this.logContext,
				{
					ownerKey: lease.ownerKey,
				}
			);
			await this.closeLease(lease, { reason: this.abortTimeoutReason });
		}
	}

	/** Show an event of this process in the OMP Workbench. */
	protected emitWorkbench(_lease: TLease, event: OmpWorkbenchRuntimeEvent): void {
		ompWorkbenchRuntime.emit(event);
	}

	protected onLeaseClosing(_lease: TLease): void {
		// Subclasses send protocol shutdown/abort notifications and close connections.
	}

	protected onChildExited(_lease: TLease): void {
		// Subclasses close transport connections on unexpected child exit.
	}

	/** Close the process's stdin, which tells it that no more work comes. */
	protected endInput(lease: TLease, _options?: { sync?: boolean; shutdown?: boolean }): void {
		try {
			lease.turn.child.stdin?.end();
		} catch {
			// Ignore already closed stdin
		}
	}

	async closeLease(
		lease: TLease,
		options?: { sync?: boolean; shutdown?: boolean; reason?: string }
	): Promise<void> {
		if (lease.closed) return;
		lease.closed = true;
		lease.busy = false;
		if (this.leases.get(lease.ownerKey) === lease) {
			this.leases.delete(lease.ownerKey);
		}
		this.emitWorkbench(lease, {
			sessionId: lease.lastSessionId,
			tabId: lease.lastTabId,
			provider: lease.provider,
			kind: 'warm_state',
			timestamp: Date.now(),
			warm: false,
		});
		this.onLeaseClosing(lease);
		this.endInput(lease, options);
		if (lease.turn.child.pid) {
			stopProcess(
				{ child: lease.turn.child },
				{
					from: 'terminate',
					upTo: options?.shutdown ? 'terminate' : 'kill',
					graceMs: INTERACTIVE_STOP_GRACE_MS,
					immediate: options?.shutdown,
					blocking: options?.sync,
					sessionId: lease.lastSessionId,
					label: options?.reason ?? this.defaultCloseLabel,
				}
			);
		}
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

	protected handleChildExit(lease: TLease, exit: TurnExit): void {
		const handlers = lease.activeHandlers;
		if (!lease.closed) {
			lease.closed = true;
			lease.busy = false;
			if (this.leases.get(lease.ownerKey) === lease) {
				this.leases.delete(lease.ownerKey);
			}
			this.onChildExited(lease);
			this.emitWorkbench(lease, {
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

	protected async runPreloadProbe(options: RunPreloadProbeOptions): Promise<OmpSlashCommand[]> {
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
			const deadline = Promise.withResolvers<OmpSlashCommand[]>();
			let settled = false;
			let timedOut = false;
			const cleanups: Array<() => Promise<void> | void> = [];

			const finish = (commands: OmpSlashCommand[]) => {
				if (settled) return;
				settled = true;
				clearTimeout(timeout);
				resolved.resolve(commands);
			};

			const timeout = setTimeout(() => {
				timedOut = true;
				finish([]);
				deadline.resolve([]);
			}, options.timeoutMs);

			let turn: TurnHandle | undefined;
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
						sessionId: options.probeLabel,
						label: options.probeLabel,
					}
				);

				void turn.done.then(() => {
					finish([]);
					deadline.resolve([]);
				});

				const commands = await options.probe({
					turn,
					cwd,
					finish,
					resolvedPromise: resolved.promise,
					deadlinePromise: deadline.promise,
					isTimedOut: () => timedOut,
					isSettled: () => settled,
					registerCleanup: (cleanup) => {
						cleanups.push(cleanup);
					},
				});
				if (commands.length > 0) {
					ompWorkbenchRuntime.setGlobalCommands(commands, options.provider);
				}
				return commands;
			} catch (error) {
				logger.debug(`${this.logTag} command preload failed`, this.logContext, {
					provider: options.provider,
					error: String(error),
				});
				return [];
			} finally {
				clearTimeout(timeout);
				for (const cleanup of cleanups) {
					try {
						await cleanup();
					} catch {
						// Best-effort probe cleanup
					}
				}
				if (turn) {
					try {
						turn.child.stdin?.end();
					} catch {
						// Ignore already closed stdin
					}
					if (turn.child.pid) {
						turn.terminateNow();
					}
				}
			}
		})().finally(() => {
			this.commandPreloadInflight.delete(options.provider);
		});

		this.commandPreloadInflight.set(options.provider, run);
		return run;
	}
}
