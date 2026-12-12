// Shared helpers for Director's Notes CLI commands (`history` and `synopsis`).

import { readSettings } from '../services/storage';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { encoreDisabledMessage } from './encore-gate';

export type DirectorNotesOutputFormat = 'json' | 'markdown' | 'text';

export function resolveDirectorNotesFormat(options: {
	json?: boolean;
	format?: DirectorNotesOutputFormat;
}): DirectorNotesOutputFormat {
	if (options.json) return 'json';
	return options.format || 'text';
}

export function getDefaultDirectorNotesLookbackDays(): number {
	const settings = readSettings();
	const dnSettings = settings.directorNotesSettings as { defaultLookbackDays?: number } | undefined;
	return dnSettings?.defaultLookbackDays ?? 7;
}

/**
 * Throw with the canonical Encore-disabled message when Director's Notes is
 * switched off. Resolved against the shipped defaults (Director's Notes ships
 * on, so an install that never saved the flag has it on, not off).
 */
export function assertDirectorNotesEnabled(): void {
	if (!resolveEncoreFeatures(readSettings().encoreFeatures).directorNotes) {
		throw new Error(encoreDisabledMessage('directorNotes'));
	}
}
