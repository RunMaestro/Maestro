import { useEffect, useRef } from 'react';
import { QUOTA_SOURCES } from '../../quota/quotaSources';

/**
 * Samples plan quota once per open for every source in `QUOTA_SOURCES` with no
 * usable reading, so the Provider Usage tab and its groups can appear.
 */
export function useQuotaTabDiscovery(isOpen: boolean, usageStatsTabEnabled: boolean): void {
	const quotaSampledForOpenRef = useRef(false);

	useEffect(() => {
		if (!isOpen) {
			quotaSampledForOpenRef.current = false;
			return;
		}
		if (!usageStatsTabEnabled) return;
		if (quotaSampledForOpenRef.current) return;
		quotaSampledForOpenRef.current = true;

		void (async () => {
			await Promise.all(QUOTA_SOURCES.map((source) => source.load()));
			// The store owns the sample, so the panel's Refresh button shows it
			// in flight and a click while it runs joins it instead of stacking.
			await Promise.all(
				QUOTA_SOURCES.filter((source) => !source.hasDetails()).map((source) => source.sample())
			);
		})();
	}, [isOpen, usageStatsTabEnabled]);
}
