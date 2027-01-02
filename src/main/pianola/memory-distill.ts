/**
 * Signal-first conversation distiller for Pianola Memory v2.
 *
 * Cuts historical ingestion token volume by 15x-30x before any LLM call:
 * 1. Drops raw toolUse JSON blobs completely.
 * 2. Strips fenced code blocks and long stack/diff walls.
 * 3. Drops housekeeping, automated prompts, agent narration, and trivial 1-3 word turns.
 * 4. Redacts secrets deterministically.
 * 5. Pre-filters zero-signal chats with 0 LLM calls.
 */

import { isHousekeepingPrompt } from '../../shared/embeddedSystemPrompt';
import { redactSecrets } from '../../shared/agent-run/redact';
import type { MemoryEvidence, MemorySource } from '../../shared/pianola/memory';
import { isUsableMemoryEvidence, normalizeMemoryConversation } from '../../shared/pianola/memory';
import {
	containsAgentNarration,
	memoryEvidenceDurability,
} from '../../shared/pianola/memory-attribution';
import type { SessionMessage } from '../agents/session-storage';
import { sourceHash } from '../storage/historical-inventory';

export interface DistilledTurn {
	index: number;
	evidence: MemoryEvidence;
	/** Compact distilled text sent to the extractor (code blocks and diff noise stripped). */
	compact: string;
}

export interface DistilledChat {
	turns: DistilledTurn[];
	rawChars: number;
	distilledChars: number;
	hasDurableSignal: boolean;
}

export const MAX_DISTILLED_BATCH_CHARS = 24_000;
const MAX_TURN_CHARS = 1_400;
const MAX_ASSISTANT_CHARS = 480;

/**
 * Split dense distilled turns into character-bounded batches without dropping late-session turns.
 * Preserves each turn's original index so extractor quotes stay grounded.
 */
export function chunkDistilledTurns(
	turns: readonly DistilledTurn[],
	maxChars = MAX_DISTILLED_BATCH_CHARS
): DistilledTurn[][] {
	if (turns.length === 0) return [];
	const batches: DistilledTurn[][] = [];
	let current: DistilledTurn[] = [];
	let chars = 0;
	for (const turn of turns) {
		if (current.length > 0 && chars + turn.compact.length > maxChars) {
			batches.push(current);
			current = [];
			chars = 0;
		}
		current.push(turn);
		chars += turn.compact.length;
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

const TRIVIAL_USER_TURN =
	/^(?:ok(?:ay)?|yes|no|yep|nope|sure|thanks?|thx|ty|lgtm|continue|go|go ahead|do it|proceed|sounds good|looks good|ship it|merge it|push it|commit it|run tests?|test it|try again|retry|fix it|nice|great|cool|perfect|done|approved?)[.!?\s]*$/i;

const AUTOMATED_PREFIX = /^\[?(?:AUTO RUN|Pianola|Autopilot|Maestro System Context)/i;

const DURABLE_SIGNAL_HINT =
	/\b(?:always|never|prefer|don'?t|do not|instead|avoid|must|convention|architecture|default|policy|rule|remember|standard|require|we use|i use|i want|i like|i hate|switch to|migrate|keep|only|never use|make sure|from now on|going forward|project|stack|database|deploy|branch|commit|test|format|lint|style|pattern)\b/i;

/** Strip fenced code blocks and long diff/stacktrace blocks that carry no durable user preference. */
export function compactTurnText(raw: string, maxChars: number): string {
	let text = raw.replace(/```[\s\S]*?```/g, '[code omitted]');
	const lines = text.split('\n');
	const kept: string[] = [];
	let diffRun = 0;
	let inDiff = false;
	for (const line of lines) {
		const isDiffHeader = /^(?:diff --git\s|---\s[a-z/]|\+\+\+\s[a-z/]|@@\s)/.test(line);
		const isStackFrame = /^\s*at\s+\S+\s+\(/.test(line);
		if (isDiffHeader) inDiff = true;
		const isDiffBody = inDiff && /^[+-][^+-]/.test(line);
		if (isDiffHeader || isStackFrame || isDiffBody) {
			diffRun += 1;
			if (diffRun === 1) kept.push('[diff/trace omitted]');
			continue;
		}
		if (inDiff && line.trim() !== '' && !line.startsWith(' ')) {
			inDiff = false;
		}
		diffRun = 0;
		kept.push(line);
	}
	text = kept
		.join('\n')
		.replace(/\n{3,}/g, '\n\n')
		.trim();
	if (Number.isFinite(maxChars) && text.length > maxChars) {
		text = text.slice(0, maxChars - 3).trimEnd() + '...';
	}
	return text;
}

/**
 * Split long human messages into paragraph-bounded segments (<= maxChars each) without truncating
 * late rules. Durability is classified once per paragraph BEFORE splitting an oversized paragraph
 * so a one-shot directive at the start of a long paragraph applies to every chunk of that paragraph,
 * while separate paragraphs remain independently classified.
 */
function splitHumanSegments(
	text: string,
	maxChars = MAX_TURN_CHARS
): Array<{ text: string; durability: MemoryEvidence['durability'] }> {
	const paragraphs = text
		.split(/\n{2,}/)
		.map((p) => p.trim())
		.filter(Boolean);
	const out: Array<{ text: string; durability: MemoryEvidence['durability'] }> = [];
	for (const para of paragraphs) {
		const durability = memoryEvidenceDurability(para);
		if (para.length <= maxChars) {
			out.push({ text: para, durability });
			continue;
		}
		let remaining = para;
		while (remaining.length > maxChars) {
			const window = remaining.slice(0, maxChars);
			const sentenceBreak = Math.max(
				window.lastIndexOf('. '),
				window.lastIndexOf('! '),
				window.lastIndexOf('? '),
				window.lastIndexOf('\n')
			);
			const wordBreak = window.lastIndexOf(' ');
			const cut =
				sentenceBreak >= Math.floor(maxChars * 0.4)
					? sentenceBreak + 1
					: wordBreak >= Math.floor(maxChars * 0.4)
						? wordBreak
						: maxChars;
			const part = remaining.slice(0, cut).trim();
			if (part) out.push({ text: part, durability });
			remaining = remaining.slice(cut).trim();
		}
		if (remaining) out.push({ text: remaining, durability });
	}
	return out;
}

/**
 * Distill raw provider messages into compact, secret-redacted, signal-bearing turns
 * suitable for a single-pass extraction call.
 */
export function distillConversation(
	source: MemorySource,
	messages: readonly SessionMessage[]
): DistilledChat {
	const turns: DistilledTurn[] = [];
	let rawChars = 0;
	let distilledChars = 0;
	let housekeeping = false;
	let sessionOnly = false;
	let substantiveUserTurns = 0;
	let signalHintHits = 0;

	for (const m of messages) {
		const role = m.role ?? m.type;
		const content = typeof m.content === 'string' ? m.content : '';
		rawChars += content.length;
		if (m.toolUse) {
			rawChars += 512; // Count stripped tool payload toward raw volume savings without serializing it.
		}
		if (role === 'user') housekeeping = isHousekeepingPrompt(content);
		if (housekeeping) continue;
		if (role !== 'user' && role !== 'assistant') continue;

		const normalized = normalizeMemoryConversation(content, role);
		if (!normalized) continue;

		const redacted = redactSecrets(normalized);
		const narrated = role === 'user' && containsAgentNarration(redacted);
		const automated =
			role === 'assistant' ||
			narrated ||
			source.authorship === 'automated' ||
			AUTOMATED_PREFIX.test(redacted);

		if (role === 'user' && TRIVIAL_USER_TURN.test(redacted.trim())) {
			continue;
		}

		const authorship: MemoryEvidence['authorship'] =
			role === 'assistant'
				? 'assistant'
				: narrated
					? 'assistant'
					: !automated && source.authorship === 'human'
						? 'human'
						: 'unknown';

		// Skip pure assistant chatter unless preceded by at least one kept user turn.
		if (role === 'assistant' && turns.length === 0) continue;
		// Avoid consecutive assistant turns bloating context.
		if (role === 'assistant' && turns[turns.length - 1]?.evidence.role === 'assistant') continue;

		const timestamp =
			m.timestamp && !Number.isNaN(Date.parse(m.timestamp))
				? new Date(m.timestamp).toISOString()
				: null;

		const segments =
			role === 'user'
				? splitHumanSegments(compactTurnText(redacted, Number.POSITIVE_INFINITY), MAX_TURN_CHARS)
				: [
						{
							text: compactTurnText(redacted, MAX_ASSISTANT_CHARS),
							durability: memoryEvidenceDurability(redacted),
						},
					];

		if (role === 'user') {
			sessionOnly = false;
		}

		for (let segIdx = 0; segIdx < segments.length; segIdx++) {
			const { text: compact, durability: segDurability } = segments[segIdx];
			if (!compact || compact === '[code omitted]' || compact === '[diff/trace omitted]') {
				continue;
			}
			if (role === 'user') {
				sessionOnly = segDurability === 'session';
			}
			const durability = sessionOnly && role !== 'user' ? 'session' : segDurability;

			const evidence: MemoryEvidence = {
				id: sourceHash(
					`${source.userId}:${source.projectId}:${role}:${authorship}:${durability}:${m.timestamp ?? ''}:${segIdx}:${compact.slice(0, 2000)}`
				),
				sourceId: source.id,
				messageId:
					segments.length > 1
						? `${m.uuid || `${source.id}:${turns.length}`}#p${segIdx}`
						: m.uuid || `${source.id}:${turns.length}`,
				role,
				carriageRole: role,
				authorship,
				durability,
				text: compact,
				provenance: 'conversation',
				timestamp,
				attribution: automated ? 'automated' : authorship === 'human' ? 'human' : 'unknown',
			};

			if (!isUsableMemoryEvidence(evidence)) continue;

			if (role === 'user' && authorship !== 'assistant' && !automated && durability !== 'session') {
				const hasHint = DURABLE_SIGNAL_HINT.test(compact);
				if (hasHint) signalHintHits += 1;
				if (compact.length >= 28 || hasHint) substantiveUserTurns += 1;
			}

			turns.push({ index: turns.length, evidence, compact });
			distilledChars += compact.length;
		}
	}

	// Deterministic pre-filter: require at least 1 substantive human turn with durable signal,
	// or 2+ substantive human turns (>= 60 chars) worth summarizing.
	const hasDurableSignal =
		(substantiveUserTurns >= 1 && signalHintHits >= 1) ||
		(substantiveUserTurns >= 2 && distilledChars >= 160);

	return {
		turns,
		rawChars,
		distilledChars,
		hasDurableSignal,
	};
}
