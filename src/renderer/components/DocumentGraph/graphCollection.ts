/**
 * Collection documents: a markdown file that opens the Document Graph over the
 * documents it links to, instead of walking outward from itself.
 *
 * Focus mode on a hub note cannot draw a hierarchy. It pulls in every backlink
 * of every loaded document, and the mind-map BFS treats links as undirected, so
 * any note the cards share (an index every card links) becomes a shortcut and
 * flattens the tree. Scope mode already draws the right picture; these
 * directives let one document ask for it:
 *
 * ```yaml
 * ---
 * graph-scope: links        # graph the docs this file links to, not the file
 * graph-focus: Greg Brockman  # initial center, resolved like a [[wiki]] target
 * graph-layout: hierarchical  # initial layout for this open only
 * graph-depth: all            # initial neighbor depth: 1-5 or all
 * ---
 * ```
 *
 * Pure: no I/O. `loadGraphCollection` in graphDataBuilder does the reading.
 */

import { isMindMapLayoutType, type MindMapLayoutType } from './layoutTypes';
import { NEIGHBOR_DEPTH_ALL, NEIGHBOR_DEPTH_MAX } from './neighborDepth';
import { resolveWikiLinkTarget } from '../../utils/markdownLinkParser';

/** What a collection document asks of the graph. Every field is optional. */
export interface GraphCollectionDirectives {
	/** `'links'`: build in scope mode over the file's resolved outgoing links. */
	scope?: 'links';
	/** Raw `graph-focus` reference, resolved later against the file tree. */
	focus?: string;
	/** Initial layout for this open. Never persisted as the agent's preference. */
	layout?: MindMapLayoutType;
	/** Initial neighbor depth: 1-5, or `NEIGHBOR_DEPTH_ALL` for `all`. */
	depth?: number;
}

/** Front matter keys this module reads. */
export const GRAPH_SCOPE_KEY = 'graph-scope';
export const GRAPH_FOCUS_KEY = 'graph-focus';
export const GRAPH_LAYOUT_KEY = 'graph-layout';
export const GRAPH_DEPTH_KEY = 'graph-depth';

function asTrimmedString(value: unknown): string | undefined {
	if (typeof value === 'number') return String(value);
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Read the graph directives out of parsed front matter. Unknown or malformed
 * values are dropped one by one, so a typo in one key never disables the rest.
 */
export function parseGraphCollectionDirectives(
	frontMatter: Record<string, unknown>
): GraphCollectionDirectives {
	const directives: GraphCollectionDirectives = {};

	if (asTrimmedString(frontMatter[GRAPH_SCOPE_KEY])?.toLowerCase() === 'links') {
		directives.scope = 'links';
	}

	const focus = asTrimmedString(frontMatter[GRAPH_FOCUS_KEY]);
	if (focus) directives.focus = focus;

	const layout = asTrimmedString(frontMatter[GRAPH_LAYOUT_KEY])?.toLowerCase();
	if (isMindMapLayoutType(layout)) directives.layout = layout;

	const depth = asTrimmedString(frontMatter[GRAPH_DEPTH_KEY])?.toLowerCase();
	if (depth === 'all') {
		directives.depth = NEIGHBOR_DEPTH_ALL;
	} else if (depth && /^\d+$/.test(depth)) {
		const n = Number(depth);
		if (n >= 1 && n <= NEIGHBOR_DEPTH_MAX) directives.depth = n;
	}

	return directives;
}

/**
 * The scope a `graph-scope: links` document stands for: its outgoing document
 * links that resolve to a real file, minus the document itself, in link order.
 *
 * The collection file is left out on purpose. It links every card, so drawing
 * it would put one hub at depth 1 of every card and flatten the hierarchy the
 * cards' own links describe.
 */
export function deriveCollectionScope(
	collectionFile: string,
	internalLinks: string[],
	allFiles: string[]
): string[] {
	const known = new Set(allFiles);
	const scope: string[] = [];
	const seen = new Set<string>();
	for (const link of internalLinks) {
		if (link === collectionFile || seen.has(link) || !known.has(link)) continue;
		seen.add(link);
		scope.push(link);
	}
	return scope;
}

/**
 * Resolve `graph-focus` to a file in the scope, or undefined to let the builder
 * auto-pick the highest-degree file. A focus outside the scope is dropped: the
 * builder would ignore it anyway, and centering on a node that is not drawn
 * shows an empty graph.
 */
export function resolveCollectionFocus(
	reference: string | undefined,
	collectionFile: string,
	allFiles: string[],
	scopeFiles: string[]
): string | undefined {
	if (!reference) return undefined;
	const resolved = resolveWikiLinkTarget(reference, collectionFile, allFiles);
	return resolved && scopeFiles.includes(resolved) ? resolved : undefined;
}
