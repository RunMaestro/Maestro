import { PluginAuthorityError } from './plugin-authority';
import { PLUGIN_PRIMITIVE_ERRORS } from '../../shared/plugins/primitives';
import { PLUGIN_PRIMITIVE_METHODS } from './plugin-primitives';
import type { PluginPrimitiveLifetime } from './plugin-tls';
/**
 * Plugin sandbox host (main process).
 *
 * Forks one Electron utilityProcess per running tier-1 plugin (process + crash
 * isolation), ships the plugin's entry code into the confined child, and is the
 * ONLY path the child can affect the host: every HostRequest is authorized by
 * the permission broker (default deny) before an injected handler executes it.
 *
 * The host treats the child as hostile: it validates the method and request
 * shape, caps message size, and never evaluates anything the child sends. A
 * crashed or misbehaving child is isolated to itself; stop()/stopAll() tear
 * children down (graceful shutdown message, then hard kill after a grace).
 */

import { SERVICE_ERROR_CODES, SERVICE_LIMITS } from '../../shared/plugins/services';
import { MEDIA_ERROR_CODES, MEDIA_LIMITS } from '../../shared/plugins/media-tools';
import { utilityProcess, type UtilityProcess } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { logger } from '../utils/logger';
import { PermissionBroker } from './permission-broker';
import {
	isHostMethod,
	MAX_AGENT_SEND_TOOL_SUMMARY_CHARS,
	type HostMethod,
	type HostRequest,
	type HostResponse,
	type ToolResult,
	type AgentSendProgressEvent,
} from '../../shared/plugins/rpc-protocol';
import type { PluginEvent } from '../../shared/plugins/events';
import {
	PluginToolRunIdentity,
	type PluginToolInvocationContext,
	type PluginToolCallerContext,
} from './plugin-tool-run-identity';

export interface SandboxControlEvent {
	topic: string;
	at: string;
	payload: unknown;
}

/** An injected implementation of one host method. Receives the calling plugin
 * id (for per-plugin scoping) and the validated params. */
export type HostCallHandler = ((
	pluginId: string,
	params: unknown,
	context?: {
		onProgress: (event: AgentSendProgressEvent) => void;
		setResponseGuard?: (guard: () => void) => void;
	}
) => Promise<unknown>) & {
	/** Host-only ownership query for active release requests. */
	ownsReleaseResource?: (pluginId: string, params: unknown) => boolean;
};
export type HostCallHandlers = Partial<Record<HostMethod, HostCallHandler>>;

export interface PluginSandboxHostDeps {
	broker: PermissionBroker;
	handlers: HostCallHandlers;
	/** Host-private verified tool path. Both dependencies are mandatory for that path. */
	toolIdentity?: PluginToolRunIdentity;
	/** Recheck exact plugin identity/consent/feature generation; never supplied by a child. */
	assertToolPluginActive?: (pluginId: string) => void;
	prepareToolPluginActive?: (pluginId: string) => Promise<void>;
	/** Forward plugin console/log lines somewhere visible. */
	onLog?: (pluginId: string, level: string, message: string) => void;
	/** Notified on an unexpected exit (including code zero), or a non-zero crash. */
	onCrash?: (pluginId: string, code: number) => void | Promise<void>;
	/** Notified when a plugin is stopped ON PURPOSE (disable/uninstall/reload/
	 * quit), BEFORE the shutdown message is posted - so intentional stops can
	 * be distinguished from crashes by exit-time observers (e.g. the background
	 * supervisor clears registrations here and never restarts on the exit). */
	onStop?: (pluginId: string) => void | Promise<void>;
}

/** One bounded recent-log entry observed for a running plugin. */
export interface ActivityLogLine {
	level: string;
	message: string;
	/** Epoch ms when the line was observed. */
	at: number;
}

/**
 * Read-only observability snapshot for one plugin (running tier-1). Pure data,
 * safe to serialize across IPC; produced by {@link PluginSandboxHost.getActivity}.
 */
export interface ActivitySnapshot {
	/** Total host calls dispatched to a handler for this plugin (cumulative). */
	totalCalls: number;
	/** Host calls currently executing. */
	inFlight: number;
	/** Highest concurrent in-flight count observed. */
	peakInFlight: number;
	/** Epoch ms of the last observed activity (host call or log line). */
	lastActivity: number;
	/** Times this plugin's child exited non-zero since the host started. */
	crashCount: number;
	/** Bounded ring buffer (oldest first) of the most recent log lines. */
	recentLogs: ActivityLogLine[];
}

/** Hard cap on a single RPC message to bound memory from a hostile child. */
const MAX_MESSAGE_BYTES = 1_000_000;
/** Grace period between a graceful shutdown message and a hard kill. */
const SHUTDOWN_GRACE_MS = 2000;
/** Max concurrent in-flight host calls per plugin (backpressure). */
const MAX_IN_FLIGHT = 32;
/** Sliding-window rate limit: max requests per window per plugin. */
const RATE_WINDOW_MS = 1000;
const RATE_MAX_PER_WINDOW = 200;
/** Bounded ring-buffer size for per-plugin recent log lines (observability). */
const ACTIVITY_LOG_LIMIT = 50;
/** How long the host waits for a child's `toolResult` before rejecting. */
const TOOL_INVOKE_TIMEOUT_MS = 30_000;
/** Max concurrent in-flight tool invocations per plugin (bounds the pending map
 *  against a stuck/hostile child that never replies). */
const MAX_PENDING_TOOLS = 64;

/** One outstanding `invokeTool` round-trip awaiting the child's `toolResult`. */
interface PendingTool {
	service?: boolean;
	resolve: (value: unknown) => void;
	reject: (err: Error) => void;
	timer: NodeJS.Timeout;
}

interface RunningPlugin {
	readonly generation: string;
	exited: Promise<void>;
	markExited: () => void;
	stopping?: boolean;
	/** Separate bounded release slots so saturated ordinary calls cannot block cancellation. */
	mediaClosesInFlight: number;
	serviceCancelsInFlight: number;
	/** Do not spend both release slots awaiting duplicate cleanup of one job. */
	mediaClosingJobs: Set<string>;
	mediaCloseWindowCount: number;
	proc: UtilityProcess;
	/** Stops invocation authority synchronously, before shutdown/exit callbacks. */
	lifetime: AbortController;
	shutdownTimer?: NodeJS.Timeout;
	inFlight: number;
	windowStart: number;
	windowCount: number;
	/** Outstanding tool invocations keyed by correlation id. */
	pendingTools: Map<number, PendingTool>;
	/** Monotonic correlation id for the next tool invocation. */
	nextToolId: number;
	inFlightIds: Set<number>;
}

/** Mutable per-plugin observability accumulator. Kept separate from `running`
 *  so a crash count outlives the child that produced it. */
interface Activity {
	totalCalls: number;
	inFlight: number;
	peakInFlight: number;
	lastActivity: number;
	crashCount: number;
	recentLogs: ActivityLogLine[];
}

/** Project a mutable accumulator into a serializable read-only snapshot. */
function toActivitySnapshot(a: Activity): ActivitySnapshot {
	return {
		totalCalls: a.totalCalls,
		inFlight: a.inFlight,
		peakInFlight: a.peakInFlight,
		lastActivity: a.lastActivity,
		crashCount: a.crashCount,
		recentLogs: a.recentLogs.map((l) => ({ ...l })),
	};
}

export class PluginSandboxHost {
	private readonly toolIdentity?: PluginToolRunIdentity;
	private readonly assertToolPluginActive?: (pluginId: string) => void;
	prepareToolPluginActive?: (pluginId: string) => Promise<void>;
	/** Retain failed drains: a cleanup failure must never authorize a fresh process. */
	private readonly drains = new Map<string, Promise<void>>();
	private readonly failedDrains = new Map<string, () => void | Promise<void>>();
	private running = new Map<string, RunningPlugin>();
	/** Per-plugin observability, keyed by plugin id. Separate from `running` so
	 *  it survives a crashed child (crash counts must persist). */
	private activity = new Map<string, Activity>();

	constructor(private readonly deps: PluginSandboxHostDeps) {
		this.toolIdentity = deps.toolIdentity;
		this.assertToolPluginActive =
			typeof deps.assertToolPluginActive === 'function'
				? deps.assertToolPluginActive.bind(deps)
				: undefined;
	}

	isRunning(pluginId: string): boolean {
		return this.running.has(pluginId);
	}

	/** Host-private exact-child assertion; conveys no run/account authority. */
	captureToolLifetime(pluginId: string): () => void {
		const record = this.running.get(pluginId);
		return () => {
			if (!record || this.running.get(pluginId) !== record || record.lifetime.signal.aborted)
				throw new PluginAuthorityError('PLUGIN_DENIED');
		};
	}

	capturePrimitiveLifetime(pluginId: string): PluginPrimitiveLifetime {
		const record = this.running.get(pluginId);
		if (!record || record.stopping || !this.assertToolPluginActive)
			throw new PluginAuthorityError('PLUGIN_DENIED');
		const assertActive = () => {
			this.captureToolLifetime(pluginId)();
			if (record.stopping || this.running.get(pluginId) !== record)
				throw new PluginAuthorityError('PLUGIN_DENIED');
			this.assertToolPluginActive!(pluginId);
			this.captureToolLifetime(pluginId)();
		};
		assertActive();
		return {
			generation: record.generation,
			signal: record.lifetime.signal,
			assertActive,
			prepare: async () => {
				assertActive();
				if (!this.deps.prepareToolPluginActive) throw new PluginAuthorityError('PLUGIN_DENIED');
				await this.deps.prepareToolPluginActive(pluginId);
				assertActive();
			},
		};
	}

	/** False as soon as shutdown starts, before child exit, so stopping plugins cannot acquire new service work. */
	isAcceptingServiceCalls(pluginId: string): boolean {
		const record = this.running.get(pluginId);
		return !!record && !record.stopping;
	}
	getToolGeneration(pluginId: string): string {
		const record = this.running.get(pluginId);
		if (!record || record.stopping || record.lifetime.signal.aborted)
			throw new PluginAuthorityError('PLUGIN_DENIED');
		return record.generation;
	}

	runningIds(): string[] {
		return [...this.running.keys()];
	}

	/**
	 * Read-only observability for plugins (running tier-1). With no argument,
	 * returns a snapshot map keyed by plugin id; with an id, returns that
	 * plugin's snapshot (or undefined). Snapshots are copies, so mutating them
	 * never affects host state and the ring buffer is safe to serialize.
	 */
	getActivity(): Record<string, ActivitySnapshot>;
	getActivity(pluginId: string): ActivitySnapshot | undefined;
	getActivity(pluginId?: string): Record<string, ActivitySnapshot> | ActivitySnapshot | undefined {
		if (typeof pluginId === 'string') {
			const a = this.activity.get(pluginId);
			return a ? toActivitySnapshot(a) : undefined;
		}
		const out: Record<string, ActivitySnapshot> = {};
		for (const [id, a] of this.activity) out[id] = toActivitySnapshot(a);
		return out;
	}

	/** Get-or-create the observability accumulator for a plugin. */
	private activityFor(pluginId: string): Activity {
		let a = this.activity.get(pluginId);
		if (!a) {
			a = {
				totalCalls: 0,
				inFlight: 0,
				peakInFlight: 0,
				lastActivity: Date.now(),
				crashCount: 0,
				recentLogs: [],
			};
			this.activity.set(pluginId, a);
		}
		return a;
	}

	/** Append a log line to a plugin's bounded ring buffer and bump activity. */
	private recordLog(pluginId: string, level: string, message: string): void {
		const a = this.activityFor(pluginId);
		const now = Date.now();
		a.recentLogs.push({ level, message, at: now });
		if (a.recentLogs.length > ACTIVITY_LOG_LIMIT) a.recentLogs.shift();
		a.lastActivity = now;
	}

	/**
	 * Start a plugin: read its entry code from disk and fork the confined sandbox
	 * child with that code. No-op if already running. Throws if the entry file
	 * cannot be read (caller decides how to surface it).
	 */
	start(pluginId: string, pluginDir: string, entryRelPath: string): void {
		if (this.running.has(pluginId)) return;
		if (this.drains.has(pluginId)) throw new Error('PluginDrainPending');

		// Resolve and confine the entry path inside the plugin dir (defense in
		// depth; the manifest validator already rejects traversal).
		const resolvedDir = path.resolve(pluginDir);
		const entryAbs = path.resolve(resolvedDir, entryRelPath);
		if (entryAbs !== resolvedDir && !entryAbs.startsWith(resolvedDir + path.sep)) {
			throw new Error(`entry path escapes plugin directory: ${entryRelPath}`);
		}
		const entryCode = fs.readFileSync(entryAbs, 'utf-8');

		const sandboxModule = path.join(__dirname, 'plugin-sandbox-entry.js');
		const proc = utilityProcess.fork(sandboxModule, [], {
			serviceName: `maestro-plugin-${pluginId}`,
			// No extra env: the child should not inherit Maestro secrets.
			env: {},
		});

		let markExited!: () => void;
		const exited = new Promise<void>((resolve) => {
			markExited = resolve;
		});
		const record: RunningPlugin = {
			generation: randomBytes(16).toString('hex'),
			exited,
			markExited,
			proc,
			lifetime: new AbortController(),
			inFlight: 0,
			windowStart: Date.now(),
			windowCount: 0,
			mediaClosesInFlight: 0,
			serviceCancelsInFlight: 0,
			mediaClosingJobs: new Set(),
			mediaCloseWindowCount: 0,
			pendingTools: new Map(),
			nextToolId: 1,
			inFlightIds: new Set(),
		};
		this.running.set(pluginId, record);
		// Ensure an observability record exists so a freshly started plugin shows
		// up in getActivity() even before it makes its first host call.
		this.activityFor(pluginId).lastActivity = Date.now();

		proc.on('message', (data: unknown) => {
			void this.handleChildMessage(pluginId, proc, data);
		});
		proc.on('exit', (code: number) => {
			if (record.shutdownTimer) clearTimeout(record.shutdownTimer);
			record.lifetime.abort();
			this.rejectPendingTools(record, 'plugin exited before returning a tool result');
			// An old child's delayed exit must never remove a replacement sandbox.
			if (this.running.get(pluginId) !== record) return;
			this.running.delete(pluginId);
			record.markExited();
			const act = this.activity.get(pluginId);
			if (act) act.inFlight = 0;
			if (code !== 0 || !record.stopping) {
				if (act && code !== 0) act.crashCount += 1;
				logger.warn(`[Plugins] sandbox "${pluginId}" exited with code ${code}`, '[Plugins]');
				let cleanup: void | Promise<void>;
				try {
					cleanup = this.deps.onCrash?.(pluginId, code);
				} catch {
					cleanup = Promise.reject(new Error('ServiceFailed'));
				}
				if (record.stopping) {
					void Promise.resolve(cleanup).catch(() => {});
				} else if (cleanup) {
					const drain = Promise.resolve(cleanup).then(() => {
						this.drains.delete(pluginId);
					});
					this.drains.set(pluginId, drain);
					void drain.catch(() => {
						if (this.drains.get(pluginId) === drain) {
							this.failedDrains.set(pluginId, () =>
								this.deps.onStop ? this.deps.onStop(pluginId) : this.deps.onCrash?.(pluginId, code)
							);
						}
					});
				}
			}
		});

		proc.postMessage({ kind: 'init', pluginId, entryCode });
	}

	/**
	 * Dispatch a command into a running plugin's sandbox. The local command id
	 * (the part after `<pluginId>/`) is sent; the plugin's registered handler
	 * runs. No-op (returns false) if the plugin is not running.
	 */
	invokeCommand(pluginId: string, commandId: string, args?: unknown): boolean {
		const record = this.running.get(pluginId);
		if (!record || record.stopping) return false;
		// Cap the host->child payload the same way HostRequest params are bounded:
		// a non-serializable or oversized args object is dropped, never posted.
		let serialized: string;
		try {
			serialized = JSON.stringify(args ?? null);
		} catch {
			return false;
		}
		if (serialized.length > MAX_MESSAGE_BYTES) return false;
		try {
			record.proc.postMessage({ kind: 'invokeCommand', commandId, args });
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Invoke a tool in a running plugin's sandbox and await its result. Unlike
	 * {@link invokeCommand} (fire-and-forget), this is a brokered request/response
	 * round-trip: a correlation id is assigned, an `invokeTool` control message is
	 * posted to the child, and the returned promise settles when the matching
	 * `toolResult` arrives (resolve `result` / reject `error`). Rejects if the
	 * plugin is not running, the args cannot be serialized or exceed the size cap,
	 * too many tool calls are already in flight, the round-trip exceeds
	 * {@link TOOL_INVOKE_TIMEOUT_MS}, or the child exits before replying.
	 * A fourth, host-private registry-issued run context enables a nested handle.
	 * The verified manager supplies it; production issuance remains unwired.
	 * Args never confer caller authority, and an explicit invalid context denies.
	 */
	invokeTool(
		pluginId: string,
		commandId: string,
		args?: unknown,
		options?: {
			callerAgentId?: string | null;
			runContext?: PluginToolCallerContext;
			signal?: AbortSignal;
			timeoutMs?: number;
			service?: true;
		}
	): Promise<unknown> {
		const record = this.running.get(pluginId);
		if (!record) return Promise.reject(new Error(`plugin "${pluginId}" is not running`));
		if (commandId.startsWith('service:')) {
			if (options?.service !== true || !options.signal)
				return Promise.reject(new Error('ServiceDenied'));
			if (record.stopping) return Promise.reject(new Error('ServiceUnavailable'));
		}
		if (record.stopping) return Promise.reject(new Error(`plugin "${pluginId}" is not running`));
		// Bound the host->child payload exactly like invokeCommand / HostRequest.
		let serialized: string;
		try {
			serialized = JSON.stringify(args ?? null);
		} catch {
			return Promise.reject(new Error('tool args are not serializable'));
		}
		if (serialized.length > MAX_MESSAGE_BYTES) {
			return Promise.reject(new Error('tool args exceed size limit'));
		}
		if (record.pendingTools.size >= MAX_PENDING_TOOLS) {
			return Promise.reject(new Error('too many concurrent tool invocations'));
		}
		if (options?.signal?.aborted) return Promise.reject(new Error('ServiceCancelled'));
		let handle: string | undefined;
		let invocation: PluginToolInvocationContext | undefined;
		if (options?.runContext) {
			try {
				if (!this.toolIdentity || !this.assertToolPluginActive)
					throw new PluginAuthorityError('PLUGIN_DENIED');
				handle = this.toolIdentity.issueInvocation(options.runContext, pluginId, {
					signal: record.lifetime.signal,
					assertActive: () => {
						this.captureToolLifetime(pluginId)();
						this.assertToolPluginActive!(pluginId);
					},
				});
				invocation = this.toolIdentity.resolveInvocation(pluginId, handle);
			} catch {
				return Promise.reject(new PluginAuthorityError('PLUGIN_DENIED'));
			}
		}
		const context = {
			callerAgentId: invocation?.callerAgentId ?? options?.callerAgentId ?? null,
			...(handle ? { invocationId: handle } : {}),
		};
		const timeoutMs = Math.min(
			options?.timeoutMs ?? TOOL_INVOKE_TIMEOUT_MS,
			MEDIA_LIMITS.jobTimeoutMs
		);
		const id = record.nextToolId++;
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				const error = new Error(
					options?.signal ? 'ServiceTimeout' : `tool "${commandId}" timed out after ${timeoutMs}ms`
				);
				record.pendingTools.get(id)?.reject(error);
				record.pendingTools.delete(id);
			}, timeoutMs);
			// Never let a pending tool timer keep the process alive on shutdown.
			if (typeof timer.unref === 'function') timer.unref();
			const signal = invocation?.signal ?? options?.signal;
			const detach = () => {
				signal?.removeEventListener('abort', abort);
				if (handle) this.toolIdentity?.releaseInvocation(handle);
			};
			/** Reject and detach the pending provider RPC on abort; native/media draining remains host-owned. */
			const abort = () => {
				record.pendingTools.delete(id);
				clearTimeout(timer);
				detach();
				reject(signal?.reason instanceof Error ? signal.reason : new Error('ServiceCancelled'));
			};
			signal?.addEventListener('abort', abort, { once: true });
			record.pendingTools.set(id, {
				service: commandId.startsWith('service:'),
				resolve: (value) => {
					try {
						invocation?.assertActive();
					} catch {
						detach();
						reject(new PluginAuthorityError('PLUGIN_DENIED'));
						return;
					}
					detach();
					resolve(value);
				},
				reject: (error) => {
					detach();
					reject(error);
				},
				timer,
			});
			try {
				record.proc.postMessage({
					kind: 'invokeTool',
					id,
					commandId,
					args: JSON.parse(serialized),
					context,
					...(handle ? { invocationId: handle } : {}),
				});
			} catch (err) {
				record.pendingTools.delete(id);
				clearTimeout(timer);
				detach();
				reject(
					new Error(
						`failed to post tool invocation: ${err instanceof Error ? err.message : String(err)}`
					)
				);
			}
		});
	}

	/** Reject and clear every outstanding tool round-trip for a plugin (called
	 *  when the child exits so awaiting callers never hang). */
	private rejectPendingTools(record: RunningPlugin, reason: string): void {
		for (const pending of [...record.pendingTools.values()]) {
			clearTimeout(pending.timer);
			pending.reject(new Error(reason));
		}
		record.pendingTools.clear();
	}

	/**
	 * Push a host event into a running plugin's sandbox (the event-bus sink).
	 * Sends the metadata-only `{ kind:'event', topic, at, payload }` control
	 * message and applies the SAME hostile-child posture as every other path:
	 * it never hands the child a handle, only a structured-clone message, and
	 * swallows post failures (a dead/gone child just yields false so the bus can
	 * prune the subscription). No-op (returns false) when the plugin is not
	 * running. Re-authorization happens in the bus BEFORE this is ever called.
	 */
	pushEvent(pluginId: string, event: PluginEvent | SandboxControlEvent): boolean {
		const record = this.running.get(pluginId);
		if (!record || record.stopping) return false;
		try {
			record.proc.postMessage({
				kind: 'event',
				topic: event.topic,
				at: event.at,
				payload: event.payload,
			});
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Bar new media/service work, request shutdown and hard-kill after the grace period.
	 * Resolve only after child exit and host cleanup; a failed drain blocks restart until an explicit stop retry succeeds.
	 */
	stop(pluginId: string): Promise<void> {
		const existingDrain = this.drains.get(pluginId);
		if (existingDrain) {
			const retryCleanup = this.failedDrains.get(pluginId);
			if (this.running.has(pluginId) || !retryCleanup) return existingDrain;
			this.failedDrains.delete(pluginId);
			const retry = Promise.resolve()
				.then(retryCleanup)
				.then(() => {
					if (this.drains.get(pluginId) === retry) this.drains.delete(pluginId);
				});
			this.drains.set(pluginId, retry);
			void retry.catch(() => {
				if (this.drains.get(pluginId) === retry) this.failedDrains.set(pluginId, retryCleanup);
			});
			return retry;
		}
		const record = this.running.get(pluginId);
		if (!record) return Promise.resolve();
		record.stopping = true;
		record.lifetime.abort();
		this.rejectPendingTools(record, 'plugin stopped before returning a tool result');
		let cleanup: void | Promise<void>;
		try {
			cleanup = this.deps.onStop?.(pluginId);
		} catch {
			cleanup = Promise.reject(new Error('ServiceFailed'));
		}
		const drain = Promise.all([record.exited, cleanup]).then(() => {
			this.drains.delete(pluginId);
		});
		this.drains.set(pluginId, drain);
		void drain.catch(() => {
			if (this.drains.get(pluginId) === drain)
				this.failedDrains.set(pluginId, () => this.deps.onStop?.(pluginId));
		});
		try {
			record.proc.postMessage({ kind: 'shutdown' });
		} catch {
			// Child may already be gone; fall through to kill.
		}
		record.shutdownTimer = setTimeout(() => {
			try {
				record.proc.kill();
			} catch {
				// Already dead.
			}
		}, SHUTDOWN_GRACE_MS);
		return drain;
	}

	/** Stop every running plugin (app shutdown / feature disable). */
	stopAll(): Promise<void> {
		const drain = Promise.all(
			[...new Set([...this.runningIds(), ...this.drains.keys()])].map((id) => this.stop(id))
		).then(() => {});
		void drain.catch(() => {});
		return drain;
	}

	/** Authorize and execute one host request from a child. */
	private async handleChildMessage(
		pluginId: string,
		proc: UtilityProcess,
		data: unknown
	): Promise<void> {
		const current = this.running.get(pluginId);
		if (!current || current.proc !== proc) return;
		if (typeof data !== 'object' || data === null) return;
		const msg = data as Record<string, unknown>;

		// Child log line (not a host call).
		if (msg.kind === 'log') {
			const level = String(msg.level ?? 'info');
			const message = String(msg.message ?? '');
			this.recordLog(pluginId, level, message);
			this.deps.onLog?.(pluginId, level, message);
			return;
		}

		// Child reply to one of our outstanding invokeTool round-trips.
		if (msg.kind === 'toolResult') {
			this.handleToolResult(pluginId, msg as unknown as ToolResult);
			return;
		}

		// Must be a HostRequest.
		if (typeof msg.id !== 'number' || !isHostMethod(msg.method)) return;
		const request = msg as unknown as HostRequest;

		const originalSend =
			request.method === 'agents.send' &&
			(request.params as { opts?: { originalAttachments?: unknown } } | undefined)?.opts
				?.originalAttachments !== undefined;
		/** Sanitize media/service failures to public codes and send the matching request id; tolerate child exit. */
		const respond = (res: Omit<HostResponse, 'id'>): void => {
			if (PLUGIN_PRIMITIVE_METHODS.includes(request.method) && !res.ok) {
				const code = Object.prototype.hasOwnProperty.call(
					PLUGIN_PRIMITIVE_ERRORS,
					res.errorCode ?? ''
				)
					? res.errorCode!
					: /rate limit|concurrent|concurrency|size limit/.test(res.error ?? '')
						? 'PLUGIN_LIMIT'
						: /not implemented/.test(res.error ?? '')
							? 'PLUGIN_UNAVAILABLE'
							: 'PLUGIN_DENIED';
				res = {
					ok: false,
					error: PLUGIN_PRIMITIVE_ERRORS[code as keyof typeof PLUGIN_PRIMITIVE_ERRORS],
					errorCode: code,
				};
			}
			if ((request.method.startsWith('media.') || originalSend) && !res.ok) {
				const code = (MEDIA_ERROR_CODES as readonly string[]).includes(res.error ?? '')
					? res.error!
					: /permission denied/.test(res.error ?? '')
						? 'MediaDenied'
						: /rate limit|concurrent|concurrency limit/.test(res.error ?? '')
							? 'MediaBusy'
							: /not implemented/.test(res.error ?? '')
								? 'MediaUnavailable'
								: /serializable|size limit/.test(res.error ?? '')
									? 'MediaInvalid'
									: 'MediaProcessFailed';
				res = { ok: false, error: code, errorCode: code };
			}
			if (request.method.startsWith('services.') && !res.ok) {
				const code = (SERVICE_ERROR_CODES as readonly string[]).includes(res.error ?? '')
					? res.error!
					: /permission denied/.test(res.error ?? '')
						? 'ServiceDenied'
						: /rate limit|concurrent|concurrency limit/.test(res.error ?? '')
							? 'ServiceBusy'
							: /not implemented/.test(res.error ?? '')
								? 'ServiceUnavailable'
								: 'ServiceFailed';
				res = { ok: false, error: code, errorCode: code };
			}
			try {
				proc.postMessage({ id: request.id, ...res });
			} catch {
				// Child gone; nothing to do.
			}
		};

		// Backpressure + rate limiting against a flooding child.
		const record = this.running.get(pluginId);
		if (
			record?.stopping &&
			!request.method.startsWith('media.') &&
			!request.method.startsWith('services.') &&
			request.method !== 'fs.write' &&
			request.method !== 'settings.set' &&
			request.method !== 'storage.set' &&
			request.method !== 'storage.delete'
		) {
			respond({ ok: false, error: 'plugin is stopping' });
			return;
		}
		if (!record || record.proc !== proc || record.inFlightIds.has(request.id)) {
			respond({ ok: false, error: 'duplicate or stale host request' });
			return;
		}
		if (record) {
			// Closing snapshots cannot admit new media resources during shutdown.
			if (
				record.stopping &&
				((request.method.startsWith('media.') && request.method !== 'media.close') ||
					(request.method.startsWith('services.') &&
						!['services.cancel', 'services.result', 'services.unregister'].includes(
							request.method
						)))
			) {
				respond({
					ok: false,
					error: request.method.startsWith('services.') ? 'ServiceUnavailable' : 'MediaCancelled',
				});
				return;
			}
			if (
				(request.method === 'media.close' &&
					record.mediaClosesInFlight >= MEDIA_LIMITS.maxJobsPerPlugin) ||
				(request.method === 'services.cancel' &&
					record.serviceCancelsInFlight >= SERVICE_LIMITS.callsPerPlugin)
			) {
				respond({ ok: false, error: 'release concurrency limit exceeded' });
				return;
			}
			const now = Date.now();
			if (now - record.windowStart > RATE_WINDOW_MS) {
				record.windowStart = now;
				record.windowCount = 0;
				record.mediaCloseWindowCount = 0;
			}
			record.windowCount += 1;
			if (
				record.inFlight >= MAX_IN_FLIGHT &&
				request.method !== 'media.close' &&
				request.method !== 'services.cancel'
			) {
				respond({ ok: false, error: 'too many concurrent host calls' });
				return;
			}
			if (
				record.windowCount > RATE_MAX_PER_WINDOW &&
				request.method !== 'media.close' &&
				request.method !== 'services.cancel'
			) {
				respond({ ok: false, error: 'host call rate limit exceeded' });
				return;
			}
		}

		// Bound message size from a hostile child.
		let serializedSize = 0;
		try {
			serializedSize = JSON.stringify(request.params ?? null).length;
		} catch {
			respond({ ok: false, error: 'params are not serializable' });
			return;
		}
		if (serializedSize > MAX_MESSAGE_BYTES) {
			respond({ ok: false, error: 'request params exceed size limit' });
			return;
		}

		const method = request.method;
		const decision = this.deps.broker.authorize(pluginId, method, request.params);
		if (!decision.allowed) {
			respond({ ok: false, error: decision.reason ?? 'permission denied' });
			return;
		}

		const handler = this.deps.handlers[method];
		if (!handler) {
			respond({ ok: false, error: `host method ${method} is not implemented` });
			return;
		}

		const closeParams = request.params as { jobId?: unknown; callId?: unknown } | null | undefined;
		const releaseId = method === 'media.close' ? closeParams?.jobId : closeParams?.callId;
		const closeJobId =
			(method === 'media.close' || method === 'services.cancel') &&
			closeParams &&
			typeof closeParams === 'object' &&
			!Array.isArray(closeParams) &&
			Object.keys(closeParams).length === 1 &&
			typeof releaseId === 'string' &&
			releaseId.length <= 64
				? `${method}:${releaseId}`
				: undefined;
		if (record && (method === 'media.close' || method === 'services.cancel')) {
			const duplicate = closeJobId !== undefined && record.mediaClosingJobs.has(closeJobId);
			if (
				record.mediaCloseWindowCount >= RATE_MAX_PER_WINDOW &&
				(duplicate || !handler.ownsReleaseResource?.(pluginId, request.params))
			) {
				respond({ ok: false, error: 'release concurrency limit exceeded' });
				return;
			}
			record.mediaCloseWindowCount += 1;
			// Reject duplicates instead of accumulating waiters on the same promise.
			// Their request IDs still get a bounded, code-only backpressure response.
			if (duplicate) {
				respond({ ok: false, error: method === 'services.cancel' ? 'ServiceBusy' : 'MediaBusy' });
				return;
			}
			if (closeJobId !== undefined) record.mediaClosingJobs.add(closeJobId);
		}

		if (record) {
			record.inFlight += 1;
			if (method === 'media.close') record.mediaClosesInFlight += 1;
			if (method === 'services.cancel') record.serviceCancelsInFlight += 1;
		}
		record.inFlightIds.add(request.id);
		let active = true;
		const onProgress = (event: AgentSendProgressEvent): void => {
			if (!active || record.stopping || this.running.get(pluginId) !== record) return;
			if (!this.deps.broker.authorize(pluginId, method, request.params, { audit: false }).allowed)
				return;
			// Keep the optional public action bounded at the final host -> sandbox
			// boundary as well. Older callers and events without a summary pass through.
			const publicEvent =
				event.type === 'tool' && event.summary !== undefined
					? {
							...event,
							...(typeof event.summary === 'string' &&
							event.summary.length <= MAX_AGENT_SEND_TOOL_SUMMARY_CHARS &&
							!/[\x00-\x1f\x7f]/.test(event.summary)
								? { summary: event.summary }
								: { summary: undefined }),
						}
					: event;
			try {
				proc.postMessage({ kind: 'progress', id: request.id, event: publicEvent });
			} catch {
				// The owning sandbox exited; the provider run is aborted by onCrash.
			}
		};
		const act = this.activityFor(pluginId);
		act.totalCalls += 1;
		act.inFlight += 1;
		act.lastActivity = Date.now();
		if (act.inFlight > act.peakInFlight) act.peakInFlight = act.inFlight;
		try {
			let responseGuard: (() => void) | undefined;
			const result = await handler(pluginId, request.params, {
				onProgress,
				setResponseGuard: (guard) => {
					responseGuard = guard;
				},
			});
			if (originalSend) {
				if (
					record.stopping ||
					this.running.get(pluginId) !== record ||
					!this.deps.broker.authorize(pluginId, method, request.params, { audit: false }).allowed
				) {
					throw new Error('MediaDenied');
				}
				responseGuard?.();
			}
			if (PLUGIN_PRIMITIVE_METHODS.includes(method) && method !== 'net.tlsClose') {
				if (
					record.stopping ||
					this.running.get(pluginId) !== record ||
					!this.deps.broker.authorize(pluginId, method, request.params, { audit: false }).allowed
				) {
					throw new PluginAuthorityError('PLUGIN_DENIED');
				}
				responseGuard?.();
			}
			if (PLUGIN_PRIMITIVE_METHODS.includes(method) && method !== 'net.tlsClose') {
				if (!this.deps.prepareToolPluginActive) throw new PluginAuthorityError('PLUGIN_DENIED');
				await this.deps.prepareToolPluginActive(pluginId);
				if (
					record.stopping ||
					this.running.get(pluginId) !== record ||
					!this.deps.broker.authorize(pluginId, method, request.params, { audit: false }).allowed
				)
					throw new PluginAuthorityError('PLUGIN_DENIED');
				responseGuard?.();
			}
			if (
				responseGuard &&
				method === 'agents.send' &&
				(request.params as { opts?: { mode?: unknown } } | undefined)?.opts?.mode === 'draft'
			) {
				if (
					record.stopping ||
					this.running.get(pluginId) !== record ||
					!this.deps.broker.authorize(pluginId, method, request.params, { audit: false }).allowed
				)
					throw new Error('MemoryCommandDenied');
				responseGuard();
			}
			respond({ ok: true, result });
		} catch (err) {
			respond({
				ok: false,
				...(err instanceof PluginAuthorityError ? { errorCode: err.code } : {}),
				error: err instanceof Error ? err.message : String(err),
			});
		} finally {
			active = false;
			record.inFlightIds.delete(request.id);
			if (record) {
				record.inFlight = Math.max(0, record.inFlight - 1);
				if (method === 'media.close')
					record.mediaClosesInFlight = Math.max(0, record.mediaClosesInFlight - 1);
				if (method === 'services.cancel')
					record.serviceCancelsInFlight = Math.max(0, record.serviceCancelsInFlight - 1);
				if (closeJobId !== undefined) record.mediaClosingJobs.delete(closeJobId);
			}
			act.inFlight = Math.max(0, act.inFlight - 1);
		}
	}

	/** Correlate a child's `toolResult` to its pending round-trip and settle it.
	 *  Ignored when the plugin/id is unknown (late reply after timeout/exit). */
	private handleToolResult(pluginId: string, res: ToolResult): void {
		const record = this.running.get(pluginId);
		if (!record) return;
		if (typeof res.id !== 'number') return;
		const pending = record.pendingTools.get(res.id);
		if (!pending) return;
		record.pendingTools.delete(res.id);
		clearTimeout(pending.timer);
		if (res.ok === true) {
			pending.resolve(res.result);
		} else {
			if (pending.service) {
				const candidate = res.errorCode ?? res.error;
				const code = (SERVICE_ERROR_CODES as readonly unknown[]).includes(candidate)
					? (candidate as string)
					: 'ServiceFailed';
				pending.reject(Object.assign(new Error(code), { code }));
				return;
			}
			pending.reject(
				new Error(typeof res.error === 'string' ? res.error : 'tool invocation failed')
			);
		}
	}
}
