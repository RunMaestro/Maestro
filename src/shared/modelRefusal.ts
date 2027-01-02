/**
 * A turn the model declined to answer, as the provider itself reports it.
 *
 * Structured evidence only. Nothing here reads prose, so an answer that merely
 * sounds like a refusal ("I can't find that file") is never taken for one.
 *
 * Claude is the one provider whose signal is wired, through
 * {@link createClaudeRefusalTracker}. Its forms, read from local transcripts
 * (Claude Code 2.1.261 to 2.1.352):
 *
 *  - an assistant message with `stop_reason: "refusal"`, which can hold partial
 *    text or a tool call from before the refusal;
 *  - a `system` row `model_refusal_no_fallback`, then a synthetic "API Error"
 *    assistant message, when Claude Code gives up;
 *  - a `system` row `model_refusal_fallback`, when Claude Code asks its own
 *    fallback model instead. The turn goes on and ends in an answer.
 *
 * The last form is why a refusal is judged when the turn ENDS and not when the
 * row arrives: acting on the row would throw away an answer Claude recovered. A
 * recovered refusal is still reported, marked so, because the statistics count it.
 *
 * Pure and dependency-free.
 */

/**
 * The System Log context of every refusal entry: the refusal itself (main) and
 * each step of side-stepping it (renderer). `maestro-cli logs --context Refusal`
 * lists them all.
 */
export const REFUSAL_LOG_CONTEXT = 'Refusal';

export interface ModelRefusal {
	/** The model that refused, as the provider names it. */
	model?: string;
	/** The provider's category, e.g. `cyber` or `reasoning_extraction`. */
	category?: string;
	/** The provider's own explanation, when it sent one. */
	explanation?: string;
	/** The refused user message's id in the provider's session, when reported. */
	userMessageId?: string;
	/** The statistics row this refusal was recorded as (`refusal_events.id`), once it has one. */
	eventId?: string;
}

/** A tool call the turn made before the model refused, as the provider sent it. */
export interface RefusedTurnToolCall {
	name: string;
	input: unknown;
}

/** What one turn's refusals came to, reported once when the turn is over. */
export interface TurnRefusal {
	refusal: ModelRefusal;
	/** The provider's own fallback answered, so the turn did not fail. */
	recovered: boolean;
	/** The provider's id of the refused message, for telling copies of it apart. */
	messageId?: string;
	/**
	 * The newest tool calls the turn made, oldest first. Set only for a refusal that
	 * stands: whoever asks again must know what already ran.
	 */
	toolCalls?: RefusedTurnToolCall[];
	/** Set with `toolCalls`' rule: the tokens the conversation held at the last reply. */
	contextTokens?: number;
	/** What to tell the user in the chat. Set only for a refusal that stands. */
	notice?: string;
}

/** The refusal on one Claude assistant message, with its raw `stop_details`. */
export interface ClaudeRefusalMessage extends ModelRefusal {
	/** The API message id. */
	messageId?: string;
	details: Record<string, unknown>;
}

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as JsonRecord)
		: null;
}

/** A trimmed non-empty string, else undefined. */
export function refusalText(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Drop absent fields, so merging two reports never erases what one of them knew. */
function compact(refusal: ModelRefusal): ModelRefusal {
	return Object.fromEntries(Object.entries(refusal).filter(([, value]) => value !== undefined));
}

/**
 * The refusal a raw Claude assistant event carries (stream-json or transcript),
 * or `null`. Any category counts.
 */
export function parseClaudeRefusalMessage(raw: unknown): ClaudeRefusalMessage | null {
	const event = record(raw);
	if (event?.type !== 'assistant') return null;
	const message = record(event.message);
	if (message?.stop_reason !== 'refusal') return null;
	const details = record(message.stop_details) ?? {};
	const model = refusalText(message.model);
	return {
		messageId: refusalText(message.id),
		// Claude Code's own error notice names no model.
		model: model === '<synthetic>' ? undefined : model,
		category: refusalText(details.category),
		explanation: refusalText(details.explanation),
		details,
	};
}

/** Claude Code spells these rows in camelCase on disk and in snake_case on its stream. */
function parseClaudeRefusalNotice(event: JsonRecord): ModelRefusal {
	return {
		model: refusalText(event.original_model) ?? refusalText(event.originalModel),
		category: refusalText(event.api_refusal_category) ?? refusalText(event.apiRefusalCategory),
		explanation:
			refusalText(event.api_refusal_explanation) ?? refusalText(event.apiRefusalExplanation),
		userMessageId:
			refusalText(event.refused_user_message_uuid) ?? refusalText(event.refusedUserMessageUuid),
	};
}

/** The rows Claude Code writes about a refusal: its fallback model answers, or nothing does. */
const CLAUDE_REFUSAL_NOTICES: ReadonlySet<unknown> = new Set([
	'model_refusal_fallback',
	'model_refusal_no_fallback',
]);

/**
 * A refusal row from Claude Code's transcript as `claude --print` spells it on
 * its stream, or null for any other row. maestro-p forwards these, so a turn
 * refused in the TUI reaches {@link createClaudeRefusalTracker} like any other.
 */
export function claudeRefusalNoticeFrame(raw: unknown): JsonRecord | null {
	const row = record(raw);
	if (row?.type !== 'system' || !CLAUDE_REFUSAL_NOTICES.has(row.subtype)) return null;
	const notice = parseClaudeRefusalNotice(row);
	return {
		type: 'system',
		subtype: row.subtype,
		original_model: notice.model,
		api_refusal_category: notice.category,
		api_refusal_explanation: notice.explanation,
		refused_user_message_uuid: notice.userMessageId,
	};
}

/** How many of a turn's tool calls are kept for {@link TurnRefusal.toolCalls}. */
const KEPT_TOOL_CALLS = 40;

/** The tokens a Claude message's request and reply held together. Zero when not reported. */
function messageContextTokens(message: JsonRecord | null): number {
	const usage = record(message?.usage);
	if (!usage) return 0;
	return [
		usage.input_tokens,
		usage.cache_read_input_tokens,
		usage.cache_creation_input_tokens,
		usage.output_tokens,
	].reduce<number>((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
}

export interface RefusalTracker {
	/**
	 * Read one raw event. Returns what the turn's refusals came to on the event that
	 * ends a turn with one, else null.
	 */
	observe(raw: unknown): TurnRefusal | null;
	/**
	 * The process is gone. Returns the refusal of a turn that never wrote its ending
	 * (stopped, timed out, crashed), else null.
	 */
	end(): TurnRefusal | null;
}

/**
 * Follow one Claude process and say, on each turn's `result` event, whether the
 * model refused in that turn and whether the refusal stands. A refusal followed by
 * a real reply on the main thread was recovered by Claude Code. A subagent's
 * refusal is the parent turn's business, so rows with a `parent_tool_use_id` are
 * ignored.
 */
export function createClaudeRefusalTracker(): RefusalTracker {
	let pending: ModelRefusal | null = null;
	let pendingMessageId: string | undefined;
	/** The turn's newest refusal that a reply or the fallback model overtook. */
	let recovered: ModelRefusal | null = null;
	let recoveredMessageId: string | undefined;
	/** The turn's tool calls, with the message each came in. */
	let toolCalls: Array<RefusedTurnToolCall & { messageId?: string }> = [];
	let contextTokens = 0;

	const noteWork = (message: JsonRecord | null, messageId: string | undefined) => {
		contextTokens = messageContextTokens(message) || contextTokens;
		const content = Array.isArray(message?.content) ? message.content : [];
		for (const block of content.map(record)) {
			const name = block?.type === 'tool_use' ? refusalText(block.name) : undefined;
			if (name) toolCalls.push({ name, input: block?.input, messageId });
		}
		toolCalls = toolCalls.slice(-KEPT_TOOL_CALLS);
	};

	const note = (refusal: ModelRefusal, messageId?: string) => {
		pending = { ...pending, ...compact(refusal) };
		pendingMessageId = messageId ?? pendingMessageId;
	};
	const recover = () => {
		if (!pending) return;
		recovered = pending;
		recoveredMessageId = pendingMessageId;
		pending = null;
		pendingMessageId = undefined;
	};
	/** The turn is over: say what stands, and start the next one clean. */
	const settle = (endedRefused: boolean): TurnRefusal | null => {
		const standing = pending ?? (endedRefused ? (recovered ?? {}) : null);
		const refusal = standing ?? recovered;
		const messageId = pending ? pendingMessageId : recoveredMessageId;
		pending = null;
		pendingMessageId = undefined;
		recovered = null;
		recoveredMessageId = undefined;
		// A call in the refused message itself never ran.
		const ran = toolCalls
			.filter((call) => call.messageId === undefined || call.messageId !== messageId)
			.map(({ name, input }) => ({ name, input }));
		const context = contextTokens;
		toolCalls = [];
		contextTokens = 0;
		if (!refusal) return null;
		return {
			refusal,
			recovered: !standing,
			...(messageId ? { messageId } : {}),
			...(standing && ran.length > 0 ? { toolCalls: ran } : {}),
			...(standing && context > 0 ? { contextTokens: context } : {}),
		};
	};

	return {
		observe(raw) {
			const event = record(raw);
			if (!event || event.parent_tool_use_id) return null;

			if (event.type === 'assistant') {
				const refused = parseClaudeRefusalMessage(event);
				if (refused) {
					const { messageId, details: _details, ...refusal } = refused;
					note(refusal, messageId);
					return null;
				}
				const message = record(event.message);
				const id = refusalText(message?.id);
				noteWork(message, id);
				// One API message arrives as several events, so a block of the refused
				// message itself is not a reply, and neither is Claude Code's notice.
				const isReply =
					message?.model !== '<synthetic>' && !(id !== undefined && id === pendingMessageId);
				if (isReply) recover();
				return null;
			}

			if (event.type === 'system') {
				if (!CLAUDE_REFUSAL_NOTICES.has(event.subtype)) return null;
				note(parseClaudeRefusalNotice(event));
				if (event.subtype === 'model_refusal_fallback') recover();
				return null;
			}

			return event.type === 'result' ? settle(event.stop_reason === 'refusal') : null;
		},
		end: () => settle(false),
	};
}
