/**
 * Identity preservation for the node and edge arrays handed to React Flow.
 *
 * The converters in `pipelineGraph.ts` build every node and edge from scratch,
 * and they re-run on each Cue activity event and each status poll. React Flow
 * memoizes per element on object identity, so a rebuild in which nothing
 * changed still re-rendered every card on the board. These helpers hand back
 * the previous object wherever the rebuilt one says the same thing.
 */

import { useRef } from 'react';
import type { Node } from 'reactflow';

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype
	);
}

/**
 * Structural equality for element data. Shared references (the theme, the
 * callbacks) short-circuit on identity, so only the small per-element literals
 * are ever walked.
 */
function isSameValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (Array.isArray(a) && Array.isArray(b)) {
		return a.length === b.length && a.every((item, i) => isSameValue(item, b[i]));
	}
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) => key in b && isSameValue(a[key], b[key]))
	);
}

/**
 * `next`, with every element that is unchanged since `prev` swapped for the
 * `prev` object. Returns `prev` itself when nothing changed at all, so a memo
 * or effect keyed on the array does not run either.
 */
export function reuseUnchangedElements<T extends { id: string }>(prev: T[], next: T[]): T[] {
	if (prev === next) return prev;
	const prevById = new Map(prev.map((element) => [element.id, element]));
	let identical = prev.length === next.length;
	const result = next.map((element, i) => {
		const before = prevById.get(element.id);
		const kept = before && isSameValue(before, element) ? before : element;
		if (kept !== prev[i]) identical = false;
		return kept;
	});
	return identical ? prev : result;
}

/** `reuseUnchangedElements` against whatever the previous render returned. */
export function useStableElements<T extends { id: string }>(elements: T[]): T[] {
	const stableRef = useRef(elements);
	stableRef.current = reuseUnchangedElements(stableRef.current, elements);
	return stableRef.current;
}

/**
 * `node`, carrying the size React Flow measured for the copy already on screen.
 *
 * React Flow keeps a node's measured `width`/`height` on the node object it was
 * given. Replacing that object with one that lacks them marks the node as never
 * measured: it is hidden, observed, measured and shown again, and with
 * `onlyRenderVisibleElements` every off-screen node is mounted to do it. A size
 * that really did change is corrected by React Flow's own ResizeObserver.
 *
 * Backdrop nodes (pipeline cards, agent clusters) are drawn at a size declared
 * in their data, so that wins: a card that grew while off screen would
 * otherwise be culled by its old, smaller box and never mount to be corrected.
 */
export function withMeasuredSize(node: Node, onScreen: Node | undefined): Node {
	if (!onScreen?.width || !onScreen.height) return node;
	const declared = node.data as { width?: number; height?: number } | undefined;
	return {
		...node,
		width: declared?.width ?? onScreen.width,
		height: declared?.height ?? onScreen.height,
	};
}
