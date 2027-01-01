/**
 * @file groupchat/prompt-context.ts
 * @description Pure prompt shaping helpers for resumed Group Chat turns.
 *
 * Cuts input token bloat without changing the user-facing transcript or
 * routing protocol:
 * - Resumed moderator turns send only unseen chat log entries (delta) and omit
 *   re-sending the full static system/workflow-planning prose the provider
 *   session already holds in KV cache.
 * - Multi-participant handoffs keep the full moderator message verbatim for
 *   shared context and cross-agent contracts, prepending a single focus line
 *   telling each participant which part is theirs.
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

const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})/;

/**
 * Strip fenced code blocks (line-by-line, fence-aware), inline code spans, and
 * email/URL/path `@` tokens before scanning for executable participant `@mentions`
 * so code fixtures like Python `@Frontend` decorators or `support@Backend` never
 * trigger a multi-participant focus directive.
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
	// Match each complete inline-code span; keep bare `@mention` spans (supported by the router)
	// and strip all other inline code so same-line spans never pair across closing/opening ticks.
	const withoutInlineCode = withoutFences.replace(/`([^`\n]+)`/g, (span, inner: string) =>
		/^@[^\s`]+$/.test(inner) ? span : ''
	);
	// Mask `@` immediately preceded by alphanumeric/path/email chars (e.g. support@Backend or /@Backend),
	// excluding `_` so markdown italic/bold `_@Backend_` and `__@Backend__` stay intact.
	return withoutInlineCode.replace(/([A-Za-z0-9./-])@/g, '$1 ');
}

/**
 * Resolve which canonical participant names a text block addresses, mapping
 * each canonical name to the first matched mention token (without markdown
 * wrappers) so GUID or renamed-session mentions remain recognizable in focus lines.
 */
function mentionedParticipantsInBlock(
	block: string,
	participants: readonly GroupChatParticipant[],
	sessions: readonly GroupChatSessionInfo[],
	knownNames: readonly string[]
): Map<string, string> {
	const found = new Map<string, string>();
	const linked = sessions.filter((s) => participants.some((p) => p.sourceSessionId === s.id));
	const scannable = stripNonMentionSyntax(block);
	for (const raw of extractAllMentions(scannable, knownNames)) {
		const cleaned = stripMarkdownFormatting(raw);
		if (isAgentGuid(cleaned)) {
			const lower = cleaned.toLowerCase();
			const byGuid = participants.find((p) => p.sourceSessionId?.toLowerCase() === lower);
			if (byGuid && !found.has(byGuid.name)) found.set(byGuid.name, cleaned);
			continue;
		}
		const byName = findUniqueMentionMatch(raw, participants, (p) => p.name);
		if (byName) {
			if (!found.has(byName.name)) found.set(byName.name, cleaned);
			continue;
		}
		const session = findUniqueMentionMatch(raw, linked, (s) => s.name);
		const bySession = session
			? participants.find((p) => p.sourceSessionId === session.id)
			: undefined;
		if (bySession && !found.has(bySession.name)) found.set(bySession.name, cleaned);
	}
	return found;
}

/**
 * Scope a multi-participant moderator handoff for `targetName` without altering
 * or dropping any prose from the handoff.
 *
 * - When fewer than 2 participants are mentioned (or `targetName` is not among
 *   them), returns `message` untouched.
 * - When 2+ participants are mentioned, prepends a single focus line naming
 *   `targetName` (and its matched mention token when different, such as a GUID
 *   or alias) followed by the complete unmodified `message` so every agent
 *   retains shared rules and cross-agent contracts while executing only its own
 *   assignment.
 */
export function scopeMessageForParticipant(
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
	const matchedToken = allMentioned.get(targetName);
	if (allMentioned.size < 2 || !matchedToken) return message;

	const targetLabel =
		matchedToken !== targetName ? `${targetName} (@${matchedToken})` : `@${matchedToken}`;
	return `Focus on the request addressed to ${targetLabel} below; requests addressed exclusively to other participants are included for context only.\n\n${message}`;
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
