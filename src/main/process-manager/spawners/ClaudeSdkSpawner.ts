import { EventEmitter } from 'events';
import os from 'os';
import type {
	CanUseTool,
	Query,
	SDKUserMessage,
	SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type { ProcessConfig, ManagedProcess, SpawnResult } from '../types';
import type { DataBufferManager } from '../handlers/DataBufferManager';
import { buildChildProcessEnv } from '../utils/envBuilder';
import { harnessInteractionBroker } from '../../harness-control/integration';
import type { HarnessControlCapabilities } from '../../../shared/harness-control/types';
import type { SteeringResultFrame } from '../../../shared/chatSteering';
import { parseQuestionRequest } from '../../permission-relay/question-request';
import { readClaudeTurnBaseline } from '../../../shared/claudeCostTracker';
import { encodeQuestionAnswer } from '../../../shared/questionAnswer';
import { isClaudeReadOnlyTool } from '../../../shared/maestro-lib/providers/claude-permissions';
import { logger } from '../../utils/logger';
import {
	clearDenialErrorFlag,
	isAnswerFlaggedForDenial,
} from '../../../shared/maestro-lib/providers/claude-sdk-result';
import {
	createManagedStreamProcess,
	createNativeTurnContext,
	NativeTurnBase,
	spawnWithStandardFallback,
	type NativeTurnContext,
} from './NativeTurnBase';

const LOG_CONTEXT = 'ClaudeSdk';

export class ClaudeSdkSpawner {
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
		if (config.toolType !== 'claude-code' || config.harnessControlMode !== 'native') {
			return this.fallbackToCli(config);
		}
		return spawnWithStandardFallback(config, 'Claude native mode', this.fallbackToCli, () =>
			new ClaudeTurn(this.context, config).start()
		);
	}
}

class ClaudeTurn extends NativeTurnBase {
	protected readonly logContext = LOG_CONTEXT;
	protected readonly logTag = '[ClaudeTurn]';
	private query?: Query;
	private resultCode = 0;
	private readonly messageQueue: SDKUserMessage[] = [];
	private queueClosed = false;
	private queueWaiter?: () => void;
	private followUpInFlight = false;
	private lastResult?: SDKResultMessage;
	private readonly completedResults: SDKResultMessage[] = [];
	/** The last result left no turn running or queued behind it. */
	private settledByResult = false;
	private readonly capabilities: HarnessControlCapabilities = {
		protocol: 'claude-sdk',
		protocolVersion: 'streaming-input',
		steering: 'follow-up',
		permissionRequests: true,
		questions: true,
		elicitations: false,
		modelSwitch: true,
		modeSwitch: true,
		imagePrompts: true,
		resume: true,
	};

	constructor(ctx: NativeTurnContext, config: ProcessConfig) {
		super(ctx, config);
		this.managedProcess = createManagedStreamProcess(config, {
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
		void this.run().catch((error) => this.onRunError(error));
		return { pid: -1, success: true };
	}

	private onRunError(error: unknown): void {
		if (
			!this.finished &&
			!this.isSuperseded() &&
			this.promptSent &&
			this.settledByResult &&
			this.lastResult &&
			isAnswerFlaggedForDenial(this.lastResult)
		) {
			logger.info('[ClaudeTurn] Turn answered after a denied tool call', LOG_CONTEXT, {
				sessionId: this.config.sessionId,
				deniedTools: this.lastResult.permission_denials.map((denial) => denial.tool_name),
			});
			this.completeTurn();
			return;
		}
		this.handleRunError(error, {
			errorPrefix: 'Claude native transport error',
			allowStandardFallback: true,
		});
	}

	private async run(): Promise<void> {
		const { config } = this;
		this.promptSent = true;
		const canUseTool: CanUseTool = async (toolName, input, { signal }) => {
			if (config.permissionMode === 'readonly') {
				return isClaudeReadOnlyTool(toolName)
					? { behavior: 'allow', updatedInput: input }
					: { behavior: 'deny', message: 'Read-only mode denies this operation.' };
			}
			if (config.permissionMode !== 'standard') return { behavior: 'allow', updatedInput: input };
			if (signal.aborted)
				return { behavior: 'deny', message: 'Permission request was interrupted.' };
			const question = parseQuestionRequest(toolName, input);
			const opened = harnessInteractionBroker.open({
				sessionId: config.sessionId,
				tabId: config.tabId,
				spawnGeneration: this.managedProcess.spawnGeneration ?? 1,
				kind: question ? 'question' : 'permission',
				provider: 'claude-code',
				title: question ? 'Claude Code has a question' : `Claude Code wants to use ${toolName}`,
				toolName,
				input,
				options: question
					? []
					: [
							{ optionId: 'allow', label: 'Allow once', kind: 'allow-once' },
							{ optionId: 'deny', label: 'Deny', kind: 'reject-once' },
						],
				questions: question?.questions.map((item, index) => ({
					id: `question-${index}`,
					question: item.question,
					header: item.header,
					options: item.options.map((option, optionIndex) => ({
						optionId: `option-${optionIndex}`,
						label: option.label,
						kind: 'choice' as const,
						description: option.description,
					})),
					multiSelect: item.multiSelect,
					allowCustom: true,
				})),
			});
			const resolution = await opened.completion;
			if (question) {
				const selections = question.questions.map((_item, index) => {
					const answer =
						resolution.outcome === 'answers' ? resolution.answers[`question-${index}`] : undefined;
					return {
						selectedLabels: answer ? (Array.isArray(answer) ? answer : [answer]) : [],
						otherText:
							resolution.outcome === 'answers' && typeof resolution.answers.other === 'string'
								? resolution.answers.other
								: undefined,
					};
				});
				return { behavior: 'deny', message: encodeQuestionAnswer(question.questions, selections) };
			}
			if (resolution.outcome === 'selected' && resolution.optionId === 'allow') {
				return { behavior: 'allow', updatedInput: input };
			}
			return { behavior: 'deny', message: 'Denied by user.' };
		};
		const env = buildChildProcessEnv(
			config.customEnvVars,
			!!config.agentSessionId,
			config.shellEnvVars,
			config.extraPathDirs,
			config.querySource
		);
		// Claude reports its cost and per-model usage as running session totals.
		// Prime the parser with the resumed transcript's baseline so the first
		// resumed SDK turn bills only its own delta (mirrors ChildProcessSpawner).
		if (config.agentSessionId && this.managedProcess.outputParser?.primeResumedSession) {
			this.managedProcess.outputParser.primeResumedSession(
				config.agentSessionId,
				readClaudeTurnBaseline({
					resumeSessionId: config.agentSessionId,
					cwd: config.cwd,
					env,
					homeDir: os.homedir(),
					remote: !!config.sshRemoteId,
				})
			);
		}
		const { query } = await import('@anthropic-ai/claude-agent-sdk');
		this.query = query({
			prompt: this.inputMessages(),
			options: {
				cwd: config.cwd,
				resume: config.agentSessionId,
				model: config.modelId,
				effort: config.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
				permissionMode:
					config.permissionMode === 'full'
						? 'bypassPermissions'
						: config.permissionMode === 'readonly'
							? 'plan'
							: 'default',
				canUseTool,
				additionalDirectories: config.sessionAdditionalDirectories?.map((item) => item.path),
				pathToClaudeCodeExecutable: config.command,
				allowDangerouslySkipPermissions: config.permissionMode === 'full',
				systemPrompt: config.appendSystemPrompt
					? { type: 'preset', preset: 'claude_code', append: config.appendSystemPrompt }
					: undefined,
				env,
			},
		});
		for await (const message of this.query) {
			if (this.isSuperseded()) break;
			if (message.type === 'result') {
				this.completedResults.push(message);
				this.lastResult = message;
				this.followUpInFlight = false;
				if (message.subtype !== 'success') this.resultCode = 1;
				this.settledByResult =
					this.messageQueue.length === 0 &&
					!this.followUpInFlight &&
					(message.queued_turn_count ?? 0) === 0;
				if (this.settledByResult) {
					this.queueClosed = true;
					this.queueWaiter?.();
					this.queueWaiter = undefined;
				}
				continue;
			}
			if (message.type === 'assistant' || message.type === 'user') this.settledByResult = false;
			this.emitJsonLine(message);
		}
		this.completeTurn();
	}

	private completeTurn(): void {
		if (this.lastResult) {
			const text = this.completedResults
				.map((result) => ('result' in result ? result.result : result.errors.join('\n')))
				.filter(Boolean)
				.join('\n\n');
			this.emitJsonLine(
				this.lastResult.subtype === 'success'
					? { ...clearDenialErrorFlag(this.lastResult), result: text }
					: this.lastResult
			);
		}
		this.finish(this.cancelled ? 0 : this.resultCode);
	}

	private async *inputMessages(): AsyncGenerator<SDKUserMessage> {
		const initial: SDKUserMessage = {
			type: 'user',
			message: {
				role: 'user',
				content: this.config.prompt ?? '',
			},
			parent_tool_use_id: null,
		};
		if (this.config.images && this.config.images.length > 0) {
			initial.message.content = [
				{ type: 'text', text: this.config.prompt ?? '' },
				...this.parsePromptImages({ strict: true, errorMessage: 'Invalid image payload' }).map(
					(parsed) => ({
						type: 'image' as const,
						source: {
							type: 'base64' as const,
							media_type: parsed.mediaType as
								| 'image/jpeg'
								| 'image/png'
								| 'image/gif'
								| 'image/webp',
							data: parsed.base64,
						},
					})
				),
			];
		}
		yield initial;
		while (!this.queueClosed) {
			const next = this.messageQueue.shift();
			if (next) {
				this.followUpInFlight = true;
				yield next;
			} else {
				await new Promise<void>((resolve) => {
					this.queueWaiter = resolve;
				});
			}
		}
	}

	private async steer(request: { id: string; text: string }): Promise<SteeringResultFrame> {
		if (this.finished || this.queueClosed) {
			return {
				type: 'steering',
				id: request.id,
				verdict: 'refused',
				refusal: 'not-running',
				detail: 'That turn has already finished, so there is nothing to queue.',
			};
		}
		this.messageQueue.push({
			type: 'user',
			message: { role: 'user', content: request.text },
			parent_tool_use_id: null,
		});
		this.queueWaiter?.();
		this.queueWaiter = undefined;
		return { type: 'steering', id: request.id, verdict: 'queued' };
	}

	private async interrupt(): Promise<void> {
		this.cancelled = true;
		try {
			await this.query?.interrupt();
		} catch {
			// close() below is still required.
		}
		this.query?.close();
	}

	private async close(): Promise<void> {
		this.cancelled = true;
		this.query?.close();
	}

	protected override onBeforeFinish(): void {
		this.queueClosed = true;
		this.queueWaiter?.();
		this.queueWaiter = undefined;
		this.query?.close();
		this.closed.resolve();
	}
}
