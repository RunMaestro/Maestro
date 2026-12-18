import { describe, it, expect, beforeEach } from 'vitest';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import remarkMath from 'remark-math';
import remarkFrontmatter from 'remark-frontmatter';
import rehypeKatex from 'rehype-katex';
import { remarkFrontmatterTable } from '../../../../renderer/utils/remarkFrontmatterTable';
import { remarkFileLinks } from '../../../../renderer/utils/remarkFileLinks';
import { remarkMentionChips } from '../../../../renderer/utils/remarkMentionChips';
import { remarkPromoteDisplayMath } from '../../../../shared/remarkPromoteDisplayMath';
import { remarkMaestroMarkers } from '../../../../renderer/components/Markdown/remarkMaestroMarkers';
import { remarkStripHtmlComments } from '../../../../shared/remarkStripHtmlComments';
import {
	buildMarkdownPlugins,
	rehypeRawAndSanitizeIfNeeded,
	loadRehypeKatex,
	getLoadedRehypeKatex,
	__resetRehypeKatexCacheForTests,
} from '../../../../renderer/components/Markdown/plugins';

// Helper: a tuple plugin is [plugin, options]; a bare plugin is the function.
function pluginFn(entry: unknown): unknown {
	return Array.isArray(entry) ? entry[0] : entry;
}

function pluginFns(list: unknown[] | undefined): unknown[] {
	return (list ?? []).map(pluginFn);
}

describe('buildMarkdownPlugins', () => {
	beforeEach(() => {
		__resetRehypeKatexCacheForTests();
	});

	it('includes GFM + frontmatter + frontmatter-table by default', () => {
		const { remarkPlugins, rehypePlugins } = buildMarkdownPlugins();
		const fns = pluginFns(remarkPlugins as unknown[]);
		expect(fns).toContain(remarkGfm);
		expect(fns).toContain(remarkFrontmatter);
		expect(fns).toContain(remarkFrontmatterTable);
		// No optional plugins
		expect(fns).not.toContain(remarkBreaks);
		expect(fns).not.toContain(remarkMath);
		expect(fns).not.toContain(remarkFileLinks);
		// rehype empty -> undefined (react-markdown expects undefined, not [])
		expect(rehypePlugins).toBeUndefined();
	});

	it('omits frontmatter plugins when frontmatter: false', () => {
		const { remarkPlugins } = buildMarkdownPlugins({ frontmatter: false });
		const fns = pluginFns(remarkPlugins as unknown[]);
		expect(fns).toContain(remarkGfm);
		expect(fns).not.toContain(remarkFrontmatter);
		expect(fns).not.toContain(remarkFrontmatterTable);
	});

	it('adds remark-breaks only when chatLineBreaks is set', () => {
		expect(
			pluginFns(buildMarkdownPlugins({ chatLineBreaks: true }).remarkPlugins as unknown[])
		).toContain(remarkBreaks);
		expect(
			pluginFns(buildMarkdownPlugins({ chatLineBreaks: false }).remarkPlugins as unknown[])
		).not.toContain(remarkBreaks);
	});

	it('adds the Auto Run marker plugin only when autorunMarkers is set', () => {
		expect(
			pluginFns(buildMarkdownPlugins({ autorunMarkers: true }).remarkPlugins as unknown[])
		).toContain(remarkMaestroMarkers);
		// Off by default: a marker pill asserts that something is configured, so
		// it must be opted into rather than inherited by every surface.
		expect(pluginFns(buildMarkdownPlugins().remarkPlugins as unknown[])).not.toContain(
			remarkMaestroMarkers
		);
	});

	// The marker has to still be its own `html` node when the plugin runs. Once
	// remark-breaks has spliced a <br> into the line, it is not.
	it('runs the marker plugin before remark-breaks', () => {
		const fns = pluginFns(
			buildMarkdownPlugins({ autorunMarkers: true, chatLineBreaks: true })
				.remarkPlugins as unknown[]
		);
		expect(fns.indexOf(remarkMaestroMarkers)).toBeLessThan(fns.indexOf(remarkBreaks));
	});

	it('adds remark-math (single-dollar disabled) + promote + lazy rehype-katex for chatMath', async () => {
		// Before dynamic load, rehype-katex is not loaded yet
		expect(getLoadedRehypeKatex()).toBeNull();
		const beforeLoad = buildMarkdownPlugins({ chatMath: true });
		const remark = beforeLoad.remarkPlugins as unknown[];
		const fns = pluginFns(remark);
		expect(fns).toContain(remarkMath);
		expect(fns).toContain(remarkPromoteDisplayMath);
		// remark-math configured with singleDollarTextMath: false
		const mathEntry = remark.find((e) => Array.isArray(e) && e[0] === remarkMath) as
			| [unknown, Record<string, unknown>]
			| undefined;
		expect(mathEntry?.[1]).toEqual({ singleDollarTextMath: false });
		// promote runs AFTER remark-math (order matters)
		expect(fns.indexOf(remarkPromoteDisplayMath)).toBeGreaterThan(fns.indexOf(remarkMath));
		expect(beforeLoad.rehypePlugins).toBeUndefined();

		// Dynamically load rehype-katex -> cached synchronously for subsequent calls
		const loaded = await loadRehypeKatex();
		expect(loaded).toBe(rehypeKatex);
		expect(getLoadedRehypeKatex()).toBe(rehypeKatex);

		const afterLoad = buildMarkdownPlugins({ chatMath: true });
		expect(pluginFns(afterLoad.rehypePlugins as unknown[])).toContain(rehypeKatex);
	});

	it('adds conditional rehypeRawAndSanitizeIfNeeded only when allowRawHtml is set and preserves referential stability', () => {
		const first = buildMarkdownPlugins({ allowRawHtml: true });
		const second = buildMarkdownPlugins({ allowRawHtml: true, mentionChips: true });
		const fns = pluginFns(first.rehypePlugins as unknown[]);
		expect(fns).toEqual([rehypeRawAndSanitizeIfNeeded]);
		// Referential stability across streaming chunks
		expect(first.rehypePlugins).toBe(second.rehypePlugins);
		expect(buildMarkdownPlugins({ allowRawHtml: false }).rehypePlugins).toBeUndefined();
	});

	it('rehypeRawAndSanitizeIfNeeded returns the original HAST tree untouched when no raw nodes exist', () => {
		const transform = rehypeRawAndSanitizeIfNeeded();
		const tree = {
			type: 'root',
			children: [
				{
					type: 'element',
					tagName: 'pre',
					properties: {},
					children: [
						{
							type: 'element',
							tagName: 'code',
							properties: { className: ['language-tsx'] },
							children: [{ type: 'text', value: 'const x: Array<Map<string, number>> = <Foo />;' }],
						},
					],
				},
			],
		} as any;
		const result = transform(tree, {} as any);
		expect(result).toBe(tree);
	});

	it('rehypeRawAndSanitizeIfNeeded parses and sanitizes raw HTML nodes when present', () => {
		const transform = rehypeRawAndSanitizeIfNeeded();
		const tree = {
			type: 'root',
			children: [{ type: 'raw', value: '<strong>safe</strong><script>alert(1)</script>' }],
		} as any;
		const result = transform(tree, {} as any) as any;
		expect(result).not.toBe(tree);
		const serialized = JSON.stringify(result);
		expect(serialized).toContain('"tagName":"strong"');
		expect(serialized).not.toContain('script');
		expect(serialized).not.toContain('alert');
	});

	it('strips HTML comments exactly when raw HTML is off', () => {
		// With rehype-raw, a comment is parsed into a real comment node and React
		// drops it. Without it, react-markdown prints the comment as text - so the
		// stripper has to cover precisely the surfaces rehype-raw does not.
		const withRaw = pluginFns(buildMarkdownPlugins({ allowRawHtml: true }).remarkPlugins);
		expect(withRaw).not.toContain(remarkStripHtmlComments);

		const withoutRaw = pluginFns(buildMarkdownPlugins({ allowRawHtml: false }).remarkPlugins);
		expect(withoutRaw).toContain(remarkStripHtmlComments);
	});

	it('strips comments after the marker plugin, so marker pills are not stripped too', () => {
		const fns = pluginFns(buildMarkdownPlugins({ autorunMarkers: true }).remarkPlugins);
		expect(fns.indexOf(remarkStripHtmlComments)).toBeGreaterThan(fns.indexOf(remarkMaestroMarkers));
	});

	describe('file links gating (mirrors chat renderer logic)', () => {
		it('adds remarkFileLinks when indices + cwd present', () => {
			const { remarkPlugins } = buildMarkdownPlugins({
				fileLinks: { indices: { allPaths: new Set(), filenameIndex: new Map() } as never, cwd: '' },
			});
			expect(pluginFns(remarkPlugins as unknown[])).toContain(remarkFileLinks);
		});

		it('adds remarkFileLinks when only projectRoot present (absolute paths)', () => {
			const { remarkPlugins } = buildMarkdownPlugins({
				fileLinks: { projectRoot: '/Users/me/proj' },
			});
			expect(pluginFns(remarkPlugins as unknown[])).toContain(remarkFileLinks);
		});

		it('adds remarkFileLinks when only homeDir present (tilde paths)', () => {
			const { remarkPlugins } = buildMarkdownPlugins({ fileLinks: { homeDir: '/Users/me' } });
			expect(pluginFns(remarkPlugins as unknown[])).toContain(remarkFileLinks);
		});

		it('does NOT add remarkFileLinks when nothing actionable is provided', () => {
			expect(
				pluginFns(buildMarkdownPlugins({ fileLinks: {} }).remarkPlugins as unknown[])
			).not.toContain(remarkFileLinks);
			expect(
				pluginFns(
					buildMarkdownPlugins({ fileLinks: { indices: null, cwd: '' } }).remarkPlugins as unknown[]
				)
			).not.toContain(remarkFileLinks);
			expect(pluginFns(buildMarkdownPlugins().remarkPlugins as unknown[])).not.toContain(
				remarkFileLinks
			);
		});
	});

	describe('mention chips gating', () => {
		it('is absent by default', () => {
			expect(pluginFns(buildMarkdownPlugins().remarkPlugins as unknown[])).not.toContain(
				remarkMentionChips
			);
		});

		it('adds remarkMentionChips when mentionChips is set', () => {
			expect(
				pluginFns(buildMarkdownPlugins({ mentionChips: true }).remarkPlugins as unknown[])
			).toContain(remarkMentionChips);
		});

		it('runs remarkMentionChips BEFORE remarkFileLinks (claims @paths first)', () => {
			const fns = pluginFns(
				buildMarkdownPlugins({
					mentionChips: true,
					fileLinks: { projectRoot: '/Users/me/proj' },
				}).remarkPlugins as unknown[]
			);
			expect(fns.indexOf(remarkMentionChips)).toBeGreaterThanOrEqual(0);
			expect(fns.indexOf(remarkMentionChips)).toBeLessThan(fns.indexOf(remarkFileLinks));
		});
	});

	it('appends extra remark/rehype plugins after the standard stack', () => {
		const extraRemark = () => {};
		const extraRehype = () => {};
		const { remarkPlugins, rehypePlugins } = buildMarkdownPlugins({
			allowRawHtml: true,
			extraRemarkPlugins: [extraRemark],
			extraRehypePlugins: [extraRehype],
		});
		const remarkFnsList = pluginFns(remarkPlugins as unknown[]);
		expect(remarkFnsList[remarkFnsList.length - 1]).toBe(extraRemark);
		const rehypeFnsList = pluginFns(rehypePlugins as unknown[]);
		expect(rehypeFnsList).toContain(extraRehype);
	});
});
