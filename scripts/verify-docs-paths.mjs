#!/usr/bin/env node
// Verifies the two halves of the canonical-utilities docs against the repo and
// against each other. Run via `npm run docs:verify`. Exits non-zero on any
// finding.
//
//   PATH   every `src/...` path asserted in any root CLAUDE*.md or in
//          CANONICAL-UTILITIES.md still resolves on disk. These files are
//          ground truth for every agent session; a stale path teaches an agent
//          to import from a file that no longer exists.
//   INDEX  CLAUDE.md's "Commonly-reimplemented functions" list stays an INDEX:
//          one line per entry, at most MAX_INDEX_LINE characters, and exactly
//          the same set of titles as CANONICAL-UTILITIES.md. A domain's lines
//          may live in its own guide instead (SPILL_DOCS); the set is the union.
//   SIZE   CLAUDE.md stays under MAX_INDEX_DOC_CHARS in total.
//
// INDEX exists because CLAUDE.md is loaded into EVERY session. Nothing stopped
// an agent from writing a feature's whole rationale into its index line, and
// the list grew from one line per entry to 212KB (about 53K tokens paid on
// every turn of every conversation) while the full entries next door went
// stale. Rationale belongs in CANONICAL-UTILITIES.md, which is read on demand.
//
// SIZE exists because the per-line cap does not bound the whole: every new
// entry passes on its own, and the file grew past the 150k characters Claude
// Code loads in full (170k on rc, December 2026). At 144k it was still 45% of
// every session's start, so every domain's lines moved to its guide and only the
// most-rewritten helpers stay. Find a line with `npm run -s utils:find -- <word>`
// (scripts/find-utility.mjs, which shares this parser). When SIZE fails, move the
// new lines into the guide of their domain.
import { readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INDEX_DOC = 'CLAUDE.md';
export const CANON_DOC = 'docs/agent-guides/CANONICAL-UTILITIES.md';
export const HEADLESS_DOC = 'docs/agent-guides/CLI-HEADLESS.md';
export const INDEX_HEADING = '### Commonly-reimplemented functions';
/** Room for a title, a handful of symbols, and two paths. Not for a paragraph. */
export const MAX_INDEX_LINE = 320;
/**
 * Every session pays for CLAUDE.md before any work, at about 2.3 characters a
 * token. Counted with LF line endings, so a CRLF checkout measures the same.
 */
export const MAX_INDEX_DOC_CHARS = 60_000;
/** Guides that hold a domain's index lines, so CLAUDE.md stays under budget. */
export const SPILL_DOCS = [
	'docs/agent-guides/FEDERATION.md',
	'docs/agent-guides/SQLITE-VIEWER.md',
	'docs/agent-guides/STATS-ANALYTICS.md',
	'docs/agent-guides/CUE-PIPELINE.md',
	'docs/agent-guides/GROUP-CHAT.md',
	'docs/agent-guides/DATAVIEW.md',
	'docs/agent-guides/WEB-MOBILE.md',
	'docs/agent-guides/LOCAL-MODELS.md',
	'docs/agent-guides/AGENT-INFRA.md',
	'docs/agent-guides/PEER-AGENTS.md',
	'docs/agent-guides/UI-PATTERNS.md',
	'docs/agent-guides/CLI-PLAYBOOKS.md',
	'docs/agent-guides/PROCESS-SYSTEM.md',
	'docs/agent-guides/SHARED-UTILS.md',
	'docs/agent-guides/MAIN-LIFECYCLE.md',
	'docs/agent-guides/STATE-PATTERNS.md',
	'docs/agent-guides/RENDERER-SERVICES.md',
	'docs/agent-guides/PARKED-TRANSCRIPTS.md',
];
/** A spill guide's index section: `## Commonly-reimplemented functions: <domain>`. */
export const SPILL_HEADING = '## Commonly-reimplemented functions';

/**
 * `- **Title:** ...` entries, as [title, line]. Splits on CRLF as well as LF:
 * a Windows checkout has CRLF endings, and a trailing `\r` would count toward
 * the line length and fail an index line that is exactly at the limit.
 */
export function entryLines(text) {
	return text
		.split(/\r?\n/)
		.map((line) => [line.match(/^- \*\*(.+?):\*\*/)?.[1], line])
		.filter(([title]) => title);
}

/** The text from `heading` (at a line start) to the next `## ` section, or null. */
function sectionFrom(text, heading) {
	const start = text.search(new RegExp(`^${heading}`, 'm'));
	if (start === -1) return null;
	const rest = text.slice(start);
	const end = rest.slice(heading.length).search(/\r?\n## /);
	return end === -1 ? rest : rest.slice(0, heading.length + end);
}

/** The index section CLAUDE.md itself holds, up to its next top-level section, or null. */
export function mainIndexSection(text) {
	return sectionFrom(text, INDEX_HEADING);
}

/** Each spill guide's index section by doc. `null`: no such section; `undefined`: no such file. */
export function readSpillSections(root) {
	return Object.fromEntries(
		SPILL_DOCS.map((doc) => {
			const file = resolve(root, doc);
			if (!existsSync(file)) return [doc, undefined];
			return [doc, sectionFrom(readFileSync(file, 'utf8'), SPILL_HEADING)];
		})
	);
}

/** Every index entry as [title, line, doc], from CLAUDE.md and then the guides. */
export function indexEntries(mainSection, spillSections) {
	return [[INDEX_DOC, mainSection], ...Object.entries(spillSections)].flatMap(([doc, section]) =>
		section ? entryLines(section).map((entry) => [...entry, doc]) : []
	);
}

function duplicateTitles(list) {
	const titles = list.map(([title]) => title);
	return [...new Set(titles.filter((title, i) => titles.indexOf(title) !== i))];
}

/**
 * Check the docs under `root`. Returns every finding as a printable line, plus
 * the counts the summary reports. Pure apart from reading the tree, so a test
 * can point it at a fixture.
 */
export function verifyDocs(root) {
	const texts = {
		[INDEX_DOC]: readFileSync(resolve(root, INDEX_DOC), 'utf8'),
		[CANON_DOC]: readFileSync(resolve(root, CANON_DOC), 'utf8'),
	};
	if (existsSync(resolve(root, HEADLESS_DOC))) {
		texts[HEADLESS_DOC] = readFileSync(resolve(root, HEADLESS_DOC), 'utf8');
	}
	// Every CLAUDE*.md at the repo root is loaded into agent context, so each
	// one is path-checked too. Only CLAUDE.md carries the INDEX.
	const pathTexts = { ...texts };
	const findings = [];
	// A spill guide is path-checked only inside its index section: the rest of
	// a guide is prose and history, not a claim about where a utility lives.
	const spillSections = readSpillSections(root);
	for (const [doc, section] of Object.entries(spillSections)) {
		if (section === undefined) findings.push(`INDEX: spill guide ${doc} does not exist`);
		else if (section === null) {
			findings.push(`INDEX: "${SPILL_HEADING}: <domain>" heading not found in ${doc}`);
		} else pathTexts[doc] = section;
	}
	for (const name of readdirSync(root)
		.filter((n) => /^CLAUDE.*\.md$/.test(n))
		.sort()) {
		pathTexts[name] ??= readFileSync(resolve(root, name), 'utf8');
	}

	// --- PATH
	let checkedPaths = 0;
	for (const [doc, text] of Object.entries(pathTexts)) {
		const paths = new Set(
			[...text.matchAll(/`(src\/[A-Za-z0-9_/.-]+\.(?:ts|tsx|md))`/g)].map((m) => m[1])
		);
		for (const p of paths) {
			checkedPaths++;
			if (!existsSync(resolve(root, p))) findings.push(`MISSING: ${p} (asserted in ${doc})`);
		}
	}

	// --- SIZE
	const indexDocChars = texts[INDEX_DOC].replace(/\r\n/g, '\n').length;
	if (indexDocChars > MAX_INDEX_DOC_CHARS) {
		findings.push(
			`SIZE: ${INDEX_DOC} is ${indexDocChars} chars (max ${MAX_INDEX_DOC_CHARS}). ` +
				`Move index lines into the guide of their domain (SPILL_DOCS).`
		);
	}

	// --- INDEX
	const mainSection = mainIndexSection(texts[INDEX_DOC]);
	if (mainSection === null) {
		findings.push(`INDEX: "${INDEX_HEADING}" heading not found in ${INDEX_DOC}`);
		return { findings, checkedPaths, indexEntries: 0, canonEntries: 0, indexDocChars };
	}
	const index = indexEntries(mainSection, spillSections);
	const canon = entryLines(texts[CANON_DOC]);

	for (const [title, line, doc] of index) {
		if (line.length > MAX_INDEX_LINE) {
			findings.push(
				`INDEX: "${title}" is ${line.length} chars (max ${MAX_INDEX_LINE}). ` +
					`Keep the symbols and path in ${doc}; move the rest to ${CANON_DOC}.`
			);
		}
	}
	for (const title of duplicateTitles(index)) {
		const docs = [...new Set(index.filter(([t]) => t === title).map(([, , doc]) => doc))];
		findings.push(`INDEX: "${title}" is listed twice in ${docs.join(' and ')}`);
	}
	for (const title of duplicateTitles(canon)) {
		findings.push(`INDEX: "${title}" has two entries in ${CANON_DOC}`);
	}

	const indexTitles = new Set(index.map(([title]) => title));
	const canonTitles = new Set(canon.map(([title]) => title));
	for (const title of indexTitles) {
		if (!canonTitles.has(title)) {
			findings.push(`INDEX: "${title}" has no full entry in ${CANON_DOC}`);
		}
	}
	for (const title of canonTitles) {
		if (!indexTitles.has(title)) {
			findings.push(`INDEX: "${title}" has no index line in ${INDEX_DOC} or a spill guide`);
		}
	}

	return {
		findings,
		checkedPaths,
		indexEntries: index.length,
		canonEntries: canon.length,
		indexDocChars,
	};
}

// Run only when invoked directly, so a test can import `verifyDocs`. Both sides
// go through realpath: Node resolves the entry module through symlinks but
// leaves argv[1] as typed.
const scriptPath = realpathSync(fileURLToPath(import.meta.url));

function invokedDirectly() {
	if (!process.argv[1]) return false;
	try {
		return realpathSync(resolve(process.argv[1])) === scriptPath;
	} catch {
		// argv[1] is not a file on disk (a REPL, `node -e`), so this was an import.
		return false;
	}
}

if (invokedDirectly()) {
	const result = verifyDocs(resolve(dirname(scriptPath), '..'));
	for (const finding of result.findings) console.error(finding);
	console.log(
		`docs:verify checked ${result.checkedPaths} asserted paths and ` +
			`${result.indexEntries} index entries against ${result.canonEntries} full entries, ` +
			`${INDEX_DOC} at ${result.indexDocChars}/${MAX_INDEX_DOC_CHARS} chars, ` +
			`${result.findings.length} finding(s)`
	);
	process.exit(result.findings.length === 0 ? 0 : 1);
}
