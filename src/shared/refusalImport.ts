/**
 * Importing past refusals from the transcripts on this machine: the state that the
 * Refusals tab and `maestro-cli stats-refusals-import` both read. Only a person
 * starts one.
 */

import { formatCount, formatCountNoun, formatDurationHuman } from './formatters';

export const REFUSAL_IMPORT_DEFAULT_DAYS = 30;
export const REFUSAL_IMPORT_MAX_DAYS = 3650;

export type RefusalImportStatus = 'idle' | 'running' | 'done' | 'cancelled' | 'failed';

export interface RefusalImportState {
	status: RefusalImportStatus;
	/** How many days back the import reads. */
	days: number;
	doneFiles: number;
	totalFiles: number;
	/** Transcripts that could not be read. */
	unreadableFiles: number;
	/** Refused turns in the transcripts, from before Maestro recorded them itself. */
	found: number;
	/** The part of `found` that was not on record yet. */
	imported: number;
	durationMs: number;
	error?: string;
}

export const IDLE_REFUSAL_IMPORT: RefusalImportState = {
	status: 'idle',
	days: REFUSAL_IMPORT_DEFAULT_DAYS,
	doneFiles: 0,
	totalFiles: 0,
	unreadableFiles: 0,
	found: 0,
	imported: 0,
	durationMs: 0,
};

/** A whole number of days in range, or null. */
export function readRefusalImportDays(value: unknown): number | null {
	const days = typeof value === 'string' && value.trim() ? Number(value) : value;
	return typeof days === 'number' &&
		Number.isInteger(days) &&
		days >= 1 &&
		days <= REFUSAL_IMPORT_MAX_DAYS
		? days
		: null;
}

/** One line on how an import stands. */
export function describeRefusalImport(state: RefusalImportState): string {
	switch (state.status) {
		case 'idle':
			return 'No import has run since Maestro started.';
		case 'running':
			return state.totalFiles === 0
				? 'Looking for transcripts...'
				: `Reading transcripts: ${formatCount(state.doneFiles)} of ${formatCount(state.totalFiles)}`;
		case 'cancelled':
			return 'Import cancelled. Nothing was added.';
		case 'failed':
			return `Import failed: ${state.error ?? 'unknown error'}`;
		case 'done': {
			const known = state.found - state.imported;
			return [
				`Imported ${formatCountNoun(state.imported, 'refused turn')} from the last ${formatCountNoun(state.days, 'day')}`,
				known > 0 ? ` (${formatCount(known)} already on record)` : '',
				`. Read ${formatCountNoun(state.totalFiles, 'transcript')} in ${formatDurationHuman(state.durationMs)}`,
				state.unreadableFiles > 0 ? `, ${formatCount(state.unreadableFiles)} unreadable` : '',
				'.',
			].join('');
		}
	}
}
