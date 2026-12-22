/**
 * useLiveDataviewResult - a Dataview answer that stays current (DV-7).
 *
 * The result lives in the module-level resource cache (`useCachedResource`), so a
 * remounted block repaints on its first frame. On top of that, a
 * `dataview:changed` event for the root the result came from (same host, newer
 * revision) re-runs the query after a 300 ms quiet period, so a burst of saves
 * costs one query. The shown result stays on screen until the new one replaces
 * it: the cache only swaps data when a fetch succeeds.
 *
 * With `saved` (a note that keys the on-disk render cache by its content), the
 * answer for one version of the note is final: a mount that already holds it
 * does not run the query again, and a mount that does not asks `saved.read()`
 * first and runs the query only on a miss. A new version (the note changed)
 * runs again, keeping the old answer on screen until the new one arrives.
 */

import { useCallback, useEffect, useRef } from 'react';
import type { DataviewQueryResponse } from '../../../shared/dataview';
import {
	readCachedResource,
	useCachedResource,
	type UseCachedResourceResult,
} from '../utils/useCachedResource';
import { useDebouncedCallback } from '../utils/useThrottle';
import { isDataviewChangeFor, subscribeDataviewChanges } from '../../services/dataviewChanges';

/** Quiet period between an index change and the re-run it triggers. */
export const DATAVIEW_REFRESH_DEBOUNCE_MS = 300;

type DataviewAnswer = Pick<DataviewQueryResponse<unknown>, 'root' | 'sshRemoteId' | 'revision'>;

/** A saved answer source for one version of a note. */
export interface SavedDataviewAnswer<T> {
	/** The note version the answer is for (its content hash). */
	version: string;
	/** The saved answer for `version`, or null on a miss. */
	read: () => Promise<T | null>;
}

/** The note version each key's answer in the resource cache was computed for. */
const answeredVersions = new Map<string, string>();

/** Forget which versions were answered (tests). */
export function clearAnsweredDataviewVersions(): void {
	answeredVersions.clear();
}

export function useLiveDataviewResult<T extends DataviewAnswer>(
	key: string,
	fetcher: () => Promise<T>,
	saved?: SavedDataviewAnswer<T>
): UseCachedResourceResult<T> {
	const fetcherRef = useRef(fetcher);
	fetcherRef.current = fetcher;
	const savedRef = useRef(saved);
	savedRef.current = saved;

	const fetchAnswer = useCallback(async (): Promise<T> => {
		const source = savedRef.current;
		// A first answer for this version may already be on disk; a refresh of the same version never reads it.
		if (source && answeredVersions.get(key) !== source.version) {
			const hit = await source.read();
			if (hit) {
				answeredVersions.set(key, source.version);
				return hit;
			}
		}
		const data = await fetcherRef.current();
		if (source) answeredVersions.set(key, source.version);
		return data;
	}, [key]);

	const current =
		saved !== undefined &&
		answeredVersions.get(key) === saved.version &&
		readCachedResource(key) !== undefined;
	const resource = useCachedResource(key, fetchAnswer, { enabled: !current });
	const { data, refresh, refreshing } = resource;
	const shownRef = useRef(data);
	shownRef.current = data;

	// The note changed under an answer on screen (or a fetch for an older version just landed): answer the new
	// version, keeping the old answer shown meanwhile.
	const version = saved?.version;
	useEffect(() => {
		if (version === undefined || data === undefined || refreshing) return;
		if (answeredVersions.get(key) !== version) void refresh();
	}, [key, version, data, refreshing, refresh]);

	const { debouncedCallback: scheduleRefresh } = useDebouncedCallback(() => {
		void refresh();
	}, DATAVIEW_REFRESH_DEBOUNCE_MS);

	useEffect(
		() =>
			subscribeDataviewChanges((event) => {
				// Before the first answer the root is unknown, and the pending fetch reads the newest index anyway.
				const shown = shownRef.current;
				if (shown && isDataviewChangeFor(event, shown)) scheduleRefresh();
			}),
		[scheduleRefresh]
	);

	return resource;
}
