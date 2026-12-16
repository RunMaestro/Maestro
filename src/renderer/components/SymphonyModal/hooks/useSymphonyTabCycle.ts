import type { ModalTab } from '../types';
import { SYMPHONY_TABS } from '../types';
import { useBracketTabCycle } from '../../../hooks/utils/useBracketTabCycle';

export interface UseSymphonyTabCycleParams {
	isOpen: boolean;
	activeTab: ModalTab;
	onTabChange: (tab: ModalTab) => void;
}

/**
 * Cmd/Ctrl+Shift+[ and ] cycle through the four SymphonyModal tabs, wrapping
 * at both ends. No-op when the modal is closed. A repository's document list
 * (`useDocumentCycle`) claims the same chord while it is open and wins, since
 * it is the surface on top.
 */
export function useSymphonyTabCycle({
	isOpen,
	activeTab,
	onTabChange,
}: UseSymphonyTabCycleParams): void {
	useBracketTabCycle({
		enabled: isOpen,
		values: SYMPHONY_TABS,
		active: activeTab,
		onChange: onTabChange,
	});
}
