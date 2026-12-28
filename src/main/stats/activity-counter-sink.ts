/**
 * Persist lifetime activity counters (`activity_counters`) into the stats DB.
 *
 * Registered once at startup, after the stats DB initializes, as the sink
 * behind `recordActivityCounter()`. Honors the `statsCollectionEnabled` gate
 * like every other stats writer, and skips the bump when the DB is not ready.
 */

import { getStatsDB } from './singleton';
import { isStatsCollectionEnabled, type StatsSettingsStore } from './utils';
import { setActivityCounterSink } from './record-activity';

export function wireActivityCounters(settingsStore: StatsSettingsStore): void {
	setActivityCounterSink((counter) => {
		if (!isStatsCollectionEnabled(settingsStore)) return;
		const db = getStatsDB();
		if (!db.isReady()) return;
		db.incrementActivityCounter(counter);
	});
}
