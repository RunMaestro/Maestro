/**
 * Size bounds on one run-ledger entry.
 *
 * The ledger is one JSON file the store parses whole and rewrites whole: at
 * launch (crash recovery) and on every spawn and exit, on the main process. A
 * field with no bound makes every one of those cost the whole history: at
 * 250 MB per file the launch read blocks main for about a second and holds
 * ~700 MB, and the first rewrite after it needs over 800 MB more. Two fields
 * had no bound: `prompt` from the command line (the desktop already clipped
 * it) and `touchedFiles`, which lists every file `git diff --name-only`
 * reports.
 *
 * Pure and applied by the store to every entry it writes, so each writer
 * (desktop capture, CLI capture, a hand-edited file) is bounded at one place,
 * and an oversized entry already on disk shrinks at the next write.
 */

import { AGENT_RUN_PROMPT_MAX_CHARS, clipLedgerPrompt } from './redact';

/** Files a run keeps in `touchedFiles`; the full count goes in `metadata.touchedFilesTotal`. */
export const AGENT_RUN_TOUCHED_FILES_MAX = 100;

/**
 * Room for the truncation marker `clipLedgerPrompt` appends. A prompt clipped
 * once must not count as oversized, or every write would clip it again.
 */
const PROMPT_MARKER_SLACK = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The entry within the ledger's bounds. An entry already within them comes
 * back as the SAME object, so the store's per-entry caches keep their hits.
 * Anything that is not a record is returned as it is, for the validator.
 */
export function boundAgentRunEntry(entry: unknown): unknown {
	if (!isRecord(entry)) return entry;
	const { prompt, touchedFiles } = entry;
	const clipPrompt =
		typeof prompt === 'string' && prompt.length > AGENT_RUN_PROMPT_MAX_CHARS + PROMPT_MARKER_SLACK;
	const clipFiles =
		Array.isArray(touchedFiles) && touchedFiles.length > AGENT_RUN_TOUCHED_FILES_MAX;
	if (!clipPrompt && !clipFiles) return entry;

	const bounded: Record<string, unknown> = { ...entry };
	if (clipPrompt) bounded.prompt = clipLedgerPrompt(prompt as string);
	if (clipFiles) {
		const files = touchedFiles as unknown[];
		bounded.touchedFiles = files.slice(0, AGENT_RUN_TOUCHED_FILES_MAX);
		const metadata = isRecord(entry.metadata) ? entry.metadata : {};
		bounded.metadata = { ...metadata, touchedFilesTotal: files.length };
	}
	return bounded;
}

/** How many files the run touched, counting the ones its entry no longer lists. */
export function touchedFileTotal(run: {
	touchedFiles: unknown[];
	metadata?: Record<string, unknown>;
}): number {
	const total = run.metadata?.touchedFilesTotal;
	// Only a list clipped to the cap has files past it. A shorter list replaced
	// the clipped one later, and its own length is the count.
	return run.touchedFiles.length === AGENT_RUN_TOUCHED_FILES_MAX &&
		typeof total === 'number' &&
		Number.isFinite(total) &&
		total > AGENT_RUN_TOUCHED_FILES_MAX
		? total
		: run.touchedFiles.length;
}
