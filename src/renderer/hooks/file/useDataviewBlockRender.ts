/**
 * useDataviewBlockRender - a Dataview block's output, for the block on screen.
 *
 * The output belongs to `src/renderer/services/dataviewBlockRenders.ts`; this hook asks for it on mount (and when
 * the note's text changes), shows what is there, and runs the block again when the vault changes while it is on
 * screen. Unmounting stops nothing.
 */

import { useCallback, useEffect } from 'react';
import {
	dataviewBlockKey,
	ensureDataviewBlock,
	renderDataviewBlock,
	rerunDataviewBlockAfterChange,
	type DataviewBlockSource,
	type DataviewJsAnswer,
	type DataviewQueryAnswer,
} from '../../services/dataviewBlockRenders';
import { useCachedResource } from '../utils/useCachedResource';
import { useDataviewChange } from './useLiveDataviewResult';

export interface DataviewBlockRender<T> {
	/** The output, which may be an older one while a new run is going. */
	data: T | undefined;
	/** Why the last run failed. The last output stays. */
	error: string | null;
	/** Nothing to show yet, and no failure to report. */
	loading: boolean;
	/** A run is going while an older output is on screen. */
	refreshing: boolean;
	/** Run the block again now. */
	refresh: () => Promise<void>;
}

const NEVER = () => Promise.reject(new Error('Dataview blocks render through their service'));

/**
 * @param block The block, memoized by the caller.
 * @param options.follow False while the block runs its script itself and watches the vault on its own.
 */
export function useDataviewBlockRender<T extends DataviewQueryAnswer | DataviewJsAnswer>(
	block: DataviewBlockSource | null,
	options: { follow?: boolean } = {}
): DataviewBlockRender<T> {
	const { follow = true } = options;
	const { data, error, refreshing, loading } = useCachedResource<T>(
		block ? dataviewBlockKey(block) : null,
		NEVER,
		{ enabled: false }
	);

	useEffect(() => {
		if (block) void ensureDataviewBlock(block);
	}, [block]);

	useDataviewChange(block && follow ? data : undefined, (revision) => {
		if (block) void rerunDataviewBlockAfterChange(block, revision);
	});

	const refresh = useCallback(
		() => (block ? renderDataviewBlock(block) : Promise.resolve()),
		[block]
	);

	return {
		data,
		error,
		// Reading the disk is not a fetch of the resource, so nothing shown and nothing failed is loading too.
		loading: loading || (block !== null && data === undefined && error === null),
		refreshing,
		refresh,
	};
}
