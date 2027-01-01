import { EventEmitter } from 'events';
import { acpStdioStream } from './acp-stdio';
import type * as acp from '@agentclientprotocol/sdk';
import type {
	ClientConnection,
	InitializeResponse,
	PromptResponse,
	SessionNotification,
} from '@agentclientprotocol/sdk';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import type { TurnExit } from '../../../shared/maestro-lib/run/start-turn';
import { AcpEventTranslator } from '../../../shared/maestro-lib/harness/acp/events';
import {
	acpPermissionOpenRequest,
	acpPermissionResponse,
} from '../../../shared/maestro-lib/harness/acp/interactions';
import { harnessInteractionBroker } from '../../harness-control/integration';
import type { HarnessControlCapabilities } from '../../../shared/harness-control/types';
import {
	STEERING_TURN_FINISHED_DETAIL,
	type SteeringResultFrame,
} from '../../../shared/chatSteering';
import { steersByAcpPrompt } from '../../../shared/maestro-lib/providers/native-control';
import { warmAcpSessionManager, type WarmAcpLease } from './WarmAcpSessionManager';
import {
	ChildNativeTurnBase,
	createManagedStreamProcess,
	createNativeTurnContext,
	spawnWithStandardFallback,
	type NativeTurnContext,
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
		if (!config.nativeAcpArgs) return this.fallbackToCli(config);
		return spawnWithStandardFallback(config, 'ACP Standard mode', this.fallbackToCli, () => {
			if (config.ompWorkbenchWarmRpc === true) {
				return new WarmAcpTurn(this.context, config).start();
			}
			return new AcpTurn(this.context, config).start();
		});
	}
}

abstract class AcpTurnBase extends ChildNativeTurnBase<AcpTurnContext> {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly translator = new AcpEventTranslator();
	protected providerSessionId?: string;
	protected capabilities: HarnessControlCapabilities;
	/** Sends one `session/prompt` on the open session; unset until the turn's own prompt goes out. */
	private sendPrompt?: (prompt: acp.ContentBlock[]) => Promise<PromptResponse>;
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
		});
	}

	protected abstract interrupt(): Promise<void>;
	protected abstract kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void>;

	protected promptContent(): acp.ContentBlock[] {
		const content: acp.ContentBlock[] = [{ type: 'text', text: this.config.prompt ?? '' }];
		if ((this.config.images?.length ?? 0) > 0) {
			if (!this.capabilities.imagePrompts) {
				throw new Error('ACP agent does not advertise image prompt support');
			}
			const images = this.parsePromptImages({
				strict: true,
				errorMessage: 'ACP agent does not advertise image prompt support',
			});
			for (const parsed of images) {
				content.push({ type: 'image', data: parsed.base64, mimeType: parsed.mediaType });
			}
		}
		return content;
	}

	protected handleSessionUpdate(notification: SessionNotification): void {
		if (this.isSuperseded() || !this.promptSent) return;
		if (this.providerSessionId && notification.sessionId !== this.providerSessionId) return;
		for (const line of this.translator.handle(notification).lines) {
			this.forwardLine(line);
		}
	}

	protected emitAcpInit(sessionId: string, agentInfo: unknown): void {
		this.forwardLine(
			JSON.stringify({
				type: 'acp.init',
				sessionId,
				agentInfo,
			})
		);
	}

	protected async submitAcpPrompt(
		acpMod: typeof acp,
		connection: ClientConnection,
		sessionId: string
	): Promise<void> {
		this.promptSent = true;
		this.sendPrompt = (prompt) =>
			connection.agent.request(acpMod.methods.agent.session.prompt, { sessionId, prompt });
		this.activePrompt = this.sendPrompt(this.promptContent());
		// A steer replaces the active prompt, and the agent closes the one it replaced with an
		// ordinary `end_turn`. Only the newest prompt's answer ends the turn.
		let awaited: Promise<PromptResponse>;
		let result: PromptResponse;
		do {
			awaited = this.activePrompt;
			result = await awaited;
			// A rejection that arrives with this answer puts the prompt back once it is handled.
			await this.lastSteer;
		} while (awaited !== this.activePrompt);
		this.forwardLine(
			JSON.stringify({
				type: 'acp.result',
				sessionId,
				stopReason: result.stopReason,
				text: this.translator.finalText,
			})
		);
		this.finish(result.stopReason === 'end_turn' || result.stopReason === 'cancelled' ? 0 : 1);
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
		});
		this.registerProcess();
		void this.turn.done.then((exit) =>
			this.handleChildExit(exit, {
				onBeforeExit: () => this.connection?.close(),
				prePromptErrorLabel: 'ACP child',
				onPrePromptExit: (error) => this.onRunError(error),
			})
		);
		void this.run().catch((error) => this.onRunError(error));
		return { pid: this.managedProcess.pid, success: true };
	}

	private async run(): Promise<void> {
		const acpMod = await import('@agentclientprotocol/sdk');
		const { config } = this;
		const child = this.turn.child;
		if (!child.stdin || !child.stdout) throw new Error('ACP child requires stdin and stdout');
		const stream = acpStdioStream(child);
		const connectionStream = acpMod.ndJsonStream(stream.writable, stream.readable);
		const app = acpMod
			.client({ name: 'maestro' })
			.onRequest(acpMod.methods.client.session.requestPermission, async ({ params }) => {
				if (this.providerSessionId && params.sessionId !== this.providerSessionId) {
					return { outcome: { outcome: 'cancelled' as const } };
				}
				const opened = harnessInteractionBroker.open(
					acpPermissionOpenRequest(params, {
						sessionId: config.sessionId,
						tabId: config.tabId,
						spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
						provider: config.toolType,
					})
				);
				return acpPermissionResponse(await opened.completion);
			})
			.onNotification(acpMod.methods.client.session.update, ({ params }) => {
				this.handleSessionUpdate(params);
			});
		this.connection = app.connect(connectionStream);
		const initialized = await this.connection.agent.request(acpMod.methods.agent.initialize, {
			protocolVersion: acpMod.PROTOCOL_VERSION,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
				terminal: false,
			},
			clientInfo: { name: 'maestro', version: this.ctx.clientVersion },
		});
		if (this.finishIfCancelled()) return;
		if (initialized.protocolVersion !== 1) {
			throw new Error(
				`ACP agent selected unsupported protocol version ${initialized.protocolVersion}`
			);
		}
		this.applyCapabilities(initialized);
		if ((config.sessionAdditionalDirectories?.length ?? 0) > 0) {
			throw new Error('ACP native mode cannot preserve per-directory read/write grants');
		}
		if (config.agentSessionId && initialized.agentCapabilities?.loadSession !== true) {
			throw new Error('ACP agent does not support resume; use the current transport');
		}
		const session = (
			config.agentSessionId && initialized.agentCapabilities?.loadSession === true
				? await this.connection.agent.request(acpMod.methods.agent.session.load, {
						sessionId: config.agentSessionId,
						cwd: config.cwd,
						mcpServers: [],
					})
				: await this.connection.agent.request(acpMod.methods.agent.session.new, {
						cwd: config.cwd,
						mcpServers: [],
					})
		) as {
			sessionId?: string;
		};
		if (this.finishIfCancelled()) return;
		this.providerSessionId = session?.sessionId ?? config.agentSessionId;
		if (!this.providerSessionId) throw new Error('ACP session did not return a session id');
		this.emitAcpInit(this.providerSessionId, initialized.agentInfo);
		if (this.finishIfCancelled()) return;
		await this.submitAcpPrompt(acpMod, this.connection, this.providerSessionId);
		child.stdin.end();
	}

	private applyCapabilities(initialized: InitializeResponse): void {
		this.capabilities = {
			...this.capabilities,
			agentVersion: initialized.agentInfo?.version,
			resume: initialized.agentCapabilities?.loadSession === true,
			imagePrompts: initialized.agentCapabilities?.promptCapabilities?.image === true,
		};
	}

	protected override async interrupt(): Promise<void> {
		this.cancelled = true;
		void this.cancelNative();
		this.stopChildForInterrupt();
	}

	protected override async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		void this.cancelNative();
		this.stopChildForKill(options);
	}

	private async cancelNative(): Promise<void> {
		if (!this.connection || !this.providerSessionId) return;
		try {
			const acpMod = await import('@agentclientprotocol/sdk');
			await this.connection.agent.notify(acpMod.methods.agent.session.cancel, {
				sessionId: this.providerSessionId,
			});
		} catch {
			// The process stop ladder remains authoritative after a transport failure.
		}
	}

	private onRunError(error: unknown): void {
		this.handleRunError(error, {
			errorPrefix: 'ACP transport error',
			onBeforeFallback: () => this.stopChildForTerminate('fallback'),
			onBeforeError: () => this.stopChildForTerminate('error'),
		});
	}
}

/**
 * Persistent warm-process ACP v1 turn backed by {@link warmAcpSessionManager}.
 *
 * Used by Antigravity (`agy acp --stdio`), Grok, Qwen3-Coder, and Factory Droid
 * when Workbench warm sessions are active: keeps one ACP process alive per tab
 * across turns, preserves pre-prompt `available_commands_update`, live `plan`,
 * modes, models, and config options, and treats Stop as non-destructive
 * `session/cancel`.
 */
class WarmAcpTurn extends AcpTurnBase {
	protected readonly logTag = '[WarmAcpTurn]';
	private lease?: WarmAcpLease;
	private killRequested = false;
	private killOptions?: { sync?: boolean; shutdown?: boolean };

	constructor(ctx: AcpTurnContext, config: ProcessConfig) {
		super(ctx, config, { modelSwitch: true, modeSwitch: true });
	}

	start(): SpawnResult {
		this.registerProcess();
		void this.run().catch((error) => this.onRunError(error));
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
				onStderr: (text) => this.ctx.stderrHandler.handleData(config.sessionId, text),
				onChildExit: (exit) => this.onWarmChildExit(exit),
			},
			this.ctx.clientVersion
		);
		this.lease = lease;
		this.managedProcess.pid = lease.turn.pid ?? -1;
		this.capabilities = {
			...this.capabilities,
			agentVersion: lease.initialized?.agentInfo?.version,
			resume: lease.supportsLoadSession,
			imagePrompts: lease.supportsImagePrompts,
		};
		if (await this.cleanupIfCancelled()) return;

		if (
			config.toolType !== 'antigravity' &&
			(config.sessionAdditionalDirectories?.length ?? 0) > 0
		) {
			throw new Error('ACP native mode cannot preserve per-directory read/write grants');
		}
		const needsLoadSession =
			Boolean(config.agentSessionId) && lease.providerSessionId !== config.agentSessionId;
		if (needsLoadSession && !lease.supportsLoadSession) {
			throw new Error('ACP agent does not support resume; use the current transport');
		}

		const providerSessionId = await warmAcpSessionManager.ensureSession(lease, config);
		if (await this.cleanupIfCancelled()) return;
		this.providerSessionId = providerSessionId;

		await warmAcpSessionManager.applyTurnSelection(lease, config);
		if (await this.cleanupIfCancelled()) return;

		this.emitAcpInit(providerSessionId, lease.initialized?.agentInfo);

		const acpMod = await import('@agentclientprotocol/sdk');
		await this.submitAcpPrompt(acpMod, lease.connection, providerSessionId);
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
		await warmAcpSessionManager.abortActiveTurn(this.lease, this.closed.promise);
		if (!this.finished) {
			this.finish(0);
		}
	}

	protected override async kill(options?: { sync?: boolean; shutdown?: boolean }): Promise<void> {
		this.cancelled = true;
		this.killRequested = true;
		this.killOptions = options;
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

	private onRunError(error: unknown): void {
		const closeOpenLease = () => {
			if (this.lease && !this.lease.closed) {
				void warmAcpSessionManager.closeLease(this.lease, { reason: 'run-error' });
			}
		};
		this.handleRunError(error, {
			errorPrefix: 'Warm ACP transport error',
			onCancelled: () => {
				void this.cleanupIfCancelled();
			},
			onBeforeFallback: closeOpenLease,
			onBeforeError: closeOpenLease,
			resolveClosedOnFallback: true,
			fallbackLogMessage: '[WarmAcpTurn] Warm ACP setup failed; falling back to current transport',
			fallbackLogExtra: { provider: this.config.toolType },
		});
	}

	private onWarmChildExit(exit: TurnExit): void {
		if (this.finished || this.isSuperseded()) return;
		if (!this.promptSent) {
			this.onRunError(
				exit.spawnError ?? new Error(`Warm ACP child exited with code ${exit.exitCode}`)
			);
			return;
		}
		this.finish(this.cancelled ? 0 : (exit.exitCode ?? 1));
	}

	protected override onBeforeFinish(): void {
		if (this.lease && !this.lease.closed) {
			warmAcpSessionManager.release(this.lease);
		}
		this.closed.resolve();
	}
}
