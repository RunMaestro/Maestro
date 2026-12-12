import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../../utils/logger';
import { createOutputParser } from '../../parsers';
import { captureException } from '../../utils/sentry';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import { StdoutHandler } from '../handlers/StdoutHandler';
import { StderrHandler } from '../handlers/StderrHandler';
import { ExitHandler } from '../handlers/ExitHandler';
import { buildChildProcessEnv } from '../utils/envBuilder';
import { planSpawnShell } from '../utils/windowsSpawnShell';
import { nextSpawnGeneration, isSupersededGeneration } from '../generation';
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
} from '../../../shared/maestro-lib/harness/rpc/connection';
import { answerRpcExtensionRequest } from '../../harness-control/rpc-interactions';
import { steeringTextMatches, type SteeringResultFrame } from '../../../shared/chatSteering';
import type { HarnessControlCapabilities } from '../../../shared/harness-control/types';
import type { NativeRpcProtocol } from '../../../shared/maestro-lib/providers/native-control';
import { parseBase64DataUrl } from '../../../shared/dataUrl';
import { ompRpcSessionManager, type WarmOmpRpcLease } from './OmpRpcSessionManager';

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

interface RpcTurnContext {
	processes: Map<string, ManagedProcess>;
	emitter: EventEmitter;
	stdoutHandler: StdoutHandler;
	stderrHandler: StderrHandler;
	exitHandler: ExitHandler;
	fallbackToCli: (config: ProcessConfig) => SpawnResult;
}

export class RpcServerSpawner {
	private readonly context: RpcTurnContext;

	constructor(
		processes: Map<string, ManagedProcess>,
		emitter: EventEmitter,
		bufferManager: DataBufferManager,
		private readonly fallbackToCli: (config: ProcessConfig) => SpawnResult
	) {
		this.context = {
			processes,
			emitter,
			stdoutHandler: new StdoutHandler({ processes, emitter, bufferManager }),
			stderrHandler: new StderrHandler({ processes, emitter }),
			exitHandler: new ExitHandler({ processes, emitter, bufferManager }),
			fallbackToCli,
		};
	}

	spawn(config: ProcessConfig): SpawnResult {
		if (!config.nativeRpcArgs || !config.nativeRpcProtocol) return this.fallbackToCli(config);
		try {
			if (
				config.ompWorkbenchWarmRpc === true &&
				(config.nativeRpcProtocol === 'omp-rpc' || config.nativeRpcProtocol === 'pi-rpc')
			) {
				return new WarmOmpRpcTurn(this.context, config).start();
			}
			return new RpcTurn(this.context, config).start();
		} catch (error) {
			if (config.permissionMode === 'standard') {
				return {
					pid: -1,
					success: false,
					error: `Native RPC Standard mode could not start: ${String(error)}`,
				};
			}
			void captureException(error);
			return this.fallbackToCli(config);
		}
	}
}

class RpcTurn {
	private readonly managedProcess: ManagedProcess;
	private readonly protocol: NativeRpcProtocol;
	private turn!: TurnHandle;
	private connection?: NdJsonConnection;
	private providerSessionId?: string;
	private promptSent = false;
	private cancelled = false;
	private finished = false;
	private piAgentEndPending = false;
	private readonly pendingSteers = new Map<string, string>();
	private readonly closed = Promise.withResolvers<void>();
	private capabilities: HarnessControlCapabilities;

	constructor(
		private readonly ctx: RpcTurnContext,
		private readonly config: ProcessConfig
	) {
		this.protocol = config.nativeRpcProtocol ?? 'pi-rpc';
		const { sessionId, toolType, cwd, command, args } = config;
		this.capabilities = {
			protocol: this.protocol,
			protocolVersion: config.nativeRpcProtocol === 'omp-rpc' ? '2' : '1',
			steering: 'in-turn',
			permissionRequests: true,
			questions: true,
			elicitations: false,
			modelSwitch: true,
			modeSwitch: false,
			imagePrompts: true,
			resume: true,
		};
		this.managedProcess = {
			sessionId,
			toolType,
			cwd,
			pid: -1,
			isTerminal: false,
			isBatchMode: true,
			isStreamJsonMode: true,
			jsonBuffer: '',
			startTime: Date.now(),
			outputParser: createOutputParser(toolType) || undefined,
			stderrBuffer: '',
			stdoutBuffer: '',
			contextWindow: config.contextWindow,
			command,
			args,
			querySource: config.querySource,
			tabId: config.tabId,
			projectPath: config.projectPath,
			agentSessionId: config.agentSessionId,
			sdkController: {
				interrupt: () => this.interrupt(),
				kill: (options) => this.kill(options),
			},
			harnessControl: {
				getCapabilities: () => this.capabilities,
				steer: (request) => this.steer(request),
				interrupt: async () => this.interrupt(),
				closed: this.closed.promise,
				close: async (options) => this.kill(options),
			},
		};
	}

	start(): SpawnResult {
		const { config } = this;
		const { sessionId, command } = config;
		const spawnPlan = planSpawnShell(command, config.nativeRpcArgs!, {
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
		this.turn = startTurn(
			{
				command: spawnPlan.command,
				args: spawnPlan.args,
				cwd: config.cwd,
				env,
				shell: spawnPlan.shell,
			},
			{
				onStderr: (text) => this.ctx.stderrHandler.handleData(sessionId, text),
				onStdinError: (error) =>
					logger.debug('[RpcTurn] stdin error', LOG_CONTEXT, {
						sessionId,
						error: String(error),
					}),
			},
			{
				stopGraceMs: INTERACTIVE_STOP_GRACE_MS,
				keepStdinOpen: true,
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				sessionId,
				label: 'native-rpc',
			}
		);
		this.managedProcess.pid = this.turn.pid ?? -1;
		this.managedProcess.spawnGeneration = nextSpawnGeneration(sessionId);
		this.ctx.processes.set(sessionId, this.managedProcess);
		void this.turn.done.then((exit) => this.handleChildExit(exit));
		void this.run().catch((error) => this.handleRunError(error));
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
			const separator = config.modelId.indexOf('/');
			if (separator > 0) {
				await connection.request('set_model', {
					provider: config.modelId.slice(0, separator),
					modelId: config.modelId.slice(separator + 1),
				});
			} else {
				await connection.request('set_model', { model: config.modelId });
			}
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
		this.promptSent = true;
		const submission = (await connection.request('prompt', {
			message: config.prompt ?? '',
			...(this.promptImages().length > 0 ? { images: this.promptImages() } : {}),
		})) as { disposition?: string } | undefined;
		if (submission?.disposition === 'handled') {
			const state = (await connection.request('get_state')) as {
				isStreaming?: boolean;
				pendingMessageCount?: number;
			};
			if (!state.isStreaming && (state.pendingMessageCount ?? 0) === 0) {
				this.finish(0);
				this.turn.child.stdin!.end();
			}
		}
	}

	private promptImages(): Array<{ type: 'image'; data: string; mimeType: string }> {
		return (this.config.images ?? []).flatMap((image) => {
			const parsed = parseBase64DataUrl(image);
			return parsed
				? [{ type: 'image' as const, data: parsed.base64, mimeType: parsed.mediaType }]
				: [];
		});
	}

	private async steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		if (!this.connection || !this.promptSent || this.finished) {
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
			await this.connection.request('steer', {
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

	private onNotification(record: NdJsonRecord): void {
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
			this.turn.child.stdin!.end();
			return;
		}
		if (record.type === 'prompt_result' && record.status && record.status !== 'completed') {
			this.emitAgentError(
				new Error(`Native prompt failed: ${String(record.error ?? record.status)}`)
			);
			this.finish(1);
			this.turn.child.stdin?.end();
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
		if (this.piAgentEndPending || this.finished || !this.connection) return;
		this.piAgentEndPending = true;
		try {
			const state = (await this.connection.request('get_state')) as {
				isStreaming?: boolean;
				pendingMessageCount?: number;
			};
			if (this.finishIfCancelled()) return;
			if (this.finished || this.isSuperseded()) return;
			if (!state.isStreaming && (state.pendingMessageCount ?? 0) === 0) {
				this.dropPendingSteers();
				this.finish(0);
				this.turn.child.stdin?.end();
			}
		} catch (error) {
			if (this.finishIfCancelled()) return;
			if (!this.finished) {
				this.emitAgentError(error);
				this.finish(1);
				this.turn.child.stdin?.end();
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

	private forwardLine(line: string): void {
		if (this.isSuperseded()) return;
		this.ctx.stdoutHandler.handleData(this.config.sessionId, line + '\n');
	}

	private finishIfCancelled(): boolean {
		if (!this.cancelled) return false;
		this.finish(0);
		this.turn.child.stdin?.end();
		return true;
	}

	private async interrupt(): Promise<void> {
		this.cancelled = true;
		void this.connection?.request('abort').catch(() => undefined);
		stopProcess(
			{ child: this.turn.child },
			{
				from: 'interrupt',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				sessionId: this.config.sessionId,
				label: 'interrupt',
			}
		);
	}

	private async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		void this.connection?.request('abort').catch(() => undefined);
		stopProcess(
			{ child: this.turn.child },
			{
				from: 'terminate',
				upTo: options?.shutdown ? 'terminate' : 'kill',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				immediate: options?.shutdown,
				blocking: options?.sync,
				sessionId: this.config.sessionId,
				label: 'kill',
			}
		);
	}

	private handleRunError(error: unknown): void {
		if (this.finished || this.isSuperseded()) return;
		if (this.cancelled) {
			this.finish(0);
			return;
		}
		const canFallback = !this.promptSent;
		if (canFallback && this.config.permissionMode !== 'standard') {
			logger.warn('[RpcTurn] Native setup failed; using current transport', LOG_CONTEXT, {
				sessionId: this.config.sessionId,
				error: String(error),
			});
			stopProcess(
				{ child: this.turn.child },
				{
					from: 'terminate',
					graceMs: INTERACTIVE_STOP_GRACE_MS,
					sessionId: this.config.sessionId,
					label: 'fallback',
				}
			);
			this.finished = true;
			if (this.ctx.processes.get(this.config.sessionId) === this.managedProcess) {
				this.ctx.processes.delete(this.config.sessionId);
				this.ctx.fallbackToCli(this.config);
			}
			return;
		}
		stopProcess(
			{ child: this.turn.child },
			{
				from: 'terminate',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				sessionId: this.config.sessionId,
				label: 'error',
			}
		);
		void captureException(error);
		this.emitAgentError(error);
		this.finish(1);
	}

	private handleChildExit(exit: TurnExit): void {
		this.closed.resolve();
		this.connection?.close();
		if (this.finished || this.isSuperseded()) return;
		if (!this.promptSent) {
			this.handleRunError(
				exit.spawnError ?? new Error(`Native RPC child exited with code ${exit.exitCode}`)
			);
			return;
		}
		this.finish(this.cancelled ? 0 : (exit.exitCode ?? 1));
	}

	private emitAgentError(error: unknown): void {
		if (this.managedProcess.errorEmitted) return;
		this.managedProcess.errorEmitted = true;
		this.ctx.emitter.emit('agent-error', this.config.sessionId, {
			type: 'agent_crashed',
			message: `Native RPC transport error: ${error instanceof Error ? error.message : String(error)}`,
			recoverable: true,
			agentId: this.config.toolType,
			sessionId: this.config.sessionId,
			timestamp: Date.now(),
		});
	}

	private finish(code: number): void {
		if (this.finished) return;
		this.finished = true;
		void this.ctx.exitHandler
			.handleExit(this.config.sessionId, code, this.managedProcess)
			.catch((error) => {
				logger.error('[RpcTurn] handleExit failed', LOG_CONTEXT, {
					sessionId: this.config.sessionId,
					error: String(error),
				});
			});
	}

	private isSuperseded(): boolean {
		return isSupersededGeneration(this.config.sessionId, this.managedProcess.spawnGeneration);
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
class WarmOmpRpcTurn {
	private readonly managedProcess: ManagedProcess;
	private lease?: WarmOmpRpcLease;
	private providerSessionId?: string;
	private promptSent = false;
	private cancelled = false;
	private finished = false;
	private piAgentEndPending = false;
	private readonly protocol: NativeRpcProtocol;
	private readonly pendingSteers = new Map<string, string>();
	private readonly settled = Promise.withResolvers<void>();
	private readonly capabilities: HarnessControlCapabilities;

	constructor(
		private readonly ctx: RpcTurnContext,
		private readonly config: ProcessConfig
	) {
		this.protocol = config.nativeRpcProtocol ?? 'omp-rpc';
		const { sessionId, toolType, cwd, command, args } = config;
		this.capabilities = {
			protocol: this.protocol,
			protocolVersion: this.protocol === 'omp-rpc' ? '2' : '1',
			steering: 'in-turn',
			permissionRequests: true,
			questions: true,
			elicitations: false,
			modelSwitch: true,
			modeSwitch: true,
			imagePrompts: true,
			resume: true,
		};
		this.managedProcess = {
			sessionId,
			toolType,
			cwd,
			pid: -1,
			isTerminal: false,
			isBatchMode: true,
			isStreamJsonMode: true,
			jsonBuffer: '',
			startTime: Date.now(),
			outputParser: createOutputParser(toolType) || undefined,
			stderrBuffer: '',
			stdoutBuffer: '',
			contextWindow: config.contextWindow,
			command,
			args,
			querySource: config.querySource,
			tabId: config.tabId,
			projectPath: config.projectPath,
			agentSessionId: config.agentSessionId,
			sdkController: {
				interrupt: () => this.interrupt(),
				kill: (options) => this.kill(options),
			},
			harnessControl: {
				getCapabilities: () => this.capabilities,
				steer: (request) => this.steer(request),
				interrupt: async () => this.interrupt(),
				closed: this.settled.promise,
				close: async (options) => this.kill(options),
			},
		};
	}

	start(): SpawnResult {
		const { sessionId } = this.config;
		this.managedProcess.spawnGeneration = nextSpawnGeneration(sessionId);
		this.ctx.processes.set(sessionId, this.managedProcess);
		void this.run().catch((error) => this.handleRunError(error));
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
			onChildExit: (exit) => this.handleChildExit(exit),
		});
		this.lease = lease;
		this.managedProcess.pid = lease.turn.pid ?? -1;
		if (this.finishIfCancelled()) return;

		if (!reused && config.agentSessionId && lease.providerSessionId !== config.agentSessionId) {
			const resolvedSessionPath = resolveRpcSessionPath(config.toolType, config.agentSessionId);
			const switched = (await lease.connection.request('switch_session', {
				sessionPath: resolvedSessionPath,
			})) as { cancelled?: boolean };
			if (this.finishIfCancelled()) return;
			if (switched?.cancelled === true) throw new Error('OMP cancelled the session switch');
			lease.providerSessionId = resolvedSessionPath;
		}

		if (config.modelId && config.modelId !== lease.lastModelId) {
			const separator = config.modelId.indexOf('/');
			if (separator > 0) {
				await lease.connection.request('set_model', {
					provider: config.modelId.slice(0, separator),
					modelId: config.modelId.slice(separator + 1),
				});
			} else {
				await lease.connection.request('set_model', { model: config.modelId });
			}
			lease.lastModelId = config.modelId;
			if (this.finishIfCancelled()) return;
		}

		if (config.effort && config.effort !== lease.lastEffort) {
			await lease.connection.request('set_thinking_level', { level: config.effort });
			lease.lastEffort = config.effort;
			if (this.finishIfCancelled()) return;
		}

		if (!lease.providerSessionId) {
			const state = (await lease.connection.request('get_state')) as {
				sessionId?: string;
				sessionFile?: string;
			};
			if (this.finishIfCancelled()) return;
			lease.providerSessionId = state.sessionFile ?? config.agentSessionId ?? state.sessionId;
		}

		this.providerSessionId = lease.providerSessionId;
		if (this.providerSessionId) {
			this.forwardLine(JSON.stringify({ type: 'session', id: this.providerSessionId }));
		}
		if (this.finishIfCancelled()) return;

		this.promptSent = true;
		const images = this.promptImages();
		const submission = (await lease.connection.request('prompt', {
			message: config.prompt ?? '',
			...(images.length > 0 ? { images } : {}),
		})) as { disposition?: string } | undefined;

		if (submission?.disposition === 'handled') {
			const state = (await lease.connection.request('get_state')) as {
				isStreaming?: boolean;
				pendingMessageCount?: number;
			};
			if (!state.isStreaming && (state.pendingMessageCount ?? 0) === 0) {
				this.finish(0);
			}
		}
	}

	private promptImages(): Array<{ type: 'image'; data: string; mimeType: string }> {
		return (this.config.images ?? []).flatMap((image) => {
			const parsed = parseBase64DataUrl(image);
			return parsed
				? [{ type: 'image' as const, data: parsed.base64, mimeType: parsed.mediaType }]
				: [];
		});
	}

	private async steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		if (!this.lease || this.lease.closed || !this.promptSent || this.finished) {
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
			await this.lease.connection.request('steer', {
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

	private onNotification(record: NdJsonRecord): void {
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
			return;
		}
		if (record.type === 'prompt_result' && record.status && record.status !== 'completed') {
			this.emitAgentError(
				new Error(`Native prompt failed: ${String(record.error ?? record.status)}`)
			);
			this.finish(1);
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
		if (this.piAgentEndPending || this.finished || !this.lease || this.lease.closed) return;
		this.piAgentEndPending = true;
		try {
			const state = (await this.lease.connection.request('get_state')) as {
				isStreaming?: boolean;
				pendingMessageCount?: number;
			};
			if (this.finishIfCancelled() || this.finished || this.isSuperseded()) return;
			if (!state.isStreaming && (state.pendingMessageCount ?? 0) === 0) {
				this.dropPendingSteers();
				this.finish(0);
			}
		} catch (error) {
			if (this.finishIfCancelled()) return;
			if (!this.finished) {
				this.emitAgentError(error);
				this.finish(1);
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

	private forwardLine(line: string): void {
		if (this.isSuperseded()) return;
		this.ctx.stdoutHandler.handleData(this.config.sessionId, line + '\n');
	}

	private finishIfCancelled(): boolean {
		if (!this.cancelled) return false;
		this.finish(0);
		return true;
	}

	/** Non-destructive abort: cancels only the active turn while keeping the warm OMP child alive. */
	private async interrupt(): Promise<void> {
		this.cancelled = true;
		if (!this.lease || this.lease.closed) {
			this.finish(0);
			return;
		}
		await ompRpcSessionManager.abortActiveTurn(this.lease, this.settled.promise);
		if (!this.finished) {
			this.finish(0);
		}
	}

	/** Explicit kill / shutdown closes the warm OMP child completely. */
	private async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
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

	private handleRunError(error: unknown): void {
		if (this.finished || this.isSuperseded()) return;
		if (this.cancelled) {
			this.finish(0);
			return;
		}
		const canFallback = !this.promptSent;
		if (this.lease) {
			void ompRpcSessionManager.closeLease(this.lease, { reason: 'run-error' });
		}
		if (canFallback && this.config.permissionMode !== 'standard') {
			logger.warn(
				'[WarmOmpRpcTurn] Warm setup failed; falling back to current transport',
				LOG_CONTEXT,
				{
					sessionId: this.config.sessionId,
					error: String(error),
				}
			);
			this.finished = true;
			this.settled.resolve();
			if (this.ctx.processes.get(this.config.sessionId) === this.managedProcess) {
				this.ctx.processes.delete(this.config.sessionId);
				this.ctx.fallbackToCli(this.config);
			}
			return;
		}
		void captureException(error);
		this.emitAgentError(error);
		this.finish(1);
	}

	private handleChildExit(exit: TurnExit): void {
		if (this.finished || this.isSuperseded()) return;
		if (!this.promptSent) {
			this.handleRunError(
				exit.spawnError ?? new Error(`Warm OMP RPC child exited with code ${exit.exitCode}`)
			);
			return;
		}
		this.finish(this.cancelled ? 0 : (exit.exitCode ?? 1));
	}

	private emitAgentError(error: unknown): void {
		if (this.managedProcess.errorEmitted) return;
		this.managedProcess.errorEmitted = true;
		this.ctx.emitter.emit('agent-error', this.config.sessionId, {
			type: 'agent_crashed',
			message: `Warm OMP RPC error: ${error instanceof Error ? error.message : String(error)}`,
			recoverable: true,
			agentId: this.config.toolType,
			sessionId: this.config.sessionId,
			timestamp: Date.now(),
		});
	}

	private finish(code: number): void {
		if (this.finished) return;
		this.finished = true;
		if (this.lease) {
			ompRpcSessionManager.release(this.lease);
		}
		this.settled.resolve();
		void this.ctx.exitHandler
			.handleExit(this.config.sessionId, code, this.managedProcess)
			.catch((error) => {
				logger.error('[WarmOmpRpcTurn] handleExit failed', LOG_CONTEXT, {
					sessionId: this.config.sessionId,
					error: String(error),
				});
			});
	}

	private isSuperseded(): boolean {
		return isSupersededGeneration(this.config.sessionId, this.managedProcess.spawnGeneration);
	}
}
