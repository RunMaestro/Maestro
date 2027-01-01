import type {
	ContentBlock,
	Plan,
	PromptResponse,
	SessionNotification,
	SessionUpdate,
} from '@agentclientprotocol/sdk';
import { asRecord, isFiniteNumber } from '../../../typeGuards';
import { generateUUID } from '../../../uuid';
import type { ParsedPlanState } from '../../parsers/agent-output-parser';
import { acpStopReasonExitCode } from './client';
import { acpContentText } from './content';
import { describeAcpStop, plainText } from './failure';
import type { AcpSessionRecord } from './session-record';
import { AcpToolCalls } from './tool-calls';

export interface AcpTranslationResult {
	lines: string[];
}

/** One event in the vocabulary `AcpOutputParser` reads. */
export interface AcpEvent {
	type: `acp.${string}`;
	sessionId: string;
	[field: string]: unknown;
}

/** How a turn ended. The last event of a turn is its `acp.result`, or a notice about it. */
export interface AcpTurnEnd {
	events: AcpEvent[];
	exitCode: number;
	/** Set when the answer is not a finished one. For a caller that has nobody to read a notice. */
	problem?: string;
}

/** ACP v1 session updates to the small JSONL vocabulary AcpOutputParser consumes. */
export class AcpEventTranslator {
	protected assistantText = '';
	protected thoughtText = '';

	/** Aggregated assistant text across all message chunks in the turn. */
	get finalText(): string {
		return this.assistantText;
	}

	/** Aggregated reasoning text across all thought chunks in the turn. */
	get finalThought(): string {
		return this.thoughtText;
	}

	/** Translate one ACP session update into the renderer's existing JSONL event vocabulary. */
	handle(notification: SessionNotification): AcpTranslationResult {
		const { sessionId, update } = notification;
		switch (update.sessionUpdate) {
			case 'agent_message_chunk':
				if (update.content.type !== 'text') return { lines: [] };
				this.assistantText += update.content.text;
				return {
					lines: [JSON.stringify({ type: 'acp.text', sessionId, text: update.content.text })],
				};
			case 'agent_thought_chunk':
				if (update.content.type !== 'text') return { lines: [] };
				this.thoughtText += update.content.text;
				return {
					lines: [
						JSON.stringify({
							type: 'acp.text',
							sessionId,
							text: update.content.text,
							reasoning: true,
						}),
					],
				};
			case 'tool_call':
			case 'tool_call_update':
				return {
					lines: [
						JSON.stringify({
							type: 'acp.tool',
							sessionId,
							toolCallId: update.toolCallId,
							toolName: update.name ?? update.title ?? update.kind ?? 'tool',
							state: update,
						}),
					],
				};
			case 'available_commands_update':
				return {
					lines: [
						JSON.stringify({
							type: 'acp.commands',
							sessionId,
							commands: update.availableCommands.map((command) => `/${command.name}`),
						}),
					],
				};
			case 'usage_update':
				return {
					lines: [
						JSON.stringify({
							type: 'acp.usage',
							sessionId,
							usage: {
								contextUsed: update.used,
								contextWindow: update.size,
								costUsd: update.cost?.amount,
							},
						}),
					],
				};
			default:
				return { lines: [JSON.stringify({ type: 'acp.system', sessionId, update })] };
		}
	}

	/** What to tell when the prompt is answered. `stopRequested`: Maestro asked for the stop. */
	finish(sessionId: string, response: PromptResponse, _stopRequested: boolean): AcpTurnEnd {
		const { stopReason } = response;
		return {
			events: [{ type: 'acp.result', sessionId, stopReason, text: this.finalText }],
			exitCode: acpStopReasonExitCode(stopReason),
		};
	}
}

/**
 * The translator of `agy acp`. Each time agy waits for background work it writes a status
 * note as a message of its own, so the reply is the newest message and not all of them
 * joined. agy 1.6.7 names each message (`messageId: "step-9"`). A turn whose messages have
 * no id keeps all of its text, because nothing then says where the answer starts.
 *
 * The notes still stream as they come.
 */
export class AntigravityAcpEventTranslator extends AcpEventTranslator {
	private lastMessageId?: string | null;
	private lastMessageStart = 0;

	override get finalText(): string {
		// agy separates its messages with blank lines, which it puts in front of the next one.
		return this.assistantText.slice(this.lastMessageStart).replace(/^\n+/, '');
	}

	override handle(notification: SessionNotification): AcpTranslationResult {
		const { update } = notification;
		if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
			const { messageId } = update;
			if (messageId && messageId !== this.lastMessageId && update.content.text.trim()) {
				this.lastMessageId = messageId;
				this.lastMessageStart = this.assistantText.length;
			}
		}
		return super.handle(notification);
	}
}

/** The translator of a provider that runs over ACP with an id of its own. */
export function createAcpEventTranslator(toolType: string): AcpEventTranslator {
	return toolType === 'antigravity'
		? new AntigravityAcpEventTranslator()
		: new AcpEventTranslator();
}

/**
 * The translator of the `acp` provider, whose agent can be any program. It handles every
 * ACP v1 update and content type: what the user must see becomes text, a tool card, the
 * task list or a notice, and nothing is dropped without a reason stated here.
 *
 * What outlives a turn comes from the session's `record`, which observes each update
 * before this translates it.
 */
export class AcpAgentEventTranslator extends AcpEventTranslator {
	private readonly toolCalls = new AcpToolCalls();
	private readonly planId = generateUUID();
	private planRevision = 0;
	private lastPlan?: string;
	private readonly lastMessage: Partial<Record<'answer' | 'thought', string>> = {};
	/** The last piece of text was a named block, so the next one starts a new paragraph. */
	private readonly afterBlock: Partial<Record<'answer' | 'thought', boolean>> = {};

	constructor(
		private readonly record: AcpSessionRecord,
		private readonly presetId?: unknown
	) {
		super();
	}

	/** What the session told before this turn's prompt, and nobody showed yet. */
	begin(sessionId: string): AcpTranslationResult {
		return toLines([...this.commandNews(sessionId), ...this.usageNews(sessionId)]);
	}

	override handle({ sessionId, update }: SessionNotification): AcpTranslationResult {
		return toLines(this.translate(sessionId, update));
	}

	private translate(sessionId: string, update: SessionUpdate): AcpEvent[] {
		switch (update.sessionUpdate) {
			// The user's own words, which the transcript already has.
			case 'user_message_chunk':
				return [];
			case 'agent_message_chunk':
				return this.text(sessionId, 'answer', update.content, update.messageId);
			case 'agent_thought_chunk':
				return this.text(sessionId, 'thought', update.content, update.messageId);
			case 'tool_call':
			case 'tool_call_update': {
				const call = this.toolCalls.apply(update);
				if (!call) return [];
				const { toolCallId } = update;
				return [{ type: 'acp.tool', sessionId, toolCallId, ...call, changed: true }];
			}
			case 'plan':
				return this.plan(sessionId, update);
			case 'available_commands_update':
				return this.commandNews(sessionId);
			case 'usage_update':
				return this.usageNews(sessionId);
			// The state of the tab, kept by its session. The transcript has no line for it.
			case 'current_mode_update':
			case 'config_option_update':
			case 'session_info_update':
				return [];
			// Maestro does not ask for notices or for compaction reports. An agent that sends
			// one anyway has something to say.
			case 'notice': {
				const { title, description } = update;
				return this.notice(sessionId, [title, description].filter(Boolean).join(': '));
			}
			case 'compaction_update':
				return this.compaction(sessionId, update.status, update.error);
			// The agent's note to itself. Its completion is reported above.
			case 'compaction_summary_chunk':
				return [];
			default:
				return unknownUpdate(sessionId, update);
		}
	}

	private text(
		sessionId: string,
		channel: 'answer' | 'thought',
		content: ContentBlock,
		messageId: string | null | undefined
	): AcpEvent[] {
		const piece = acpContentText(content);
		if (!piece) return [];
		const before = channel === 'answer' ? this.assistantText : this.thoughtText;
		const isBlock = content.type !== 'text';
		const isNewMessage = !!messageId && messageId !== (this.lastMessage[channel] ?? messageId);
		if (messageId) this.lastMessage[channel] = messageId;
		const apart = before !== '' && (isBlock || isNewMessage || this.afterBlock[channel] === true);
		this.afterBlock[channel] = isBlock;
		const text = (apart ? paragraphBreak(before, piece) : '') + piece;
		if (channel === 'answer') this.assistantText += text;
		else this.thoughtText += text;
		return [
			{ type: 'acp.text', sessionId, text, ...(channel === 'thought' ? { reasoning: true } : {}) },
		];
	}

	/** Each plan replaces the one before it. An empty plan clears the task list. */
	private plan(sessionId: string, { entries }: Plan): AcpEvent[] {
		const plan = entries.map(({ content, status, priority }) => ({
			step: content,
			status,
			priority,
		}));
		const told = JSON.stringify(plan);
		if (told === this.lastPlan) return [];
		this.lastPlan = told;
		const state: ParsedPlanState = {
			status: 'completed',
			input: { plan },
			planUpdate: {
				reporting: 'snapshot',
				revision: ++this.planRevision,
				providerSessionId: sessionId,
				turnId: this.planId,
			},
		};
		const toolCallId = `acp-plan-${this.planId}`;
		return [{ type: 'acp.tool', sessionId, toolCallId, toolName: 'update_plan', state }];
	}

	private commandNews(sessionId: string): AcpEvent[] {
		const commands = this.record.takeCommands();
		return commands ? [{ type: 'acp.commands', sessionId, commands }] : [];
	}

	private usageNews(sessionId: string): AcpEvent[] {
		const usage = this.record.takeUsage();
		return usage ? [{ type: 'acp.usage', sessionId, usage }] : [];
	}

	private notice(sessionId: string, text: string): AcpEvent[] {
		return text ? [{ type: 'acp.notice', sessionId, text: plainText(text) }] : [];
	}

	private compaction(sessionId: string, status: string, error?: string | null): AcpEvent[] {
		if (status === 'completed') {
			return this.notice(
				sessionId,
				'The agent summarized the conversation to free up its context.'
			);
		}
		if (status !== 'failed') return [];
		const reason = error ? `: ${error}` : '.';
		return this.notice(sessionId, `The agent could not summarize the conversation${reason}`);
	}

	/**
	 * The result says how the turn ended, and a notice says it when the answer is not a
	 * finished one. The process did its job, so the exit code is 0: a failure here would
	 * replace the answer with a crash.
	 */
	override finish(sessionId: string, response: PromptResponse, stopRequested: boolean): AcpTurnEnd {
		const { terminal, notice } = describeAcpStop(response.stopReason, {
			stopRequested,
			presetId: this.presetId,
		});
		const tokens = acpTurnTokens(response);
		if (tokens) this.record.sawTokens();
		const news = this.record.takeUsage();
		const usage = { ...this.record.lastUsage, ...tokens, ...news };
		return {
			events: [
				...(tokens || news ? [{ type: 'acp.usage', sessionId, usage } as const] : []),
				{
					type: 'acp.result',
					sessionId,
					stopReason: response.stopReason,
					text: this.finalText,
					terminal,
				},
				...(notice ? [{ type: 'acp.notice', sessionId, text: notice } as const] : []),
			],
			exitCode: 0,
			problem: notice,
		};
	}
}

/** The SDK refuses an update it does not know, so only a newer SDK can bring one here. */
function unknownUpdate(sessionId: string, update: never): AcpEvent[] {
	return [{ type: 'acp.system', sessionId, update }];
}

function toLines(events: AcpEvent[]): AcpTranslationResult {
	return { lines: events.map((event) => JSON.stringify(event)) };
}

/** What to put between two pieces of text so that the second starts a new paragraph. */
export function paragraphBreak(before: string, after: string): string {
	if (/\n\s*\n$/.test(before) || /^\s*\n\s*\n/.test(after)) return '';
	return before.endsWith('\n') ? '\n' : '\n\n';
}

/**
 * The tokens a prompt response reports for its turn, in Maestro's terms: input without
 * the cached part, and output with the thinking part.
 *
 * ACP v1 calls this field unstable and the SDK does not check it, so a response without
 * two sound numbers counts as having none. Agents also differ on whether cached tokens
 * are part of the input and thinking part of the output. Their total shows which.
 */
export function acpTurnTokens(response: unknown):
	| {
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens: number;
			cacheCreationTokens: number;
			reasoningTokens: number;
	  }
	| undefined {
	const usage = asRecord(asRecord(response)?.usage);
	const count = (field: string): number | undefined => {
		const value = usage?.[field];
		return isFiniteNumber(value) && value >= 0 ? value : undefined;
	};
	const input = count('inputTokens');
	const output = count('outputTokens');
	if (input === undefined || output === undefined) return undefined;
	const cacheReadTokens = count('cachedReadTokens') ?? 0;
	const cacheCreationTokens = count('cachedWriteTokens') ?? 0;
	const reasoningTokens = count('thoughtTokens') ?? 0;
	const cached = cacheReadTokens + cacheCreationTokens;

	// What the total holds beyond input and output. ACP lists every count as its own.
	const beyond = (count('totalTokens') ?? NaN) - input - output;
	const cacheInInput = cached <= input && (beyond === 0 || beyond === reasoningTokens);
	const thoughtInOutput = reasoningTokens <= output && (beyond === 0 || beyond === cached);
	return {
		inputTokens: cacheInInput ? input - cached : input,
		outputTokens: thoughtInOutput ? output : output + reasoningTokens,
		cacheReadTokens,
		cacheCreationTokens,
		reasoningTokens,
	};
}
