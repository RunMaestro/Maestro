import type { RefObject } from 'react';
import type { RegisteredRepository } from '../../../../shared/symphony-types';
import type { ModalTab } from '../types';
import { useGridKeyboardNav } from '../../../hooks/keyboard/useGridKeyboardNav';

export interface UseProjectsKeyboardNavParams {
	isOpen: boolean;
	activeTab: ModalTab;
	showDetailView: boolean;
	filteredRepositories: RegisteredRepository[];
	selectedTileIndex: number;
	setSelectedTileIndex: (updater: (i: number) => number) => void;
	onSelectRepo: (repo: RegisteredRepository) => void;
	searchInputRef: RefObject<HTMLInputElement>;
	tileGridRef: RefObject<HTMLDivElement>;
	gridColumns?: number;
}

/**
 * Keyboard navigation for the Projects tab repository grid:
 *  - "/" focuses the search input
 *  - Escape inside the search input blurs + returns focus to the grid
 *  - Arrow keys move the selected tile (clamped at edges, no wrap)
 *  - Enter activates the highlighted tile
 */
export function useProjectsKeyboardNav({
	isOpen,
	activeTab,
	showDetailView,
	filteredRepositories,
	selectedTileIndex,
	setSelectedTileIndex,
	onSelectRepo,
	searchInputRef,
	tileGridRef,
	gridColumns = 3,
}: UseProjectsKeyboardNavParams): void {
	useGridKeyboardNav({
		enabled: isOpen && activeTab === 'projects' && !showDetailView,
		items: filteredRepositories,
		selectedIndex: selectedTileIndex,
		setSelectedIndex: setSelectedTileIndex,
		onSelectItem: onSelectRepo,
		searchInputRef,
		gridRef: tileGridRef,
		gridColumns,
		searchShortcut: 'slash',
		blurSearchOnEscape: true,
		inputEscapeMode: 'vertical-only',
	});
}
