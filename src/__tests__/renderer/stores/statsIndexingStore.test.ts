import { beforeEach, describe, expect, it } from 'vitest';
import {
	selectStatsIndexingActive,
	useStatsIndexingStore,
} from '../../../renderer/stores/statsIndexingStore';
import {
	EMPTY_STATS_INDEXING_STATE,
	STATS_INDEXING_VISIBLE_MIN_FILES,
	type StatsIndexingState,
} from '../../../shared/statsIndexing';

const scanning = (surfaced = true): StatsIndexingState => ({
	jobs: [
		{
			id: 'global-stats',
			label: 'Usage totals',
			reason: 'upgrade',
			doneFiles: 0,
			totalFiles: STATS_INDEXING_VISIBLE_MIN_FILES,
			doneBytes: 0,
			totalBytes: 1000,
			startedAt: 0,
			updatedAt: 0,
			surfaced,
		},
	],
});

describe('statsIndexingStore', () => {
	beforeEach(() => {
		useStatsIndexingStore.setState({
			state: EMPTY_STATS_INDEXING_STATE,
			presentation: 'card',
		});
	});

	it('opens a newly visible scan as the corner card, never the modal', () => {
		useStatsIndexingStore.getState().hideCard();
		useStatsIndexingStore.getState().applyState(scanning());
		expect(useStatsIndexingStore.getState().presentation).toBe('card');
		expect(selectStatsIndexingActive(useStatsIndexingStore.getState())).toBe(true);
	});

	it('keeps the presentation while the same scan progresses', () => {
		const store = useStatsIndexingStore.getState();
		store.applyState(scanning());
		store.hideCard();
		store.applyState(scanning());
		expect(useStatsIndexingStore.getState().presentation).toBe('hidden');
	});

	it('starts the next scan as the card even when the last one was expanded', () => {
		const store = useStatsIndexingStore.getState();
		store.applyState(scanning());
		store.bringToFront();
		expect(useStatsIndexingStore.getState().presentation).toBe('modal');
		store.applyState(EMPTY_STATS_INDEXING_STATE);
		store.applyState(scanning());
		expect(useStatsIndexingStore.getState().presentation).toBe('card');
	});

	it('does not count a scan main has not surfaced as active', () => {
		useStatsIndexingStore.getState().applyState(scanning(false));
		expect(selectStatsIndexingActive(useStatsIndexingStore.getState())).toBe(false);
	});
});
