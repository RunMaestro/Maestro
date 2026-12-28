/**
 * How many documents an Auto Run folder listing carries, and what the UI says
 * when a folder holds more.
 *
 * A user pointed Auto Run at a folder of 6,279 markdown files. Nothing capped
 * the listing: every refresh walked the whole tree, shipped every path to the
 * renderer, and read every file back to count its tasks: the prime suspect for
 * that user's UI freezes and 1.7 GB idle main-process heap. The listing now keeps the
 * first {@link MAX_AUTO_RUN_DOCUMENTS} documents (in tree order: folders first,
 * then files, case-insensitively, the order the document selector draws) and
 * reports how many it found, so the panel can say the folder is too big.
 *
 * Pure and CLI-safe: shared by the main-process handler (local and SSH scans)
 * and the renderer warning.
 */

import { formatCount } from './formatters';

/**
 * The most documents one Auto Run listing returns.
 *
 * Real playbook folders hold tens of documents; the largest one seen in the
 * field before this cap had about 300. 1,000 leaves three times that headroom
 * while bounding the work every refresh does: at most 1,000 task-count reads in
 * the main process, and at most 1,000 rows in the document selector when its
 * filter force-expands every folder (the selector does not virtualize; folders
 * otherwise start collapsed).
 */
export const MAX_AUTO_RUN_DOCUMENTS = 1000;

/** A node of the Auto Run document tree, as the listing builds it. */
export interface AutoRunDocumentTreeNodeShape<T> {
	type: 'file' | 'folder';
	/** Folder-relative path; files drop the `.md`. */
	path: string;
	children?: T[];
}

// A type alias, not an interface, so it satisfies `Record<string, unknown>`
// where it is returned straight from an IPC handler.
export type CappedAutoRunDocumentTree<T> = {
	/** The tree holding only the kept documents (folders left empty are dropped). */
	tree: T[];
	/** The kept document paths, in tree order. */
	files: string[];
	/** Every document the scan found, kept or not. */
	totalFound: number;
	/** True when `totalFound` exceeds the cap and documents were dropped. */
	truncated: boolean;
};

/**
 * Keep the first `max` documents of a sorted Auto Run tree.
 *
 * Walks depth-first in the tree's own order, so the kept set is exactly the
 * first `max` rows the selector would list with every folder expanded. Folders
 * whose documents were all dropped are dropped too, matching the scan's rule
 * that a folder appears only when it holds a document.
 */
export function capAutoRunDocumentTree<T extends AutoRunDocumentTreeNodeShape<T>>(
	tree: T[],
	max: number = MAX_AUTO_RUN_DOCUMENTS
): CappedAutoRunDocumentTree<T> {
	const files: string[] = [];
	let totalFound = 0;

	const walk = (nodes: T[]): T[] => {
		const kept: T[] = [];
		for (const node of nodes) {
			if (node.type === 'file') {
				totalFound++;
				if (files.length < max) {
					files.push(node.path);
					kept.push(node);
				}
			} else if (node.children) {
				const children = walk(node.children);
				if (children.length > 0) {
					kept.push(children.length === node.children.length ? node : { ...node, children });
				}
			}
		}
		return kept;
	};

	const cappedTree = walk(tree);
	return { tree: cappedTree, files, totalFound, truncated: totalFound > files.length };
}

/** What the renderer keeps about a listing that was cut short. */
export interface AutoRunDocumentListTruncation {
	/** Documents the folder holds. */
	totalFound: number;
	/** Documents the listing kept. */
	shown: number;
}

/**
 * The truncation a `listDocs` result describes, or null when it carries every
 * document (or predates the `truncated` field).
 */
export function autoRunListingTruncation(result: {
	files?: string[];
	truncated?: boolean;
	totalFound?: number;
}): AutoRunDocumentListTruncation | null {
	if (!result.truncated) return null;
	const shown = result.files?.length ?? 0;
	return { totalFound: Math.max(result.totalFound ?? shown, shown), shown };
}

/** The sentence the Auto Run panel shows for an over-cap folder. */
export function describeAutoRunDocumentCap(truncation: AutoRunDocumentListTruncation): string {
	return (
		`This Auto Run folder has ${formatCount(truncation.totalFound)} documents; ` +
		`showing the first ${formatCount(truncation.shown)}. ` +
		'Point Auto Run at a smaller folder.'
	);
}
