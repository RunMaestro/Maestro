import { EventEmitter } from 'events';
import type * as acp from '@agentclientprotocol/sdk';
import type {
	ClientConnection,
	PromptResponse,
	SessionNotification,
} from '@agentclientprotocol/sdk';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import type { TurnExit } from '../../../shared/maestro-lib/run/start-turn';
import {
	AcpAgentEventTranslator,
	type AcpEventTranslator,
	createAcpEventTranslator,
} from '../../../shared/maestro-lib/harness/acp/events';
import { acpImageBlocks } from '../../../shared/maestro-lib/harness/acp/prompt';
import {
	acpMcpLocalOnlyNotice,
	acpMcpRefusedNotice,
	assertAcpDirectoryRoots,
	reachableAcpMcpServers,
} from '../../../shared/maestro-lib/harness/acp/workspace';
import { AcpSessionRecord } from '../../../shared/maestro-lib/harness/acp/session-record';
import {
	acpAgentSupport,
	AcpSetupError,
	ACP_INITIALIZE_TIMEOUT_MS,
	ACP_SESSION_TIMEOUT_MS,
	assertAcpProtocolVersion,
	assertAcpResumeSupported,
	cancelAcpPrompt,
	connectAcpClient,
	initializeAcpAgent,
	isAcpTurnRefusal,
	openAcpSession,
	submitAcpPrompt,
	type SendAcpPrompt,
	type AcpSdk,
} from '../../../shared/maestro-lib/harness/acp/client';
import {
	applyAcpNamedMode,
	applyAcpTurnMode,
	type AcpTurnGuard,
} from '../../../shared/maestro-lib/harness/acp/session-mode';
import {
	acpModelSelection,
	applyAcpTurnSelection,
} from '../../../shared/maestro-lib/harness/acp/session-selection';
import { endAcpAgent } from '../../../shared/maestro-lib/harness/acp/end-agent';
import { stopAcpRemote } from '../../../shared/maestro-lib/harness/acp/ssh-launch';
import {
	ACP_NO_COMMAND_MESSAGE,
	acpContextLostNotice,
	AcpLaunchRecord,
	describeAcpFailure,
} from '../../../shared/maestro-lib/harness/acp/failure';
import {
	cliTransportRefusal,
	isNativeOnlyProvider,
} from '../../../shared/maestro-lib/providers/native-control';
import { SSH_CONNECTION_FAILED_EXIT_CODE } from '../../../shared/sshConnection';
import type { AgentError } from '../../../shared/types';
import { embedSystemPromptInPrompt } from '../../../shared/embeddedSystemPrompt';
import { appendToBuffer } from '../utils/bufferUtils';
import { trackAcpAgent } from '../utils/liveAcpAgents';
import {
	askAcpPermission,
	type AcpPermissionOwner,
} from '../../../shared/maestro-lib/harness/acp/interactions';
import { harnessInteractionBroker } from '../../harness-control/integration';
import { forgetAcpHistory } from '../../storage/acp-history-cache';
import type {
	HarnessControlCapabilities,
	HarnessInteractionCancelReason,
} from '../../../shared/harness-control/types';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { DEFAULT_QUERY_SOURCE } from '../../../shared/querySource';
import {
	STEERING_TURN_FINISHED_DETAIL,
	type SteeringResultFrame,
} from '../../../shared/chatSteering';
import {
	selectsOverAcpProtocol,
	steersByAcpPrompt,
} from '../../../shared/maestro-lib/providers/native-control';
import { warmAcpSessionManager, type WarmAcpLease } from './WarmAcpSessionManager';
import {
	ChildNativeTurnBase,
	createManagedStreamProcess,
	createNativeTurnContext,
	spawnWithStandardFallback,
	type HandleRunErrorOptions,
	type NativeTurnContext,
	type RunErrorReport,
} from './NativeTurnBase';

const LOG_CONTEXT = 'AcpServer';

interface AcpTurnContext extends NativeTurnContext {
	clientVersion: string;
}

export class AcpServerSpawner {
	private readonly context: AcpTurnContext;

	constructor(
		processes: Map<string, ManagedProcess>,
		emitter: EventEmitter,
		bufferManager: DataBufferManager,
		private readonly fallbackToCli: (config: ProcessConfig) => SpawnResult,
		options: { clientVersion?: string } = {}
	) {
		this.context = {
			...createNativeTurnContext(processes, emitter, bufferManager, fallbackToCli),
			clientVersion: options.clientVersion ?? '0.0.0',
		};
	}

	spawn(config: ProcessConfig): SpawnResult {
		if (!config.nativeAcpArgs) {
			const refusal = cliTransportRefusal(config.toolType);
			return refusal ? { pid: -1, success: false, error: refusal } : this.fallbackToCli(config);
		}
		if (isNativeOnlyProvider(config.toolType) && !config.command.trim()) {
			return this.refuseWithoutCommand(config);
		}
		return spawnWithStandardFallback(config, 'ACP Standard mode', this.fallbackToCli, () => {
			if (config.ompWorkbenchWarmRpc === true || config.persistentNativeProcess === true) {
				return new WarmAcpTurn(this.context, config).start();
			}
			return new AcpTurn(this.context, config).start();
		});
	}

	private refuseWithoutCommand(config: ProcessConfig): SpawnResult {
		this.context.emitter.emit('agent-error', config.sessionId, {
			type: 'unknown',
			message: ACP_NO_COMMAND_MESSAGE,
			recoverable: true,
			agentId: config.toolType,
			sessionId: config.sessionId,
			timestamp: Date.now(),
		} satisfies AgentError);
		return { pid: -1, success: false };
	}
}

abstract class AcpTurnBase extends ChildNativeTurnBase<AcpTurnContext> {
	protected readonly logContext = LOG_CONTEXT;
	private translator: AcpEventTranslator = createAcpEventTranslator(this.config.toolType);
	/** What the open session told outside its answers. Only `acp` keeps one. */
	private record?: AcpSessionRecord;
	private reported?: AcpSessionRecord['observed'];
	/** What to tell the user before the answer, once the transcript of this turn has begun. */
	protected readonly notices: string[] = [];
	protected providerSessionId?: string;
	protected capabilities: HarnessControlCapabilities;
	/** True for `acp`: a failure ends the turn, because there is no other transport. */
	protected readonly nativeOnly: boolean;
	/** What the agent's process showed. Explains a failure. */
	protected launch = new AcpLaunchRecord(this.config.acpSsh);
	/** Sends one `session/prompt` on the open session; unset until the turn's own prompt goes out. */
	private sendPrompt?: SendAcpPrompt;
	/** The prompt whose answer ends this turn: the turn's own, or the newest steer. */
	private activePrompt?: Promise<PromptResponse>;
	/** Settles when the newest steer has its verdict. */
	private lastSteer: Promise<unknown> = Promise.resolve();

	constructor(
		ctx: AcpTurnContext,
		config: ProcessConfig,
		capabilityOverrides?: Pick<HarnessControlCapabilities, 'modelSwitch' | 'modeSwitch'>
	) {
		super(ctx, config);
		this.nativeOnly = isNativeOnlyProvider(config.toolType);
		this.capabilities = {
			protocol: 'acp',
			protocolVersion: '1',
			steering: steersByAcpPrompt(config.toolType) ? 'in-turn' : 'none',
			permissionRequests: true,
			questions: false,
			elicitations: false,
			modelSwitch: capabilityOverrides?.modelSwitch ?? false,
			modeSwitch: capabilityOverrides?.modeSwitch ?? false,
			imagePrompts: false,
			resume: false,
		};
		this.managedProcess = createManagedStreamProcess(config, {
			useAcpOutputParser: true,
			sdkController: {
				interrupt: () => this.interrupt(),
				kill: (options) => this.kill(options),
			},
			harnessControl: {
				closed: this.closed.promise,
				getCapabilities: () => this.capabilities,
				steer: (request) => this.steer(request),
				interrupt: async () => this.interrupt(),
				close: async (options) => this.kill(options),
			},
			extra: config.acpSsh && {
				sshRemoteId: config.acpSsh.remote.id,
				sshRemoteHost: config.acpSsh.remote.host,
				sshRemoteCommand: config.acpSsh.remoteCommandLine,
			},
		});
	}

	protected abstract onRunError(error: unknown): void;

	protected override describeRunError(error: unknown, prefix: string): RunErrorReport {
		if (!this.nativeOnly) return super.describeRunError(error, prefix);
		return describeAcpFailure(error, this.launch, {
			command: this.config.command,
			presetId: this.config.acpPresetId,
		});
	}

	/** End a turn whose steps threw. */
	protected async failRun(error: unknown): Promise<void> {
		if (this.nativeOnly) await this.launch.awaitExit(error);
		this.onRunError(error);
	}

	/**
	 * Report a failure. When ssh is what failed, end with its exit code: Maestro then checks
	 * whether the remote is down. Any other code would say that it answered.
	 */
	protected override handleRunError(error: unknown, options: HandleRunErrorOptions): void {
		super.handleRunError(error, {
			...options,
			onFinish: (code) =>
				this.finish(code !== 0 && this.launch.remoteLost ? SSH_CONNECTION_FAILED_EXIT_CODE : code),
		});
	}

	/**
	 * End an `acp` turn whose process is gone. An answer the process sent just before it
	 * ended can still be on its way through the reader, so that answer goes first.
	 */
	protected failOnExit(exit: TurnExit): void {
		setImmediate(() => this.onRunError(exit.spawnError ?? new Error('ACP process ended')));
	}

	/**
	 * ACP agents log to stderr. For a provider known only by its command, a log line is
	 * never an error by itself: the protocol reports errors.
	 */
	protected handleStderr(text: string): void {
		if (!this.nativeOnly) {
			this.ctx.stderrHandler.handleData(this.config.sessionId, text);
			return;
		}
		this.managedProcess.stderrBuffer = appendToBuffer(this.managedProcess.stderrBuffer ?? '', text);
	}

	/**
	 * Who answers a permission request now, and how. Read for each request, because one
	 * process serves turns in different permission modes. A stopped `acp` turn has nobody:
	 * the protocol wants every request cancelled from then on.
	 */
	protected permissionOwner(): AcpPermissionOwner | undefined {
		const { config } = this;
		if (this.nativeOnly && (this.cancelled || this.finished)) return undefined;
		return {
			sessionId: config.sessionId,
			tabId: config.tabId,
			spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
			provider: config.toolType,
			...(this.nativeOnly
				? {
						policy: {
							mode: config.permissionMode ?? 'standard',
							attended:
								(config.acpTurnAudience ?? 'user') === 'user' &&
								(config.querySource ?? DEFAULT_QUERY_SOURCE) === 'user',
						},
					}
				: {}),
		};
	}

	/** Take back what this turn still asks the user. An agent waits for that answer to stop. */
	protected withdrawPermissions(reason?: HarnessInteractionCancelReason): void {
		if (!this.nativeOnly) return;
		harnessInteractionBroker.closeSession(
			this.config.sessionId,
			this.managedProcess.spawnGeneration,
			reason
		);
	}

	protected override onBeforeFinish(): void {
		this.withdrawPermissions();
		if (this.nativeOnly) forgetAcpHistory(this.config.acpSsh?.cwd ?? this.config.cwd);
	}

	/** Set the mode this turn needs. The other providers were started in theirs. */
	protected async applyMode(
		sdk: AcpSdk,
		connection: ClientConnection,
		sessionId: string,
		record: AcpSessionRecord | undefined
	): Promise<AcpTurnGuard | undefined> {
		if (!record) return undefined;
		try {
			return await applyAcpTurnMode(sdk, connection, {
				sessionId,
				record,
				readOnly: this.config.permissionMode === 'readonly',
				presetId: this.config.acpPresetId,
				limitMs: ACP_SESSION_TIMEOUT_MS,
			});
		} catch (error) {
			// Few agents have a read-only mode. A turn of Maestro's own then goes on without
			// it, and `permissionOwner()` still denies each thing the agent asks to do. An agent
			// that offers the mode and does not enter it is refused, as in every other turn.
			const noMode = error instanceof AcpSetupError && error.problem === 'read-only-unknown';
			if (noMode && this.config.acpTurnAudience === 'maestro') return undefined;
			throw error;
		}
	}

	/** Set the model and effort this turn asks for. What it cannot have is told in the transcript. */
	protected async applySelection(
		sdk: AcpSdk,
		connection: ClientConnection,
		sessionId: string,
		record: AcpSessionRecord
	): Promise<void> {
		const { toolType, acpModeId, acpPresetId: presetId } = this.config;
		const agentName = this.nativeOnly ? undefined : getAgentDisplayName(toolType);
		const session = { sessionId, record, limitMs: ACP_SESSION_TIMEOUT_MS };
		if (acpModeId) {
			this.notices.push(...(await applyAcpNamedMode(sdk, connection, session, acpModeId)));
		}
		const notices = await applyAcpTurnSelection(sdk, connection, {
			...session,
			...acpModelSelection(toolType, this.config.modelId, this.config.effort),
			presetId,
			agentName,
		});
		this.notices.push(...notices);
	}

	protected abstract interrupt(): Promise<void>;
	protected abstract kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void>;

	protected promptText(): string {
		return this.config.prompt ?? '';
	}

	protected promptContent(): acp.ContentBlock[] {
		return [{ type: 'text', text: this.promptText() }, ...this.imageBlocks()];
	}

	private imageBlocks(): acp.ContentBlock[] {
		return acpImageBlocks(this.config.images, this.capabilities.imagePrompts);
	}

	/** Refuse an `acp` turn whose images cannot be sent, before it opens a session. */
	protected assertImagesDeliverable(): void {
		if (this.nativeOnly) this.imageBlocks();
	}

	/**
	 * The directories to open the session with. Refuses a turn whose grants the agent cannot
	 * keep to, before it opens a session. Another provider has no way to take them.
	 */
	protected directoryRoots(supported: boolean): string[] {
		const grants = this.config.sessionAdditionalDirectories;
		// Antigravity got them as launch arguments.
		if (this.config.toolType === 'antigravity') return [];
		if (this.nativeOnly || selectsOverAcpProtocol(this.config.toolType)) {
			return assertAcpDirectoryRoots(grants, supported);
		}
		if (grants?.length) {
			throw new Error('ACP native mode cannot preserve per-directory read/write grants');
		}
		return [];
	}

	protected handleSessionUpdate(notification: SessionNotification): void {
		if (this.isSuperseded() || !this.promptSent) return;
		if (this.providerSessionId && notification.sessionId !== this.providerSessionId) return;
		this.forwardLines(this.translator.handle(notification).lines);
		this.reportSession();
	}

	private forwardLines(lines: string[]): void {
		for (const line of lines) this.forwardLine(line);
	}

	/** Tell the host what this agent can do, each time its session shows something new. */
	private reportSession(): void {
		const observed = this.record?.observed;
		if (!observed || observed === this.reported) return;
		this.reported = observed;
		this.config.onAcpSession?.(this.launch.initialized, observed);
	}

	protected emitAcpInit(sessionId: string, agentInfo: unknown): void {
		this.forwardLine(
			JSON.stringify({
				type: 'acp.init',
				sessionId,
				agentInfo,
			})
		);
		for (const text of this.notices.splice(0)) {
			this.forwardLine(JSON.stringify({ type: 'acp.notice', sessionId, text }));
		}
	}

	protected async runPrompt(
		sdk: AcpSdk,
		connection: ClientConnection,
		sessionId: string,
		record?: AcpSessionRecord,
		guard?: AcpTurnGuard
	): Promise<void> {
		this.promptSent = true;
		if (record) {
			const translator = new AcpAgentEventTranslator(record, this.config.acpPresetId);
			this.translator = translator;
			this.record = record;
			this.forwardLines(translator.begin(sessionId).lines);
			this.reportSession();
		}
		const { events, exitCode, problem } = await submitAcpPrompt(sdk, connection, {
			sessionId,
			prompt: this.promptContent(),
			translator: this.translator,
			stopRequested: () => this.cancelled,
			guard,
			awaitAnswer: (send) => this.awaitNewestPrompt(send),
		});
		this.forwardLines(events.map((event) => JSON.stringify(event)));
		this.reportSession();
		// In a chat, the user reads the notice beside the answer. A turn with nobody there must
		// fail, or its caller takes an unfinished answer for a finished one.
		if (problem && (this.config.acpTurnAudience ?? 'user') !== 'user') {
			this.emitRunErrorReport({
				type: 'unknown',
				message: problem,
				recoverable: true,
				expected: true,
			});
			this.finish(1);
			return;
		}
		this.finish(exitCode);
	}

	/**
	 * Send the turn's prompt and wait for its answer. A steer replaces the active prompt, and
	 * the agent closes the one it replaced with an ordinary `end_turn`. Only the newest
	 * prompt's answer ends the turn.
	 */
	private async awaitNewestPrompt(send: SendAcpPrompt): Promise<PromptResponse> {
		this.sendPrompt = send;
		this.activePrompt = send(this.promptContent());
		let awaited: Promise<PromptResponse>;
		let result: PromptResponse;
		do {
			awaited = this.activePrompt;
			result = await awaited;
			// A rejection that arrives with this answer puts the prompt back once it is handled.
			await this.lastSteer;
		} while (awaited !== this.activePrompt);
		return result;
	}

	/**
	 * One steer at a time: a rejected one puts back the prompt it replaced, which is only
	 * right if no later steer has replaced it in turn.
	 */
	private steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		const verdict = this.lastSteer.then(() => this.sendSteer(request));
		this.lastSteer = verdict.catch(() => undefined);
		return verdict;
	}

	/**
	 * Steer the running turn by sending a second prompt into its session.
	 *
	 * ACP v1 defines no steering operation, so this runs only for a provider seen to fold
	 * the second prompt into the work in flight ({@link steersByAcpPrompt}). agy 1.6.7
	 * closes the first prompt as soon as the second arrives, lets the running command
	 * finish (or cancels a background wait), and answers the second. That early close is
	 * the evidence for `absorbed`.
	 */
	private async sendSteer({
		id,
		text,
	}: {
		id: string;
		text: string;
	}): Promise<SteeringResultFrame> {
		if (!steersByAcpPrompt(this.config.toolType)) {
			return {
				type: 'steering',
				id,
				verdict: 'refused',
				refusal: 'editor-unavailable',
				detail: 'ACP v1 does not define mid-turn steering.',
			};
		}
		const replaced = this.activePrompt;
		if (!this.sendPrompt || !replaced || this.finished || this.cancelled) {
			return {
				type: 'steering',
				id,
				verdict: 'refused',
				refusal: 'not-running',
				detail:
					this.finished || this.cancelled
						? STEERING_TURN_FINISHED_DETAIL
						: 'the turn is still starting',
			};
		}
		const steered = this.sendPrompt([{ type: 'text', text }]);
		// Set before any await, so an answer to the replaced prompt cannot end the turn first.
		this.activePrompt = steered;
		const rejection = await Promise.race([
			replaced.then(() => null),
			steered.then(
				() => null,
				(error: unknown) => ({ error })
			),
		]);
		if (!rejection) return { type: 'steering', id, verdict: 'absorbed' };
		// The agent turned the steer down and the turn runs on: its own prompt ends it again.
		this.activePrompt = replaced;
		const { error } = rejection;
		return {
			type: 'steering',
			id,
			verdict: 'refused',
			refusal: 'editor-unavailable',
			detail: error instanceof Error ? error.message : String(error),
		};
	}
}

class AcpTurn extends AcpTurnBase {
	protected readonly logTag = '[AcpTurn]';
	private connection?: ClientConnection;

	constructor(ctx: AcpTurnContext, config: ProcessConfig) {
		super(ctx, config);
	}

	start(): SpawnResult {
		this.startChildProcess({
			command: this.config.command,
			args: this.config.nativeAcpArgs!,
			label: 'acp',
			onStderr: (text) => this.handleStderr(text),
		});
		this.launch.observe(this.turn);
		this.registerProcess();
		void this.turn.done.then((exit) => {
			if (this.nativeOnly) {
				this.closed.resolve();
				this.failOnExit(exit);
				return;
			}
			this.handleChildExit(exit, {
				onBeforeExit: () => this.connection?.close(),
				prePromptErrorLabel: 'ACP child',
				onPrePromptExit: (error) => this.onRunError(error),
			});
		});
		void this.run().catch((error) => this.failRun(error));
		return { pid: this.managedProcess.pid, success: true };
	}

	private async run(): Promise<void> {
		const sdk = await import('@agentclientprotocol/sdk');
		const { config } = this;
		const { child } = this.turn;
		const record = this.nativeOnly ? new AcpSessionRecord(config.agentSessionId) : undefined;
		// What the session offers, for a provider whose launch names no model, effort or mode.
		const offers =
			record ??
			(selectsOverAcpProtocol(config.toolType)
				? new AcpSessionRecord(config.agentSessionId)
				: undefined);
		this.connection = connectAcpClient(
			sdk,
			child,
			'maestro',
			{
				onPermission: (request, signal) =>
					askAcpPermission(
						harnessInteractionBroker,
						request,
						this.permissionOwner(),
						this.providerSessionId,
						signal
					),
				onSessionUpdate: (notification) => {
					offers?.observe(notification);
					this.handleSessionUpdate(notification);
				},
			},
			config.acpSsh
		);
		const initialized = await initializeAcpAgent(
			sdk,
			this.connection,
			{ name: 'maestro', version: this.ctx.clientVersion },
			this.nativeOnly ? ACP_INITIALIZE_TIMEOUT_MS : undefined
		);
		this.launch.initialized = initialized;
		if (this.finishIfCancelled()) return;
		assertAcpProtocolVersion(initialized);
		const support = acpAgentSupport(initialized);
		const { loadSession, imagePrompts } = support;
		const canResume = this.nativeOnly && support.resumeSession;
		this.capabilities = {
			...this.capabilities,
			agentVersion: initialized.agentInfo?.version,
			resume: loadSession || canResume,
			imagePrompts,
		};
		this.assertImagesDeliverable();
		const additionalDirectories = this.directoryRoots(support.additionalDirectories);
		const mcp = await config.openAcpMcpServers?.();
		if (mcp) void this.turn.done.then(() => mcp.dispose());
		if (this.finishIfCancelled()) return;
		const mcpServers = reachableAcpMcpServers(mcp?.servers ?? [], support);
		if (mcp?.unreachable?.length) {
			this.notices.push(acpMcpLocalOnlyNotice(mcp.unreachable, config.acpPresetId));
		}
		const { sessionId, response, mcpServersRefused } = await openAcpSession(sdk, this.connection, {
			...this.launch.workspace(config.cwd, additionalDirectories),
			resumeSessionId: config.agentSessionId,
			loadSession,
			resumeSession: canResume,
			mcpServers,
			limitMs: this.nativeOnly ? ACP_SESSION_TIMEOUT_MS : undefined,
		});
		if (mcpServersRefused) this.notices.push(acpMcpRefusedNotice(mcpServers, config.acpPresetId));
		offers?.open(sessionId, response);
		if (this.finishIfCancelled()) return;
		this.providerSessionId = sessionId;
		const guard = await this.applyMode(sdk, this.connection, sessionId, record);
		if (this.finishIfCancelled()) return;
		if (offers) await this.applySelection(sdk, this.connection, sessionId, offers);
		if (this.finishIfCancelled()) return;
		this.emitAcpInit(sessionId, initialized.agentInfo);
		if (this.finishIfCancelled()) return;
		await this.runPrompt(sdk, this.connection, sessionId, record, guard);
		if (!this.nativeOnly) {
			child.stdin?.end();
			return;
		}
		// The turn is over for `ProcessManager`, so nothing else would stop an agent that stays.
		trackAcpAgent(this.turn, () => void this.kill({ sync: true, shutdown: true }));
		endAcpAgent(this.turn, () => {
			this.stopChildForTerminate('answered');
			this.stopRemote();
		});
	}

	protected override async interrupt(): Promise<void> {
		this.cancelled = true;
		void this.cancelNative();
		this.withdrawPermissions('cancelled');
		this.stopChildForInterrupt();
		this.stopRemote();
	}

	protected override async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		void this.cancelNative();
		this.withdrawPermissions('cancelled');
		this.stopChildForKill(options);
		this.stopRemote();
	}

	private stopRemote(): void {
		stopAcpRemote(this.launch, this.config.sessionId);
	}

	private async cancelNative(): Promise<void> {
		if (!this.connection || !this.providerSessionId) return;
		try {
			const sdk = await import('@agentclientprotocol/sdk');
			await cancelAcpPrompt(sdk, this.connection, this.providerSessionId);
		} catch {
			// The process stop ladder remains authoritative after a transport failure.
		}
	}

	protected override onRunError(error: unknown): void {
		this.handleRunError(error, {
			errorPrefix: 'ACP transport error',
			onBeforeFallback: () => this.stopChildForTerminate('fallback'),
			onBeforeError: () => {
				this.stopChildForTerminate('error');
				this.stopRemote();
			},
		});
	}
}

/**
 * Persistent warm-process ACP v1 turn backed by {@link warmAcpSessionManager}.
 *
 * Used by every `acp` chat tab, and by Antigravity (`agy acp --stdio`), Grok, Qwen3-Coder,
 * and Factory Droid when Workbench warm sessions are active: keeps one ACP process alive per tab
 * across turns, preserves pre-prompt `available_commands_update`, live `plan`,
 * modes, models, and config options, and treats Stop as non-destructive
 * `session/cancel`.
 */
class WarmAcpTurn extends AcpTurnBase {
	protected readonly logTag = '[WarmAcpTurn]';
	private lease?: WarmAcpLease;
	private killRequested = false;
	/** The tab's conversation could not be reopened, so this turn begins a new one. */
	private startedOver = false;
	private killOptions?: { sync?: boolean; shutdown?: boolean };

	constructor(ctx: AcpTurnContext, config: ProcessConfig) {
		super(ctx, config, { modelSwitch: true, modeSwitch: true });
	}

	start(): SpawnResult {
		this.registerProcess();
		void this.run().catch((error) => this.failRun(error));
		return { pid: this.managedProcess.pid, success: true };
	}

	private async run(): Promise<void> {
		const { config } = this;
		const { lease } = await warmAcpSessionManager.acquire(
			config,
			{
				sessionId: config.sessionId,
				tabId: config.tabId,
				spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
				toolType: config.toolType,
				onNotification: (notification) => this.handleSessionUpdate(notification),
				permissionOwner: () => this.permissionOwner(),
				onStderr: (text) => this.handleStderr(text),
				onChildExit: (exit) => this.onWarmChildExit(exit),
				launch: this.launch,
			},
			this.ctx.clientVersion
		);
		this.lease = lease;
		this.launch = lease.launch;
		this.managedProcess.pid = lease.turn.pid ?? -1;
		this.capabilities = {
			...this.capabilities,
			agentVersion: lease.initialized?.agentInfo?.version,
			resume: lease.supportsLoadSession || lease.supportsResumeSession,
			imagePrompts: lease.supportsImagePrompts,
		};
		if (await this.cleanupIfCancelled()) return;
		this.assertImagesDeliverable();

		const additionalDirectories = this.directoryRoots(lease.supportsAdditionalDirectories);
		const needsLoadSession =
			Boolean(config.agentSessionId) && lease.providerSessionId !== config.agentSessionId;
		if (needsLoadSession && !lease.supportsLoadSession && !lease.supportsResumeSession) {
			// `acp` has no other transport that could still hold the conversation.
			if (this.nativeOnly) this.startedOver = true;
			else assertAcpResumeSupported(false);
		}

		const providerSessionId = await warmAcpSessionManager.ensureSession(
			lease,
			this.startedOver ? { ...config, agentSessionId: undefined } : config,
			additionalDirectories
		);
		if (await this.cleanupIfCancelled()) return;
		this.providerSessionId = providerSessionId;

		const sdk = await import('@agentclientprotocol/sdk');
		if (!lease.record) {
			await warmAcpSessionManager.applyTurnSelection(lease, config);
			if (await this.cleanupIfCancelled()) return;
		}
		const guard = await this.applyMode(sdk, lease.connection, providerSessionId, lease.record);
		if (lease.record?.mode.current) {
			lease.liveState = { ...lease.liveState, currentModeId: lease.record.mode.current };
		}
		if (await this.cleanupIfCancelled()) return;
		// The renderer says so itself when the session id changes. An agent that counts its
		// sessions per process can give the new one the old id, which looks like a resume.
		if (this.startedOver && providerSessionId === config.agentSessionId) {
			this.notices.push(acpContextLostNotice(config.acpPresetId));
		}
		this.notices.push(...lease.notices.splice(0));
		if (lease.record) {
			await this.applySelection(sdk, lease.connection, providerSessionId, lease.record);
			if (await this.cleanupIfCancelled()) return;
		}

		this.emitAcpInit(providerSessionId, lease.initialized?.agentInfo);

		await this.runPrompt(sdk, lease.connection, providerSessionId, lease.record, guard);
	}

	/** A resumed turn carries no system prompt, because its conversation already has it. */
	protected override promptText(): string {
		const { appendSystemPrompt } = this.config;
		const prompt = super.promptText();
		return this.startedOver && appendSystemPrompt
			? embedSystemPromptInPrompt(appendSystemPrompt, prompt)
			: prompt;
	}

	private async cleanupIfCancelled(): Promise<boolean> {
		if (!this.cancelled && !this.finished) return false;
		if (this.lease && !this.lease.closed) {
			if (this.killRequested || !this.lease.providerSessionId) {
				await warmAcpSessionManager.closeLease(this.lease, {
					sync: this.killOptions?.sync,
					shutdown: this.killOptions?.shutdown,
					reason: this.killRequested ? 'kill-during-startup' : 'cancelled-during-startup',
				});
			} else {
				warmAcpSessionManager.release(this.lease);
			}
		}
		if (!this.finished) {
			this.finish(0);
		}
		return true;
	}

	protected override async interrupt(): Promise<void> {
		this.cancelled = true;
		if (!this.lease || this.lease.closed) {
			this.finish(0);
			return;
		}
		// Its session is still opening. The next message must not get this process: both would
		// wait for that session, and the end of this turn would then release the other one's.
		if (this.nativeOnly && !this.lease.providerSessionId) {
			await warmAcpSessionManager.closeLease(this.lease, { reason: 'cancelled-during-startup' });
			this.finish(0);
			return;
		}
		const stopping = warmAcpSessionManager.abortActiveTurn(this.lease, this.closed.promise);
		this.withdrawPermissions('cancelled');
		await stopping;
		if (!this.finished) {
			this.finish(0);
		}
	}

	protected override async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		this.killRequested = true;
		this.killOptions = options;
		// Before the lease closes, because the answer goes out on its connection.
		this.withdrawPermissions('cancelled');
		if (this.lease) {
			await warmAcpSessionManager.closeLease(this.lease, {
				sync: options?.sync,
				shutdown: options?.shutdown,
				reason: 'kill',
			});
		}
		if (!this.finished) {
			this.finish(0);
		}
	}

	protected override onRunError(error: unknown): void {
		const closeOpenLease = () => {
			if (this.lease && !this.lease.closed) {
				void warmAcpSessionManager.closeLease(this.lease, { reason: 'run-error' });
			}
		};
		// A refused turn sent nothing, so the process keeps its conversation. One that this
		// turn just started over holds none, and the next turn must say so again.
		const keepLease =
			isAcpTurnRefusal(error) && !this.startedOver && this.lease?.providerSessionId !== undefined;
		this.handleRunError(error, {
			errorPrefix: 'Warm ACP transport error',
			onCancelled: () => {
				void this.cleanupIfCancelled();
			},
			onBeforeFallback: closeOpenLease,
			onBeforeError: keepLease ? undefined : closeOpenLease,
			resolveClosedOnFallback: true,
			fallbackLogMessage: '[WarmAcpTurn] Warm ACP setup failed; falling back to current transport',
			fallbackLogExtra: { provider: this.config.toolType },
		});
	}

	private onWarmChildExit(exit: TurnExit): void {
		if (this.finished || this.isSuperseded()) return;
		if (this.nativeOnly) {
			this.failOnExit(exit);
			return;
		}
		if (!this.promptSent) {
			this.onRunError(
				exit.spawnError ?? new Error(`Warm ACP child exited with code ${exit.exitCode}`)
			);
			return;
		}
		this.finish(this.cancelled ? 0 : (exit.exitCode ?? 1));
	}

	protected override onBeforeFinish(): void {
		super.onBeforeFinish();
		if (this.lease && !this.lease.closed) {
			warmAcpSessionManager.release(this.lease);
		}
		this.closed.resolve();
	}
}
