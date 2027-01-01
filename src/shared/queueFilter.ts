/**
 * The execution queue's filter rule, shared by the Execution Queue modal and
 * `maestro-cli queue list --filter`, so both always agree on what is a hit.
 *
 * Names are matched fuzzily, like the command palette. Message text is matched as
 * a SUBSTRING: a prompt is long enough to hold almost any short word's letters in
 * order, so a fuzzy "theme" would return most of the queue.
 */

import { fuzzyMatch, fuzzyMatchWithIndices } from './fuzzyMatch';

/** What a queued item is matched on. */
export interface QueueFilterFields {
	agentName?: string;
	tabName?: string;
	text?: string;
	command?: string;
	commandArgs?: string;
	commandDescription?: string;
}

/** What a queued card's three lines hold at the modal's narrowest. */
const CARD_CHARS = 130;
/** Text kept before a hit the preview moves to. */
const LEAD_CHARS = 40;

/** Whether an item matches EVERY term (from `splitFilterTerms`). No terms match everything. */
export function matchesQueueFilter(fields: QueueFilterFields, terms: string[]): boolean {
	if (terms.length === 0) return true;
	// Newline-joined so a term cannot straddle two fields.
	const body = [fields.text, fields.command, fields.commandArgs, fields.commandDescription]
		.filter(Boolean)
		.join('\n')
		.toLowerCase();
	return terms.every(
		(term) =>
			body.includes(term) ||
			fuzzyMatch(fields.agentName ?? '', term) ||
			fuzzyMatch(fields.tabName ?? '', term)
	);
}

/** Positions in an agent or tab name to highlight, a literal run before scattered letters. */
export function queueFilterNameIndices(name: string, terms: string[]): Set<number> {
	const indices = new Set<number>();
	const lower = name.toLowerCase();
	for (const term of terms) {
		const at = lower.indexOf(term);
		const hits =
			at >= 0
				? Array.from({ length: term.length }, (_, i) => at + i)
				: fuzzyMatchWithIndices(name, term);
		hits.forEach((i) => indices.add(i));
	}
	return indices;
}

/**
 * The text a filtered card shows. When the first hit is too deep for the clamped card to
 * reach, the text starts just before it, so a card never looks like it matched nothing.
 */
export function queueFilterPreview(text: string, terms: string[]): string {
	const lower = text.toLowerCase();
	const hits = terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0);
	const first = Math.min(...hits);
	if (hits.length === 0 || first <= CARD_CHARS - LEAD_CHARS) return text;
	const lead = text.slice(first - LEAD_CHARS, first);
	// Start on a whole word when there is one.
	return `...${lead.slice(lead.search(/\s/) + 1)}${text.slice(first)}`;
}
