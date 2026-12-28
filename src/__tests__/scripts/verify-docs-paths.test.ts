/**
 * scripts/verify-docs-paths.mjs (`npm run docs:verify`) keeps CLAUDE.md's
 * "Commonly-reimplemented functions" list an INDEX. CLAUDE.md is loaded into
 * every agent session, and that list once grew to 212KB because nothing
 * stopped a full rationale from being written into an index line. These tests
 * pin each finding the script reports, and that the real repo passes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
	CANON_DOC,
	INDEX_DOC,
	INDEX_HEADING,
	MAX_INDEX_DOC_CHARS,
	MAX_INDEX_LINE,
	SPILL_DOCS,
	SPILL_HEADING,
	verifyDocs,
} from '../../../scripts/verify-docs-paths.mjs';

const REPO_ROOT = path.join(__dirname, '../../..');

function plant(root: string, relative: string, content = 'x'): void {
	const file = path.join(root, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, content);
}

/** A CLAUDE.md whose index holds `lines`, followed by an unrelated section. */
function indexDoc(lines: string[]): string {
	return [
		'# CLAUDE.md',
		'',
		`${INDEX_HEADING} (do NOT add new copies)`,
		'',
		...lines,
		'',
		'## Next Section',
		'',
		'- **Not an index entry:** a bullet in another section',
		'',
	].join('\n');
}

/** A domain guide whose spilled index section holds `lines`, then prose. */
function spillDoc(lines: string[], prose = ''): string {
	return [
		'# A Guide',
		'',
		prose,
		'',
		`${SPILL_HEADING}: a domain`,
		'',
		'#### A group',
		'',
		...lines,
		'',
	].join('\n');
}

describe('verify-docs-paths', () => {
	let sandbox: string;

	beforeEach(() => {
		sandbox = mkdtempSync(path.join(tmpdir(), 'verify-docs-paths-'));
		plant(sandbox, 'src/shared/formatters.ts');
		for (const doc of SPILL_DOCS) plant(sandbox, doc, spillDoc([]));
	});

	afterEach(() => {
		rmSync(sandbox, { recursive: true, force: true });
	});

	function write(indexLines: string[], canonLines: string[]): void {
		plant(sandbox, INDEX_DOC, indexDoc(indexLines));
		plant(sandbox, CANON_DOC, ['# Canonical Utilities', '', ...canonLines, ''].join('\n'));
	}

	const INDEX_LINE = '- **Format cost:** `formatCost()` in `src/shared/formatters.ts`';
	const CANON_LINE =
		'- **Format cost:** `formatCost()` in `src/shared/formatters.ts`. The why goes here.';

	it('passes when every path resolves and both files list the same titles', () => {
		write([INDEX_LINE], [CANON_LINE]);

		expect(verifyDocs(sandbox)).toEqual({
			findings: [],
			checkedPaths: 2,
			indexEntries: 1,
			canonEntries: 1,
			indexDocChars: expect.any(Number),
		});
	});

	it('reports a path that no longer exists, naming the doc that asserts it', () => {
		write(
			['- **Format cost:** `formatCost()` in `src/shared/gone.ts`'],
			['- **Format cost:** `formatCost()` in `src/shared/formatters.ts`']
		);

		expect(verifyDocs(sandbox).findings).toEqual([
			`MISSING: src/shared/gone.ts (asserted in ${INDEX_DOC})`,
		]);
	});

	it('reports an index line that has grown past one line of symbols and paths', () => {
		const bloated = `${INDEX_LINE}. ${'Rationale that belongs next door. '.repeat(12)}`;
		expect(bloated.length).toBeGreaterThan(MAX_INDEX_LINE);
		write([bloated], [CANON_LINE]);

		const { findings } = verifyDocs(sandbox);

		expect(findings).toHaveLength(1);
		expect(findings[0]).toContain('"Format cost"');
		expect(findings[0]).toContain(`max ${MAX_INDEX_LINE}`);
	});

	// A Windows checkout with autocrlf ends every line in a carriage return. A
	// line exactly at the limit read as one over it there, and only there.
	it('measures an index line without the carriage return of a CRLF checkout', () => {
		const atLimit = `${INDEX_LINE} ${'x'.repeat(MAX_INDEX_LINE)}`.slice(0, MAX_INDEX_LINE);
		expect(atLimit).toHaveLength(MAX_INDEX_LINE);
		plant(sandbox, 'src/shared/formatters.ts');
		plant(sandbox, INDEX_DOC, indexDoc([atLimit]).replace(/\n/g, '\r\n'));
		plant(sandbox, CANON_DOC, ['# Canonical Utilities', '', CANON_LINE, ''].join('\r\n'));

		expect(verifyDocs(sandbox).findings).toEqual([]);
	});

	// The index is sliced at the next section's "\n", which leaves the last line's
	// carriage return behind with no newline after it.
	it('measures the last index line the same when the next section follows it directly', () => {
		const atLimit = `${INDEX_LINE} ${'x'.repeat(MAX_INDEX_LINE)}`.slice(0, MAX_INDEX_LINE);
		plant(sandbox, 'src/shared/formatters.ts');
		plant(
			sandbox,
			INDEX_DOC,
			[
				'# CLAUDE.md',
				'',
				`${INDEX_HEADING} (do NOT add new copies)`,
				'',
				atLimit,
				'## Next Section',
				'',
			].join('\r\n')
		);
		plant(sandbox, CANON_DOC, ['# Canonical Utilities', '', CANON_LINE, ''].join('\r\n'));

		expect(verifyDocs(sandbox).findings).toEqual([]);
	});

	it('leaves a long entry in the full-rationale file alone', () => {
		write([INDEX_LINE], [`${CANON_LINE} ${'A long reasoned paragraph. '.repeat(40)}`]);

		expect(verifyDocs(sandbox).findings).toEqual([]);
	});

	it('measures CRLF lines without the trailing carriage return at the 320/321 boundary', () => {
		const exact = INDEX_LINE.padEnd(MAX_INDEX_LINE, 'x');
		const over = `${exact}x`;
		expect(exact.length).toBe(MAX_INDEX_LINE);
		expect(over.length).toBe(MAX_INDEX_LINE + 1);

		const canon = ['# Canonical Utilities', '', CANON_LINE, ''].join('\r\n');
		plant(sandbox, CANON_DOC, canon);

		plant(sandbox, INDEX_DOC, indexDoc([exact]).replace(/\n/g, '\r\n'));
		expect(verifyDocs(sandbox).findings).toEqual([]);

		plant(sandbox, INDEX_DOC, indexDoc([over]).replace(/\n/g, '\r\n'));
		const { findings } = verifyDocs(sandbox);
		expect(findings).toHaveLength(1);
		expect(findings[0]).toContain(`${MAX_INDEX_LINE + 1} chars (max ${MAX_INDEX_LINE})`);
	});

	it('reports an index line with no full entry, and a full entry with no index line', () => {
		write(
			[INDEX_LINE, '- **Only in the index:** `a()` in `src/shared/formatters.ts`'],
			[CANON_LINE, '- **Only in the canon:** `b()` in `src/shared/formatters.ts`']
		);

		expect(verifyDocs(sandbox).findings).toEqual([
			`INDEX: "Only in the index" has no full entry in ${CANON_DOC}`,
			`INDEX: "Only in the canon" has no index line in ${INDEX_DOC} or a spill guide`,
		]);
	});

	it('reports a title listed twice in either file', () => {
		write([INDEX_LINE, INDEX_LINE], [CANON_LINE, CANON_LINE]);

		expect(verifyDocs(sandbox).findings).toEqual([
			`INDEX: "Format cost" is listed twice in ${INDEX_DOC}`,
			`INDEX: "Format cost" has two entries in ${CANON_DOC}`,
		]);
	});

	it('does not read bullets outside the index section as index entries', () => {
		write([INDEX_LINE], [CANON_LINE]);

		// indexDoc() plants a `- **...:**` bullet under the next `## ` heading.
		expect(verifyDocs(sandbox).indexEntries).toBe(1);
	});

	it('reports a CLAUDE.md that has lost the index heading', () => {
		plant(sandbox, INDEX_DOC, '# CLAUDE.md\n');
		plant(sandbox, CANON_DOC, `${CANON_LINE}\n`);

		expect(verifyDocs(sandbox).findings).toEqual([
			`INDEX: "${INDEX_HEADING}" heading not found in ${INDEX_DOC}`,
		]);
	});

	// The per-line cap never bounded the whole file: every new entry passed on
	// its own while CLAUDE.md grew past the 150k characters Claude Code loads.
	it('reports a CLAUDE.md over its size budget', () => {
		write([INDEX_LINE], [CANON_LINE]);
		const doc = indexDoc([INDEX_LINE]);
		plant(sandbox, INDEX_DOC, doc + 'x'.repeat(MAX_INDEX_DOC_CHARS - doc.length + 1));

		expect(verifyDocs(sandbox).findings).toEqual([
			`SIZE: ${INDEX_DOC} is ${MAX_INDEX_DOC_CHARS + 1} chars (max ${MAX_INDEX_DOC_CHARS}). ` +
				`Move one domain's index lines into its guide and add the guide to SPILL_DOCS.`,
		]);
	});

	it('measures the size budget without the carriage returns of a CRLF checkout', () => {
		write([INDEX_LINE], [CANON_LINE]);
		const doc = indexDoc([INDEX_LINE]);
		const atBudget = doc + 'x'.repeat(MAX_INDEX_DOC_CHARS - doc.length);
		plant(sandbox, INDEX_DOC, atBudget.replace(/\n/g, '\r\n'));

		const result = verifyDocs(sandbox);
		expect(result.findings).toEqual([]);
		expect(result.indexDocChars).toBe(MAX_INDEX_DOC_CHARS);
	});

	it('counts index lines a domain guide holds, and checks only that section', () => {
		const spilled = '- **Spilled:** `c()` in `src/shared/formatters.ts`';
		write([INDEX_LINE], [CANON_LINE, '- **Spilled:** `c()` in `src/shared/formatters.ts`. Why.']);
		// A stale path in the guide's prose is history, not an index claim.
		plant(sandbox, SPILL_DOCS[0], spillDoc([spilled], 'Once lived in `src/shared/old.ts`.'));

		const result = verifyDocs(sandbox);
		expect(result.findings).toEqual([]);
		expect(result.indexEntries).toBe(2);
	});

	it('reports a title in both CLAUDE.md and a domain guide, and a bloated spilled line', () => {
		const bloated = `${INDEX_LINE}. ${'Rationale that belongs next door. '.repeat(12)}`;
		write([INDEX_LINE], [CANON_LINE]);
		plant(sandbox, SPILL_DOCS[0], spillDoc([bloated]));

		const { findings } = verifyDocs(sandbox);
		expect(findings).toHaveLength(2);
		expect(findings[0]).toContain(`Keep the symbols and path in ${SPILL_DOCS[0]}`);
		expect(findings[1]).toBe(
			`INDEX: "Format cost" is listed twice in ${INDEX_DOC} and ${SPILL_DOCS[0]}`
		);
	});

	it('reports a domain guide that is missing or has lost its index section', () => {
		write([INDEX_LINE], [CANON_LINE]);
		plant(sandbox, SPILL_DOCS[0], '# A Guide\n');
		rmSync(path.join(sandbox, SPILL_DOCS[1]));

		expect(verifyDocs(sandbox).findings).toEqual([
			`INDEX: "${SPILL_HEADING}: <domain>" heading not found in ${SPILL_DOCS[0]}`,
			`INDEX: spill guide ${SPILL_DOCS[1]} does not exist`,
		]);
	});

	it('passes on this repository', () => {
		const result = verifyDocs(REPO_ROOT);

		expect(result.findings).toEqual([]);
		expect(result.indexEntries).toBeGreaterThan(0);
		expect(result.indexEntries).toBe(result.canonEntries);
	});
});
