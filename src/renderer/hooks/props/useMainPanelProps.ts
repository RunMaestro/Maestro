/**
 * useMainPanelProps Hook
 *
 * Assembles and shallow-memoizes all props for MainPanel so MaestroConsoleInner
 * only passes a new props object when an actual dependency changes.
 */

import { useShallowObjectMemo } from './useShallowObjectMemo';
import { useTabStore } from '../../stores/tabStore';
import { selectActiveSession, useSessionStore } from '../../stores/sessionStore';
import { useFileExplorerStore } from '../../stores/fileExplorerStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { openFileInMaestroBrowser } from '../../services/fileActions';
import { getSessionSshRemoteId } from '../../utils/sessionHelpers';
import type { MainPanelProps } from '../../components/MainPanel/types';
import type { MergeResult } from '../../types/contextMerge';

type DerivedMainPanelKeys =
	| 'onCancelSummarize'
	| 'onCancelMerge'
	| 'mergeResult'
	| 'onShortcutUsed'
	| 'onPublishGist'
	| 'onPublishMessageGist'
	| 'onOpenInGraph'
	| 'onOpenInBrowser'
	| 'onExitWizard'
	| 'onStopWizardTurn'
	| 'onWizardCancelGeneration';

export type UseMainPanelPropsDeps = Omit<MainPanelProps, DerivedMainPanelKeys> & {
	activeTabId: string | undefined;
	cancelTab: (tabId: string) => void;
	cancelMergeTab: (tabId: string) => void;
	setGistPublishModalOpen: (open: boolean) => void;
	handleOpenBrowserTabAt: (url: string, options?: { title?: string }) => void;
	handleExitWizard: (tabId?: string) => void;
	cancelInlineWizardTurn: (tabId?: string) => void;
};

export function useMainPanelProps(deps: UseMainPanelPropsDeps): MainPanelProps {
	return useShallowObjectMemo(deps, (d): MainPanelProps => {
		const {
			activeTabId,
			cancelTab,
			cancelMergeTab,
			setGistPublishModalOpen,
			handleOpenBrowserTabAt,
			handleExitWizard,
			cancelInlineWizardTurn,
			...passThrough
		} = d;

		return {
			...passThrough,
			onCancelSummarize: activeTabId ? () => cancelTab(activeTabId) : undefined,
			mergeResult: null as MergeResult | null,
			onCancelMerge: activeTabId ? () => cancelMergeTab(activeTabId) : undefined,
			onShortcutUsed: (shortcutId: string) => {
				const result = useSettingsStore.getState().recordShortcutUsage(shortcutId);
				if (result.newLevel !== null) {
					useModalStore.getState().openModal('keyboardMastery', { level: result.newLevel });
				}
				void window.maestro?.stats?.recordShortcutUsage?.(Date.now(), shortcutId);
			},
			onPublishGist: () => setGistPublishModalOpen(true),
			onPublishMessageGist: (text: string, messageId?: string) => {
				if (!text.trim()) return;
				const filename = `ai_response_${Date.now()}.md`;
				useTabStore.getState().setTabGistContent({ filename, content: text, messageId });
				setGistPublishModalOpen(true);
			},
			onOpenInGraph: () => {
				const session = selectActiveSession(useSessionStore.getState());
				if (!session?.activeFileTabId) return;
				const activeFileTab = session.filePreviewTabs.find((t) => t.id === session.activeFileTabId);
				if (!activeFileTab) return;
				const graphRootPath = session.projectRoot || session.cwd || '';
				const relativePath = activeFileTab.path.startsWith(graphRootPath + '/')
					? activeFileTab.path.slice(graphRootPath.length + 1)
					: activeFileTab.path.startsWith(graphRootPath)
						? activeFileTab.path.slice(graphRootPath.length + 1)
						: activeFileTab.name;
				const explorer = useFileExplorerStore.getState();
				explorer.focusFileInGraph(relativePath);
				explorer.setIsGraphViewOpen(true);
			},
			onOpenInBrowser: () => {
				const session = selectActiveSession(useSessionStore.getState());
				if (!session?.activeFileTabId) return;
				const activeFileTab = session.filePreviewTabs.find((t) => t.id === session.activeFileTabId);
				if (!activeFileTab) return;
				void openFileInMaestroBrowser(
					{
						path: activeFileTab.path,
						sshRemoteId: activeFileTab.sshRemoteId ?? getSessionSshRemoteId(session),
					},
					handleOpenBrowserTabAt,
					activeFileTab.name
				);
			},
			// Both wizard callbacks name the tab explicitly: the hook's fallback is the
			// last-touched wizard, which would target the wrong tab if another opened since.
			onExitWizard: () => handleExitWizard(activeTabId),
			onStopWizardTurn: (tabId?: string) => cancelInlineWizardTurn(tabId ?? activeTabId),
			onWizardCancelGeneration: () => handleExitWizard(activeTabId),
		};
	});
}
