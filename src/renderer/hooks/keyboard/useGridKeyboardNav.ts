import type { RefObject } from 'react';
import { useEventListener } from '../utils/useEventListener';
import { isImeComposing } from '../../utils/ime';

export interface UseGridKeyboardNavParams<T> {
	enabled: boolean;
	items: T[];
	selectedIndex: number;
	setSelectedIndex: (updater: (index: number) => number) => void;
	onSelectItem: (item: T) => void;
	searchInputRef?: RefObject<HTMLInputElement>;
	gridRef?: RefObject<HTMLDivElement>;
	gridColumns?: number;
	/** Shortcut that focuses `searchInputRef` (`/` or Cmd/Ctrl+F). */
	searchShortcut?: 'slash' | 'cmd-f';
	/** When true, Escape inside an input blurs it and moves focus to `gridRef`. */
	blurSearchOnEscape?: boolean;
	/**
	 * How arrow keys behave while focus is inside an HTMLInputElement:
	 * - `'vertical-only'`: only ArrowUp/ArrowDown leave the input and focus `gridRef`
	 * - `'vertical-and-empty-horizontal'`: ArrowUp/ArrowDown blur; ArrowLeft/ArrowRight
	 *   also blur and navigate when the input is empty
	 */
	inputEscapeMode?: 'vertical-only' | 'vertical-and-empty-horizontal';
}

/**
 * Shared window-level keyboard navigation for catalog tile grids (Symphony
 * Projects tab, Playbook Exchange): search focus shortcut, clamped 2D arrow
 * navigation, and Enter activation (IME-guarded).
 */
export function useGridKeyboardNav<T>({
	enabled,
	items,
	selectedIndex,
	setSelectedIndex,
	onSelectItem,
	searchInputRef,
	gridRef,
	gridColumns = 3,
	searchShortcut,
	blurSearchOnEscape = false,
	inputEscapeMode = 'vertical-only',
}: UseGridKeyboardNavParams<T>): void {
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;

			if (searchShortcut === 'slash' && e.key === '/' && !(e.target instanceof HTMLInputElement)) {
				e.preventDefault();
				searchInputRef?.current?.focus();
				return;
			}

			if (searchShortcut === 'cmd-f' && (e.metaKey || e.ctrlKey) && e.key === 'f') {
				e.preventDefault();
				searchInputRef?.current?.focus();
				searchInputRef?.current?.select();
				return;
			}

			if (
				blurSearchOnEscape &&
				e.key === 'Escape' &&
				e.target instanceof HTMLInputElement &&
				!isImeComposing(e)
			) {
				e.preventDefault();
				e.stopPropagation();
				e.target.blur();
				gridRef?.current?.focus();
				return;
			}

			const total = items.length;
			if (total === 0) return;

			const targetIsInput = e.target instanceof HTMLInputElement;
			if (targetIsInput) {
				if (inputEscapeMode === 'vertical-only') {
					if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
				} else {
					if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
						if (e.target.value.length > 0) return;
						e.target.blur();
					}
					if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
						e.target.blur();
					}
				}
			}

			switch (e.key) {
				case 'ArrowRight':
					e.preventDefault();
					setSelectedIndex((i) => Math.min(total - 1, i + 1));
					break;
				case 'ArrowLeft':
					e.preventDefault();
					setSelectedIndex((i) => Math.max(0, i - 1));
					break;
				case 'ArrowDown':
					e.preventDefault();
					setSelectedIndex((i) => Math.min(total - 1, i + gridColumns));
					if (targetIsInput && inputEscapeMode === 'vertical-only') {
						gridRef?.current?.focus();
					}
					break;
				case 'ArrowUp':
					e.preventDefault();
					setSelectedIndex((i) => Math.max(0, i - gridColumns));
					if (targetIsInput && inputEscapeMode === 'vertical-only') {
						gridRef?.current?.focus();
					}
					break;
				case 'Enter': {
					if (isImeComposing(e)) return;
					e.preventDefault();
					const item = items[selectedIndex];
					if (item) onSelectItem(item);
					break;
				}
			}
		},
		{ enabled }
	);
}
