/**
 * Writes one refused turn to the stats database. Every main-process path that
 * sees a turn end comes here, so the collection setting and the "never take the
 * turn down with it" rule live in one place.
 */

import type { RefusalEvent, RefusalOutcome } from '../../shared/stats-types';
import { captureException } from '../utils/sentry';
import { getStatsDB } from './singleton';
import { isStatsCollectionEnabled, type StatsSettingsStore } from './utils';

let onRecorded: (() => void) | null = null;

/** Hear about every refusal written, so an open dashboard can read it. */
export function setRefusalRecordedListener(listener: () => void): void {
	onRecorded = listener;
}

/** Tell the listener that refusals were written outside {@link recordRefusal}. */
export function announceRefusals(): void {
	onRecorded?.();
}

/** Run a write that must not take the turn down with it. `write` says whether a row changed. */
function writeRefusal(
	operation: string,
	settingsStore: StatsSettingsStore,
	write: (db: ReturnType<typeof getStatsDB>) => boolean
): void {
	if (!isStatsCollectionEnabled(settingsStore)) return;
	const db = getStatsDB();
	if (!db.isReady()) return;
	try {
		if (write(db)) onRecorded?.();
	} catch (error) {
		void captureException(error, { operation });
	}
}

export function recordRefusal(event: RefusalEvent, settingsStore: StatsSettingsStore): void {
	writeRefusal(`recordRefusal:${event.surface}`, settingsStore, (db) =>
		db.recordRefusalEvent(event)
	);
}

/** Record what became of a refusal that {@link recordRefusal} wrote. */
export function settleRefusal(
	id: string,
	outcome: RefusalOutcome,
	settingsStore: StatsSettingsStore
): void {
	writeRefusal('settleRefusal', settingsStore, (db) => db.setRefusalOutcome(id, outcome));
}
