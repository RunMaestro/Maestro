import type { SymphonyIssue } from '../../../../shared/symphony-types';
import { useBracketCycle } from '../../../hooks/utils/useBracketTabCycle';

export interface UseDocumentCycleParams {
	selectedIssue: SymphonyIssue | null;
	selectedDocIndex: number;
	onPreviewDocument: (path: string, isExternal: boolean) => void;
	onIndexChange: (index: number) => void;
}

/**
 * Cmd/Ctrl+Shift+[ and ] cycle through `selectedIssue.documentPaths`, wrapping
 * at both ends. Claims the chord only while there are documents to page, and
 * while it does it wins over the modal's own tab cycling (it is the surface on
 * top, see `useBracketCycle`).
 */
export function useDocumentCycle({
	selectedIssue,
	selectedDocIndex,
	onPreviewDocument,
	onIndexChange,
}: UseDocumentCycleParams): void {
	const docCount = selectedIssue?.documentPaths.length ?? 0;
	useBracketCycle((step) => {
		if (!selectedIssue || docCount === 0) return;
		const currentIndex = Math.max(0, Math.min(docCount - 1, selectedDocIndex));
		const newIndex = (currentIndex + step + docCount) % docCount;
		const doc = selectedIssue.documentPaths[newIndex];
		if (!doc) return;
		onIndexChange(newIndex);
		onPreviewDocument(doc.path, doc.isExternal);
	}, docCount > 0);
}
