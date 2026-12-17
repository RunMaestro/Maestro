import type { MarketplacePlaybook } from '../../../../shared/marketplace-types';
import { useBracketCycle } from '../../../hooks/utils/useBracketTabCycle';
import { getCycledDocumentFilename } from '../helpers';

export interface UseMarketplaceCategoryDocumentCycleParams {
	isOpen: boolean;
	categories: string[];
	selectedCategory: string;
	showDetailView: boolean;
	selectedPlaybook: MarketplacePlaybook | null;
	selectedDocFilename: string | null;
	onCategoryChange: (category: string) => void;
	onSelectDocument: (filename: string) => void;
}

export function useMarketplaceCategoryDocumentCycle({
	isOpen,
	categories,
	selectedCategory,
	showDetailView,
	selectedPlaybook,
	selectedDocFilename,
	onCategoryChange,
	onSelectDocument,
}: UseMarketplaceCategoryDocumentCycleParams): void {
	useBracketCycle((step) => {
		if (showDetailView && selectedPlaybook) {
			const newDoc = getCycledDocumentFilename(
				selectedPlaybook,
				selectedDocFilename,
				step === -1 ? 'previous' : 'next'
			);
			onSelectDocument(newDoc);
			return;
		}

		// Categories stop at the ends rather than wrapping.
		const currentIndex = categories.indexOf(selectedCategory);
		const newIndex = Math.max(0, Math.min(categories.length - 1, currentIndex + step));
		onCategoryChange(categories[newIndex]);
	}, isOpen);
}
