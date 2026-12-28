/**
 * The Dataview render cache: the last output of each block of a note, kept on disk and keyed by the note's
 * CONTENT. A note that opens unchanged shows its blocks' last output at once, without running a query or a
 * script; any edit to the note (a new content hash) runs them again.
 *
 * The output of a block can also depend on OTHER notes, which the key does not see. So each output also keeps
 * the fingerprint of the vault it was computed from (`VaultIndex.fingerprint()`), and after showing a hit the
 * renderer asks main whether the vault still has it (`dataview:renderCacheCheck`). A change made while the note
 * was closed, or while Maestro was not running, therefore runs the block again. While the note is open, changes
 * arrive as `dataview:changed`, and a vault's Rebuild Index drops every cached output under that vault.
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
	/** The vault root the output was computed from, as the response named it. */
	root: string;
	/** The index revision the output was computed at. Main marks the output current only for that revision. */
	revision: number;
}

/** Asks whether a block's output is still current (`dataview:renderCacheCheck`). */
export interface DataviewRenderCacheCheckRequest extends DataviewRenderCacheKey {
	/** The revision of the output the renderer holds, which covers one too large to keep. */
	revision?: number;
}

/** A cached output, and when it was rendered. */
export interface DataviewRenderCacheHit {
	value: unknown;
	/** When the output was rendered (ms since epoch). */
	renderedAt: number;
}

/** What names a note to the render status and refresh requests. */
export interface DataviewNoteRenderRequest {
	/** Absolute path of the note. */
	filePath: string;
	agentId: string;
}

/** One block of a note, as the render cache holds it. */
export interface DataviewNoteRenderBlock {
	language: DataviewRenderKind;
	/** 1-based line of the opening fence. */
	line: number;
	/** When the kept output was rendered (ms since epoch); null when none is kept. */
	renderedAt: number | null;
	/** Whether nothing in the vault changed since. */
	current: boolean;
}

/** When a note's Dataview output was rendered (`maestro-cli dataview rendered`). */
export interface DataviewNoteRenderStatus {
	root: string;
	/** The note's vault-relative path. */
	path: string;
	/** The oldest of the blocks' times, as File Preview shows it; null when no output is kept. */
	renderedAt: number | null;
	blocks: DataviewNoteRenderBlock[];
}

/** A refresh as main asks the renderer for it (`dataview:refreshNote`): the note, and the host it lives on. */
export interface DataviewNoteRefreshRequest extends DataviewNoteRenderRequest {
	sshRemoteId: string | null;
}

/** One block a refresh did not render, and why. */
export interface DataviewNoteRefreshProblem {
	language: DataviewRenderKind;
	/** 1-based line of the opening fence. */
	line: number;
	message: string;
}

/** What the renderer did for a {@link DataviewNoteRefreshRequest}. */
export interface DataviewNoteRefreshOutcome {
	/** Why nothing was refreshed at all. */
	error?: string;
	problems: DataviewNoteRefreshProblem[];
}

/** The answer of `maestro-cli dataview refresh`: the note's render times after the refresh. */
export interface DataviewNoteRefreshResponse extends DataviewNoteRenderStatus {
	problems: DataviewNoteRefreshProblem[];
}

/**
 * The one time to show for several blocks: the OLDEST, so nothing on screen is older than it says. Null when no
 * block has a time.
 */
export function noteRenderedAt(times: readonly (number | null)[]): number | null {
	const known = times.filter((time): time is number => time !== null);
	return known.length > 0 ? Math.min(...known) : null;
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
