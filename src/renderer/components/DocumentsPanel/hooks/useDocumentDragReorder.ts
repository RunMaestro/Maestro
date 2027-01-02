import { useCallback, useMemo } from 'react';
import type React from 'react';
import { moveItem } from '../../../../shared/moveItem';
import { useDragReorder } from '../../../hooks/ui/useDragReorder';
import type { BatchDocumentEntry } from '../../../types';
import { generateId } from '../../../utils/ids';

interface UseDocumentDragReorderArgs {
	documents: BatchDocumentEntry[];
	setDocuments: React.Dispatch<React.SetStateAction<BatchDocumentEntry[]>>;
}

/** Drag to reorder the run's documents; with Ctrl or Cmd held, to run one again later. */
export function useDocumentDragReorder({ documents, setDocuments }: UseDocumentDragReorderArgs) {
	const ids = useMemo(() => documents.map((doc) => doc.id), [documents]);

	const onMove = useCallback(
		(id: string, toIndex: number) =>
			setDocuments((prev) => {
				const from = prev.findIndex((doc) => doc.id === id);
				return from === -1 ? prev : moveItem(prev, from, toIndex);
			}),
		[setDocuments]
	);

	const onCopy = useCallback(
		(id: string, gapIndex: number) =>
			setDocuments((prev) => {
				const original = prev.find((doc) => doc.id === id);
				if (!original) return prev;
				const items = prev.map((doc) =>
					doc.filename === original.filename ? { ...doc, resetOnCompletion: true } : doc
				);
				items.splice(gapIndex, 0, {
					id: generateId(),
					filename: original.filename,
					resetOnCompletion: true,
					isDuplicate: true,
				});
				return items;
			}),
		[setDocuments]
	);

	return useDragReorder({ ids, onMove, onCopy });
}
