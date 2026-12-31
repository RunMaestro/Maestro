import { EventEmitter } from 'events';
import type {
	CopilotSession,
	ElicitationContext,
	PermissionRequest,
	SessionEvent,
} from '@github/copilot-sdk';
import { captureException } from '../../utils/sentry';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import { harnessInteractionBroker } from '../../harness-control/integration';
import { CopilotConnectionManager, type CopilotConnectionLease } from './CopilotConnectionManager';
import type { HarnessControlCapabilities } from '../../../shared/harness-control/types';
import type { SteeringResultFrame } from '../../../shared/chatSteering';
import { splitCopilotInput } from '../../../shared/copilotTokenUsage';
import {
	copilotElicitationQuestions,
	copilotElicitationResult,
} from '../../../shared/maestro-lib/harness/copilot/elicitation';
import {
	createManagedStreamProcess,
	createNativeTurnContext,
	NativeTurnBase,
	spawnWithStandardFallback,
	type NativeTurnContext,
} from './NativeTurnBase';

const LOG_CONTEXT = 'CopilotSdk';
interface CopilotUserInputRequest {
	question: string;
	choices?: string[];
	allowFreeform?: boolean;
}

interface CopilotTurnContext extends NativeTurnContext {
	connections: CopilotConnectionManager;
	leasesBySession: Map<string, CopilotConnectionLease>;
}

export class CopilotSdkSpawner {
	private readonly context: CopilotTurnContext;

	constructor(
		processes: Map<string, ManagedProcess>,
		emitter: EventEmitter,
		bufferManager: DataBufferManager,
		private readonly fallbackToCli: (config: ProcessConfig) => SpawnResult,
		connections = new CopilotConnectionManager()
	) {
		const leasesBySession = new Map<string, CopilotConnectionLease>();
		this.context = {
			...createNativeTurnContext(processes, emitter, bufferManager, fallbackToCli),
			connections,
			leasesBySession,
		};
	}

	closeAll(): Promise<void> {
		this.context.leasesBySession.clear();
		return this.context.connections.closeAll();
	}

	closeAgent(agentId: string): void {
		for (const [sessionId, lease] of this.context.leasesBySession) {
			if (lease.agentId === agentId) this.context.leasesBySession.delete(sessionId);
		}
		void this.context.connections.closeAgent(agentId).catch((error) => captureException(error));
	}

	closeSession(sessionId: string): boolean {
		const lease = this.context.leasesBySession.get(sessionId);
		if (!lease || lease.refs > 0 || lease.closed) return false;
		this.context.leasesBySession.delete(sessionId);
		void this.context.connections.close(lease).catch((error) => captureException(error));
		return true;
	}

	spawn(config: ProcessConfig): SpawnResult {
		if (config.toolType !== 'copilot-cli' || config.harnessControlMode !== 'native') {
			return this.fallbackToCli(config);
		}
		return spawnWithStandardFallback(config, 'Copilot native mode', this.fallbackToCli, () =>
			new CopilotTurn(this.context, config).start()
		);
	}
}

class CopilotTurn extends NativeTurnBase<CopilotTurnContext> {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly logTag = '[CopilotTurn]';
	private lease?: CopilotConnectionLease;
	private session?: CopilotSession;
	private unsubscribe?: () => void;
	private finalizing = false;
	private sawMessageDelta = false;
	private readonly capabilities: HarnessControlCapabilities = {
		protocol: 'copilot-sdk',
		protocolVersion: 'jsonrpc',
		steering: 'in-turn',
		permissionRequests: true,
		questions: true,
		elicitations: true,
		modelSwitch: true,
		modeSwitch: false,
		imagePrompts: false,
		resume: true,
	};

	constructor(ctx: CopilotTurnContext, config: ProcessConfig) {
		super(ctx, config);
		this.managedProcess = createManagedStreamProcess(config, {
			useAcpOutputParser: true,
			extra: { skipCopilotShutdownWait: true },
			sdkController: {
				interrupt: () => this.interrupt(),
				kill: () => this.close(),
			},
			harnessControl: {
				getCapabilities: () => this.capabilities,
				closed: this.closed.promise,
				steer: (request) => this.steer(request),
				interrupt: async () => this.interrupt(),
				close: async () => this.close(),
			},
		});
	}

	start(): SpawnResult {
		this.registerProcess();
		void this.run().catch((error) =>
			this.handleRunError(error, {
				errorPrefix: 'Copilot native transport error',
				onBeforeFallback: () => {
					if (this.lease) void this.ctx.connections.close(this.lease);
					this.ctx.leasesBySession.delete(this.config.sessionId);
				},
				onFinish: (code) => {
					void this.finishAsync(code);
				},
			})
		);
		return { pid: -1, success: true };
	}

	private async run(): Promise<void> {
		const { config } = this;
		if ((config.images?.length ?? 0) > 0) {
			throw new Error('Copilot native mode does not support image prompts yet');
		}
		const lease = await this.ctx.connections.acquire(config, {
			onPermissionRequest:
				config.permissionMode === 'full'
					? (request: PermissionRequest, invocation) =>
							import('@github/copilot-sdk').then(({ approveAll }) =>
								approveAll(request, invocation)
							)
					: config.permissionMode === 'readonly'
						? (request: PermissionRequest) => this.approveReadOnly(request)
						: (request: PermissionRequest) => this.approve(request),
			onUserInputRequest: (request: CopilotUserInputRequest) => this.answerQuestion(request),
			onElicitationRequest: (request: ElicitationContext) => this.answerElicitation(request),
		});
		if (this.cancelled || this.finished || this.isSuperseded()) {
			await this.ctx.connections.close(lease);
			await this.finishAsync(0);
			this.closed.resolve();
			return;
		}
		this.lease = lease;
		for (const [sessionId, current] of this.ctx.leasesBySession) {
			if (current === lease && sessionId !== config.sessionId) {
				this.ctx.leasesBySession.delete(sessionId);
			}
		}
		this.ctx.leasesBySession.set(config.sessionId, lease);
		this.session = lease.session;
		this.managedProcess.agentSessionId = this.session.sessionId;
		this.forwardLine(JSON.stringify({ type: 'acp.init', sessionId: this.session.sessionId }));
		this.unsubscribe = this.session.on((event) => this.onEvent(event));
		this.promptSent = true;
		await this.session.send({ prompt: config.prompt ?? '', mode: 'enqueue' });
	}

	private onEvent(event: SessionEvent): void {
		if (this.finished || this.isSuperseded()) return;
		switch (event.type) {
			case 'session.usage_info':
				this.forwardLine(
					JSON.stringify({
						type: 'acp.usage',
						usage: {
							contextUsed: event.data.currentTokens,
							contextWindow: event.data.tokenLimit,
						},
					})
				);
				return;
			case 'assistant.usage':
				this.forwardLine(
					JSON.stringify({
						type: 'acp.usage',
						usage: {
							...splitCopilotInput(event.data),
							outputTokens: event.data.outputTokens,
							reasoningTokens: event.data.reasoningTokens,
							contextWindow: event.data.maxPromptTokens,
							// `event.data.cost` is the premium-request multiplier, not dollars.
						},
					})
				);
				return;
			case 'assistant.message_delta':
				this.sawMessageDelta = true;
				this.forwardLine(JSON.stringify({ type: 'acp.text', text: event.data.deltaContent }));
				return;
			case 'assistant.message':
				if (!this.sawMessageDelta && event.data.content) {
					this.forwardLine(JSON.stringify({ type: 'acp.text', text: event.data.content }));
				}
				return;
			case 'tool.execution_start':
				this.forwardLine(
					JSON.stringify({
						type: 'acp.tool',
						toolCallId: event.data.toolCallId,
						toolName: event.data.toolName,
						state: { status: 'running', input: event.data.arguments },
					})
				);
				return;
			case 'tool.execution_complete':
				this.forwardLine(
					JSON.stringify({
						type: 'acp.tool',
						toolCallId: event.data.toolCallId,
						state: {
							status: event.data.success ? 'completed' : 'failed',
							output: event.data.result?.content ?? event.data.error,
						},
					})
				);
				return;
			case 'session.error':
				this.forwardLine(JSON.stringify({ type: 'acp.error', message: event.data.message }));
				return;
			case 'session.idle':
				this.sawMessageDelta = false;
				void this.finishAsync(0);
				return;
			default:
				this.forwardLine(JSON.stringify({ type: 'acp.system', update: event }));
		}
	}

	private approveReadOnly(request: PermissionRequest) {
		return request.kind === 'read'
			? ({ kind: 'approve-once' } as const)
			: ({ kind: 'reject', feedback: 'Read-only mode denies this operation.' } as const);
	}

	private async approve(request: PermissionRequest) {
		const opened = harnessInteractionBroker.open({
			sessionId: this.config.sessionId,
			tabId: this.config.tabId,
			spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
			kind: 'permission',
			provider: 'copilot-cli',
			title: `Copilot requests ${request.kind} permission`,
			detail:
				'fullCommandText' in request && typeof request.fullCommandText === 'string'
					? request.fullCommandText
					: undefined,
			toolName: request.kind,
			input: request as unknown as Record<string, unknown>,
			options: [
				{ optionId: 'allow', label: 'Allow once', kind: 'allow-once' },
				{ optionId: 'deny', label: 'Deny', kind: 'reject-once' },
			],
		});
		const resolution = await opened.completion;
		return resolution.outcome === 'selected' && resolution.optionId === 'allow'
			? ({ kind: 'approve-once' } as const)
			: ({ kind: 'reject', feedback: 'Denied by user.' } as const);
	}

	private async answerQuestion(request: CopilotUserInputRequest) {
		const opened = harnessInteractionBroker.open({
			sessionId: this.config.sessionId,
			tabId: this.config.tabId,
			spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
			kind: 'question',
			provider: 'copilot-cli',
			title: request.question,
			options: [],
			questions: [
				{
					id: 'answer',
					question: request.question,
					allowCustom: request.allowFreeform !== false,
					options: (request.choices ?? []).map((choice, index) => ({
						optionId: `choice-${index}`,
						label: choice,
						kind: 'choice' as const,
					})),
				},
			],
		});
		const resolution = await opened.completion;
		const answer = resolution.outcome === 'answers' ? resolution.answers.answer : undefined;
		const text = Array.isArray(answer) ? answer.join(', ') : answer || '';
		return {
			answer: text,
			wasFreeform: !(request.choices ?? []).includes(text),
		};
	}

	private async answerElicitation(request: ElicitationContext) {
		const questions = copilotElicitationQuestions(request);
		const opened = harnessInteractionBroker.open({
			sessionId: this.config.sessionId,
			tabId: this.config.tabId,
			spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
			kind: 'elicitation',
			provider: 'copilot-cli',
			title: request.message,
			options: [],
			questions,
		});
		const resolution = await opened.completion;
		return copilotElicitationResult(request, resolution);
	}

	private async steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		if (!this.session || this.finished) {
			return {
				type: 'steering',
				id: request.id,
				verdict: 'refused',
				refusal: 'not-running',
				detail: 'That turn has already finished, so there is nothing to steer.',
			};
		}
		try {
			await this.session.send({ prompt: request.text, mode: 'immediate' });
			return { type: 'steering', id: request.id, verdict: 'delivered' };
		} catch (error) {
			return {
				type: 'steering',
				id: request.id,
				verdict: 'unknown',
				detail: String(error),
			};
		}
	}

	private async interrupt(): Promise<void> {
		this.cancelled = true;
		void this.session?.abort().catch(() => undefined);
	}

	private async close(): Promise<void> {
		this.cancelled = true;
		void this.session?.abort().catch(() => undefined);
		if (this.lease) await this.ctx.connections.close(this.lease);
		this.ctx.leasesBySession.delete(this.config.sessionId);
		this.closed.resolve();
		await this.finishAsync(0);
	}

	private async finishAsync(code: number): Promise<void> {
		if (this.finalizing) return this.closed.promise;
		this.finalizing = true;
		this.finished = true;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (this.lease) this.ctx.connections.release(this.lease);
		await this.ctx.exitHandler.handleExit(this.config.sessionId, code, this.managedProcess);
	}
}
