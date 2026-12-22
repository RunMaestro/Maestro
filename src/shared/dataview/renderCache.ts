/**
 * The Dataview render cache: the last output of each block of a note, kept on disk and keyed by the note's
 * CONTENT. A note that opens unchanged shows its blocks' last output at once, without running a query or a
 * script; any edit to the note (a new content hash) runs them again.
 *
 * The output of a block can also depend on OTHER notes, which the key does not see. Those changes reach an
 * open note through `dataview:changed` (the block re-runs and the cache takes the new output), and a vault's
 * Rebuild Index drops every cached output under that vault.
 */

import { cyrb53 } from './vendor/util/hash';

/** The blocks the cache holds: DQL, Obsidian Tasks, and DataviewJS. */
export type DataviewRenderKind = 'dataview' | 'tasks' | 'dataviewjs';

/** One block of one note at one content. */
export interface DataviewRenderCacheKey {
	/** Absolute path of the note. */
	filePath: string;
	/** The agent the note belongs to: main resolves its SSH remote, which is part of the key. */
	agentId: string;
	/** {@link dataviewContentHash} of the note's text as it renders. */
	contentHash: string;
	kind: DataviewRenderKind;
	/** The block's source. */
	source: string;
}

export interface DataviewRenderCachePutRequest<T = unknown> extends DataviewRenderCacheKey {
	/** JSON data: a DQL response in wire form, or a {@link DataviewJsCachedOutput}. */
	value: T;
}

/** What a `dataviewjs` block keeps: the guest's HTML and what the host needs to show and route it. */
export interface DataviewJsCachedOutput {
	/** The vault root the run read; the guest partition, links, and task toggles are relative to it. */
	root: string;
	sshRemoteId: string | null;
	/** The note's vault-relative path, as the run bound `dv.current()`. */
	path: string;
	/** The output's HTML, as the guest answered it. Only ever painted back into the isolated guest. */
	html: string;
	/** The output's height in CSS pixels, so the block keeps its size while the guest loads. */
	height: number;
	/** The snapshot's count of pages whose tasks and lists were left out. */
	omittedListPages?: number;
}

/**
 * A fingerprint of a note's text: two 53-bit cyrb53 hashes and the length. Fast enough to run on every
 * render of a large note, and a collision needs both hashes and the length to agree.
 */
export function dataviewContentHash(content: string): string {
	return `${cyrb53(content).toString(36)}.${cyrb53(content, 0x9e3779b9).toString(36)}.${content.length}`;
}

/** Whether a cached value is a {@link DataviewJsCachedOutput}. */
export function isDataviewJsCachedOutput(value: unknown): value is DataviewJsCachedOutput {
	if (!value || typeof value !== 'object') return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.root === 'string' &&
		(record.sshRemoteId === null || typeof record.sshRemoteId === 'string') &&
		typeof record.path === 'string' &&
		typeof record.html === 'string' &&
		typeof record.height === 'number' &&
		Number.isFinite(record.height) &&
		record.height >= 0 &&
		(record.omittedListPages === undefined || typeof record.omittedListPages === 'number')
	);
}
