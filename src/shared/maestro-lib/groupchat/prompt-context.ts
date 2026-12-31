/**
 * @file groupchat/prompt-context.ts
 * @description Pure prompt shaping helpers for resumed Group Chat turns.
 *
 * Cuts input token bloat and cross-agent noise without changing the user-facing
 * transcript or routing protocol:
 * - Resumed moderator turns send only unseen chat log entries (delta) and omit
 *   re-sending the full static system/workflow-planning prose the provider
 *   session already holds in KV cache.
 * - Multi-participant handoffs slice out sections directed exclusively at other
 *   participants while preserving shared framing paragraphs and joint instructions.
 * - Resumed participant continuations drop Auto Run boilerplate when the agent
 *   has no Auto Run folder configured and the request does not mention Auto Run.
 */

import {
	extractAllMentions,
	findUniqueMentionMatch,
	isAgentGuid,
	stripMarkdownFormatting,
	type GroupChatMessage,
} from '../../group-chat-types';
import type { GroupChatParticipant, GroupChatSessionInfo } from './types';

const AUTORUN_MENTION_PATTERN = /\b(?:auto[\s-]?run|playbooks?)\b|!autorun/i;

/**
 * Strip the bundled Auto Run authoring/execution sections from a continuation
 * template when the participant has no Auto Run folder configured and the
 * moderator request does not mention Auto Run or playbooks.
 */
export function stripUnusedAutoRunBoilerplate(
	template: string,
	opts: { hasAutoRunFolder: boolean; message: string }
): string {
	if (opts.hasAutoRunFolder || AUTORUN_MENTION_PATTERN.test(opts.message)) {
		return template;
	}
	const stripped = template
		.replace(/\n## Auto Run Document Format[\s\S]*?(?=\n## (?!Running Auto Run)|$)/g, '')
		.replace(/\n## Running Auto Run Documents and Playbooks[\s\S]*?(?=\n## |$)/g, '')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	return stripped || template;
}

const LINE_STARTS_WITH_MENTION = /^(?:[-*+]\s+|\d+\.\s+|#{1,6}\s+)?(?:\*\*|__|`|_)?@/;
const LIST_ITEM_LINE_RE = /^(?:[-*+]\s+|\d+\.\s+)/;
const HEADING_LINE_RE = /^#{1,6}\s+/;
const EXPLICIT_SHARED_LINE_RE =
	/^(?:both\b|all\s+agents?\b|everyone\b|for\s+everyone\b|shared\b|note\s+for\s+all\b|global\b|important\s+for\s+(?:both|all)\b)/i;
const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})/;

/**
 * Strip fenced code blocks (line-by-line, fence-aware), inline code spans, and
 * email/URL/path `@` tokens before scanning for executable participant `@mentions`
 * so code fixtures like Python `@Frontend` decorators or `support@Backend` never
 * trigger slicing or misclassify assignments.
 */
function stripNonMentionSyntax(text: string): string {
	const keptLines: string[] = [];
	let openFenceChar: string | null = null;
	let openFenceLen = 0;

	for (const line of text.split('\n')) {
		const fenceMatch = line.match(FENCE_LINE_RE);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!openFenceChar) {
				openFenceChar = marker[0];
				openFenceLen = marker.length;
			} else if (marker[0] === openFenceChar && marker.length >= openFenceLen) {
				openFenceChar = null;
				openFenceLen = 0;
			}
			continue;
		}
		if (openFenceChar) continue;
		keptLines.push(line);
	}

	const withoutFences = keptLines.join('\n');
	// Remove inline code spans
	const withoutInlineCode = withoutFences.replace(/`[^`\n]+`/g, '');
	// Mask `@` immediately preceded by word/path/email chars (e.g. support@Backend or /@Backend)
	return withoutInlineCode.replace(/([\w./-])@/g, '$1 ');
}

/** Resolve which canonical participant names a text block addresses. */
function mentionedParticipantsInBlock(
	block: string,
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[],
	knownNames: readonly string[]
): Set<string> {
	const found = new Set<string>();
	const linked = sessions.filter((s) => participants.some((p) => p.sourceSessionId === s.id));
	const scannable = stripNonMentionSyntax(block);
	for (const raw of extractAllMentions(scannable, knownNames)) {
		const cleaned = stripMarkdownFormatting(raw);
		if (isAgentGuid(cleaned)) {
			const lower = cleaned.toLowerCase();
			const byGuid = participants.find((p) => p.sourceSessionId?.toLowerCase() === lower);
			if (byGuid) found.add(byGuid.name);
			continue;
		}
		const byName = findUniqueMentionMatch(raw, participants, (p) => p.name);
		if (byName) {
			found.add(byName.name);
			continue;
		}
		const session = findUniqueMentionMatch(raw, linked, (s) => s.name);
		const bySession = session
			? participants.find((p) => p.sourceSessionId === session.id)
			: undefined;
		if (bySession) found.add(bySession.name);
	}
	return found;
}

/**
 * Split a moderator handoff into logical blocks while respecting fenced code
 * blocks and indentation:
 * - Fenced code blocks (` ``` ` / `~~~`) are never split internally.
 * - Blank-line separated chunks outside fences form candidate paragraphs.
 * - Within a paragraph containing 2+ top-level mention-led lines, each
 *   mention-led line only absorbs explicitly indented continuation lines (or
 *   lines inside an open fence). Any unindented trailing prose line (for
 *   example "Both agents: do not commit or push.") becomes its own standalone
 *   shared block so it is never dropped when slicing another agent's task.
 */
function splitIntoLogicalBlocks(message: string): string[] | null {
	// First split into fence-aware paragraphs separated by blank lines outside fences.
	const paragraphs: string[] = [];
	let currentPara: string[] = [];
	let openFenceChar: string | null = null;
	let openFenceLen = 0;

	for (const line of message.split('\n')) {
		const fenceMatch = line.match(FENCE_LINE_RE);
		if (fenceMatch) {
			const marker = fenceMatch[1];
			if (!openFenceChar) {
				openFenceChar = marker[0];
				openFenceLen = marker.length;
			} else if (marker[0] === openFenceChar && marker.length >= openFenceLen) {
				openFenceChar = null;
				openFenceLen = 0;
			}
			currentPara.push(line);
			continue;
		}

		if (!openFenceChar && line.trim() === '') {
			if (currentPara.length > 0) {
				paragraphs.push(currentPara.join('\n').trimEnd());
				currentPara = [];
			}
			continue;
		}
		currentPara.push(line);
	}
	if (currentPara.length > 0) {
		paragraphs.push(currentPara.join('\n').trimEnd());
	}
	// Ambiguous unclosed fence -> refuse to slice and keep full message verbatim.
	if (openFenceChar) return null;

	const blocks: string[] = [];
	for (const para of paragraphs) {
		const lines = para.split('\n');
		// Count top-level (outside-fence) mention-led lines and find the shallowest
		// indentation level among them so nested sub-bullets (e.g. `  - @Frontend must approve`)
		// stay attached to their parent assignment rather than splitting off.
		let mentionStartLines = 0;
		let minMentionIndent = Number.POSITIVE_INFINITY;
		let inFenceChar: string | null = null;
		let inFenceLen = 0;
		for (const line of lines) {
			const fm = line.match(FENCE_LINE_RE);
			if (fm) {
				const m = fm[1];
				if (!inFenceChar) {
					inFenceChar = m[0];
					inFenceLen = m.length;
				} else if (m[0] === inFenceChar && m.length >= inFenceLen) {
					inFenceChar = null;
					inFenceLen = 0;
				}
				continue;
			}
			if (!inFenceChar && LINE_STARTS_WITH_MENTION.test(line.trim())) {
				mentionStartLines++;
				const indent = line.match(/^[ \t]*/)?.[0].length ?? 0;
				if (indent < minMentionIndent) minMentionIndent = indent;
			}
		}

		// Apply indentation-aware splitting to EVERY paragraph with at least 1
		// top-level mention-led line so an unindented trailing shared restriction
		// (e.g. "@Frontend update form.\nBoth agents: do not commit.") is ALWAYS
		// separated from the assignment block even when blank lines separate agents.
		if (mentionStartLines >= 1) {
			let current: string[] = [];
			let currentIsMentionBlock = false;
			let currentOpenedWithList = false;
			inFenceChar = null;
			inFenceLen = 0;

			for (const line of lines) {
				const fm = line.match(FENCE_LINE_RE);
				if (fm) {
					const m = fm[1];
					if (!inFenceChar) {
						inFenceChar = m[0];
						inFenceLen = m.length;
					} else if (m[0] === inFenceChar && m.length >= inFenceLen) {
						inFenceChar = null;
						inFenceLen = 0;
					}
					current.push(line);
					continue;
				}

				if (inFenceChar) {
					current.push(line);
					continue;
				}

				const trimmed = line.trim();
				const lineIndent = line.match(/^[ \t]*/)?.[0].length ?? 0;
				const isTopLevelMentionStart =
					LINE_STARTS_WITH_MENTION.test(trimmed) && lineIndent <= minMentionIndent;
				const isIndentedContinuation = lineIndent > minMentionIndent;
				// List items directly beneath a non-list mention header (e.g. `@Backend please:\n- ...`)
				// belong to that header's assignment, never as unattributed shared prose.
				const isHeaderListContinuation =
					currentIsMentionBlock && !currentOpenedWithList && LIST_ITEM_LINE_RE.test(trimmed);

				if (isTopLevelMentionStart) {
					if (current.length > 0) {
						blocks.push(current.join('\n').trim());
					}
					current = [line];
					currentIsMentionBlock = true;
					currentOpenedWithList = LIST_ITEM_LINE_RE.test(trimmed);
				} else if (currentIsMentionBlock && !isIndentedContinuation && !isHeaderListContinuation) {
					// Unindented non-mention prose after an assignment block: treat as
					// separate shared prose so it is preserved for every participant.
					if (current.length > 0) {
						blocks.push(current.join('\n').trim());
					}
					current = [line];
					currentIsMentionBlock = false;
					currentOpenedWithList = false;
				} else {
					current.push(line);
				}
			}
			if (current.length > 0) blocks.push(current.join('\n').trim());
		} else {
			blocks.push(para.trim());
		}
	}
	return blocks;
}

/**
 * Extract the slice of a multi-agent moderator message relevant to `targetName`.
 *
 * Conservative by design:
 * - If the message addresses fewer than 2 participants, returns `message` as-is.
 * - A block is considered an exclusive assignment ONLY when its opening line
 *   starts with an `@mention` (`LINE_STARTS_WITH_MENTION`). Any prose block that
 *   merely references another agent mid-sentence (for example, "For everyone:
 *   keep the API contract from @Backend unchanged") is treated as shared context
 *   and always preserved.
 * - Drops only assignment blocks explicitly opened with other participants'
 *   `@mention`s that do not also mention `targetName`.
 */
export function sliceMessageForParticipant(
	message: string,
	targetName: string,
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[] = []
): string {
	if (!message.trim() || participants.length < 2) return message;
	const addable = sessions.filter((s) => s.toolType !== 'terminal');
	const knownNames = [
		...participants.map((p) => p.name),
		...addable.map((s) => s.name),
		...addable.map((s) => s.id),
	];
	const allMentioned = mentionedParticipantsInBlock(message, participants, sessions, knownNames);
	if (allMentioned.size < 2 || !allMentioned.has(targetName)) return message;

	const rawBlocks = splitIntoLogicalBlocks(message);
	if (!rawBlocks || rawBlocks.length < 2) return message;

	// Merge blank-line-separated list blocks onto their preceding non-list mention
	// header (e.g. `@Backend: do the following.\n\n1. Drop table X`), and refuse to
	// slice when a heading-style mention block (`### @Backend`) is followed by
	// ambiguous plain prose that could belong to that section.
	const blocks: string[] = [];
	for (const block of rawBlocks) {
		const prev = blocks[blocks.length - 1];
		if (prev) {
			const prevFirst = prev.split('\n')[0]?.trim() ?? '';
			const currFirst = block.split('\n')[0]?.trim() ?? '';
			const prevIsNonListMentionHeader =
				LINE_STARTS_WITH_MENTION.test(prevFirst) && !LIST_ITEM_LINE_RE.test(prevFirst);
			const currStartsWithMention = LINE_STARTS_WITH_MENTION.test(currFirst);
			if (prevIsNonListMentionHeader && !currStartsWithMention) {
				const currMentions = mentionedParticipantsInBlock(
					block,
					participants,
					sessions,
					knownNames
				);
				if (LIST_ITEM_LINE_RE.test(currFirst) && currMentions.size === 0) {
					blocks[blocks.length - 1] = `${prev}\n\n${block}`;
					continue;
				}
				if (
					HEADING_LINE_RE.test(prevFirst) &&
					currMentions.size === 0 &&
					!EXPLICIT_SHARED_LINE_RE.test(currFirst)
				) {
					return message;
				}
			}
		}
		blocks.push(block);
	}
	if (blocks.length < 2) return message;

	const classified = blocks.map((text) => {
		const firstLine = text.split('\n')[0]?.trim() ?? '';
		const startsWithMention = LINE_STARTS_WITH_MENTION.test(firstLine);
		const leadingMentions = startsWithMention
			? mentionedParticipantsInBlock(firstLine, participants, sessions, knownNames)
			: new Set<string>();
		const mentions = mentionedParticipantsInBlock(text, participants, sessions, knownNames);
		const exclusiveToOthers =
			startsWithMention &&
			leadingMentions.size > 0 &&
			!leadingMentions.has(targetName) &&
			!mentions.has(targetName);
		return { text, mentions, exclusiveToOthers };
	});

	const hasTargetBlock = classified.some((b) => b.mentions.has(targetName));
	const hasExclusiveOtherBlock = classified.some((b) => b.exclusiveToOthers);
	if (!hasTargetBlock || !hasExclusiveOtherBlock) return message;

	const kept = classified.filter((b) => !b.exclusiveToOthers).map((b) => b.text);
	return kept.length > 0 ? kept.join('\n\n') : message;
}

/** Format unseen delta history entries for a resumed moderator turn. */
export function formatDeltaHistory(
	chatHistory: readonly GroupChatMessage[],
	watermark: number | undefined,
	fallbackLimit: number
): string {
	const slice =
		watermark !== undefined && watermark >= 0 && watermark <= chatHistory.length
			? chatHistory.slice(watermark)
			: chatHistory.slice(-fallbackLimit);
	if (slice.length === 0) return '(No new messages since your last turn)';
	return slice.map((m) => `[${m.from}]: ${m.content}`).join('\n');
}

/**
 * Compact prompt for a resumed moderator routing turn. The provider session
 * already holds the static system prompt, workflow planning schema, and earlier
 * transcript in KV cache, so only the new delta, active workflow state, current
 * roster, and routing protocol are sent.
 */
export function buildResumedModeratorTurnPrompt(opts: {
	activeWorkflowSection: string;
	participantContext: string;
	availableSessionsContext: string;
	routingProtocol: string;
	deltaHistory: string;
	moderatorRequest: string;
	imageContext: string;
	readOnly: boolean;
}): string {
	const sections: string[] = [];
	if (opts.activeWorkflowSection.trim()) {
		sections.push(opts.activeWorkflowSection.trim());
	}
	sections.push(
		`## Current Participants:\n${opts.participantContext}${opts.availableSessionsContext}`
	);
	sections.push(opts.routingProtocol);
	sections.push(`## New Messages Since Your Last Turn:\n${opts.deltaHistory}`);
	sections.push(
		`## User Request${opts.readOnly ? ' (READ-ONLY MODE - do not make changes)' : ''}:\n${opts.moderatorRequest}${opts.imageContext}`
	);
	sections.push(
		`## Execution Mode:\n${
			opts.readOnly
				? 'READ-ONLY MODE is active. You and all participants can only inspect, analyze, and plan - no file changes allowed.'
				: 'Participants have FULL READ-WRITE access and can create, modify, and delete files. You remain read-only, so delegate all file changes to participants.'
		}`
	);
	return sections.join('\n\n');
}

/**
 * Compact prompt for a resumed moderator synthesis turn. Sends only the new
 * participant responses since the moderator's delegation turn, plus any active
 * workflow stage instructions and the routing protocol.
 */
export function buildResumedSynthesisTurnPrompt(opts: {
	activeWorkflowSection: string;
	workflowCorrection?: string;
	synthesisInstructions?: string;
	participantContext: string;
	routingProtocol: string;
	deltaHistory: string;
	imageContext?: string;
	allowAutoRunDirective?: boolean;
}): string {
	const sections: string[] = ['You are reviewing responses from AI agents in a group chat.'];
	if (opts.activeWorkflowSection.trim()) {
		sections.push(
			opts.workflowCorrection
				? `${opts.activeWorkflowSection.trim()}\n\n${opts.workflowCorrection}`
				: opts.activeWorkflowSection.trim()
		);
	} else if (opts.workflowCorrection) {
		sections.push(opts.workflowCorrection);
	}
	if (opts.synthesisInstructions?.trim()) {
		sections.push(opts.synthesisInstructions.trim());
	}
	sections.push(
		`## Current Participants (you can @mention these for follow-up):\n${opts.participantContext}`
	);
	sections.push(opts.routingProtocol);
	sections.push(
		`## New Responses Since Your Last Turn:\n${opts.deltaHistory}${opts.imageContext ?? ''}`
	);
	if (opts.allowAutoRunDirective) {
		sections.push(
			`## Your Task:\nReview the new agent responses above and follow the active workflow stage instructions exactly (including any required \`!autorun\` directive).`
		);
	} else {
		sections.push(
			`## Your Task:\nReview the new agent responses above. Remember the user may be in moderator-only view and see only what you write.\n1. If the request is answered, synthesize a self-contained final answer for the user (NO @mentions, NO !autorun).\n2. If more work or follow-up is needed, @mention the specific agent(s).\n\n**IMPORTANT: Do NOT include any !autorun directives in this synthesis response.**`
		);
	}
	return sections.join('\n\n');
}
