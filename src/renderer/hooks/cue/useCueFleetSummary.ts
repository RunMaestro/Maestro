/**
 * The Cue fleet summary behind the Dashboard tab, kept fresh by
 * `useCueLiveRead`.
 *
 * Reads `window.maestro.cue` directly rather than through `cueService`, which
 * swallows failures: the Dashboard shows a fetch error in its error banner.
 */

import type { CueFleetSummary } from '../../../shared/cue/fleet-summary';
import { useCueLiveRead } from './useCueLiveRead';

export interface UseCueFleetSummaryReturn {
	summary: CueFleetSummary | null;
	error: string | null;
	refresh: () => Promise<void>;
}

const readFleetSummary = () => window.maestro.cue.getFleetSummary();

export function useCueFleetSummary(enabled: boolean = true): UseCueFleetSummaryReturn {
	const {
		data: summary,
		error,
		refresh,
	} = useCueLiveRead(readFleetSummary, enabled, 'Failed to load the Cue fleet summary');
	return { summary, error, refresh };
}
