import { useCallback, useMemo, useState } from 'react';
import { useTableSort, type UseTableSortResult } from '../../../hooks/ui/useTableSort';
import { safeStorageGet, safeStorageSet } from '../../../utils/safeLocalStorage';
import {
	PROCESS_GROUPINGS,
	buildTableEntries,
	filterProcessRows,
	sortProcessRows,
	type ProcessGrouping,
	type ProcessSortKey,
} from '../processRows';
import type { ProcessRow, ProcessTableEntry } from '../types';

const GROUPING_KEY = 'maestro.processMonitor.groupBy';

/** Columns where the biggest value is the one worth seeing first. */
const DESCENDING_COLUMNS: ReadonlySet<ProcessSortKey> = new Set(['cpu', 'memory', 'uptime']);
const defaultDirectionFor = (key: ProcessSortKey) =>
	DESCENDING_COLUMNS.has(key) ? ('desc' as const) : ('asc' as const);

function readStoredGrouping(): ProcessGrouping {
	const stored = safeStorageGet(GROUPING_KEY);
	return PROCESS_GROUPINGS.find((grouping) => grouping === stored) ?? 'none';
}

export interface UseProcessTableResult {
	/** The lines to draw, after filter, sort, grouping and folding. */
	entries: ProcessTableEntry[];
	/** Memory of the largest process. Ignores the filter and folding, so meters keep their scale. */
	peakMemoryBytes: number;
	/** Rows left by the filter, folded or not. */
	matchCount: number;
	filter: string;
	setFilter: (filter: string) => void;
	grouping: ProcessGrouping;
	setGrouping: (grouping: ProcessGrouping) => void;
	sort: UseTableSortResult<ProcessSortKey>;
	toggleBand: (bandId: string) => void;
}

/** Owns how the process table is viewed. The grouping is remembered across restarts. */
export function useProcessTable(rows: ProcessRow[]): UseProcessTableResult {
	const [filter, setFilter] = useState('');
	const [grouping, setGroupingState] = useState(readStoredGrouping);
	const [collapsedBandIds, setCollapsedBandIds] = useState<ReadonlySet<string>>(new Set());
	const sort = useTableSort<ProcessSortKey>('cpu', { defaultDirectionFor });

	const setGrouping = useCallback((next: ProcessGrouping) => {
		setGroupingState(next);
		safeStorageSet(GROUPING_KEY, next);
	}, []);

	const toggleBand = useCallback((bandId: string) => {
		setCollapsedBandIds((previous) => {
			const next = new Set(previous);
			if (!next.delete(bandId)) next.add(bandId);
			return next;
		});
	}, []);

	const peakMemoryBytes = useMemo(
		() => Math.max(0, ...rows.map((row) => row.process.memoryBytes ?? 0)),
		[rows]
	);
	const matches = useMemo(() => filterProcessRows(rows, filter), [rows, filter]);
	const entries = useMemo(
		() =>
			buildTableEntries(
				sortProcessRows(matches, sort.sortKey, sort.direction),
				grouping,
				collapsedBandIds
			),
		[matches, sort.sortKey, sort.direction, grouping, collapsedBandIds]
	);

	return {
		entries,
		peakMemoryBytes,
		matchCount: matches.length,
		filter,
		setFilter,
		grouping,
		setGrouping,
		sort,
		toggleBand,
	};
}
