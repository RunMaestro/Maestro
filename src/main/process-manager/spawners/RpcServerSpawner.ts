import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import type { TurnExit } from '../../../shared/maestro-lib/run/start-turn';
import {
	NdJsonConnection,
	type NdJsonRecord,
} from '../../../shared/maestro-lib/harness/rpc/connection';
import { answerRpcExtensionRequest } from '../../harness-control/rpc-interactions';
import { steeringTextMatches, type SteeringResultFrame } from '../../../shared/chatSteering';
import type { HarnessControlCapabilities } from '../../../shared/harness-control/types';
import type { NativeRpcProtocol } from '../../../shared/maestro-lib/providers/native-control';
import { ompRpcSessionManager, type WarmOmpRpcLease } from './OmpRpcSessionManager';
import {
	ChildNativeTurnBase,
	createManagedStreamProcess,
	createNativeTurnContext,
	spawnWithStandardFallback,
	type NativeTurnContext,
} from './NativeTurnBase';

const LOG_CONTEXT = 'NativeRpc';

/**
 * Resolve a bare OMP/Pi session UUID to its backing `.jsonl` file path when
 * `switch_session` is given a session ID instead of an absolute file path.
 */
function resolveRpcSessionPath(toolType: string, sessionIdOrPath: string): string {
	if (sessionIdOrPath.toLowerCase().endsWith('.jsonl') || fs.existsSync(sessionIdOrPath)) {
		return sessionIdOrPath;
	}
	const root =
		toolType === 'pi'
			? path.join(os.homedir(), '.pi', 'agent', 'sessions')
			: path.join(os.homedir(), '.omp', 'agent', 'sessions');
	try {
		const slugDirs = fs.readdirSync(root, { withFileTypes: true });
		const suffix = `_${sessionIdOrPath}.jsonl`;
		for (const dir of slugDirs) {
			if (!dir.isDirectory()) continue;
			const slugPath = path.join(root, dir.name);
			let files: string[];
			try {
				files = fs.readdirSync(slugPath);
			} catch {
				continue;
			}
			const match = files.find((f) => f === `${sessionIdOrPath}.jsonl` || f.endsWith(suffix));
			if (match) {
				return path.join(slugPath, match);
			}
		}
	} catch {
		// Fall back to the original value if session dir is absent
	}
	return sessionIdOrPath;
}

export class RpcServerSpawner {
	private readonly context: NativeTurnContext;

	constructor(
		processes: Map<string, ManagedProcess>,
		emitter: EventEmitter,
		bufferManager: DataBufferManager,
		private readonly fallbackToCli: (config: ProcessConfig) => SpawnResult
	) {
		this.context = createNativeTurnContext(processes, emitter, bufferManager, fallbackToCli);
	}

	spawn(config: ProcessConfig): SpawnResult {
		if (!config.nativeRpcArgs || !config.nativeRpcProtocol) return this.fallbackToCli(config);
		return spawnWithStandardFallback(config, 'Native RPC Standard mode', this.fallbackToCli, () => {
			if (
				config.ompWorkbenchWarmRpc === true &&
				(config.nativeRpcProtocol === 'omp-rpc' || config.nativeRpcProtocol === 'pi-rpc')
			) {
				return new WarmOmpRpcTurn(this.context, config).start();
			}
			return new RpcTurn(this.context, config).start();
		});
	}
}

abstract class RpcTurnBase extends ChildNativeTurnBase {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly protocol: NativeRpcProtocol;
	protected providerSessionId?: string;
	protected piAgentEndPending = false;
	protected readonly pendingSteers = new Map<string, string>();
	protected readonly capabilities: HarnessControlCapabilities;

	protected abstract readonly errorPrefix: string;

	constructor(
		ctx: NativeTurnContext,
		config: ProcessConfig,
		options: { defaultProtocol: NativeRpcProtocol; modeSwitch: boolean }
	) {
		super(ctx, config);
		this.protocol = config.nativeRpcProtocol ?? options.defaultProtocol;
		this.capabilities = {
			protocol: this.protocol,
			protocolVersion: this.protocol === 'omp-rpc' ? '2' : '1',
			steering: 'in-turn',
			permissionRequests: true,
			questions: true,
			elicitations: false,
			modelSwitch: true,
			modeSwitch: options.modeSwitch,
			imagePrompts: true,
			resume: true,
		};
		this.managedProcess = createManagedStreamProcess(config, {
			sdkController: {
				interrupt: () => this.interrupt(),
				kill: (opts) => this.kill(opts),
			},
			harnessControl: {
				getCapabilities: () => this.capabilities,
				steer: (request) => this.steer(request),
				interrupt: async () => this.interrupt(),
				closed: this.closed.promise,
				close: async (opts) => this.kill(opts),
			},
		});
	}

	protected abstract activeConnection(): NdJsonConnection | undefined;
	protected abstract checkCancelled(): boolean;
	protected abstract afterTurnEnded(): void;
	protected abstract interrupt(): Promise<void>;
	protected abstract kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void>;

	protected promptImages(): Array<{ type: 'image'; data: string; mimeType: string }> {
		return this.parsePromptImages().map((parsed) => ({
			type: 'image' as const,
			data: parsed.base64,
			mimeType: parsed.mediaType,
		}));
	}

	protected async applyModel(connection: NdJsonConnection, modelId: string): Promise<void> {
		const separator = modelId.indexOf('/');
		if (separator > 0) {
			await connection.request('set_model', {
				provider: modelId.slice(0, separator),
				modelId: modelId.slice(separator + 1),
			});
		} else {
			await connection.request('set_model', { model: modelId });
		}
	}

	protected async submitPrompt(connection: NdJsonConnection): Promise<void> {
		this.promptSent = true;
		const images = this.promptImages();
		const submission = (await connection.request('prompt', {
			message: this.config.prompt ?? '',
			...(images.length > 0 ? { images } : {}),
		})) as { disposition?: string } | undefined;
		if (submission?.disposition === 'handled') {
			const state = (await connection.request('get_state')) as {
				isStreaming?: boolean;
				pendingMessageCount?: number;
			};
			if (!state.isStreaming && (state.pendingMessageCount ?? 0) === 0) {
				this.finish(0);
				this.afterTurnEnded();
			}
		}
	}

	private async steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		const connection = this.activeConnection();
		if (!connection || !this.promptSent || this.finished) {
			return {
				type: 'steering',
				id: request.id,
				verdict: 'refused',
				refusal: 'not-running',
				detail: 'That turn has already finished, so there is nothing to steer.',
			};
		}
		try {
			this.pendingSteers.set(request.id, request.text);
			await connection.request('steer', {
				message: request.text,
			});
			return { type: 'steering', id: request.id, verdict: 'delivered' };
		} catch (error) {
			this.pendingSteers.delete(request.id);
			return {
				type: 'steering',
				id: request.id,
				verdict: 'unknown',
				detail: error instanceof Error ? error.message : String(error),
			};
		}
	}

	protected onNotification(record: NdJsonRecord): void {
		if (this.isSuperseded()) return;
		if (record.type === 'message_start') {
			const message = record.message as { role?: string; content?: unknown } | undefined;
			if (message?.role === 'user') {
				const text = this.messageText(message.content);
				for (const [id, steeredText] of this.pendingSteers) {
					if (steeringTextMatches(text, steeredText)) {
						this.pendingSteers.delete(id);
						this.ctx.emitter.emit('steering-verdict', this.config.sessionId, {
							type: 'steering',
							id,
							verdict: 'absorbed',
						} satisfies SteeringResultFrame);
					}
				}
			}
		}
		if (record.type === 'agent_end' && this.protocol === 'pi-rpc' && record.willRetry !== true) {
			this.forwardLine(JSON.stringify(record));
			void this.finishPiAgentEnd();
			return;
		}
		if (record.type === 'agent_settled' || record.type === 'session_settled') {
			this.dropPendingSteers();
			this.forwardLine(JSON.stringify(record));
			this.finish(record.aborted === true && !this.cancelled ? 1 : 0);
			this.afterTurnEnded();
			return;
		}
		if (record.type === 'prompt_result' && record.status && record.status !== 'completed') {
			this.emitAgentError(
				new Error(`Native prompt failed: ${String(record.error ?? record.status)}`),
				this.errorPrefix
			);
			this.finish(1);
			this.afterTurnEnded();
			return;
		}
		this.forwardLine(JSON.stringify(record));
	}

	private dropPendingSteers(): void {
		for (const id of this.pendingSteers.keys()) {
			this.ctx.emitter.emit('steering-verdict', this.config.sessionId, {
				type: 'steering',
				id,
				verdict: 'dropped',
			} satisfies SteeringResultFrame);
		}
		this.pendingSteers.clear();
	}

	private async finishPiAgentEnd(): Promise<void> {
		const connection = this.activeConnection();
		if (this.piAgentEndPending || this.finished || !connection) return;
		this.piAgentEndPending = true;
		try {
			const state = (await connection.request('get_state')) as {
				isStreaming?: boolean;
				pendingMessageCount?: number;
			};
			if (this.checkCancelled() || this.finished || this.isSuperseded()) return;
			if (!state.isStreaming && (state.pendingMessageCount ?? 0) === 0) {
				this.dropPendingSteers();
				this.finish(0);
				this.afterTurnEnded();
			}
		} catch (error) {
			if (this.checkCancelled()) return;
			if (!this.finished) {
				this.emitAgentError(error, this.errorPrefix);
				this.finish(1);
				this.afterTurnEnded();
			}
		} finally {
			this.piAgentEndPending = false;
		}
	}

	private messageText(content: unknown): string {
		if (typeof content === 'string') return content;
		if (!Array.isArray(content)) return '';
		return content
			.map((block) => {
				if (!block || typeof block !== 'object') return '';
				const value = block as { type?: unknown; text?: unknown };
				return value.type === 'text' && typeof value.text === 'string' ? value.text : '';
			})
			.join('');
	}
}

class RpcTurn extends RpcTurnBase {
	protected readonly logTag = '[RpcTurn]';
	protected readonly errorPrefix = 'Native RPC transport error';
	private connection?: NdJsonConnection;

	constructor(ctx: NativeTurnContext, config: ProcessConfig) {
		super(ctx, config, { defaultProtocol: 'pi-rpc', modeSwitch: false });
	}

	protected override activeConnection(): NdJsonConnection | undefined {
		return this.connection;
	}

	protected override checkCancelled(): boolean {
		return this.finishIfCancelled();
	}

	protected override afterTurnEnded(): void {
		this.turn.child.stdin?.end();
	}

	start(): SpawnResult {
		this.startChildProcess({
			command: this.config.command,
			args: this.config.nativeRpcArgs!,
			label: 'native-rpc',
		});
		this.registerProcess();
		void this.turn.done.then((exit) =>
			this.handleChildExit(exit, {
				onBeforeExit: () => this.connection?.close(),
				prePromptErrorLabel: 'Native RPC child',
				onPrePromptExit: (error) => this.onRunError(error),
			})
		);
		void this.run().catch((error) => this.onRunError(error));
		return { pid: this.managedProcess.pid, success: true };
	}

	private async run(): Promise<void> {
		const { config } = this;
		const connection = new NdJsonConnection(this.turn.child, {
			protocol: 'pi',
			negotiateV2: config.nativeRpcProtocol === 'omp-rpc',
			onNotification: (record) => this.onNotification(record),
			onServerRequest: (record) =>
				answerRpcExtensionRequest(record, {
					sessionId: config.sessionId,
					tabId: config.tabId,
					spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
					provider: config.toolType,
				}),
		});
		this.connection = connection;
		if (config.agentSessionId) {
			const switched = (await connection.request('switch_session', {
				sessionPath: config.agentSessionId,
			})) as { cancelled?: boolean };
			if (this.finishIfCancelled()) return;
			if (switched.cancelled === true) throw new Error('Pi cancelled the session switch');
		}
		if (config.modelId) {
			await this.applyModel(connection, config.modelId);
			if (this.finishIfCancelled()) return;
		}
		if (config.effort) {
			await connection.request('set_thinking_level', { level: config.effort });
			if (this.finishIfCancelled()) return;
		}
		const state = (await connection.request('get_state')) as {
			sessionId?: string;
			sessionFile?: string;
		};
		if (this.finishIfCancelled()) return;
		this.providerSessionId = state.sessionFile ?? config.agentSessionId ?? state.sessionId;
		if (this.providerSessionId) {
			this.forwardLine(JSON.stringify({ type: 'session', id: this.providerSessionId }));
		}
		if (this.finishIfCancelled()) return;
		await this.submitPrompt(connection);
	}

	protected override async interrupt(): Promise<void> {
		this.cancelled = true;
		void this.connection?.request('abort').catch(() => undefined);
		this.stopChildForInterrupt();
	}

	protected override async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		void this.connection?.request('abort').catch(() => undefined);
		this.stopChildForKill(options);
	}

	private onRunError(error: unknown): void {
		this.handleRunError(error, {
			errorPrefix: this.errorPrefix,
			onBeforeFallback: () => this.stopChildForTerminate('fallback'),
			onBeforeError: () => this.stopChildForTerminate('error'),
		});
	}
}

/**
 * Persistent warm-process OMP RPC turn backed by {@link ompRpcSessionManager}.
 *
 * Unlike {@link RpcTurn}, this keeps the `omp --mode rpc-ui` child alive after
 * `agent_settled` / `session_settled` and treats `interrupt()` as a
 * non-destructive RPC `abort`, preserving OMP's eval kernel, background jobs,
 * and async event stream across turns.
 */
class WarmOmpRpcTurn extends RpcTurnBase {
	protected readonly logTag = '[WarmOmpRpcTurn]';
	protected readonly errorPrefix = 'Warm OMP RPC error';
	private lease?: WarmOmpRpcLease;

	constructor(ctx: NativeTurnContext, config: ProcessConfig) {
		super(ctx, config, { defaultProtocol: 'omp-rpc', modeSwitch: true });
	}

	protected override activeConnection(): NdJsonConnection | undefined {
		return this.lease && !this.lease.closed ? this.lease.connection : undefined;
	}

	protected override checkCancelled(): boolean {
		if (!this.cancelled) return false;
		this.finish(0);
		return true;
	}

	protected override afterTurnEnded(): void {
		// Keep warm child stdin open across turns.
	}

	start(): SpawnResult {
		this.registerProcess();
		void this.run().catch((error) => this.onRunError(error));
		return { pid: this.managedProcess.pid, success: true };
	}

	private async run(): Promise<void> {
		const { config } = this;
		const { lease, reused } = await ompRpcSessionManager.acquire(config, {
			sessionId: config.sessionId,
			tabId: config.tabId,
			spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
			toolType: config.toolType,
			onNotification: (record) => this.onNotification(record),
			onStderr: (text) => this.ctx.stderrHandler.handleData(config.sessionId, text),
			onChildExit: (exit) => this.onWarmChildExit(exit),
		});
		this.lease = lease;
		this.managedProcess.pid = lease.turn.pid ?? -1;
		if (this.checkCancelled()) return;

		if (!reused && config.agentSessionId && lease.providerSessionId !== config.agentSessionId) {
			const resolvedSessionPath = resolveRpcSessionPath(config.toolType, config.agentSessionId);
			const switched = (await lease.connection.request('switch_session', {
				sessionPath: resolvedSessionPath,
			})) as { cancelled?: boolean };
			if (this.checkCancelled()) return;
			if (switched?.cancelled === true) throw new Error('OMP cancelled the session switch');
			lease.providerSessionId = resolvedSessionPath;
		}

		if (config.modelId && config.modelId !== lease.lastModelId) {
			await this.applyModel(lease.connection, config.modelId);
			lease.lastModelId = config.modelId;
			if (this.checkCancelled()) return;
		}

		if (config.effort && config.effort !== lease.lastEffort) {
			await lease.connection.request('set_thinking_level', { level: config.effort });
			lease.lastEffort = config.effort;
			if (this.checkCancelled()) return;
		}

		if (!lease.providerSessionId) {
			const state = (await lease.connection.request('get_state')) as {
				sessionId?: string;
				sessionFile?: string;
			};
			if (this.checkCancelled()) return;
			lease.providerSessionId = state.sessionFile ?? config.agentSessionId ?? state.sessionId;
		}

		this.providerSessionId = lease.providerSessionId;
		if (this.providerSessionId) {
			this.forwardLine(JSON.stringify({ type: 'session', id: this.providerSessionId }));
		}
		if (this.checkCancelled()) return;

		await this.submitPrompt(lease.connection);
	}

	/** Non-destructive abort: cancels only the active turn while keeping the warm OMP child alive. */
	protected override async interrupt(): Promise<void> {
		this.cancelled = true;
		if (!this.lease || this.lease.closed) {
			this.finish(0);
			return;
		}
		await ompRpcSessionManager.abortActiveTurn(this.lease, this.closed.promise);
		if (!this.finished) {
			this.finish(0);
		}
	}

	/** Explicit kill / shutdown closes the warm OMP child completely. */
	protected override async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		if (this.lease) {
			await ompRpcSessionManager.closeLease(this.lease, {
				sync: options?.sync,
				shutdown: options?.shutdown,
				reason: 'kill',
			});
		}
		if (!this.finished) {
			this.finish(0);
		}
	}

	private onRunError(error: unknown): void {
		const closeLease = () => {
			if (this.lease) {
				void ompRpcSessionManager.closeLease(this.lease, { reason: 'run-error' });
			}
		};
		this.handleRunError(error, {
			errorPrefix: this.errorPrefix,
			onBeforeFallback: closeLease,
			onBeforeError: closeLease,
			resolveClosedOnFallback: true,
			fallbackLogMessage: '[WarmOmpRpcTurn] Warm setup failed; falling back to current transport',
		});
	}

	private onWarmChildExit(exit: TurnExit): void {
		if (this.finished || this.isSuperseded()) return;
		if (!this.promptSent) {
			this.onRunError(
				exit.spawnError ?? new Error(`Warm OMP RPC child exited with code ${exit.exitCode}`)
			);
			return;
		}
		this.finish(this.cancelled ? 0 : (exit.exitCode ?? 1));
	}

	protected override onBeforeFinish(): void {
		if (this.lease) {
			ompRpcSessionManager.release(this.lease);
		}
		this.closed.resolve();
	}
}
