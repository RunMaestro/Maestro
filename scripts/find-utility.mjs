#!/usr/bin/env node
// Finds an existing helper, hook, component, type, or constant before a second
// one is written. Run via `npm run -s utils:find -- <word> [<word>...] [--full]`.
//
// The canonical-utilities index is one line per entry, spread over CLAUDE.md and
// the domain guides so no session has to load all of it. This searches every
// line at once. A line matches when it holds every word, in any case. Entries
// that hold the words only in their full text (the failure they replaced, their
// traps) are listed after them, because a helper is often described there in the
// words of the person who needed it. `--full` prints the full entry of each
// index match instead of its line.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	CANON_DOC,
	INDEX_DOC,
	entryLines,
	indexEntries,
	mainIndexSection,
	readSpillSections,
} from './verify-docs-paths.mjs';

/**
 * Agent harnesses and output hooks cut a tool result at a few thousand
 * characters, so a broad search asks for another word instead of printing on.
 */
export const MAX_RESULTS = 12;
/** Full entries run to several thousand characters each. */
export const MAX_FULL_RESULTS = 2;
export const MAX_RELATED = 6;

/**
 * Index entries under `root` that hold every word: `matches` on the index line,
 * those with every word in the title first, and `related` only in the full
 * entry. Each is { title, line, full }.
 */
export function findUtilities(root, words) {
	const read = (doc) => readFileSync(resolve(root, doc), 'utf8');
	const wanted = words.map((word) => word.toLowerCase());
	const holds = (text) => {
		const lower = text.toLowerCase();
		return wanted.every((word) => lower.includes(word));
	};
	const fullByTitle = new Map(entryLines(read(CANON_DOC)));
	const entries = indexEntries(mainIndexSection(read(INDEX_DOC)), readSpillSections(root)).map(
		([title, line]) => ({ title, line, full: fullByTitle.get(title) ?? line })
	);
	return {
		matches: [
			...entries.filter((entry) => holds(entry.title)),
			...entries.filter((entry) => !holds(entry.title) && holds(entry.line)),
		],
		related: entries.filter((entry) => !holds(entry.line) && holds(entry.full)),
	};
}

/** What the command prints for a search. */
export function formatUtilities({ matches, related }, words, { full = false } = {}) {
	const query = words.join(' ');
	if (matches.length + related.length === 0) {
		return `No indexed utility matches "${query}". Try another word before you write a new one.`;
	}
	const section = (heading, entries, limit, print) =>
		entries.length === 0
			? []
			: [
					`${heading} (${entries.length}):`,
					...entries.slice(0, limit).map(print),
					...(entries.length > limit
						? [`... ${entries.length - limit} more. Add a word to narrow the search.`]
						: []),
				];
	return [
		...section(`Matches for "${query}"`, matches, full ? MAX_FULL_RESULTS : MAX_RESULTS, (entry) =>
			full ? entry.full : entry.line
		),
		...section('Named only in the full entry', related, MAX_RELATED, (entry) => `- ${entry.title}`),
	].join('\n');
}

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(scriptPath)) {
	const args = process.argv.slice(2);
	const words = args.filter((arg) => arg !== '--full').flatMap((arg) => arg.split(/\s+/));
	if (words.filter(Boolean).length === 0) {
		console.error('Usage: npm run -s utils:find -- <word> [<word>...] [--full]');
		process.exit(1);
	}
	const found = findUtilities(resolve(dirname(scriptPath), '..'), words);
	console.log(formatUtilities(found, words, { full: args.includes('--full') }));
}
