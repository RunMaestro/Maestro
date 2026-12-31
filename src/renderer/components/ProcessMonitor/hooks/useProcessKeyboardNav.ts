import type React from 'react';
import { useCallback } from 'react';
import { isTextInputTarget } from '../../../utils/messageScrollNavigation';
import type { ProcessRow, ProcessTableEntry } from '../types';

export interface UseProcessKeyboardNavInput {
	entries: ProcessTableEntry[];
	selectedId: string | null;
	setSelectedId: (id: string | null) => void;
	openDetail: (row: ProcessRow) => void;
	toggleBand: (bandId: string) => void;
	togglePaused: () => void;
}

export interface UseProcessKeyboardNavResult {
	onKeyDown: (e: React.KeyboardEvent) => void;
}

// Translates keyboard events into selection / folding / detail / pause actions.
// Stateless - all state and mutators are passed in.
export function useProcessKeyboardNav(
	input: UseProcessKeyboardNavInput
): UseProcessKeyboardNavResult {
	const { entries, selectedId, setSelectedId, openDetail, toggleBand, togglePaused } = input;

	const onKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			// The filter box and the "Group by" bar sit inside this handler's container
			// and own the keys they use.
			if (e.defaultPrevented || isTextInputTarget(e.target)) return;
			if (e.metaKey || e.ctrlKey || e.altKey) return;

			const index = entries.findIndex((entry) => entry.id === selectedId);
			const selected = entries[index];

			switch (e.key) {
				case 'ArrowDown':
				case 'ArrowUp': {
					e.preventDefault();
					if (entries.length === 0) return;
					const isDown = e.key === 'ArrowDown';
					const next = selected ? index + (isDown ? 1 : -1) : isDown ? 0 : entries.length - 1;
					if (entries[next]) setSelectedId(entries[next].id);
					break;
				}

				case 'ArrowRight':
					e.preventDefault();
					if (selected?.kind !== 'band') return;
					if (selected.isCollapsed) toggleBand(selected.id);
					else if (entries[index + 1]) setSelectedId(entries[index + 1].id);
					break;

				case 'ArrowLeft':
					e.preventDefault();
					if (selected?.kind === 'band' && !selected.isCollapsed) toggleBand(selected.id);
					else if (selected?.kind === 'row' && selected.bandId) setSelectedId(selected.bandId);
					break;

				case 'Enter':
				case ' ':
					// A focused button (a sort header, a row action) handles its own press.
					if (e.target instanceof Element && e.target.closest('button')) return;
					e.preventDefault();
					if (selected?.kind === 'row') openDetail(selected.row);
					else if (selected) toggleBand(selected.id);
					break;

				case 'p':
				case 'P':
					e.preventDefault();
					// Holding the key down must not flicker between the two states.
					if (!e.repeat) togglePaused();
					break;
			}
		},
		[entries, selectedId, setSelectedId, openDetail, toggleBand, togglePaused]
	);

	return { onKeyDown };
}
