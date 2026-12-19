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
		expect(fixMarkdownLinkSpaces('[folder]( /path/my folder (copy) )')).toBe(
			'[folder](</path/my folder (copy)>)'
		);
	});

	it.each([
		'[report](</srv/project/report [draft](final proof).md>)',
		'[report](/srv/project/report.md "[draft](final proof)")',
	])('preserves nested link-like text in %s', (input) => {
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it.each(['/a/file (1)', '/projects/Archive (2024)'])(
		'preserves a parenthesized filename suffix in %s',
		(path) => {
			expect(fixMarkdownLinkSpaces(`[report](${path})`)).toBe(`[report](<${path}>)`);
		}
	);

	it('normalizes the next link after an angle destination containing an unmatched parenthesis', () => {
		expect(
			fixMarkdownLinkSpaces('See ([a](</srv/project/a(>) and [b](/srv/project/bar baz.md))')
		).toBe('See ([a](</srv/project/a(>) and [b](</srv/project/bar baz.md>))');
	});

	it.each(['"t)"', "'t)'", '"t( [draft](final proof)"'])(
		'preserves a quoted title containing parentheses: %s',
		(title) => {
			const input = `[f](/srv/project/a.md ${title}) and [next](/srv/project/bar baz.md)`;
			expect(fixMarkdownLinkSpaces(input)).toBe(
				`[f](/srv/project/a.md ${title}) and [next](</srv/project/bar baz.md>)`
			);
		}
	);

	it('keeps apostrophes in separate filenames instead of joining links', () => {
		expect(
			fixMarkdownLinkSpaces("[a](/srv/project/my file 'draft.md) and [b](/srv/project/notes')")
		).toBe("[a](</srv/project/my file 'draft.md>) and [b](/srv/project/notes')");
	});

	it('continues normalizing bare links after repeated unterminated angle destinations', () => {
		const malformed = '[x](<bad) '.repeat(4000);
		expect(fixMarkdownLinkSpaces(`${malformed}[report](/srv/project/my report.md)`)).toBe(
			`${malformed}[report](</srv/project/my report.md>)`
		);
	});

	it.each(['\n\n', '<'])(
		'keeps later report links after an invalid angle destination ending at %j',
		(boundary) => {
			const prefix = `[bad](<bad)${boundary}`;
			expect(fixMarkdownLinkSpaces(`${prefix}[report](/srv/project/my report.md)\n>)`)).toBe(
				`${prefix}[report](</srv/project/my report.md>)\n>)`
			);
		}
	);

	it('bounds malformed angle candidates even when a final terminator exists', () => {
		const prefix = '[x](<bad) '.repeat(4000);
		expect(fixMarkdownLinkSpaces(`${prefix}> [report](/srv/project/my report.md)`)).toBe(
			`${prefix}> [report](</srv/project/my report.md>)`
		);
	});

	it('keeps escaped spaces from enabling a title that joins separate filenames', () => {
		const input = String.raw`[a](/srv/project/my\ file 'draft.md) and [b](/srv/project/notes')`;
		expect(fixMarkdownLinkSpaces(input)).toBe(
			String.raw`[a](</srv/project/my\ file 'draft.md>) and [b](/srv/project/notes')`
		);
	});

	it.each(['\n\n', '\r\n\r\n', '\r\r', '\\\n\n', '\n \t\n'])(
		'keeps title lookahead within a paragraph at %j',
		(boundary) => {
			const input = `[a](/a 'draft.md)${boundary}[b](/srv/project/my notes')`;
			expect(fixMarkdownLinkSpaces(input)).toBe(
				`[a](</a 'draft.md>)${boundary}[b](</srv/project/my notes'>)`
			);
		}
	);

	it.each(['\n', '\r\n', '\r', '\\\n'])(
		'preserves valid single-line-ending titles at %j',
		(ending) => {
			const input = `[a](/a 'first${ending}second')`;
			expect(fixMarkdownLinkSpaces(input)).toBe(input);
		}
	);

	it.each(['[x](<bad)> ', '[x](<bad)>(unfinished) '])(
		'keeps malformed angle continuations local: %s',
		(candidate) => {
			const prefix = candidate.repeat(4000);
			expect(fixMarkdownLinkSpaces(`${prefix}[report](/srv/project/my report.md)`)).toBe(
				`${prefix}[report](</srv/project/my report.md>)`
			);
		}
	);

	it('preserves parenthesized titles after angle destinations', () => {
		const input = '[a](</srv/project/my report.md> (Proof))';
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it.each([String.raw`[x](<a\)> (unfinished `, String.raw`[x](a\) `])(
		'keeps unfinished escaped candidates from obscuring a later report: %s',
		(candidate) => {
			const prefix = candidate.repeat(4000);
			expect(fixMarkdownLinkSpaces(`${prefix}[report](/srv/project/my report.md)`)).toBe(
				`${prefix}[report](</srv/project/my report.md>)`
			);
		}
	);

	it('preserves a quoted title with unmatched parentheses after a balanced URL path', () => {
		const input = '[a](/srv/a(foo).md "title(")';
		expect(fixMarkdownLinkSpaces(input)).toBe(input);
	});

	it('preserves Unicode whitespace inside filename boundaries', () => {
		const path = '/srv/project/my report.md\u00a0';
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
			destination: ' /srv/project/.maestro/release/pilot.md',
			relativePath: '.maestro/release/pilot.md',
		},
		{
			name: 'a trailing space',
			destination: '/srv/project/.maestro/release/pilot.md ',
			relativePath: '.maestro/release/pilot.md',
		},
		{
			name: 'padding on both sides',
			destination: ' \t/srv/project/.maestro/release/pilot.md\t ',
			relativePath: '.maestro/release/pilot.md',
		},
		{
			name: 'padding around a path containing a space',
			destination: ' /srv/project/.maestro/release proof/pilot.md ',
			relativePath: '.maestro/release proof/pilot.md',
		},
		{
			name: 'an already bracketed destination containing a space',
			destination: '</srv/project/.maestro/release proof/pilot.md>',
			relativePath: '.maestro/release proof/pilot.md',
		},
		{
			name: 'a Unicode filename suffix',
			destination: ' /srv/project/my report.md\u00a0 ',
			relativePath: 'my report.md\u00a0',
		},
		{
			name: 'link-like text inside an angle-bracketed destination',
			destination: '</srv/project/report [draft](final proof).md>',
			relativePath: 'report [draft](final proof).md',
		},
		{
			name: 'a double-quoted title',
			destination: '/srv/project/.maestro/release/pilot.md "Proof"',
			relativePath: '.maestro/release/pilot.md',
			title: 'Proof',
		},
		{
			name: 'a single-quoted title',
			destination: "/srv/project/.maestro/release/pilot.md 'Proof'",
			relativePath: '.maestro/release/pilot.md',
			title: 'Proof',
		},
		{
			name: 'a parenthesized filename suffix',
			destination: '/srv/project/.maestro/release/pilot.md (Proof)',
			relativePath: '.maestro/release/pilot.md (Proof)',
		},
		{
			name: 'padding around an already bracketed destination and title',
			destination: ' </srv/project/.maestro/release proof/pilot.md> "Proof" ',
			relativePath: '.maestro/release proof/pilot.md',
			title: 'Proof',
		},
	])(
		'keeps $name openable before the file tree refreshes',
		async ({ destination, relativePath, title }) => {
			const processor = unified().use(remarkParse).use(remarkFileLinks, {
				fileTree: [],
				cwd: '',
				projectRoot: '/srv/project',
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
