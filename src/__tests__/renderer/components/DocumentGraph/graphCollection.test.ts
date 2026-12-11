/**
 * Collection documents: one markdown file whose front matter opens the
 * Document Graph in scope mode over the documents it links to.
 *
 * The failure this exists for: focus mode on a hub note pulls in every
 * backlink and lets a note the cards share act as a shortcut, so a 40-card org
 * chart drew 26 of 38 nodes at the wrong depth. Scope mode over the cards
 * alone draws the tree the cards' own links describe.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	deriveCollectionScope,
	parseGraphCollectionDirectives,
	resolveCollectionFocus,
} from '../../../../renderer/components/DocumentGraph/graphCollection';
import {
	buildGraphData,
	clearGraphDataCache,
	loadGraphCollection,
} from '../../../../renderer/components/DocumentGraph/graphDataBuilder';
import { NEIGHBOR_DEPTH_ALL } from '../../../../renderer/components/DocumentGraph/neighborDepth';
import { parseFrontMatter } from '../../../../renderer/utils/markdownLinkParser';

// ---------------------------------------------------------------------------
// Front matter parse
// ---------------------------------------------------------------------------

describe('parseGraphCollectionDirectives', () => {
	it('reads all four keys from real front matter', () => {
		const fm = parseFrontMatter(
			[
				'---',
				'graph-scope: links',
				'graph-focus: Greg Brockman',
				'graph-layout: hierarchical',
				'graph-depth: all',
				'---',
				'# OpenAI',
			].join('\n')
		);
		expect(parseGraphCollectionDirectives(fm)).toEqual({
			scope: 'links',
			focus: 'Greg Brockman',
			layout: 'hierarchical',
			depth: NEIGHBOR_DEPTH_ALL,
		});
	});

	it('returns nothing for a document without the keys', () => {
		expect(parseGraphCollectionDirectives(parseFrontMatter('# no front matter'))).toEqual({});
		expect(parseGraphCollectionDirectives({ title: 'x', tags: 'a' })).toEqual({});
	});

	it('takes numbered depths 1-5, from YAML numbers or strings', () => {
		expect(parseGraphCollectionDirectives({ 'graph-depth': 1 }).depth).toBe(1);
		expect(parseGraphCollectionDirectives({ 'graph-depth': '5' }).depth).toBe(5);
		expect(parseGraphCollectionDirectives({ 'graph-depth': 'ALL' }).depth).toBe(NEIGHBOR_DEPTH_ALL);
	});

	it('drops each malformed value on its own, keeping the rest', () => {
		expect(
			parseGraphCollectionDirectives({
				'graph-scope': 'folder',
				'graph-focus': '   ',
				'graph-layout': 'spiral',
				'graph-depth': 6,
			})
		).toEqual({});
		expect(parseGraphCollectionDirectives({ 'graph-depth': 0 }).depth).toBeUndefined();
		expect(parseGraphCollectionDirectives({ 'graph-depth': '2.5' }).depth).toBeUndefined();
		expect(
			parseGraphCollectionDirectives({ 'graph-layout': 'nonsense', 'graph-scope': 'Links' })
		).toEqual({ scope: 'links' });
	});

	it('accepts any mind-map layout id, case-insensitively', () => {
		expect(parseGraphCollectionDirectives({ 'graph-layout': 'Radial' }).layout).toBe('radial');
		expect(parseGraphCollectionDirectives({ 'graph-layout': 'force' }).layout).toBe('force');
	});
});

// ---------------------------------------------------------------------------
// Scope derivation
// ---------------------------------------------------------------------------

describe('deriveCollectionScope', () => {
	const allFiles = ['hub.md', 'a.md', 'b.md', 'c.md'];

	it('keeps resolved links in link order, without the collection file', () => {
		expect(deriveCollectionScope('hub.md', ['b.md', 'hub.md', 'a.md'], allFiles)).toEqual([
			'b.md',
			'a.md',
		]);
	});

	it('ignores unresolved links and duplicates', () => {
		expect(deriveCollectionScope('hub.md', ['a.md', 'ghost.md', 'a.md', 'c.md'], allFiles)).toEqual(
			['a.md', 'c.md']
		);
	});

	it('is empty when nothing resolves', () => {
		expect(deriveCollectionScope('hub.md', ['ghost.md'], allFiles)).toEqual([]);
	});
});

describe('resolveCollectionFocus', () => {
	const allFiles = ['People/Groups/hub.md', 'People/Root.md', 'People/Other.md', 'Index.md'];
	const scope = ['People/Root.md', 'People/Other.md'];

	it('resolves a note name like a wiki-link target', () => {
		expect(resolveCollectionFocus('Root', 'People/Groups/hub.md', allFiles, scope)).toBe(
			'People/Root.md'
		);
		expect(resolveCollectionFocus('../Other.md', 'People/Groups/hub.md', allFiles, scope)).toBe(
			'People/Other.md'
		);
	});

	it('falls back to the auto-pick when missing, unresolved, or outside the scope', () => {
		expect(resolveCollectionFocus(undefined, 'People/Groups/hub.md', allFiles, scope)).toBe(
			undefined
		);
		expect(resolveCollectionFocus('Nobody', 'People/Groups/hub.md', allFiles, scope)).toBe(
			undefined
		);
		expect(resolveCollectionFocus('Index', 'People/Groups/hub.md', allFiles, scope)).toBe(
			undefined
		);
	});
});

// ---------------------------------------------------------------------------
// Loading a collection off disk, and building the graph it asks for
// ---------------------------------------------------------------------------

/**
 * A small org chart. Every card links `Index` (the shared note that turned
 * into a shortcut in focus mode) and its manager links its reports. Under
 * scope mode centered on Root the tree is Root > Mid > Leaf, three levels.
 */
const FILES: Record<string, string> = {
	'Groups/Org.md': [
		'---',
		'graph-scope: links',
		'graph-focus: Root',
		'graph-layout: hierarchical',
		'graph-depth: all',
		'---',
		'- [[Root]]',
		'  - [[Mid]]',
		'    - [Leaf](../People/Leaf.md)',
		'- [[Ghost]]',
		'- [[Org]]',
	].join('\n'),
	'People/Root.md': 'Reports: [[Mid]]. See [[Index]].',
	'People/Mid.md': 'Reports: [[Leaf]]. See [[Index]].',
	'People/Leaf.md': 'See [[Index]].',
	'Index.md': 'All cards: [[Root]] [[Mid]] [[Leaf]]',
	'Elsewhere.md': 'Links to [[Groups/Org]] and [[Root]], a backlink focus mode would draw.',
	'Plain.md': '---\ntitle: plain\n---\nJust [[Root]].',
	'LayoutOnly.md': '---\ngraph-layout: radial\ngraph-depth: 3\n---\n[[Root]]',
};

function rel(fullPath: string): string {
	return fullPath.replace('/vault/', '');
}

function mockReadDir(dirPath: string) {
	const normalized = dirPath.replace(/\/$/, '');
	const prefix = normalized === '/vault' ? '' : `${rel(normalized)}/`;
	const names = new Set<string>();
	const out: Array<{ name: string; isDirectory: boolean; path: string }> = [];
	for (const file of Object.keys(FILES)) {
		if (!file.startsWith(prefix)) continue;
		const rest = file.slice(prefix.length);
		const slash = rest.indexOf('/');
		const name = slash === -1 ? rest : rest.slice(0, slash);
		if (names.has(name)) continue;
		names.add(name);
		out.push({ name, isDirectory: slash !== -1, path: `${normalized}/${name}` });
	}
	return Promise.resolve(out);
}

describe('loadGraphCollection', () => {
	beforeEach(() => {
		clearGraphDataCache();
		vi.stubGlobal('window', {
			maestro: {
				fs: {
					readDir: vi.fn().mockImplementation(mockReadDir),
					readFile: vi
						.fn()
						.mockImplementation((p: string) => Promise.resolve(FILES[rel(p)] ?? null)),
					stat: vi.fn().mockImplementation((p: string) => {
						const body = FILES[rel(p)];
						return Promise.resolve(
							body === undefined
								? null
								: { size: body.length, modifiedAt: '2026-01-01T00:00:00.000Z' }
						);
					}),
				},
			},
		});
	});

	it('resolves the scope, focus, layout and depth a collection asks for', async () => {
		const collection = await loadGraphCollection('/vault', 'Groups/Org.md');
		expect(collection).toEqual({
			directives: {
				scope: 'links',
				focus: 'Root',
				layout: 'hierarchical',
				depth: NEIGHBOR_DEPTH_ALL,
			},
			// Wiki and markdown links both count; Ghost (unresolved) and the
			// self-link are left out.
			scopeFiles: ['People/Root.md', 'People/Mid.md', 'People/Leaf.md'],
			focusFile: 'People/Root.md',
		});
	});

	it('returns directives but no scope for a document without graph-scope', async () => {
		expect(await loadGraphCollection('/vault', 'Plain.md')).toEqual({ directives: {} });
		expect(await loadGraphCollection('/vault', 'LayoutOnly.md')).toEqual({
			directives: { layout: 'radial', depth: 3 },
		});
	});

	it('returns null for a non-markdown or unreadable file', async () => {
		expect(await loadGraphCollection('/vault', 'image.png')).toBeNull();
		expect(await loadGraphCollection('/vault', 'missing.md')).toBeNull();
		expect(await loadGraphCollection('/vault', '')).toBeNull();
	});

	it('builds a tree over the cards only: no hub, no shared note, no backlinks', async () => {
		const collection = await loadGraphCollection('/vault', 'Groups/Org.md');
		const graph = await buildGraphData({
			rootPath: '/vault',
			focusFile: collection!.focusFile!,
			scopeFiles: collection!.scopeFiles,
		});

		const docs = graph.nodes
			.filter((n) => n.type === 'documentNode')
			.map((n) => n.id.replace('doc-', ''))
			.sort();
		expect(docs).toEqual(['People/Leaf.md', 'People/Mid.md', 'People/Root.md']);
		expect(graph.centerFile).toBe('People/Root.md');
		// Scope mode never scans for backlinks, which is what kept Elsewhere.md
		// (and 223 docs like it on the real hub) out.
		expect(graph.startBacklinkScan).toBeUndefined();

		const edges = graph.edges
			.filter((e) => e.type !== 'external')
			.map((e) => `${e.source.replace('doc-', '')}->${e.target.replace('doc-', '')}`)
			.sort();
		expect(edges).toEqual(['People/Mid.md->People/Leaf.md', 'People/Root.md->People/Mid.md']);
	});
});
