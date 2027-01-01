import type React from 'react';
import { buildSessionDeepLink } from '../../../../shared/deep-link-urls';
import {
	markTabUnreadThroughDesktop,
	starTabThroughDesktop,
} from '../../../services/desktopTabEdit';
import { requestFileDeletion } from '../../../services/fileDeletion';
import { talkWithDocument } from '../../../services/documentVoice';
import { requestDocumentChatPanel } from '../../../services/documentChatPanel';
import { isTalkableDocumentPath } from '../../../../shared/fileKinds';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { getClientBrowserViewport } from '../../../utils/clientBrowserViewport';
import {
	BROWSER_VIEWPORT_PRESETS,
	DEFAULT_BROWSER_VIEWPORT_PRESET,
	browserViewportLabel,
	browserViewportWidth,
	describeBrowserViewport,
} from '../../../../shared/browserViewport';
import type { Session } from '../../../types';
import type { MainPanelHandle } from '../../MainPanel/types';
import type { ActiveTabInfo, QuickAction } from '../types';

interface BuildActiveTabContextCommandsArgs {
	activeSession: Session | undefined;
	activeSessionId: string;
	activeGroupChatId?: string | null;
	/**
	 * Resolved type of the active tab. Selects the action noun and command set:
	 * Context (ai) / Buffer (terminal) / Content (browser) / none (file).
	 */
	activeTabType?: ActiveTabInfo['activeTabType'];
	/** The A Cappella Encore flag. False drops the voice entry entirely. */
	voiceEnabled?: boolean;
	ghCliAvailable?: boolean;
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	setQuickActionOpen: (open: boolean) => void;
	safeClipboardWrite: (text: string) => Promise<boolean>;
	flashCopiedToClipboard: (value: string, message?: string) => void;
	onCopyTabContext?: (tabId: string) => void;
	onExportTabHtml?: (tabId: string) => void;
	onPublishTabGist?: (tabId: string) => void;
	/** Imperative handle used to run terminal Buffer / browser Content actions. */
	mainPanelRef?: React.RefObject<MainPanelHandle | null>;
	toggleTabStarShortcut?: QuickAction['shortcut'];
	toggleTabUnreadShortcut?: QuickAction['shortcut'];
	/** Chord that toggles the preview's chat bubble, shown on the palette row. */
	documentChatShortcut?: QuickAction['shortcut'];
	/** Chord shown on the browser tab's Design Mode entry. */
	toggleDesignModeShortcut?: QuickAction['shortcut'];
}

/**
 * "Browser: Viewport ..." entries: show the active browser tab's page at a
 * preset width. The tab's current preset says so in its subtext, and every
 * entry closes the palette and runs through the MainPanel handle, which is
 * what the toolbar control writes through too.
 */
function buildBrowserViewportCommands(
	activeSession: Session,
	mainPanelRef: React.RefObject<MainPanelHandle | null>,
	setQuickActionOpen: (open: boolean) => void
): QuickAction[] {
	const activeTab = activeSession.browserTabs?.find(
		(tab) => tab.id === activeSession.activeBrowserTabId
	);
	const current = activeTab ? getClientBrowserViewport(activeTab) : DEFAULT_BROWSER_VIEWPORT_PRESET;
	return BROWSER_VIEWPORT_PRESETS.map((preset) => {
		const width = browserViewportWidth(preset);
		const doing =
			width === null
				? "Show the page at the tab's own width"
				: `Show the page ${width} px wide, scaled to fit the tab`;
		return {
			id: `browserViewport-${preset}`,
			label: `Browser: Viewport ${browserViewportLabel(preset)}${width === null ? '' : ` (${width})`}`,
			subtext: preset === current ? `Current: ${describeBrowserViewport(preset)}` : doing,
			action: () => {
				setQuickActionOpen(false);
				mainPanelRef.current?.setBrowserViewportPreset(preset);
			},
		};
	});
}

export function buildActiveTabContextCommands({
	activeSession,
	activeSessionId,
	activeGroupChatId,
	activeTabType,
	voiceEnabled = false,
	ghCliAvailable,
	setSessions,
	setQuickActionOpen,
	safeClipboardWrite,
	flashCopiedToClipboard,
	onCopyTabContext,
	onExportTabHtml,
	onPublishTabGist,
	mainPanelRef,
	toggleTabStarShortcut,
	toggleTabUnreadShortcut,
	documentChatShortcut,
	toggleDesignModeShortcut,
}: BuildActiveTabContextCommandsArgs): QuickAction[] {
	if (!activeSession) return [];
	const commands: QuickAction[] = [];

	// Terminal tab -> "Buffer" actions on the live scrollback (via MainPanel).
	if (activeTabType === 'terminal') {
		if (!mainPanelRef) return commands;
		commands.push({
			id: 'copyTerminalBuffer',
			label: 'Buffer: Copy to Clipboard',
			action: () => {
				mainPanelRef.current?.copyActiveTerminalBuffer();
				setQuickActionOpen(false);
			},
		});
		commands.push({
			id: 'sendTerminalBufferToAgent',
			label: 'Buffer: Send to Agent',
			action: () => {
				mainPanelRef.current?.sendActiveTerminalBufferToAgent();
				setQuickActionOpen(false);
			},
		});
		if (ghCliAvailable) {
			commands.push({
				id: 'publishTerminalBufferGist',
				label: 'Buffer: Publish as GitHub Gist',
				action: () => {
					mainPanelRef.current?.publishActiveTerminalBufferGist();
					setQuickActionOpen(false);
				},
			});
		}
		return commands;
	}

	// Browser tab -> "Content" actions on the rendered page text (via MainPanel).
	if (activeTabType === 'browser') {
		if (!mainPanelRef) return commands;
		commands.push({
			id: 'copyBrowserContent',
			label: 'Content: Copy to Clipboard',
			action: () => {
				mainPanelRef.current?.copyActiveBrowserContent();
				setQuickActionOpen(false);
			},
		});
		commands.push({
			id: 'sendBrowserContentToAgent',
			label: 'Content: Send to Agent',
			action: () => {
				mainPanelRef.current?.sendActiveBrowserContentToAgent();
				setQuickActionOpen(false);
			},
		});
		commands.push({
			id: 'toggleBrowserDesignMode',
			label: 'Design Mode: Pick an Element',
			subtext: 'Click an element in the page to send it to the agent',
			shortcut: toggleDesignModeShortcut,
			action: () => {
				setQuickActionOpen(false);
				mainPanelRef.current?.toggleBrowserDesignMode();
			},
		});
		commands.push(...buildBrowserViewportCommands(activeSession, mainPanelRef, setQuickActionOpen));
		return commands;
	}

	// File preview tab -> destructive file action. Only offered while a preview
	// is actually open, and it routes through the same confirmation the
	// toolbar's trash button raises.
	if (activeTabType === 'file') {
		// inputMode gates the render too: a file tab can be selected while the
		// main panel is showing a terminal, and there is no preview to act on then.
		const fileTab =
			activeSession.inputMode === 'ai'
				? activeSession.filePreviewTabs.find((tab) => tab.id === activeSession.activeFileTabId)
				: undefined;
		if (fileTab) {
			// Chat with Document is the palette's way to the preview's chat bubble.
			// It opens the panel rather than the conversation's tab, because the
			// bubble IS the surface - popping out is a button inside it. Ungated by
			// A Cappella: typing needs no voice stack, so hiding this behind the
			// Encore Feature would take text chat away from every default install.
			if (isTalkableDocumentPath(fileTab.path)) {
				commands.push({
					id: 'chatWithPreviewedDocument',
					keywords: ['chat', 'ask', 'message', 'document', 'conversation'],
					label: 'File: Chat with Document',
					subtext: `${fileTab.name}${fileTab.extension}`,
					shortcut: documentChatShortcut,
					action: () => {
						setQuickActionOpen(false);
						requestDocumentChatPanel();
					},
				});
			}
			// Talk with Document is the palette's copy of the toolbar microphone and
			// the Files panel menu entry, and the only one of the three that works
			// when the toolbar button has been hidden in Settings. Same text-only
			// gate as the other two: an image or a binary has nothing to talk about.
			if (voiceEnabled && isTalkableDocumentPath(fileTab.path)) {
				commands.push({
					id: 'talkWithPreviewedDocument',
					keywords: ['voice', 'acappella', 'a cappella', 'talk', 'speak', 'mic'],
					label: 'File: Talk with Document',
					subtext: `${fileTab.name}${fileTab.extension}`,
					action: () => {
						setQuickActionOpen(false);
						void talkWithDocument({ path: fileTab.path, sessionId: activeSession.id });
					},
				});
			}
			commands.push({
				id: 'deletePreviewedFile',
				label: 'File: Delete',
				subtext: `${fileTab.name}${fileTab.extension}`,
				action: () => {
					setQuickActionOpen(false);
					requestFileDeletion({
						path: fileTab.path,
						sshRemoteId: fileTab.sshRemoteId,
						sessionId: activeSession.id,
					});
				},
			});
		}
		return commands;
	}

	// Only AI tabs get Context actions.
	if (activeTabType !== 'ai') return commands;

	const activeTab = activeSession.aiTabs.find((tab) => tab.id === activeSession.activeTabId);

	if (activeTab?.agentSessionId) {
		commands.push({
			id: 'copySessionId',
			label: 'Copy Session ID',
			subtext: activeTab.agentSessionId,
			action: async () => {
				if (await safeClipboardWrite(activeTab.agentSessionId!)) {
					flashCopiedToClipboard(activeTab.agentSessionId!, 'Session ID Copied');
				}
				setQuickActionOpen(false);
			},
		});

		commands.push({
			id: 'copyDeepLink',
			label: 'Copy Deep Link',
			action: async () => {
				const deepLink = buildSessionDeepLink(activeSession.id, activeTab.id);
				if (await safeClipboardWrite(deepLink)) {
					flashCopiedToClipboard(deepLink, 'Deep Link Copied');
				}
				setQuickActionOpen(false);
			},
		});

		if (!activeGroupChatId) {
			commands.push({
				id: 'toggleStarTab',
				label: activeTab.starred ? 'Unstar Session' : 'Star Session',
				shortcut: toggleTabStarShortcut,
				action: () => {
					if (isWebDesktop()) {
						void starTabThroughDesktop(activeSessionId, activeTab.id, !activeTab.starred);
						setQuickActionOpen(false);
						return;
					}
					setSessions((prev) =>
						prev.map((session) => {
							if (session.id !== activeSessionId) return session;
							return {
								...session,
								aiTabs: session.aiTabs.map((tab) =>
									tab.id === activeTab.id ? { ...tab, starred: !tab.starred } : tab
								),
							};
						})
					);
					setQuickActionOpen(false);
				},
			});
		}

		commands.push({
			id: 'markTabUnread',
			label: 'Mark as Unread',
			shortcut: toggleTabUnreadShortcut,
			action: () => {
				if (isWebDesktop()) {
					void markTabUnreadThroughDesktop(activeSessionId, activeTab.id, true);
					setQuickActionOpen(false);
					return;
				}
				setSessions((prev) =>
					prev.map((session) => {
						if (session.id !== activeSessionId) return session;
						return {
							...session,
							aiTabs: session.aiTabs.map((tab) =>
								tab.id === activeTab.id ? { ...tab, hasUnread: true } : tab
							),
						};
					})
				);
				setQuickActionOpen(false);
			},
		});
	}

	if (activeTab && (activeTab.logs?.length ?? 0) >= 1) {
		if (onExportTabHtml) {
			commands.push({
				id: 'exportTabHtml',
				label: 'Export as HTML',
				action: () => {
					onExportTabHtml(activeTab.id);
					setQuickActionOpen(false);
				},
			});
		}

		if (onCopyTabContext) {
			commands.push({
				id: 'copyTabContext',
				label: 'Context: Copy to Clipboard',
				action: () => {
					onCopyTabContext(activeTab.id);
					setQuickActionOpen(false);
				},
			});
		}

		if (ghCliAvailable && onPublishTabGist) {
			commands.push({
				id: 'publishTabGist',
				label: 'Context: Publish as GitHub Gist',
				action: () => {
					onPublishTabGist(activeTab.id);
					setQuickActionOpen(false);
				},
			});
		}
	}

	return commands;
}
