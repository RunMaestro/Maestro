/**
 * useLiveDataviewResult - an inline Dataview answer that stays current (DV-7).
 *
 * The result lives in the module-level resource cache (`useCachedResource`), so a
 * remounted span repaints on its first frame. On top of that, a
 * `dataview:changed` event for the root the result came from (same host, newer
 * revision) re-runs the query after a 300 ms quiet period, so a burst of saves
 * costs one query. The shown result stays on screen until the new one replaces
 * it: the cache only swaps data when a fetch succeeds.
 *
 * Blocks use `useDataviewBlockRender`, which also keeps their output on disk;
 * both hear of changes through {@link useDataviewChange}.
 */

import { useEffect, useRef } from 'react';
import type { DataviewQueryResponse } from '../../../shared/dataview';
import { useCachedResource, type UseCachedResourceResult } from '../utils/useCachedResource';
import { useDebouncedCallback } from '../utils/useThrottle';
import { isDataviewChangeFor, subscribeDataviewChanges } from '../../services/dataviewChanges';

/** Quiet period between an index change and the re-run it triggers. */
export const DATAVIEW_REFRESH_DEBOUNCE_MS = 300;

type DataviewAnswer = Pick<DataviewQueryResponse<unknown>, 'root' | 'sshRemoteId' | 'revision'>;

/**
 * Call `onChange` with the vault's new revision, after a quiet period, when a change makes the shown answer
 * stale. Before the first answer the root is unknown, and the pending fetch reads the newest index anyway.
 */
export function useDataviewChange(
	shown: DataviewAnswer | undefined,
	onChange: (revision: number) => void
): void {
	const shownRef = useRef(shown);
	shownRef.current = shown;
	const { debouncedCallback: scheduleChange } = useDebouncedCallback(
		onChange,
		DATAVIEW_REFRESH_DEBOUNCE_MS
	);
	useEffect(
		() =>
			subscribeDataviewChanges((event) => {
				const answer = shownRef.current;
				if (answer && isDataviewChangeFor(event, answer)) scheduleChange(event.revision);
			}),
		[scheduleChange]
	);
}

export function useLiveDataviewResult<T extends DataviewAnswer>(
	key: string,
	fetcher: () => Promise<T>
): UseCachedResourceResult<T> {
	const resource = useCachedResource(key, fetcher);
	const { data, refresh } = resource;
	useDataviewChange(data, () => void refresh());
	return resource;
}
