import type { RefObject } from 'react';
import type { MarketplacePlaybook } from '../../../../shared/marketplace-types';
import { useGridKeyboardNav } from '../../../hooks/keyboard/useGridKeyboardNav';

export interface UseMarketplaceListKeyboardNavParams {
	isOpen: boolean;
	showDetailView: boolean;
	orderedPlaybooks: MarketplacePlaybook[];
	selectedTileIndex: number;
	setSelectedTileIndex: (updater: (index: number) => number) => void;
	onSelectPlaybook: (playbook: MarketplacePlaybook) => void;
	searchInputRef: RefObject<HTMLInputElement>;
	gridColumns?: number;
}

export function useMarketplaceListKeyboardNav({
	isOpen,
	showDetailView,
	orderedPlaybooks,
	selectedTileIndex,
	setSelectedTileIndex,
	onSelectPlaybook,
	searchInputRef,
	gridColumns = 3,
}: UseMarketplaceListKeyboardNavParams): void {
	useGridKeyboardNav({
		enabled: isOpen && !showDetailView,
		items: orderedPlaybooks,
		selectedIndex: selectedTileIndex,
		setSelectedIndex: setSelectedTileIndex,
		onSelectItem: onSelectPlaybook,
		searchInputRef,
		gridColumns,
		searchShortcut: 'cmd-f',
		inputEscapeMode: 'vertical-and-empty-horizontal',
	});
}
