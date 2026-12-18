/**
 * Computer History - re-redact stored segments.
 *
 * Redaction runs at ingest, so a rule added later never reaches text already
 * on disk. This pass rewrites every stored segment through the CURRENT ingest
 * redaction (`redactObservedEvent`), once per `SCREEN_REDACTION_VERSION`: the
 * desktop runs it at start when `redaction.json` names an older version, and
 * `maestro-cli computer-history redact` runs it on request.
 *
 * Guarantees:
 * - Atomic: a changed file is written to a temp file and renamed over.
 * - Lossless: line order, `seq`, and every unchanged line stay byte for byte;
 *   torn or foreign lines are kept as they are.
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
import { REDACTION_MARKER_FILE, STORE_FILE_MODE, resolveStorePath } from './paths';
import { listDayFolders, listSegmentFilesIn, parseStoredLine } from './reader';
import { redactObservedEvent } from './sanitize';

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

export interface RedactStoredSegmentsOptions {
	storeDir: string;
	/** Count what would change; write nothing (no marker either). */
	dryRun?: boolean;
	/** Run one file's read and rewrite while no append can run. */
	exclusive?: <T>(fn: () => Promise<T>) => Promise<T>;
	/** The segment being written (store-relative), read inside `exclusive`. */
	openFile?: () => string | null;
	now?: () => number;
}

/**
 * Re-redact one segment file's text. Lines that do not change are returned
 * exactly as they were, so an unchanged file round-trips byte for byte.
 */
export function redactSegmentText(text: string): { text: string; changedEvents: number } {
	let changedEvents = 0;
	const lines = text.split('\n').map((line) => {
		const event = parseStoredLine(line);
		if (!event) return line;
		const next = JSON.stringify(redactObservedEvent(event));
		if (next === JSON.stringify(event)) return line;
		changedEvents += 1;
		return next;
	});
	return { text: changedEvents > 0 ? lines.join('\n') : text, changedEvents };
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

/** Whether stored text predates the current screen rules. */
export async function isStoredRedactionDue(storeDir: string): Promise<boolean> {
	const marker = await readRedactionMarker(storeDir);
	return !marker || marker.version < SCREEN_REDACTION_VERSION;
}

/**
 * Rewrite every stored segment through the current redaction, newest first
 * (at start, the newest file is rewritten before the helper's first event
 * can open it). Writes the marker unless `dryRun`.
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
		skippedOpen: 0,
	};
	const files = await listSegmentFilesIn(storeDir, await listDayFolders(storeDir));
	for (const rel of files.reverse()) {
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
			if (result.changedEvents === 0) return;
			counts.changedSegments += 1;
			counts.changedEvents += result.changedEvents;
			if (!dryRun) await atomicWriteFile(abs, result.text, { mode: STORE_FILE_MODE });
		});
	}
	if (!dryRun) {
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
