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

const AUTORUN_MENTION_PATTERN = /\b(?:auto[\s-]?run|playbook)\b|!autorun/i;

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

/** Resolve which canonical participant names a text block addresses. */
function mentionedParticipantsInBlock(
	block: string,
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[],
	knownNames: readonly string[]
): Set<string> {
	const found = new Set<string>();
	const linked = sessions.filter((s) => participants.some((p) => p.sourceSessionId === s.id));
	for (const raw of extractAllMentions(block, knownNames)) {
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
 * Split a moderator handoff into logical blocks: blank-line separated chunks,
 * further splitting a single chunk into individual lines when multiple lines
 * start with distinct `@mention` assignments (for example bullet lists).
 */
function splitIntoLogicalBlocks(message: string): string[] {
	const paragraphs = message
		.split(/\n{2,}/)
		.map((chunk) => chunk.trim())
		.filter(Boolean);
	const blocks: string[] = [];
	const lineStartsWithMention = /^(?:[-*+]\s+|\d+\.\s+|#{1,6}\s+)?(?:\*\*|__|`|_)?@/;
	for (const para of paragraphs) {
		const lines = para.split('\n');
		let mentionStartLines = 0;
		for (const line of lines) {
			if (lineStartsWithMention.test(line.trim())) mentionStartLines++;
		}
		if (mentionStartLines >= 2) {
			// Group each mention-led line with any indented/continuation lines beneath it.
			let current: string[] = [];
			for (const line of lines) {
				if (lineStartsWithMention.test(line.trim()) && current.length > 0) {
					blocks.push(current.join('\n').trim());
					current = [line];
				} else {
					current.push(line);
				}
			}
			if (current.length > 0) blocks.push(current.join('\n').trim());
		} else {
			blocks.push(para);
		}
	}
	return blocks;
}

/**
 * Extract the slice of a multi-agent moderator message relevant to `targetName`.
 *
 * Conservative by design:
 * - If the message addresses fewer than 2 participants, returns `message` as-is.
 * - If no block is exclusive to another participant (e.g. a shared single-paragraph
 *   instruction mentioning `@A and @B`), returns `message` as-is.
 * - Otherwise keeps all unaddressed shared framing blocks plus every block that
 *   mentions `targetName`, dropping blocks directed solely at other participants.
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

	const blocks = splitIntoLogicalBlocks(message);
	if (blocks.length < 2) return message;

	const classified = blocks.map((text) => ({
		text,
		mentions: mentionedParticipantsInBlock(text, participants, sessions, knownNames),
	}));

	const hasTargetBlock = classified.some((b) => b.mentions.has(targetName));
	const hasExclusiveOtherBlock = classified.some(
		(b) => b.mentions.size > 0 && !b.mentions.has(targetName)
	);
	if (!hasTargetBlock || !hasExclusiveOtherBlock) return message;

	const kept = classified
		.filter((b) => b.mentions.size === 0 || b.mentions.has(targetName))
		.map((b) => b.text);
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
	participantContext: string;
	routingProtocol: string;
	deltaHistory: string;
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
	sections.push(
		`## Current Participants (you can @mention these for follow-up):\n${opts.participantContext}`
	);
	sections.push(opts.routingProtocol);
	sections.push(`## New Responses Since Your Last Turn:\n${opts.deltaHistory}`);
	sections.push(
		`## Your Task:\nReview the new agent responses above. Remember the user may be in moderator-only view and see only what you write.\n1. If the request is answered, synthesize a self-contained final answer for the user (NO @mentions, NO !autorun).\n2. If more work or follow-up is needed, @mention the specific agent(s).\n\n**IMPORTANT: Do NOT include any !autorun directives in this synthesis response.**`
	);
	return sections.join('\n\n');
}
