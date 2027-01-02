/**
 * scripts/find-utility.mjs (`npm run -s utils:find -- <word>`) is how an agent
 * finds an existing helper now that CLAUDE.md no longer carries the whole index.
 * A line it misses is a helper somebody writes twice.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MAX_RESULTS, findUtilities, formatUtilities } from '../../../scripts/find-utility.mjs';
import {
	CANON_DOC,
	INDEX_DOC,
	INDEX_HEADING,
	SPILL_DOCS,
	SPILL_HEADING,
} from '../../../scripts/verify-docs-paths.mjs';

const REPO_ROOT = path.join(__dirname, '../../..');
const TOAST = '- **Toast notifications:** `notifyToast()` in `src/a.ts`';
const COPIED = '- **A copy button:** `useCopiedFeedback()` in `src/b.ts` (not a toast)';
const SPINNER = '- **A loading icon:** `<Spinner>` in `src/c.ts`';

describe('find-utility', () => {
	let sandbox: string;

	function plant(relative: string, content: string): void {
		const file = path.join(sandbox, relative);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, content);
	}

	const titles = (entries: { title: string }[]) => entries.map((entry) => entry.title);

	beforeEach(() => {
		sandbox = mkdtempSync(path.join(tmpdir(), 'find-utility-'));
		// One line stays in CLAUDE.md, the others live in a guide.
		plant(INDEX_DOC, `# CLAUDE.md\n\n${INDEX_HEADING}\n\n${SPINNER}\n\n## Next\n`);
		plant(SPILL_DOCS[0], `# Guide\n\n${SPILL_HEADING}: x\n\n${COPIED}\n${TOAST}\n`);
		plant(
			CANON_DOC,
			[`${TOAST} Never for the clipboard.`, COPIED, `${SPINNER} An svg that wobbled.`].join('\n')
		);
	});

	afterEach(() => {
		rmSync(sandbox, { recursive: true, force: true });
	});

	it('searches CLAUDE.md and the guides, in any case, title matches first', () => {
		expect(titles(findUtilities(sandbox, ['TOAST']).matches)).toEqual([
			'Toast notifications',
			'A copy button',
		]);
		expect(titles(findUtilities(sandbox, ['spinner']).matches)).toEqual(['A loading icon']);
	});

	it('needs every word', () => {
		expect(titles(findUtilities(sandbox, ['toast', 'copy']).matches)).toEqual(['A copy button']);
	});

	it('names an entry that holds the word only in its full text', () => {
		const found = findUtilities(sandbox, ['clipboard']);

		expect(found.matches).toEqual([]);
		expect(titles(found.related)).toEqual(['Toast notifications']);
		expect(formatUtilities(found, ['clipboard'])).toContain('- Toast notifications');
	});

	it('prints the full entry when asked, and says so when nothing matches', () => {
		const found = findUtilities(sandbox, ['spinner']);

		expect(formatUtilities(found, ['spinner'])).not.toContain('wobbled');
		expect(formatUtilities(found, ['spinner'], { full: true })).toContain('wobbled');
		expect(formatUtilities({ matches: [], related: [] }, ['zebra'])).toContain('zebra');
	});

	it('cuts a broad search and says how much it left out', () => {
		const matches = Array.from({ length: MAX_RESULTS + 3 }, (_, i) => ({
			title: `T${i}`,
			line: `- **T${i}:** x`,
			full: '',
		}));

		expect(formatUtilities({ matches, related: [] }, ['x'])).toContain('... 3 more.');
	});

	it('finds a moved line in this repository', () => {
		expect(titles(findUtilities(REPO_ROOT, ['usePagination']).matches)).toContain(
			'Paginating a list already in memory'
		);
	});
});
