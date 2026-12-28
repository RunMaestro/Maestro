/**
 * The busiest token hour this install ever had, kept in the stats DB.
 *
 * Measured from the per-call hour buckets the token scan reads out of provider
 * transcripts, the same ones behind the Tokens tab's busiest hour. Never from
 * `query_events`: older builds stored a resumed session's running total as one
 * turn's usage there, which reads as an hour ten times busier than any was.
 *
 * A scan can take half a minute cold, so nothing waits on one: each scan raises
 * the stored peak when it lands, and a reader takes what is stored and asks for
 * a new scan in the background once a day has passed without one.
 */

import { getStatsDB } from './singleton';
import { isStatsCollectionEnabled, type StatsSettingsStore } from './utils';
import { loadFirstUsedMs } from './lifetime-usage/first-used';
import { onTokenUsageObserved } from './token-usage/token-usage-events';
import { tokenHourPeaks, type TokenHourPeaks } from '../../shared/tokenSpeed';
import type { SessionTokenBreakdown } from '../../shared/tokenUsage';
import { captureException } from '../utils/sentry';

const RESCAN_AFTER_MS = 24 * 60 * 60 * 1000;

let scanning = false;

async function raisePeaks(breakdowns: readonly SessionTokenBreakdown[]): Promise<void> {
	// Work from before Maestro's first use is not Maestro's record.
	const firstUsedMs = await loadFirstUsedMs().catch(() => undefined);
	const db = getStatsDB();
	if (!db.isReady()) return;
	const sources = breakdowns.map((b) => ({ agentType: b.agentType, buckets: b.speed ?? [] }));
	db.raiseTokenHourPeaks(
		tokenHourPeaks([...sources, ...db.getTokenSpeedSources(firstUsedMs)], firstUsedMs)
	);
}

/** Raise the stored peak after every token scan of this computer. Call once at startup. */
export function observeTokenHourPeaks(settingsStore: StatsSettingsStore): () => void {
	return onTokenUsageObserved((breakdowns, origin) => {
		if (origin !== 'local' || !isStatsCollectionEnabled(settingsStore)) return;
		void raisePeaks(breakdowns).catch((error) =>
			captureException(error, { operation: 'raiseTokenHourPeaks' })
		);
	});
}

/** The stored peak, asking for a background scan when the last one is a day old. */
export function readTokenHourPeaks(
	settingsStore: StatsSettingsStore,
	now: number = Date.now()
): TokenHourPeaks {
	const { observedAt, ...peaks } = getStatsDB().getTokenHourPeaks();
	if (!scanning && now - observedAt > RESCAN_AFTER_MS && isStatsCollectionEnabled(settingsStore)) {
		scanning = true;
		// Loaded on demand: the accessor pulls in every provider's session storage.
		void import('./token-usage/token-usage-accessor')
			.then(({ getTokenUsageAggregate }) => getTokenUsageAggregate())
			.catch((error) => captureException(error, { operation: 'tokenHourPeaksScan' }))
			.finally(() => {
				scanning = false;
			});
	}
	return peaks;
}
