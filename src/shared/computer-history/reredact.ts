/**
 * Computer History - re-redact stored segments.
 *
 * Redaction runs at ingest, so a rule added later never reaches text already
 * on disk. This pass rewrites every stored segment through the CURRENT ingest
 * redaction (`redactObservedEvent`), once per `SCREEN_REDACTION_VERSION`: the
 * desktop runs it at start when `redaction.json` names an older version, and
 * `maestro-cli computer-history redact` runs it on request.
 *
 * The same pass drops the events of apps the built-in exclusions now cover
 * (an exclusion added after the events were recorded, as the OS password
 * prompts were): `purged-built-ins.json` names the list the last pass covered,
 * so a list that gains an entry makes the pass due again. A segment left with
 * no events is reported for deletion; a closed one that keeps some gets a
 * fresh index line.
 *
 * Guarantees:
 * - Atomic: a changed file is written to a temp file and renamed over.
 * - Lossless: line order, `seq`, and every unchanged line stay byte for byte;
 *   torn or foreign lines are kept as they are. Only events of a built-in
 *   excluded app are removed.
 * - Idempotent: placeholders match no rule, so a second pass changes nothing.
 * - Counts only: the result never carries captured text.
 *
 * The caller coordinates with the segment writer through `exclusive` (one file
 * per slot, so appends interleave) and names the open segment through
 * `openFile`, which is skipped.
 */

import * as fs from 'fs/promises';
import { SCREEN_REDACTION_VERSION } from '../redactSecrets';
import { atomicWriteFile } from '../maestro-lib/store/atomic-write';
import { addEventToAppStats, appStatsIndexFields, createAppStats } from './appStats';
import { allBuiltInValues, isBuiltInBlockedApp } from './exclusions';
import {
	PURGED_BUILT_INS_FILE,
	REDACTION_MARKER_FILE,
	STORE_FILE_MODE,
	parseSegmentRelativePath,
	resolveStorePath,
} from './paths';
import { listDayFolders, listSegmentFilesIn, parseStoredLine, readIndex } from './reader';
import { redactObservedEvent } from './sanitize';
import type { SegmentIndexEntry, StoredEvent } from './types';

/** What one pass found (and, unless a dry run, rewrote). */
export interface StoredRedactionCounts {
	/** The rules version the pass applied. */
	version: number;
	dryRun: boolean;
	/** Segment files read. */
	segments: number;
	/** Segment files with at least one event changed. */
	changedSegments: number;
	/** Events whose text changed. */
	changedEvents: number;
	/** Events of built-in excluded apps removed (recorded before the exclusion). */
	removedEvents: number;
	/** Segment files left with no events (deleted by the caller). */
	deletedSegments: number;
	/** Segment files left alone because the writer had them open. */
	skippedOpen: number;
}

/** `redaction.json`: the rules version stored text was last re-redacted with. */
export interface RedactionMarker {
	version: number;
	/** ISO time of the pass. */
	at: string;
	segments: number;
	changedSegments: number;
	changedEvents: number;
}

/** Segments a pass removed events from, for the caller to reconcile. */
export interface PurgedSegments {
	/** Fresh index lines for closed segments that kept some events. */
	reindexed: SegmentIndexEntry[];
	/** Segments left with no events: delete them with their index lines. */
	emptied: { file: string; startMs: number; bytes: number }[];
}

export interface RedactStoredSegmentsOptions {
	storeDir: string;
	/** Count what would change; write nothing (no marker either). */
	dryRun?: boolean;
	/** Run one file's read and rewrite while no append can run. */
	exclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
	/** The segment being written (store-relative), read inside `exclusive`. */
	openFile?: () => string | null;
	/**
	 * Called once after the files are rewritten (never on a dry run) when
	 * events were removed. The markers are written only after it resolves.
	 */
	onPurged?: (purged: PurgedSegments) => Promise<void>;
	now?: () => number;
	/**
	 * Asked before each file. Once true the pass ends there: the files it
	 * already rewrote are reindexed, but no marker is written, so the pass is
	 * still due and runs again from the start next time.
	 */
	shouldStop?: () => boolean;
}

export interface RedactedSegmentText {
	text: string;
	changedEvents: number;
	removedEvents: number;
	/** The events the text still holds, in file order. */
	kept: StoredEvent[];
}

/**
 * Re-redact one segment file's text and drop the events of built-in excluded
 * apps. Lines that do not change are returned exactly as they were, so an
 * unchanged file round-trips byte for byte.
 */
export function redactSegmentText(text: string): RedactedSegmentText {
	let changedEvents = 0;
	let removedEvents = 0;
	const kept: StoredEvent[] = [];
	const lines: string[] = [];
	for (const line of text.split('\n')) {
		const event = parseStoredLine(line);
		if (!event) {
			lines.push(line);
			continue;
		}
		if (event.app && isBuiltInBlockedApp(event.app)) {
			removedEvents += 1;
			continue;
		}
		const clean = redactObservedEvent(event);
		kept.push(clean);
		const next = JSON.stringify(clean);
		if (next === JSON.stringify(event)) {
			lines.push(line);
			continue;
		}
		changedEvents += 1;
		lines.push(next);
	}
	const changed = changedEvents > 0 || removedEvents > 0;
	return { text: changed ? lines.join('\n') : text, changedEvents, removedEvents, kept };
}

/** A closed segment's index line rebuilt from the events it still holds. */
function indexEntryFor(
	rel: string,
	startMs: number,
	text: string,
	kept: readonly StoredEvent[],
	dropped: number | undefined
): SegmentIndexEntry {
	const stats = createAppStats();
	for (const event of kept) addEventToAppStats(stats, event);
	const fallback = new Date(startMs).toISOString();
	return {
		file: rel,
		start: kept[0]?.ts ?? fallback,
		end: kept[kept.length - 1]?.ts ?? fallback,
		events: kept.length,
		bytes: Buffer.byteLength(text, 'utf-8'),
		...appStatsIndexFields(stats),
		...(dropped ? { dropped } : {}),
	};
}

/** The marker, or null when absent or unreadable (a pass is then due). */
export async function readRedactionMarker(storeDir: string): Promise<RedactionMarker | null> {
	let text: string;
	try {
		text = await fs.readFile(resolveStorePath(storeDir, REDACTION_MARKER_FILE), 'utf-8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw err;
	}
	try {
		const parsed = JSON.parse(text) as Partial<RedactionMarker>;
		return typeof parsed?.version === 'number' ? (parsed as RedactionMarker) : null;
	} catch {
		return null;
	}
}

/** The built-in exclusion values the last finished purge covered (empty when none). */
export async function readPurgedBuiltIns(storeDir: string): Promise<string[]> {
	let text: string;
	try {
		text = await fs.readFile(resolveStorePath(storeDir, PURGED_BUILT_INS_FILE), 'utf-8');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
		throw err;
	}
	try {
		const parsed: unknown = JSON.parse(text);
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
	} catch {
		return [];
	}
}

/**
 * Whether stored text predates the current screen rules, or the built-in
 * exclusions gained an app since the last purge.
 */
export async function isStoredRedactionDue(storeDir: string): Promise<boolean> {
	const marker = await readRedactionMarker(storeDir);
	if (!marker || marker.version < SCREEN_REDACTION_VERSION) return true;
	const done = new Set(await readPurgedBuiltIns(storeDir));
	return allBuiltInValues().some((value) => !done.has(value));
}

/**
 * Rewrite every stored segment through the current redaction, without the
 * events of built-in excluded apps, newest first (at start, the newest file
 * is rewritten before the helper's first event can open it). Writes both
 * markers unless `dryRun`.
 */
export async function redactStoredSegments(
	options: RedactStoredSegmentsOptions
): Promise<StoredRedactionCounts> {
	const { storeDir } = options;
	const dryRun = options.dryRun ?? false;
	const exclusive = options.exclusive ?? (<T>(fn: () => Promise<T>) => fn());
	const counts: StoredRedactionCounts = {
		version: SCREEN_REDACTION_VERSION,
		dryRun,
		segments: 0,
		changedSegments: 0,
		changedEvents: 0,
		removedEvents: 0,
		deletedSegments: 0,
		skippedOpen: 0,
	};
	const indexed = new Map((await readIndex(storeDir)).map((e) => [e.file, e]));
	const purged: PurgedSegments = { reindexed: [], emptied: [] };
	const files = await listSegmentFilesIn(storeDir, await listDayFolders(storeDir));
	let stopped = false;
	for (const rel of files.reverse()) {
		if (options.shouldStop?.()) {
			stopped = true;
			break;
		}
		await exclusive(async () => {
			if (options.openFile?.() === rel) {
				counts.skippedOpen += 1;
				return;
			}
			const abs = resolveStorePath(storeDir, rel);
			let text: string;
			try {
				text = await fs.readFile(abs, 'utf-8');
			} catch (err) {
				// Retention or clear removed it since the listing.
				if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
				throw err;
			}
			counts.segments += 1;
			const result = redactSegmentText(text);
			if (result.changedEvents === 0 && result.removedEvents === 0) return;
			counts.changedSegments += 1;
			counts.changedEvents += result.changedEvents;
			counts.removedEvents += result.removedEvents;
			if (result.removedEvents > 0) {
				const startMs = parseSegmentRelativePath(rel) ?? 0;
				if (result.kept.length === 0) {
					counts.deletedSegments += 1;
					purged.emptied.push({ file: rel, startMs, bytes: Buffer.byteLength(text, 'utf-8') });
				} else {
					const entry = indexed.get(rel);
					if (entry) {
						purged.reindexed.push(
							indexEntryFor(rel, startMs, result.text, result.kept, entry.dropped)
						);
					}
				}
			}
			if (!dryRun) await atomicWriteFile(abs, result.text, { mode: STORE_FILE_MODE });
		});
	}
	if (!dryRun) {
		if (purged.reindexed.length > 0 || purged.emptied.length > 0) {
			await options.onPurged?.(purged);
		}
		if (stopped) return counts;
		// The list first: `redaction.json` is the one a caller waits on.
		await atomicWriteFile(
			resolveStorePath(storeDir, PURGED_BUILT_INS_FILE),
			`${JSON.stringify(allBuiltInValues())}\n`,
			{ mode: STORE_FILE_MODE }
		);
		const marker: RedactionMarker = {
			version: SCREEN_REDACTION_VERSION,
			at: new Date((options.now ?? Date.now)()).toISOString(),
			segments: counts.segments,
			changedSegments: counts.changedSegments,
			changedEvents: counts.changedEvents,
		};
		await atomicWriteFile(
			resolveStorePath(storeDir, REDACTION_MARKER_FILE),
			`${JSON.stringify(marker, null, '\t')}\n`,
			{ mode: STORE_FILE_MODE }
		);
	}
	return counts;
}
