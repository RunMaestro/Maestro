/**
 * useExpandableSet - manages a `Set<string>` of expanded row keys with
 * toggle, expand/collapse, and batch toggle helpers.
 *
 * Shared across `ActivityLog`, `PipelineListTab`, `BackupTab`, and `CueSafetyTab`.
 */

import { useCallback, useState } from 'react';

export interface ExpandableSetResult {
	expanded: ReadonlySet<string>;
	isExpanded: (id: string) => boolean;
	toggle: (id: string) => void;
	toggleMany: (ids: readonly string[]) => void;
	areAllExpanded: (ids: readonly string[]) => boolean;
	clear: () => void;
}

export function useExpandableSet(initial?: Iterable<string>): ExpandableSetResult {
	const [expanded, setExpanded] = useState<Set<string>>(() => new Set(initial));

	const isExpanded = useCallback((id: string) => expanded.has(id), [expanded]);

	const toggle = useCallback((id: string) => {
		setExpanded((prev) => {
			const next = new Set(prev);
			if (!next.delete(id)) next.add(id);
			return next;
		});
	}, []);

	const areAllExpanded = useCallback(
		(ids: readonly string[]) => ids.length > 0 && ids.every((id) => expanded.has(id)),
		[expanded]
	);

	const toggleMany = useCallback((ids: readonly string[]) => {
		setExpanded((prev) => {
			const allOpen = ids.length > 0 && ids.every((id) => prev.has(id));
			const next = new Set(prev);
			for (const id of ids) {
				if (allOpen) next.delete(id);
				else next.add(id);
			}
			return next;
		});
	}, []);

	const clear = useCallback(() => {
		setExpanded(new Set());
	}, []);

	return { expanded, isExpanded, toggle, toggleMany, areAllExpanded, clear };
}
