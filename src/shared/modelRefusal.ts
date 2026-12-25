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
 * row arrives: acting on the row would throw away an answer Claude recovered.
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

export interface RefusalTracker {
	/** Read one raw event. Returns the refusal on the event that ends a refused turn, else null. */
	observe(raw: unknown): ModelRefusal | null;
}

/**
 * Follow one Claude process and say, on each turn's `result` event, whether the
 * turn ended refused. A refusal followed by a real reply on the main thread was
 * recovered by Claude Code and is dropped. A subagent's refusal is the parent
 * turn's business, so rows with a `parent_tool_use_id` are ignored.
 */
export function createClaudeRefusalTracker(): RefusalTracker {
	let pending: ModelRefusal | null = null;
	let pendingMessageId: string | undefined;

	const note = (refusal: ModelRefusal, messageId?: string) => {
		pending = { ...pending, ...compact(refusal) };
		pendingMessageId = messageId ?? pendingMessageId;
	};
	const clear = () => {
		pending = null;
		pendingMessageId = undefined;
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
				// One API message arrives as several events, so a block of the refused
				// message itself is not a reply, and neither is Claude Code's notice.
				const isReply =
					message?.model !== '<synthetic>' && !(id !== undefined && id === pendingMessageId);
				if (pending && isReply) clear();
				return null;
			}

			if (event.type === 'system') {
				if (event.subtype === 'model_refusal_no_fallback') note(parseClaudeRefusalNotice(event));
				else if (event.subtype === 'model_refusal_fallback') clear();
				return null;
			}

			if (event.type !== 'result') return null;
			const refusal = pending ?? (event.stop_reason === 'refusal' ? {} : null);
			clear();
			return refusal;
		},
	};
}
