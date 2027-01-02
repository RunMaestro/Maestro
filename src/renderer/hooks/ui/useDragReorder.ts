import { useCallback, useRef, useState } from 'react';
import type React from 'react';

interface UseDragReorderArgs {
	/** The rows' ids, in the order they are drawn. */
	ids: readonly string[];
	/** Put the row at `toIndex`, its position in the list after the move. */
	onMove: (id: string, toIndex: number) => void;
	/** Copy the row into the gap before `gapIndex`: a drag with Ctrl or Cmd held. Without it a drag always moves. */
	onCopy?: (id: string, gapIndex: number) => void;
}

/**
 * Reordering a short list by dragging its rows (HTML5 drag). `dropTargetIndex` is the
 * gap the row would land in, for `<DropIndicator>`; null while that changes nothing.
 * Put `draggable` on the row or its grip, never on a form control: a control under the
 * cursor swallows the drag.
 */
export function useDragReorder({ ids, onMove, onCopy }: UseDragReorderArgs) {
	const [draggedId, setDraggedId] = useState<string | null>(null);
	const [dropTargetIndex, setDropTargetIndex] = useState<number | null>(null);
	const [isCopyDrag, setIsCopyDrag] = useState(false);
	const [cursorPosition, setCursorPosition] = useState<{ x: number; y: number } | null>(null);

	const draggedIdRef = useRef(draggedId);
	const dropTargetIndexRef = useRef(dropTargetIndex);
	const isCopyDragRef = useRef(isCopyDrag);
	const dropPerformedRef = useRef(false);
	const isOverDropTargetRef = useRef(false);
	draggedIdRef.current = draggedId;
	dropTargetIndexRef.current = dropTargetIndex;
	isCopyDragRef.current = isCopyDrag;

	const canCopy = !!onCopy;

	const handleDragStart = useCallback(
		(e: React.DragEvent, id: string) => {
			dropPerformedRef.current = false;
			const isCopy = canCopy && (e.ctrlKey || e.metaKey);
			setDraggedId(id);
			setIsCopyDrag(isCopy);
			e.dataTransfer.effectAllowed = isCopy ? 'copy' : 'move';
			setCursorPosition({ x: e.clientX, y: e.clientY });
		},
		[canCopy]
	);

	const handleDrag = useCallback(
		(e: React.DragEvent) => {
			if (e.clientX !== 0 || e.clientY !== 0) {
				setCursorPosition({ x: e.clientX, y: e.clientY });
			}
			setIsCopyDrag(canCopy && (e.ctrlKey || e.metaKey));
		},
		[canCopy]
	);

	const handleDragOver = useCallback(
		(e: React.DragEvent, _id: string, index: number) => {
			e.preventDefault();
			isOverDropTargetRef.current = true;
			const isCopy = canCopy && (e.ctrlKey || e.metaKey);
			setIsCopyDrag(isCopy);
			e.dataTransfer.dropEffect = isCopy ? 'copy' : 'move';

			const currentDraggedId = draggedIdRef.current;
			if (!currentDraggedId) return;

			const rect = e.currentTarget.getBoundingClientRect();
			const dropIndex = e.clientY < rect.top + rect.height / 2 ? index : index + 1;

			if (isCopy) {
				setDropTargetIndex(dropIndex);
			} else {
				const draggedIndex = ids.indexOf(currentDraggedId);
				const isNewPosition = dropIndex !== draggedIndex && dropIndex !== draggedIndex + 1;
				setDropTargetIndex(isNewPosition ? dropIndex : null);
			}
		},
		[canCopy, ids]
	);

	const handleDragLeave = useCallback((e: React.DragEvent) => {
		const nextTarget = e.relatedTarget;
		if (nextTarget instanceof Node && e.currentTarget.contains(nextTarget)) return;

		isOverDropTargetRef.current = false;
		setDropTargetIndex(null);
	}, []);

	const performDropOperation = useCallback(
		(force = false) => {
			const currentDraggedId = draggedIdRef.current;
			const currentDropTargetIndex = dropTargetIndexRef.current;
			const currentIsCopyDrag = isCopyDragRef.current;

			if (
				currentDraggedId &&
				currentDropTargetIndex !== null &&
				!dropPerformedRef.current &&
				(force || isOverDropTargetRef.current)
			) {
				dropPerformedRef.current = true;
				if (currentIsCopyDrag) {
					onCopy?.(currentDraggedId, currentDropTargetIndex);
					return;
				}
				const from = ids.indexOf(currentDraggedId);
				if (from === -1) return;
				// The gap is counted with the dragged row still in the list.
				const gap = currentDropTargetIndex;
				onMove(currentDraggedId, from < gap ? gap - 1 : gap);
			}
		},
		[ids, onMove, onCopy]
	);

	const resetDragState = useCallback(() => {
		setDraggedId(null);
		setDropTargetIndex(null);
		setIsCopyDrag(false);
		setCursorPosition(null);
		isOverDropTargetRef.current = false;
	}, []);

	const handleDrop = useCallback(
		(e: React.DragEvent) => {
			e.preventDefault();
			e.stopPropagation();
			performDropOperation(true);
			resetDragState();
		},
		[performDropOperation, resetDragState]
	);

	const handleDragEnd = useCallback(() => {
		performDropOperation();
		resetDragState();
	}, [performDropOperation, resetDragState]);

	return {
		draggedId,
		dropTargetIndex,
		isCopyDrag,
		cursorPosition,
		handleDragStart,
		handleDrag,
		handleDragOver,
		handleDragLeave,
		handleDrop,
		handleDragEnd,
	};
}
