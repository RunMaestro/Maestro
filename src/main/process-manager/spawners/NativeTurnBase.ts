import type { EventEmitter } from 'events';
import { logger } from '../../utils/logger';
import { createOutputParser } from '../../parsers';
import { captureException } from '../../utils/sentry';
import type { ManagedProcess, ProcessConfig, SdkProcessController, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import { StdoutHandler } from '../handlers/StdoutHandler';
import { StderrHandler } from '../handlers/StderrHandler';
import { ExitHandler } from '../handlers/ExitHandler';
import { buildChildProcessEnv } from '../utils/envBuilder';
import { planSpawnShell, type SpawnShellPlan } from '../utils/windowsSpawnShell';
import { isSupersededGeneration, nextSpawnGeneration } from '../generation';
import {
	startTurn,
	type TurnExit,
	type TurnHandle,
} from '../../../shared/maestro-lib/run/start-turn';
import {
	INTERACTIVE_STOP_GRACE_MS,
	stopProcess,
} from '../../../shared/maestro-lib/control/termination';
import { AcpOutputParser } from '../../../shared/maestro-lib/harness/acp/output-parser';
import { parseBase64DataUrl } from '../../../shared/dataUrl';
import type { HarnessControlHandle } from '../../../shared/harness-control/types';
import { isNativeOnlyProvider } from '../../../shared/maestro-lib/providers/native-control';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import type { AgentError, ToolType } from '../../../shared/types';

export interface NativeTurnContext {
	processes: Map<string, ManagedProcess>;
	emitter: EventEmitter;
	stdoutHandler: StdoutHandler;
	stderrHandler: StderrHandler;
	exitHandler: ExitHandler;
	fallbackToCli: (config: ProcessConfig) => SpawnResult;
}

export function createNativeTurnContext(
	processes: Map<string, ManagedProcess>,
	emitter: EventEmitter,
	bufferManager: DataBufferManager,
	fallbackToCli: (config: ProcessConfig) => SpawnResult
): NativeTurnContext {
	return {
		processes,
		emitter,
		stdoutHandler: new StdoutHandler({ processes, emitter, bufferManager }),
		stderrHandler: new StderrHandler({ processes, emitter }),
		exitHandler: new ExitHandler({ processes, emitter, bufferManager }),
		fallbackToCli,
	};
}

/**
 * Start a native turn, and use the CLI transport when it cannot start. A Standard turn
 * fails instead, because the CLI could not ask for approval. So does a native-only
 * provider's turn, because it has no CLI transport.
 */
export function spawnWithStandardFallback(
	config: ProcessConfig,
	label: string,
	fallbackToCli: (config: ProcessConfig) => SpawnResult,
	startFn: () => SpawnResult
): SpawnResult {
	try {
		return startFn();
	} catch (error) {
		if (isNativeOnlyProvider(config.toolType)) {
			void captureException(error);
			return {
				pid: -1,
				success: false,
				error: `${getAgentDisplayName(config.toolType)} could not start: ${String(error)}`,
			};
		}
		if (config.permissionMode === 'standard') {
			return {
				pid: -1,
				success: false,
				error: `${label} could not start: ${String(error)}`,
			};
		}
		void captureException(error);
		return fallbackToCli(config);
	}
}

export interface ManagedStreamProcessOptions {
	useAcpOutputParser?: boolean;
	sdkController: SdkProcessController;
	harnessControl: HarnessControlHandle;
	extra?: Partial<ManagedProcess>;
}

export function createManagedStreamProcess(
	config: ProcessConfig,
	opts: ManagedStreamProcessOptions
): ManagedProcess {
	const { sessionId, toolType, cwd, command, args } = config;
	const baseParser = createOutputParser(toolType) || undefined;
	const outputParser = opts.useAcpOutputParser
		? new AcpOutputParser(toolType as ToolType, baseParser)
		: baseParser;

	return {
		sessionId,
		toolType,
		cwd,
		pid: -1,
		isTerminal: false,
		isBatchMode: true,
		isStreamJsonMode: true,
		jsonBuffer: '',
		startTime: Date.now(),
		outputParser,
		stderrBuffer: '',
		stdoutBuffer: '',
		contextWindow: config.contextWindow,
		command,
		args,
		querySource: config.querySource,
		tabId: config.tabId,
		projectPath: config.projectPath,
		agentSessionId: config.agentSessionId,
		sdkController: opts.sdkController,
		harnessControl: opts.harnessControl,
		...opts.extra,
	};
}

/** How a failed turn is reported. `expected` failures are not Maestro's fault. */
export type RunErrorReport = Pick<
	AgentError,
	'type' | 'message' | 'recoverable' | 'raw' | 'sshRemoteId'
> & {
	expected: boolean;
};

export interface HandleRunErrorOptions {
	errorPrefix: string;
	allowFallback?: boolean;
	allowStandardFallback?: boolean;
	fallbackConfig?: ProcessConfig;
	fallbackLogMessage?: string;
	fallbackLogExtra?: Record<string, unknown>;
	onBeforeFallback?: () => void;
	onBeforeError?: () => void;
	resolveClosedOnFallback?: boolean;
	onCancelled?: () => void;
	onFinish?: (code: number) => void;
}

export interface StartChildProcessOptions {
	command: string;
	args: string[];
	label: string;
	isResuming?: boolean;
	env?: NodeJS.ProcessEnv;
	spawnPlan?: Pick<SpawnShellPlan, 'command' | 'args'> & { shell?: boolean | string };
	attachChildProcess?: boolean;
	onLine?: (line: string) => void;
	onStderr?: (text: string) => void;
	onStdinError?: (error: Error) => void;
}

export interface HandleChildExitOptions {
	onBeforeExit?: () => void;
	prePromptErrorLabel?: string;
	onPrePromptExit?: (error: Error) => void;
}

export abstract class NativeTurnBase<Ctx extends NativeTurnContext = NativeTurnContext> {
	protected managedProcess!: ManagedProcess;
	protected readonly closed = Promise.withResolvers<void>();
	protected promptSent = false;
	protected cancelled = false;
	protected finished = false;

	protected abstract readonly logContext: string;
	protected abstract readonly logTag: string;

	constructor(
		protected readonly ctx: Ctx,
		protected readonly config: ProcessConfig
	) {}

	protected registerProcess(): void {
		const { sessionId } = this.config;
		this.managedProcess.spawnGeneration = nextSpawnGeneration(sessionId);
		this.ctx.processes.set(sessionId, this.managedProcess);
	}

	protected forwardLine(line: string): void {
		if (this.isSuperseded()) return;
		if (this.config.sessionId.startsWith('group-chat-')) {
			this.ctx.emitter.emit('raw-stdout', this.config.sessionId, line + '\n');
		}
		this.ctx.stdoutHandler.handleData(this.config.sessionId, line + '\n');
	}

	protected emitJsonLine(parsed: unknown): void {
		if (this.isSuperseded()) return;
		if (this.config.sessionId.startsWith('group-chat-')) {
			this.ctx.emitter.emit('raw-stdout', this.config.sessionId, JSON.stringify(parsed) + '\n');
		}
		this.ctx.stdoutHandler.handleParsedJsonEvent(this.config.sessionId, parsed);
	}

	protected isSuperseded(): boolean {
		return isSupersededGeneration(this.config.sessionId, this.managedProcess.spawnGeneration);
	}

	/** Subclasses override to name a cause the user can act on. */
	protected describeRunError(error: unknown, prefix: string): RunErrorReport {
		return {
			type: 'agent_crashed',
			message: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
			recoverable: true,
			expected: false,
		};
	}

	protected emitAgentError(error: unknown, prefix: string): void {
		this.emitRunErrorReport(this.describeRunError(error, prefix));
	}

	protected emitRunErrorReport({ expected: _expected, ...report }: RunErrorReport): void {
		if (this.managedProcess.errorEmitted) return;
		this.managedProcess.errorEmitted = true;
		this.ctx.emitter.emit('agent-error', this.config.sessionId, {
			...report,
			agentId: this.config.toolType,
			sessionId: this.config.sessionId,
			timestamp: Date.now(),
		});
	}

	protected onBeforeFinish(): void {
		// Subclasses override to release leases, close SDK queries, or resolve closed.
	}

	protected finish(code: number, signal?: NodeJS.Signals | null): void {
		if (this.finished) return;
		this.finished = true;
		this.onBeforeFinish();
		void this.ctx.exitHandler
			.handleExit(this.config.sessionId, code, this.managedProcess, signal)
			.catch((error) => {
				logger.error(`${this.logTag} handleExit failed`, this.logContext, {
					sessionId: this.config.sessionId,
					error: String(error),
				});
			});
	}

	protected handleRunError(error: unknown, opts: HandleRunErrorOptions): void {
		if (this.cancelled && opts.onCancelled) {
			opts.onCancelled();
			return;
		}
		if (this.finished || this.isSuperseded()) return;
		const finishFn = opts.onFinish ?? ((code: number) => this.finish(code));
		if (this.cancelled) {
			finishFn(0);
			return;
		}
		const canFallback =
			opts.allowFallback !== false &&
			!isNativeOnlyProvider(this.config.toolType) &&
			!this.promptSent &&
			(opts.allowStandardFallback === true || this.config.permissionMode !== 'standard');
		if (canFallback) {
			logger.warn(
				opts.fallbackLogMessage ?? `${this.logTag} Native setup failed; using current transport`,
				this.logContext,
				{
					sessionId: this.config.sessionId,
					...opts.fallbackLogExtra,
					error: String(error),
				}
			);
			opts.onBeforeFallback?.();
			this.finished = true;
			if (opts.resolveClosedOnFallback) {
				this.closed.resolve();
			}
			if (this.ctx.processes.get(this.config.sessionId) === this.managedProcess) {
				this.ctx.processes.delete(this.config.sessionId);
				this.ctx.fallbackToCli(opts.fallbackConfig ?? this.config);
			}
			return;
		}
		opts.onBeforeError?.();
		// The CLI exited on an in-turn API error notice still held (a plan limit,
		// an overloaded API): that notice is the failure. The exit settles it (see
		// ExitHandler), where a transport error here would report a crash in its
		// place: a Group Chat moderator past its weekly limit showed "process
		// exited with code 1" and no limit (2026-12-21).
		if (this.managedProcess.provisionalError && !this.managedProcess.interrupted) {
			finishFn(1);
			return;
		}
		const report = this.describeRunError(error, opts.errorPrefix);
		if (!report.expected) void captureException(error);
		this.emitRunErrorReport(report);
		finishFn(1);
	}

	protected parsePromptImages(opts?: {
		strict?: boolean;
		errorMessage?: string;
	}): Array<{ base64: string; mediaType: string }> {
		const images: Array<{ base64: string; mediaType: string }> = [];
		for (const image of this.config.images ?? []) {
			const parsed = parseBase64DataUrl(image);
			if (!parsed) {
				if (opts?.strict) {
					throw new Error(opts.errorMessage ?? 'Invalid image payload');
				}
				continue;
			}
			images.push(parsed);
		}
		return images;
	}
}

export abstract class ChildNativeTurnBase<
	Ctx extends NativeTurnContext = NativeTurnContext,
> extends NativeTurnBase<Ctx> {
	protected turn!: TurnHandle;

	protected startChildProcess(options: StartChildProcessOptions): TurnHandle {
		const { config } = this;
		const { sessionId } = config;
		const spawnPlan =
			options.spawnPlan ??
			planSpawnShell(options.command, options.args, {
				runInShell: config.runInShell,
				shell: config.shell,
			});
		const env =
			options.env ??
			buildChildProcessEnv(
				config.customEnvVars,
				options.isResuming ?? !!config.agentSessionId,
				config.shellEnvVars,
				config.extraPathDirs,
				config.isCueRun ? 'cue' : config.querySource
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
				...(options.onLine ? { onLine: options.onLine } : {}),
				onStderr:
					options.onStderr ?? ((text) => this.ctx.stderrHandler.handleData(sessionId, text)),
				onStdinError:
					options.onStdinError ??
					((error) =>
						logger.debug(`${this.logTag} stdin error`, this.logContext, {
							sessionId,
							error: String(error),
						})),
			},
			{
				stopGraceMs: INTERACTIVE_STOP_GRACE_MS,
				keepStdinOpen: true,
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				sessionId,
				label: options.label,
			}
		);
		this.managedProcess.pid = this.turn.pid ?? -1;
		if (options.attachChildProcess) {
			this.managedProcess.childProcess = this.turn.child;
		}
		return this.turn;
	}

	protected finishIfCancelled(): boolean {
		if (!this.cancelled) return false;
		this.finish(0);
		this.turn.child.stdin?.end();
		return true;
	}

	protected stopChildForInterrupt(label = 'interrupt'): void {
		stopProcess(
			{ child: this.turn.child },
			{
				from: 'interrupt',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				sessionId: this.config.sessionId,
				label,
			}
		);
	}

	protected stopChildForKill(
		options?: { sync?: boolean; shutdown?: boolean },
		label = 'kill'
	): void {
		stopProcess(
			{ child: this.turn.child },
			{
				from: 'terminate',
				upTo: options?.shutdown ? 'terminate' : 'kill',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				immediate: options?.shutdown,
				blocking: options?.sync,
				sessionId: this.config.sessionId,
				label,
			}
		);
	}

	protected stopChildForTerminate(label: string): void {
		stopProcess(
			{ child: this.turn.child },
			{
				from: 'terminate',
				graceMs: INTERACTIVE_STOP_GRACE_MS,
				sessionId: this.config.sessionId,
				label,
			}
		);
	}

	protected handleChildExit(exit: TurnExit, opts?: HandleChildExitOptions): void {
		this.closed.resolve();
		opts?.onBeforeExit?.();
		if (this.finished || this.isSuperseded()) return;
		if (!this.promptSent && opts?.onPrePromptExit) {
			opts.onPrePromptExit(
				exit.spawnError ??
					new Error(`${opts.prePromptErrorLabel ?? 'Child'} exited with code ${exit.exitCode}`)
			);
			return;
		}
		this.finish(this.cancelled ? 0 : (exit.exitCode ?? 1));
	}
}
