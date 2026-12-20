import nodePath from 'node:path';
import { describe, it, expect } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Link, Paragraph } from 'mdast';
import {
	fixMarkdownLinkSpaces,
	hardBreakInlineFields,
	preprocessMarkdown,
} from '../../../../renderer/components/Markdown/preprocess';
import { remarkFileLinks } from '../../../../renderer/utils/remarkFileLinks';

// Hosted files use the remote host's POSIX paths on every conductor OS.
const REMOTE_PROJECT_ROOT = nodePath.posix.join(nodePath.posix.sep, 'srv', 'project');
const REMOTE_REPORT_RELATIVE_PATH = nodePath.posix.join('.maestro', 'release', 'pilot.md');
const REMOTE_REPORT_PATH = nodePath.posix.join(REMOTE_PROJECT_ROOT, REMOTE_REPORT_RELATIVE_PATH);

describe('fixMarkdownLinkSpaces', () => {
	it('leaves links without spaces untouched', () => {
		const input = 'See [readme](./README.md) and [docs](https://x.com/a)';
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it('wraps a URL containing spaces in angle brackets', () => {
		expect(fixMarkdownLinkSpaces('[f](/path/with spaces/file.ts)')).toBe(
			'[f](</path/with spaces/file.ts>)'
		);
	});

	it('handles nested brackets in the label', () => {
		expect(fixMarkdownLinkSpaces('[src/[id].tsx](/a b/c.tsx)')).toBe(
			'[src/[id].tsx](</a b/c.tsx>)'
		);
	});

	it('handles balanced parens inside the URL', () => {
		expect(fixMarkdownLinkSpaces('[file](/path (copy)/file.ts)')).toBe(
			'[file](</path (copy)/file.ts>)'
		);
	});

	it('keeps a parenthesized folder suffix in a path containing spaces', () => {
		expect(
			fixMarkdownLinkSpaces(
				`[folder]( ${nodePath.posix.join(nodePath.posix.sep, 'path', 'my folder (copy)')} )`
			)
		).toBe(`[folder](<${nodePath.posix.join(nodePath.posix.sep, 'path', 'my folder (copy)')}>)`);
	});

	it.each([
		`[report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'report [draft](final proof).md')}>)`,
		`[report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'report.md')} "[draft](final proof)")`,
	])('preserves nested link-like text in %s', (input) => {
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it.each([
		nodePath.posix.join(nodePath.posix.sep, 'a', 'file (1)'),
		nodePath.posix.join(nodePath.posix.sep, 'projects', 'Archive (2024)'),
	])('preserves a parenthesized filename suffix in %s', (path) => {
		expect(fixMarkdownLinkSpaces(`[report](${path})`)).toBe(`[report](<${path}>)`);
	});

	it('normalizes the next link after an angle destination containing an unmatched parenthesis', () => {
		expect(
			fixMarkdownLinkSpaces(
				`See ([a](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'a')}(>) and [b](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'bar baz.md')}))`
			)
		).toBe(
			`See ([a](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'a')}(>) and [b](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'bar baz.md')}>))`
		);
	});

	it.each(['"t)"', "'t)'", '"t( [draft](final proof)"'])(
		'preserves a quoted title containing parentheses: %s',
		(title) => {
			const input = `[f](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'a.md')} ${title}) and [next](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'bar baz.md')})`;
			expect(fixMarkdownLinkSpaces(input)).toBe(
				`[f](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'a.md')} ${title}) and [next](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'bar baz.md')}>)`
			);
		}
	);

	it('keeps apostrophes in separate filenames instead of joining links', () => {
		expect(
			fixMarkdownLinkSpaces(
				`[a](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my file')} 'draft.md) and [b](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'notes')}')`
			)
		).toBe(
			`[a](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my file')} 'draft.md>) and [b](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'notes')}')`
		);
	});

	it('continues normalizing bare links after repeated unterminated angle destinations', () => {
		const malformed = '[x](<bad) '.repeat(4000);
		expect(
			fixMarkdownLinkSpaces(
				`${malformed}[report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')})`
			)
		).toBe(`${malformed}[report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}>)`);
	});

	it.each(['\n\n', '<'])(
		'keeps later report links after an invalid angle destination ending at %j',
		(boundary) => {
			const prefix = `[bad](<bad)${boundary}`;
			expect(
				fixMarkdownLinkSpaces(
					`${prefix}[report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')})\n>)`
				)
			).toBe(
				`${prefix}[report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}>)\n>)`
			);
		}
	);

	it('bounds malformed angle candidates even when a final terminator exists', () => {
		const prefix = '[x](<bad) '.repeat(4000);
		expect(
			fixMarkdownLinkSpaces(
				`${prefix}> [report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')})`
			)
		).toBe(`${prefix}> [report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}>)`);
	});

	it('keeps escaped spaces from enabling a title that joins separate filenames', () => {
		const input = String.raw`[a](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my\\ file')} 'draft.md) and [b](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'notes')}')`;
		expect(fixMarkdownLinkSpaces(input)).toBe(
			String.raw`[a](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my\\ file')} 'draft.md>) and [b](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'notes')}')`
		);
	});

	it.each(['\n\n', '\r\n\r\n', '\r\r', '\\\n\n', '\n \t\n'])(
		'keeps title lookahead within a paragraph at %j',
		(boundary) => {
			const input = `[a](${nodePath.posix.join(nodePath.posix.sep, 'a')} 'draft.md)${boundary}[b](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my notes')}')`;
			expect(fixMarkdownLinkSpaces(input)).toBe(
				`[a](<${nodePath.posix.join(nodePath.posix.sep, 'a')} 'draft.md>)${boundary}[b](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my notes')}'>)`
			);
		}
	);

	it.each(['\n', '\r\n', '\r', '\\\n'])(
		'preserves valid single-line-ending titles at %j',
		(ending) => {
			const input = `[a](${nodePath.posix.join(nodePath.posix.sep, 'a')} 'first${ending}second')`;
			expect(fixMarkdownLinkSpaces(input)).toBe(input);
		}
	);

	it.each(['[x](<bad)> ', '[x](<bad)>(unfinished) '])(
		'keeps malformed angle continuations local: %s',
		(candidate) => {
			const prefix = candidate.repeat(4000);
			expect(
				fixMarkdownLinkSpaces(
					`${prefix}[report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')})`
				)
			).toBe(`${prefix}[report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}>)`);
		}
	);

	it('preserves parenthesized titles after angle destinations', () => {
		const input = `[a](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}> (Proof))`;
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it.each([String.raw`[x](<a\)> (unfinished `, String.raw`[x](a\) `])(
		'keeps unfinished escaped candidates from obscuring a later report: %s',
		(candidate) => {
			const prefix = candidate.repeat(4000);
			expect(
				fixMarkdownLinkSpaces(
					`${prefix}[report](${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')})`
				)
			).toBe(`${prefix}[report](<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}>)`);
		}
	);

	it('preserves a quoted title with unmatched parentheses after a balanced URL path', () => {
		const input = `[a](${nodePath.posix.join(nodePath.posix.sep, 'srv', 'a(foo).md')} "title(")`;
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it('preserves Unicode whitespace inside filename boundaries', () => {
		const path = `${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}\u00a0`;
		expect(fixMarkdownLinkSpaces(`[report]( ${path} )`)).toBe(`[report](<${path}>)`);
	});

	it('rewrites multiple links on one line', () => {
		expect(fixMarkdownLinkSpaces('[a](x y) and [b](z w)')).toBe('[a](<x y>) and [b](<z w>)');
	});

	it('falls back to %20 when the URL already contains angle brackets', () => {
		expect(fixMarkdownLinkSpaces('[f](/a <b>/c d.ts)')).toBe('[f](/a%20<b>/c%20d.ts)');
	});

	it('skips unbalanced parens (no rewrite)', () => {
		const input = '[f](/a b/file.ts';
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});
});

describe('preprocessMarkdown', () => {
	it.each([
		{
			name: 'the remote report link with a leading space',
			destination: ` ${REMOTE_REPORT_PATH}`,
			relativePath: REMOTE_REPORT_RELATIVE_PATH,
		},
		{
			name: 'a trailing space',
			destination: `${REMOTE_REPORT_PATH} `,
			relativePath: REMOTE_REPORT_RELATIVE_PATH,
		},
		{
			name: 'padding on both sides',
			destination: ` \t${REMOTE_REPORT_PATH}\t `,
			relativePath: REMOTE_REPORT_RELATIVE_PATH,
		},
		{
			name: 'padding around a path containing a space',
			destination: ` ${nodePath.posix.join(REMOTE_PROJECT_ROOT, '.maestro', 'release proof', 'pilot.md')} `,
			relativePath: nodePath.posix.join('.maestro', 'release proof', 'pilot.md'),
		},
		{
			name: 'an already bracketed destination containing a space',
			destination: `<${nodePath.posix.join(REMOTE_PROJECT_ROOT, '.maestro', 'release proof', 'pilot.md')}>`,
			relativePath: nodePath.posix.join('.maestro', 'release proof', 'pilot.md'),
		},
		{
			name: 'a Unicode filename suffix',
			destination: ` ${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'my report.md')}\u00a0 `,
			relativePath: 'my report.md\u00a0',
		},
		{
			name: 'link-like text inside an angle-bracketed destination',
			destination: `<${nodePath.posix.join(REMOTE_PROJECT_ROOT, 'report [draft](final proof).md')}>`,
			relativePath: 'report [draft](final proof).md',
		},
		{
			name: 'a double-quoted title',
			destination: `${REMOTE_REPORT_PATH} "Proof"`,
			relativePath: REMOTE_REPORT_RELATIVE_PATH,
			title: 'Proof',
		},
		{
			name: 'a single-quoted title',
			destination: `${REMOTE_REPORT_PATH} 'Proof'`,
			relativePath: REMOTE_REPORT_RELATIVE_PATH,
			title: 'Proof',
		},
		{
			name: 'a parenthesized filename suffix',
			destination: `${REMOTE_REPORT_PATH} (Proof)`,
			relativePath: nodePath.posix.join('.maestro', 'release', 'pilot.md (Proof)'),
		},
		{
			name: 'padding around an already bracketed destination and title',
			destination: ` <${nodePath.posix.join(REMOTE_PROJECT_ROOT, '.maestro', 'release proof', 'pilot.md')}> "Proof" `,
			relativePath: nodePath.posix.join('.maestro', 'release proof', 'pilot.md'),
			title: 'Proof',
		},
	])(
		'keeps $name openable before the file tree refreshes',
		async ({ destination, relativePath, title }) => {
			const processor = unified().use(remarkParse).use(remarkFileLinks, {
				fileTree: [],
				cwd: '',
				projectRoot: REMOTE_PROJECT_ROOT,
			});
			const content = preprocessMarkdown(`[Ausführlicher Prüfbeleg](${destination})`);
			const tree = await processor.run(processor.parse(content));
			const paragraph = tree.children[0] as Paragraph;
			const link = paragraph.children[0] as Link;

			expect(link).toMatchObject({
				type: 'link',
				url: `maestro-file://${relativePath}`,
				title: title ?? null,
				data: { hProperties: { 'data-maestro-file': relativePath } },
				children: [{ type: 'text', value: 'Ausführlicher Prüfbeleg' }],
			});
		}
	);

	it('always applies the link-space fix', () => {
		expect(preprocessMarkdown('[f](/a b/c.ts)')).toBe('[f](</a b/c.ts>)');
	});

	it('does not normalize display math unless chatMath is set', () => {
		const input = 'price is $$5 to $$10';
		// Without chatMath the math normalizer is skipped (content passes through link fix only)
		expect(preprocessMarkdown(input)).toBe(input);
	});

	it('normalizes multi-line display math when chatMath is set', () => {
		const input = '$$\n a + b \n$$';
		const out = preprocessMarkdown(input, { chatMath: true });
		// Normalizer keeps delimiters on their own lines; output is a string (no throw)
		expect(typeof out).toBe('string');
		expect(out).toContain('a + b');
	});

	// Raw-HTML sanitization moved to the HAST level (rehype-sanitize). preprocess
	// must NOT touch raw HTML - the old raw-string DOMPurify pass corrupted
	// ordinary content, which is the bug this guards against.
	it('leaves raw HTML untouched (sanitization happens downstream at HAST level)', () => {
		const input = '<p>ok</p><script>alert(1)</script>';
		expect(preprocessMarkdown(input)).toBe(input);
	});

	it('does not corrupt generics in inline code or code fences', () => {
		const input = 'Use `List<int>` and:\n```ts\nconst x: Array<number> = []; if (a < b) {}\n```';
		expect(preprocessMarkdown(input)).toBe(input);
		expect(preprocessMarkdown(input, { chatMath: true })).toContain('Array<number>');
	});
});

describe('hardBreakInlineFields', () => {
	it('breaks a run of Dataview-style inline fields onto their own lines', () => {
		const input = 'Type:: Briefing\nPeriod:: AM\nDate:: 2026-08-28';
		expect(hardBreakInlineFields(input)).toBe(
			'Type:: Briefing  \nPeriod:: AM  \nDate:: 2026-08-28'
		);
	});

	it('separates the field block from prose above and below it', () => {
		const input = 'Intro line\nType:: Briefing\nPeriod:: AM\nTrailing prose';
		expect(hardBreakInlineFields(input)).toBe(
			'Intro line  \nType:: Briefing  \nPeriod:: AM  \nTrailing prose'
		);
	});

	it('leaves a lone field-looking line alone (prose containing ::)', () => {
		const input = 'The syntax is Key:: value\nand it keeps flowing.';
		expect(hardBreakInlineFields(input)).toBe(input);
	});

	it('does not touch C++/Rust scope resolution', () => {
		const input = 'std::vector<int> v;\nstd::sort(v.begin(), v.end());';
		expect(hardBreakInlineFields(input)).toBe(input);
	});

	it('skips fenced code blocks that document the syntax', () => {
		const input = '```\nType:: Briefing\nPeriod:: AM\n```';
		expect(hardBreakInlineFields(input)).toBe(input);
	});

	it('does not double up an existing hard break', () => {
		const input = 'Type:: Briefing  \nPeriod:: AM';
		expect(hardBreakInlineFields(input)).toBe(input);
	});

	it('leaves a field block that is already blank-line separated alone', () => {
		const input = 'Type:: Briefing\n\nPeriod:: AM';
		expect(hardBreakInlineFields(input)).toBe(input);
	});

	it('runs as part of preprocessMarkdown', () => {
		expect(preprocessMarkdown('Type:: Briefing\nPeriod:: AM')).toBe(
			'Type:: Briefing  \nPeriod:: AM'
		);
	});
});
