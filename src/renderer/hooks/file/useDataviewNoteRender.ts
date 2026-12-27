/**
 * useDataviewNoteRender - the Dataview output of the note in File Preview, as one thing: when it was rendered,
 * whether it is being rendered now, and a way to render it again.
 *
 * Opening the note also starts every one of its blocks here, not in the blocks: a block far down a long note may
 * never mount (the Fast tier is virtualized), and it should be ready when the reader gets there. Closing the note
 * stops none of them.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { noteRenderedAt } from '../../../shared/dataview/renderCache';
import {
	dataviewBlockKey,
	ensureDataviewBlock,
	type DataviewJsAnswer,
	type DataviewNoteSource,
	type DataviewQueryAnswer,
} from '../../services/dataviewBlockRenders';
import {
	dataviewNoteBlocks,
	mayRunDataviewBlock,
	refreshDataviewBlocks,
} from '../../services/dataviewNoteRefresh';
import {
	isCachedResourceFetching,
	readCachedResource,
	subscribeCachedResource,
} from '../utils/useCachedResource';
import { useDataviewJsRunPolicy } from './useDataviewJsRunPolicy';

export interface DataviewNoteRender {
	/** When the oldest output of the note was rendered (ms since epoch); null before the first one. */
	renderedAt: number | null;
	/** Whether any block of the note is running. */
	running: boolean;
	/** Run every block again, whatever is kept. */
	refresh: () => void;
}

/**
 * @param note The note, or null where Dataview does not render (the feature off, no agent, an untitled buffer).
 * @returns Null for a note without a `dataview`, `dataviewjs`, or `tasks` block that runs.
 */
export function useDataviewNoteRender(
	note: DataviewNoteSource | null,
	content: string
): DataviewNoteRender | null {
	const agentId = note?.agentId;
	const filePath = note?.filePath;
	const contentHash = note?.contentHash;
	const all = useMemo(
		() =>
			agentId && filePath
				? dataviewNoteBlocks({ agentId, filePath, contentHash }, content).map(({ block }) => block)
				: [],
		[agentId, filePath, contentHash, content]
	);
	const hasScript = all.some((block) => block.language === 'dataviewjs');
	const { policy } = useDataviewJsRunPolicy({
		agentId: agentId ?? '',
		filePath: filePath ?? null,
		scripts: hasScript,
	});
	// A script the user has not allowed (yet) is code on screen, with nothing to time or refresh.
	const blocks = useMemo(
		() =>
			policy === 'run' || policy === 'ask'
				? all
				: all.filter((block) => block.language !== 'dataviewjs'),
		[all, policy]
	);
	const keys = useMemo(() => blocks.map(dataviewBlockKey), [blocks]);

	useEffect(() => {
		for (const block of blocks) {
			if (block.language !== 'dataviewjs' || policy === 'run') void ensureDataviewBlock(block);
		}
	}, [blocks, policy]);

	const subscribe = useCallback(
		(notify: () => void) => {
			const unsubscribes = keys.map((key) => subscribeCachedResource(key, notify));
			return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
		},
		[keys]
	);
	const renderedAt = useSyncExternalStore(subscribe, () =>
		noteRenderedAt(
			keys.map(
				(key) => readCachedResource<DataviewQueryAnswer | DataviewJsAnswer>(key)?.renderedAt ?? null
			)
		)
	);
	const running = useSyncExternalStore(subscribe, () => keys.some(isCachedResourceFetching));

	const refresh = useCallback(() => {
		void refreshDataviewBlocks(
			blocks.filter((block) => mayRunDataviewBlock(block, policy === 'run'))
		);
	}, [blocks, policy]);

	return useMemo(
		() =>
			blocks.length > 0 &&
			(policy !== 'ask' ||
				renderedAt !== null ||
				blocks.some((block) => block.language !== 'dataviewjs'))
				? { renderedAt, running, refresh }
				: null,
		[blocks, policy, renderedAt, running, refresh]
	);
}
