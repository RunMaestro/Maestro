import { useCallback, useEffect, useRef } from 'react';
import {
	mapSessionTab,
	selectActiveSession,
	updateFileTab,
	updateSessionWith,
	useSessionStore,
} from '../../../stores/sessionStore';
import type { FilePreviewTab, Session, TabGroup, UnifiedTabRef } from '../../../types';
import {
	closeFileTab as closeFileTabHelper,
	ensureInUnifiedTabOrder,
	findGroupPaneForTab,
} from '../../../utils/tabHelpers';
import { fileTabFocusFields } from '../../../utils/tabFocusFields';
import { generateId } from '../../../utils/ids';
import { insertAfterActiveInUnifiedTabOrder } from '../../../utils/unifiedTabOrderUtils';
import { logger } from '../../../utils/logger';
import { useModalStore } from '../../../stores/modalStore';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useMediaPlaybackStore } from '../../../stores/mediaPlaybackStore';
import { useUIStore } from '../../../stores/uiStore';
import { getOpenedMediaKind } from '../../../utils/mediaItems';
import { recordJourney } from '../../../services/userJourney';
import { getBasename } from '../../../../shared/formatters';
import { MEDIA_SCHEME } from '../../../../shared/mediaTypes';
import { isWebDesktop } from '../../../utils/runtimeContext';
import {
	buildReplacementNavigationHistory,
	createUntitledFileTab,
	getFileNameParts,
	nextEditContentPath,
	readFilePreviewContent,
} from './filePreviewTabHelpers';
import type { FilePreviewTabHandlersReturn, FileTabOpenParams, MediaOpenMode } from './types';

/**
 * Maximum number of inactive file preview tabs whose `content` stays resident
 * in V8 heap alongside the active tab. Older clean tabs are dehydrated and
 * transparently re-read from disk when re-selected.
 */
export const MAX_RESIDENT_INACTIVE_FILE_TABS = 6;

/**
 * Total UTF-16 byte budget (~16 MB) for resident file preview tab contents.
 * The active tab and any dirty or tiled-group tabs stay resident unconditionally;
 * clean inactive tabs exceeding this budget or the count cap are dehydrated LRU.
 */
export const MAX_RESIDENT_FILE_TAB_CONTENT_BYTES = 16 * 1024 * 1024;

// LRU order of viewed file tab IDs (oldest first, most recently viewed last).
const fileTabLruOrder = new Set<string>();

function touchFileTabLru(tabId: string | null | undefined): void {
	if (!tabId) return;
	fileTabLruOrder.delete(tabId);
	fileTabLruOrder.add(tabId);
}

function clearFileTabCacheTracking(tabId: string): void {
	fileTabLruOrder.delete(tabId);
}

function collectAllLiveFileTabIds(
	sessions: readonly Session[],
	extraTabs?: readonly FilePreviewTab[]
): Set<string> {
	const liveIds = new Set<string>();
	for (let i = 0; i < sessions.length; i++) {
		const tabs = sessions[i].filePreviewTabs;
		if (!tabs) continue;
		for (let j = 0; j < tabs.length; j++) {
			liveIds.add(tabs[j].id);
		}
	}
	if (extraTabs) {
		for (let i = 0; i < extraTabs.length; i++) {
			liveIds.add(extraTabs[i].id);
		}
	}
	return liveIds;
}

function pruneFileTabLruOrder(liveIds: ReadonlySet<string>): void {
	for (const id of fileTabLruOrder) {
		if (!liveIds.has(id)) {
			fileTabLruOrder.delete(id);
		}
	}
}

function isProtocolOrDataUrl(content: string): boolean {
	return (
		content.startsWith('maestro-file://') ||
		content.startsWith('maestro-media://') ||
		content.startsWith('file://') ||
		content.startsWith('data:') ||
		content.startsWith('blob:') ||
		content.startsWith('http://') ||
		content.startsWith('https://')
	);
}

function withoutProjectedContentHash<T extends FilePreviewTab>(tab: T): T {
	if (!Object.prototype.hasOwnProperty.call(tab, 'projectedContentHash')) return tab;
	const copy = { ...tab } as T & { projectedContentHash?: string };
	delete copy.projectedContentHash;
	return copy;
}

function collectFileTabIdsFromPane(node: TabGroup['layout'], out: Set<string>): void {
	if (node.kind === 'leaf') {
		if (node.tab.type === 'file') out.add(node.tab.id);
		return;
	}
	for (const child of node.children) {
		collectFileTabIdsFromPane(child, out);
	}
}

function collectTiledFileTabIds(tabGroups: TabGroup[] | undefined): Set<string> {
	const ids = new Set<string>();
	if (!tabGroups?.length) return ids;
	for (const group of tabGroups) {
		collectFileTabIdsFromPane(group.layout, ids);
	}
	return ids;
}

function collectVisibleFileTabIds(session: Session): Set<string> {
	const ids = new Set<string>();
	if (session.activeGroupId && session.tabGroups?.length) {
		const activeGroup = session.tabGroups.find((g) => g.id === session.activeGroupId);
		if (activeGroup) {
			collectFileTabIdsFromPane(activeGroup.layout, ids);
			return ids;
		}
	}
	if (session.activeFileTabId && session.inputMode === 'ai') {
		ids.add(session.activeFileTabId);
	}
	return ids;
}

/**
 * Compact primitive signature of visible evicted file tabs in the active session
 * that need automatic rehydration. Returns `''` in steady state so Zustand never
 * re-renders App during streaming updates or retains old Session snapshots.
 */
function selectVisibleEvictedFileTabsSignature(state: {
	sessions: Session[];
	activeSessionId: string;
}): string {
	const activeSession = state.sessions.find((s) => s.id === state.activeSessionId);
	if (!activeSession || !activeSession.filePreviewTabs?.length) return '';

	const visibleIds = collectVisibleFileTabIds(activeSession);
	if (visibleIds.size === 0) return '';

	let sig = '';
	for (let i = 0; i < activeSession.filePreviewTabs.length; i++) {
		const tab = activeSession.filePreviewTabs[i];
		if (!visibleIds.has(tab.id)) continue;
		if (
			tab.contentEvicted === true &&
			!tab.isLoading &&
			!tab.loadError &&
			tab.editContent === undefined &&
			Boolean(tab.path)
		) {
			if (sig) sig += '|';
			sig += `${activeSession.id}:${tab.id}:${tab.path}:${tab.sshRemoteId ?? ''}`;
		}
	}
	return sig;
}

/**
 * Dehydrate clean, non-protocol inactive file preview tabs beyond the top
 * `MAX_RESIDENT_INACTIVE_FILE_TABS` recently viewed tabs or the ~16 MB total
 * content budget. Returns the original array reference when nothing changes.
 */
function dehydrateInactiveFileTabs(
	tabs: FilePreviewTab[],
	activeFileTabId: string | null | undefined,
	tabGroups: TabGroup[] | undefined
): FilePreviewTab[] {
	if (tabs.length <= 1) return tabs;

	const protectedIds = collectTiledFileTabIds(tabGroups);
	if (activeFileTabId) protectedIds.add(activeFileTabId);

	// Count protected resident tabs' bytes toward the overall 16 MB budget, while
	// never dehydrating a protected tab itself.
	let residentBytes = 0;
	for (const tab of tabs) {
		if (protectedIds.has(tab.id) && tab.content && !isProtocolOrDataUrl(tab.content)) {
			residentBytes += tab.content.length * 2;
		}
	}

	// Prune dead tab IDs (e.g. from bulk close or agent removal) before building
	// LRU ranks so `fileTabLruOrder` stays strictly bounded to live file tabs.
	if (fileTabLruOrder.size > 0) {
		const liveIds = collectAllLiveFileTabIds(useSessionStore.getState().sessions, tabs);
		pruneFileTabLruOrder(liveIds);
	}

	// Build recency rank map from the LRU Set (higher rank = more recent).
	const lruRanks = new Map<string, number>();
	let rank = 1;
	for (const id of fileTabLruOrder) {
		lruRanks.set(id, rank++);
	}

	const eligibleInactive: Array<{ tab: FilePreviewTab; bytes: number; recency: number }> = [];
	for (let i = 0; i < tabs.length; i++) {
		const tab = tabs[i];
		if (protectedIds.has(tab.id)) continue;
		// Never dehydrate dirty tabs, untitled/unsaved tabs, loading tabs, empty
		// tabs, already-dehydrated tabs, or protocol/data URLs.
		if (
			tab.editContent !== undefined ||
			!tab.path ||
			tab.isLoading ||
			!tab.content ||
			tab.contentEvicted === true ||
			isProtocolOrDataUrl(tab.content)
		) {
			continue;
		}
		const recency = lruRanks.get(tab.id) ?? 0;
		eligibleInactive.push({ tab, bytes: tab.content.length * 2, recency });
	}

	if (eligibleInactive.length === 0) return tabs;

	// Sort most-recently-viewed first; tie-break by openedAt/createdAt descending.
	eligibleInactive.sort((a, b) => {
		if (b.recency !== a.recency) return b.recency - a.recency;
		const timeA = a.tab.openedAt ?? a.tab.createdAt ?? 0;
		const timeB = b.tab.openedAt ?? b.tab.createdAt ?? 0;
		return timeB - timeA;
	});

	let keptInactiveCount = 0;
	let toDehydrate: Set<string> | null = null;
	for (const entry of eligibleInactive) {
		if (
			keptInactiveCount < MAX_RESIDENT_INACTIVE_FILE_TABS &&
			residentBytes + entry.bytes <= MAX_RESIDENT_FILE_TAB_CONTENT_BYTES
		) {
			keptInactiveCount++;
			residentBytes += entry.bytes;
		} else {
			if (!toDehydrate) toDehydrate = new Set<string>();
			toDehydrate.add(entry.tab.id);
		}
	}

	if (!toDehydrate) return tabs;

	return tabs.map((tab) => {
		if (!toDehydrate.has(tab.id)) return tab;
		return { ...tab, content: '', contentEvicted: true, loadError: undefined };
	});
}

/** True when `tabId` has been dehydrated for `path` and will re-read on show. */
export function isFilePreviewTabDehydrated(tabId: string, path: string): boolean {
	if (!path) return false;
	const { sessions } = useSessionStore.getState();
	for (let i = 0; i < sessions.length; i++) {
		const tab = sessions[i].filePreviewTabs?.find((t) => t.id === tabId);
		if (tab) {
			return tab.path === path && tab.contentEvicted === true;
		}
	}
	return false;
}

/** Reset module-level LRU/dehydration state (for unit tests). */
export function resetFilePreviewTabCacheState(): void {
	fileTabLruOrder.clear();
}

/** Current size of the module-level LRU set (for unit tests). */
export function getFilePreviewTabLruSize(): number {
	return fileTabLruOrder.size;
}

/**
 * Ask before a file tab throws its unsaved edits away. Closing the tab and moving
 * it to another file both do, so both ask here, in the same words.
 */
function confirmDiscardEdits(
	tab: Pick<FilePreviewTab, 'name' | 'extension'>,
	question: string,
	onConfirm: () => void
): void {
	useModalStore.getState().openModal('confirm', {
		message: `"${tab.name}${tab.extension}" has unsaved changes. ${question}`,
		onConfirm,
	});
}

export function useFilePreviewTabHandlers(): FilePreviewTabHandlersReturn {
	// Monotonic global counters (not per-tab) paired with per-tab maps so
	// pruning a tab ID on snooze/close can never reuse an earlier request ID
	// when the same tab wakes or reopens while an older read is still in flight.
	const nextHistoryNavReqIdRef = useRef(0);
	const historyNavRequestRef = useRef<Map<string, number>>(new Map());
	const nextRehydrateReqIdRef = useRef(0);
	const rehydrateReqIdsRef = useRef<Map<string, number>>(new Map());

	// Keep module-level LRU tracking and per-tab request maps bounded to live
	// file tabs across all close paths (bulk close via `applyUnifiedTabClosures`,
	// agent deletion, single close, etc.).
	useEffect(() => {
		const countLiveFileTabs = (sessions: readonly Session[]): number => {
			let total = 0;
			for (let i = 0; i < sessions.length; i++) {
				total += sessions[i].filePreviewTabs?.length ?? 0;
			}
			return total;
		};
		let prevSessions = useSessionStore.getState().sessions;
		let prevCount = countLiveFileTabs(prevSessions);

		return useSessionStore.subscribe((state) => {
			if (state.sessions === prevSessions) return;
			const nextCount = countLiveFileTabs(state.sessions);
			const shrank = state.sessions.length < prevSessions.length || nextCount < prevCount;
			prevSessions = state.sessions;
			prevCount = nextCount;

			const hasTracking =
				fileTabLruOrder.size > 0 ||
				rehydrateReqIdsRef.current.size > 0 ||
				historyNavRequestRef.current.size > 0;
			if (!hasTracking) return;

			if (
				shrank ||
				fileTabLruOrder.size > nextCount ||
				rehydrateReqIdsRef.current.size > nextCount ||
				historyNavRequestRef.current.size > nextCount
			) {
				const liveIds = collectAllLiveFileTabIds(state.sessions);
				pruneFileTabLruOrder(liveIds);
				for (const id of rehydrateReqIdsRef.current.keys()) {
					if (!liveIds.has(id)) rehydrateReqIdsRef.current.delete(id);
				}
				for (const id of historyNavRequestRef.current.keys()) {
					if (!liveIds.has(id)) historyNavRequestRef.current.delete(id);
				}
			}
		});
	}, []);

	const bumpRehydrateRequestId = useCallback((tabId: string): number => {
		const next = ++nextRehydrateReqIdRef.current;
		rehydrateReqIdsRef.current.set(tabId, next);
		return next;
	}, []);

	const executeRehydrateRead = useCallback(
		async (
			sessionId: string,
			tabId: string,
			expectedPath: string,
			expectedSshRemoteId: string | undefined,
			reqId: number
		) => {
			try {
				let disk: Awaited<ReturnType<typeof readFilePreviewContent>> = null;
				let diskError: unknown = null;
				try {
					disk = await readFilePreviewContent(expectedPath, expectedSshRemoteId);
				} catch (error) {
					diskError = error;
				}
				if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return;

				if (!disk && typeof window.maestro?.sessions?.getFileTabContent === 'function') {
					try {
						const persisted = await window.maestro.sessions.getFileTabContent(sessionId, tabId);
						if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return;
						const persistedContent =
							persisted && typeof persisted.content === 'string' ? persisted.content : '';
						const isUnusableBrowserMediaUrl =
							isWebDesktop() &&
							persistedContent.trim().toLowerCase().startsWith(`${MEDIA_SCHEME}://`);
						if (
							persisted &&
							persistedContent.length > 0 &&
							!isUnusableBrowserMediaUrl &&
							(!persisted.path || persisted.path === expectedPath)
						) {
							disk = {
								content: persistedContent,
								lastModified: persisted.lastModified ?? Date.now(),
							};
						}
					} catch {
						// Preserve original disk error when fallback lookup fails.
					}
				}
				if (!disk && diskError) {
					throw diskError;
				}

				if (disk) {
					updateSessionWith(sessionId, (s) => {
						if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
						const current = s.filePreviewTabs.find((t) => t.id === tabId);
						if (
							!current ||
							current.path !== expectedPath ||
							current.sshRemoteId !== expectedSshRemoteId ||
							current.editContent !== undefined
						) {
							return s;
						}
						const hydratedTabs = mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
							...withoutProjectedContentHash(tab),
							content: disk.content,
							lastModified: disk.lastModified,
							isLoading: false,
							contentEvicted: false,
							loadError: undefined,
						}));
						// Reapply LRU byte budget in the same store commit using the
						// then-current active tab and tiled membership so rehydrating a
						// large file cannot leave resident bytes above the 16 MB cap.
						const budgetedTabs = dehydrateInactiveFileTabs(
							hydratedTabs,
							s.activeFileTabId,
							s.tabGroups
						);
						return { ...s, filePreviewTabs: budgetedTabs };
					});
					return;
				}

				const errorMessage = 'Failed to reload file content from disk.';
				updateSessionWith(sessionId, (s) => {
					if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
					const current = s.filePreviewTabs.find((t) => t.id === tabId);
					if (
						!current ||
						current.path !== expectedPath ||
						current.sshRemoteId !== expectedSshRemoteId
					) {
						return s;
					}
					const nextTabs = mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
						...tab,
						isLoading: false,
						contentEvicted: true,
						editMode: false,
						loadError: errorMessage,
					}));
					return { ...s, filePreviewTabs: nextTabs };
				});
			} catch (error) {
				logger.debug('[rehydrateFileTab] Rehydration failed:', undefined, error);
				if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return;
				const errorMessage =
					error instanceof Error && error.message
						? error.message
						: 'Failed to reload file content from disk.';
				updateSessionWith(sessionId, (s) => {
					if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
					const current = s.filePreviewTabs.find((t) => t.id === tabId);
					if (
						!current ||
						current.path !== expectedPath ||
						current.sshRemoteId !== expectedSshRemoteId
					) {
						return s;
					}
					const nextTabs = mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
						...tab,
						isLoading: false,
						contentEvicted: true,
						editMode: false,
						loadError: errorMessage,
					}));
					return { ...s, filePreviewTabs: nextTabs };
				});
			}
		},
		[]
	);

	const rehydrateFileTab = useCallback(
		async (sessionId: string, tabId: string) => {
			const state = useSessionStore.getState();
			const session = state.sessions.find((s) => s.id === sessionId);
			const fileTab = session?.filePreviewTabs.find((t) => t.id === tabId);
			if (
				!fileTab ||
				!fileTab.path ||
				fileTab.contentEvicted !== true ||
				fileTab.editContent !== undefined ||
				fileTab.isLoading ||
				fileTab.loadError
			) {
				return;
			}

			const expectedPath = fileTab.path;
			const expectedSshRemoteId = fileTab.sshRemoteId;
			const reqId = bumpRehydrateRequestId(tabId);
			touchFileTabLru(tabId);

			let started = false;
			updateSessionWith(sessionId, (s) => {
				if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
				const current = s.filePreviewTabs.find((t) => t.id === tabId);
				if (
					!current ||
					current.path !== expectedPath ||
					current.sshRemoteId !== expectedSshRemoteId ||
					current.contentEvicted !== true ||
					current.editContent !== undefined ||
					current.isLoading ||
					current.loadError
				) {
					return s;
				}
				started = true;
				const nextTabs = mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
					...tab,
					isLoading: true,
					loadError: undefined,
				}));
				return nextTabs === s.filePreviewTabs ? s : { ...s, filePreviewTabs: nextTabs };
			});

			if (!started) return;
			await executeRehydrateRead(sessionId, tabId, expectedPath, expectedSshRemoteId, reqId);
		},
		[bumpRehydrateRequestId, executeRehydrateRead]
	);

	// Automatically hydrate any active standalone or tiled visible FilePreviewTab
	// whose content was evicted, regardless of how it became visible (tab switch,
	// closing a neighbor tab, undo-close, or activating a tiled pane).
	const visibleEvictedFileTabsSignature = useSessionStore(selectVisibleEvictedFileTabsSignature);
	useEffect(() => {
		if (!visibleEvictedFileTabsSignature) return;
		const state = useSessionStore.getState();
		const activeSession = state.sessions.find((s) => s.id === state.activeSessionId);
		if (!activeSession || !activeSession.filePreviewTabs?.length) return;
		const visibleIds = collectVisibleFileTabIds(activeSession);
		for (const tab of activeSession.filePreviewTabs) {
			if (!visibleIds.has(tab.id)) continue;
			if (
				tab.contentEvicted === true &&
				!tab.isLoading &&
				!tab.loadError &&
				tab.editContent === undefined &&
				Boolean(tab.path)
			) {
				void rehydrateFileTab(activeSession.id, tab.id);
			}
		}
	}, [visibleEvictedFileTabsSignature, rehydrateFileTab]);

	const handleOpenFileTab = useCallback(
		(
			file: FileTabOpenParams,
			options?: {
				openInNewTab?: boolean;
				targetSessionId?: string;
				mediaMode?: MediaOpenMode;
				/**
				 * When false the tab is created but NOT shown: every active-* id and
				 * inputMode are left as they were. Background placement for remote
				 * (CLI / web) opens - see shared/focusPlacement.ts. Default true.
				 */
				activate?: boolean;
			}
		) => {
			const openInNewTab = options?.openInNewTab ?? true;
			const activate = options?.activate !== false;
			const activeSessionId =
				options?.targetSessionId || useSessionStore.getState().activeSessionId;

			// Narrow viewports: the Files panel is a drawer over the main panel, and
			// on a phone it covers the whole screen - so opening a file from it has
			// to dismiss it, or the file opens behind the tree and the tap reads as
			// having done nothing. Fired HERE rather than from an effect keyed on
			// the active tab, because two common opens move no id for such an effect
			// to see: re-previewing the file that is already the active tab, and any
			// media file, which never becomes a tab at all. A background open
			// (`activate: false`, the CLI / web `--background` path) changes nothing
			// on screen by definition, so it must not move the drawer either.
			if (activate) {
				useUIStore.getState().closeRightPanelForNavigation();
			}

			// Media never becomes a tab. Audio and video go straight to the floating
			// player, which is the only surface they ever appear on: no entry in the
			// tab bar, no main panel takeover, so a podcast does not cost the user
			// their workspace. This is the single choke point every open path funnels
			// through, which is why the diversion belongs here rather than in each
			// caller. Non-playable media (a remote file, which has no local stream)
			// falls through to the normal binary preview.
			const mediaKind = getOpenedMediaKind(file.name, file.content);
			if (mediaKind) {
				const session = useSessionStore
					.getState()
					.sessions.find((s: Session) => s.id === activeSessionId);
				if (session) {
					const request = {
						path: file.path,
						name: file.name,
						kind: mediaKind,
						sessionId: session.id,
						sessionName: session.name,
					};
					const store = useMediaPlaybackStore.getState();
					// Queue mode is how a multi-file open stays sane: the first file
					// plays and the rest line up behind it, instead of ten opens each
					// stealing the player from the one before.
					if (options?.mediaMode === 'queue') {
						store.enqueueMedia([request]);
					} else {
						store.openMedia(request);
					}
					return;
				}
			}

			// The tab that now shows `file.path`, when this open put it in front of
			// the user. Set inside the updater, recorded after it: re-opening the file
			// already on screen (a content refresh, the second half of a remote load)
			// is not a new open, and a background open is not the user's action.
			let openedTabId: string | null = null;
			updateSessionWith(activeSessionId, (s) => {
				const existingTab = s.filePreviewTabs.find((tab) => tab.path === file.path);
				if (existingTab) {
					if (activate && s.activeFileTabId !== existingTab.id) openedTabId = existingTab.id;
					bumpRehydrateRequestId(existingTab.id);
					if (activate) touchFileTabLru(existingTab.id);
					const updatedTabsRaw = mapSessionTab(s.filePreviewTabs, existingTab.id, (tab) => ({
						...withoutProjectedContentHash(tab),
						content: file.content,
						contentEvicted: false,
						loadError: undefined,
						lastModified: file.lastModified ?? tab.lastModified,
						isLoading: file.isLoading ?? false,
						loadRequestId: file.isLoading ? file.loadRequestId : undefined,
						pendingScrollToLine:
							file.pendingScrollToLine !== undefined
								? file.pendingScrollToLine
								: tab.pendingScrollToLine,
						pendingScrollToHeading: file.pendingScrollToHeading ?? tab.pendingScrollToHeading,
					}));
					const nextActiveFileTabId = activate ? existingTab.id : s.activeFileTabId;
					const updatedTabs = dehydrateInactiveFileTabs(
						updatedTabsRaw,
						nextActiveFileTabId,
						s.tabGroups
					);
					// The file may already be open but tiled INSIDE a group (it lives only as
					// a leaf in tabGroups[].layout, with no standalone chip). In that case,
					// re-opening it must activate its group and focus that pane - not clear
					// activeGroupId and set activeFileTabId, which would strand focus because
					// buildUnifiedTabs excludes group members from the standalone strip.
					// Mirrors the group branch in setActiveTab for AI tabs.
					const groupPane = findGroupPaneForTab(s, 'file', existingTab.id);
					if (groupPane) {
						return {
							...s,
							filePreviewTabs: updatedTabs,
							tabGroups: s.tabGroups.map((g) =>
								g.id === groupPane.groupId ? { ...g, focusedPaneId: groupPane.leafId } : g
							),
							activeGroupId: groupPane.groupId,
							activeFileTabId: existingTab.id,
							activeBrowserTabId: null,
							activeSketchTabId: null,
							activeTerminalTabId: null,
							inputMode: 'ai' as const,
							activeTabId: s.activeTabId,
						};
					}
					return {
						...s,
						filePreviewTabs: updatedTabs,
						// A background re-open refreshes the tab's content in place and
						// leaves the view alone; only an activating open brings it forward.
						...(activate ? fileTabFocusFields(existingTab.id) : {}),
						activeTabId: s.activeTabId,
						// Opening a standalone file takes over the panel, so leave any active
						// tiled group.
						activeGroupId: null,
						unifiedTabOrder: ensureInUnifiedTabOrder(s.unifiedTabOrder, 'file', existingTab.id),
					};
				}

				if (!openInNewTab && s.activeFileTabId) {
					const currentTabId = s.activeFileTabId;
					if (activate) openedTabId = currentTabId;
					const currentTab = s.filePreviewTabs.find((tab) => tab.id === currentTabId);
					const { extension, nameWithoutExtension } = getFileNameParts(file.name);

					// A replacement is the user's latest choice for this tab: a history read still
					// in flight must not land after it and put the older entry back. The marker
					// only ever counts up, so running this twice is harmless.
					historyNavRequestRef.current.set(
						currentTabId,
						(historyNavRequestRef.current.get(currentTabId) ?? 0) + 1
					);
					bumpRehydrateRequestId(currentTabId);
					if (activate) touchFileTabLru(currentTabId);

					const updatedTabsRaw = mapSessionTab(s.filePreviewTabs, currentTabId, (tab) => {
						const finalHistory = buildReplacementNavigationHistory(
							tab,
							currentTab,
							file,
							nameWithoutExtension
						);

						return {
							...withoutProjectedContentHash(tab),
							path: file.path,
							name: nameWithoutExtension,
							extension,
							content: file.content,
							contentEvicted: false,
							loadError: undefined,
							scrollTop: 0,
							searchQuery: '',
							editMode: false,
							editContent: undefined,
							openedAt: Date.now(),
							lastModified: file.lastModified ?? Date.now(),
							sshRemoteId: file.sshRemoteId,
							isLoading: file.isLoading ?? false,
							loadRequestId: file.isLoading ? file.loadRequestId : undefined,
							navigationHistory: finalHistory,
							navigationIndex: finalHistory.length - 1,
							pendingScrollToLine: file.pendingScrollToLine,
							pendingScrollToHeading: file.pendingScrollToHeading,
						};
					});
					const updatedTabs = dehydrateInactiveFileTabs(updatedTabsRaw, currentTabId, s.tabGroups);
					return {
						...s,
						filePreviewTabs: updatedTabs,
						// This branch rewrites the file tab that is ALREADY active, so
						// activation only has to clear the surfaces that outrank it.
						...(activate ? fileTabFocusFields(currentTabId) : {}),
					};
				}

				const newTabId = generateId();
				if (activate) openedTabId = newTabId;
				const { extension, nameWithoutExtension } = getFileNameParts(file.name);
				const now = Date.now();
				const newFileTab: FilePreviewTab = {
					id: newTabId,
					path: file.path,
					name: nameWithoutExtension,
					extension,
					content: file.content,
					scrollTop: 0,
					searchQuery: '',
					editMode: false,
					editContent: undefined,
					createdAt: now,
					openedAt: now,
					lastModified: file.lastModified ?? now,
					sshRemoteId: file.sshRemoteId,
					isLoading: file.isLoading ?? false,
					loadRequestId: file.isLoading ? file.loadRequestId : undefined,
					navigationHistory: [{ path: file.path, name: nameWithoutExtension, scrollTop: 0 }],
					navigationIndex: 0,
					pendingScrollToLine: file.pendingScrollToLine,
					pendingScrollToHeading: file.pendingScrollToHeading,
				};

				const newTabRef: UnifiedTabRef = { type: 'file', id: newTabId };
				const updatedUnifiedTabOrder = insertAfterActiveInUnifiedTabOrder(s, newTabRef);
				if (activate) touchFileTabLru(newTabId);
				const nextActiveFileTabId = activate ? newTabId : s.activeFileTabId;
				const nextTabs = dehydrateInactiveFileTabs(
					[...s.filePreviewTabs, newFileTab],
					nextActiveFileTabId,
					s.tabGroups
				);

				return {
					...s,
					filePreviewTabs: nextTabs,
					unifiedTabOrder: updatedUnifiedTabOrder,
					...(activate ? fileTabFocusFields(newTabId) : {}),
				};
			});
			if (openedTabId) {
				recordJourney(activeSessionId, {
					kind: 'file.open',
					target: file.path,
					tabId: openedTabId,
				});
			}
		},
		[bumpRehydrateRequestId]
	);

	const forceCloseFileTab = useCallback((tabId: string) => {
		const { activeSessionId } = useSessionStore.getState();
		const activeSession = useSessionStore
			.getState()
			.sessions.find((s: Session) => s.id === activeSessionId);
		const closingTab = activeSession?.filePreviewTabs.find((t) => t.id === tabId);
		if (closingTab?.isLoading && closingTab.loadRequestId) {
			void window.maestro.fs.cancelReadFile(closingTab.loadRequestId);
		}
		rehydrateReqIdsRef.current.delete(tabId);
		clearFileTabCacheTracking(tabId);

		updateSessionWith(activeSessionId, (s) => {
			const result = closeFileTabHelper(s, tabId);
			return result ? result.session : s;
		});
		// `closingTab` was found in this session, so the helper just closed it. An
		// untitled tab has no path and so nothing to record.
		if (closingTab?.path) {
			recordJourney(activeSessionId, {
				kind: 'file.close',
				target: closingTab.path,
				tabId,
				dwellMs: Math.max(0, Date.now() - (closingTab.openedAt ?? closingTab.createdAt)),
			});
		}
	}, []);

	const handleCloseFileTab = useCallback(
		(tabId: string) => {
			const currentSession = selectActiveSession(useSessionStore.getState());
			if (!currentSession) {
				forceCloseFileTab(tabId);
				return;
			}

			const tabToClose = currentSession.filePreviewTabs.find((tab) => tab.id === tabId);
			if (!tabToClose) {
				forceCloseFileTab(tabId);
				return;
			}

			if (tabToClose.editContent !== undefined) {
				confirmDiscardEdits(tabToClose, 'Are you sure you want to close it?', () => {
					forceCloseFileTab(tabId);
				});
			} else {
				forceCloseFileTab(tabId);
			}
		},
		[forceCloseFileTab]
	);

	const handleFileTabEditModeChange = useCallback((tabId: string, editMode: boolean) => {
		const { activeSessionId } = useSessionStore.getState();
		updateFileTab(activeSessionId, tabId, (tab) => {
			if (
				editMode &&
				(tab.loadError || tab.contentEvicted === true) &&
				tab.editContent === undefined
			) {
				return tab;
			}
			return { ...tab, editMode };
		});
	}, []);

	// `savedMtime` travels with `savedContent`: the tab's lastModified must track
	// the mtime of the bytes it is holding. Leave it out on a save and the tab
	// keeps its pre-save timestamp, so the next mount of FilePreview compares the
	// disk against a stale value and raises a false "File changed on disk".
	//
	// The draft is stamped with the file it is typed for (`editContentPath`), so a
	// draft that outlives its file can be told apart at Save.
	const handleFileTabEditContentChange = useCallback(
		(
			tabId: string,
			editContent: string | undefined,
			savedContent?: string,
			savedMtime?: number
		) => {
			const { activeSessionId } = useSessionStore.getState();
			const currentTab = useSessionStore
				.getState()
				.sessions.find((s) => s.id === activeSessionId)
				?.filePreviewTabs.find((t) => t.id === tabId);
			if (
				currentTab &&
				savedContent === undefined &&
				editContent !== undefined &&
				currentTab.editContent === undefined &&
				(currentTab.loadError || currentTab.contentEvicted === true)
			) {
				return;
			}
			if (editContent !== undefined || savedContent !== undefined) {
				bumpRehydrateRequestId(tabId);
			}
			updateFileTab(activeSessionId, tabId, (tab) => {
				if (
					savedContent === undefined &&
					editContent !== undefined &&
					tab.editContent === undefined &&
					(tab.loadError || tab.contentEvicted === true)
				) {
					return tab;
				}
				const editContentPath = nextEditContentPath(tab, editContent);
				const clearEvicted =
					editContent !== undefined || savedContent !== undefined
						? { contentEvicted: false, loadError: undefined }
						: {};
				const baseTab =
					editContent !== undefined || savedContent !== undefined
						? withoutProjectedContentHash(tab)
						: tab;
				return savedContent !== undefined
					? {
							...baseTab,
							...clearEvicted,
							editContent,
							editContentPath,
							content: savedContent,
							lastModified: savedMtime ?? tab.lastModified,
						}
					: { ...baseTab, ...clearEvicted, editContent, editContentPath };
			});
		},
		[bumpRehydrateRequestId]
	);

	const handleFileTabScrollPositionChange = useCallback((tabId: string, scrollTop: number) => {
		const { activeSessionId } = useSessionStore.getState();
		updateFileTab(activeSessionId, tabId, (tab) => {
			let updatedHistory = tab.navigationHistory;
			if (updatedHistory && updatedHistory.length > 0) {
				const currentIndex = tab.navigationIndex ?? updatedHistory.length - 1;
				if (currentIndex >= 0 && currentIndex < updatedHistory.length) {
					updatedHistory = updatedHistory.map((entry, idx) =>
						idx === currentIndex ? { ...entry, scrollTop } : entry
					);
				}
			}
			return { ...tab, scrollTop, navigationHistory: updatedHistory };
		});
	}, []);

	const handleFileTabSearchQueryChange = useCallback((tabId: string, searchQuery: string) => {
		const { activeSessionId } = useSessionStore.getState();
		updateFileTab(activeSessionId, tabId, (tab) => ({ ...tab, searchQuery }));
	}, []);

	const handleReloadFileTab = useCallback(
		async (tabId: string) => {
			const currentSession = selectActiveSession(useSessionStore.getState());
			if (!currentSession) return;

			const fileTab = currentSession.filePreviewTabs.find((tab) => tab.id === tabId);
			if (!fileTab) return;

			const sessionId = currentSession.id;
			const expectedPath = fileTab.path;
			const expectedSshRemoteId = fileTab.sshRemoteId;
			const wasEvictedOrErrored = fileTab.contentEvicted === true || Boolean(fileTab.loadError);
			const reqId = bumpRehydrateRequestId(tabId);

			if (wasEvictedOrErrored) {
				updateSessionWith(sessionId, (s) => {
					if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
					const current = s.filePreviewTabs.find((t) => t.id === tabId);
					if (
						!current ||
						current.path !== expectedPath ||
						current.sshRemoteId !== expectedSshRemoteId
					) {
						return s;
					}
					return {
						...s,
						filePreviewTabs: mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
							...tab,
							isLoading: true,
							loadError: undefined,
						})),
					};
				});
			}

			try {
				const disk = await readFilePreviewContent(expectedPath, expectedSshRemoteId);
				if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return;
				if (!disk) {
					updateSessionWith(sessionId, (s) => {
						if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
						const current = s.filePreviewTabs.find((t) => t.id === tabId);
						if (
							!current ||
							current.path !== expectedPath ||
							current.sshRemoteId !== expectedSshRemoteId ||
							(!current.contentEvicted && !wasEvictedOrErrored)
						) {
							return s;
						}
						return {
							...s,
							filePreviewTabs: mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
								...tab,
								isLoading: false,
								editMode: false,
								loadError: 'Failed to reload file content from disk.',
							})),
						};
					});
					return;
				}

				updateSessionWith(sessionId, (s) => {
					if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
					const current = s.filePreviewTabs.find((t) => t.id === tabId);
					if (
						!current ||
						current.path !== expectedPath ||
						current.sshRemoteId !== expectedSshRemoteId
					) {
						return s;
					}
					const reloadedTabs = mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
						...withoutProjectedContentHash(tab),
						content: disk.content,
						lastModified: disk.lastModified,
						editContent: undefined,
						isLoading: false,
						contentEvicted: false,
						loadError: undefined,
					}));
					return {
						...s,
						filePreviewTabs: dehydrateInactiveFileTabs(
							reloadedTabs,
							s.activeFileTabId,
							s.tabGroups
						),
					};
				});
			} catch (error) {
				logger.debug('[handleReloadFileTab] Failed to reload:', undefined, error);
				if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return;
				const errorMessage =
					error instanceof Error && error.message
						? error.message
						: 'Failed to reload file content from disk.';
				updateSessionWith(sessionId, (s) => {
					if (rehydrateReqIdsRef.current.get(tabId) !== reqId) return s;
					const current = s.filePreviewTabs.find((t) => t.id === tabId);
					if (
						!current ||
						current.path !== expectedPath ||
						current.sshRemoteId !== expectedSshRemoteId ||
						(!current.contentEvicted && !wasEvictedOrErrored)
					) {
						return s;
					}
					return {
						...s,
						filePreviewTabs: mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
							...tab,
							isLoading: false,
							editMode: false,
							loadError: errorMessage,
						})),
					};
				});
			}
		},
		[bumpRehydrateRequestId]
	);

	const handleSelectFileTab = useCallback(
		async (tabId: string) => {
			const currentSession = selectActiveSession(useSessionStore.getState());
			if (!currentSession) return;

			const fileTab = currentSession.filePreviewTabs.find((tab) => tab.id === tabId);
			if (!fileTab) return;

			const needsRehydrate =
				Boolean(fileTab.path) &&
				fileTab.contentEvicted === true &&
				fileTab.editContent === undefined &&
				!fileTab.isLoading;
			touchFileTabLru(tabId);

			const reqId = needsRehydrate ? bumpRehydrateRequestId(tabId) : null;

			updateSessionWith(currentSession.id, (s) => {
				const tabsForSelection = needsRehydrate
					? mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
							...tab,
							isLoading: true,
							loadError: undefined,
						}))
					: s.filePreviewTabs;
				const nextTabs = dehydrateInactiveFileTabs(tabsForSelection, tabId, s.tabGroups);
				return {
					...s,
					...(nextTabs !== s.filePreviewTabs ? { filePreviewTabs: nextTabs } : {}),
					activeFileTabId: tabId,
					activeBrowserTabId: null,
					activeSketchTabId: null,
					activeTerminalTabId: null,
					inputMode: 'ai',
					// Selecting a standalone file tab leaves any active tiled group.
					activeGroupId: null,
				};
			});

			if (needsRehydrate && reqId !== null) {
				await executeRehydrateRead(
					currentSession.id,
					tabId,
					fileTab.path,
					fileTab.sshRemoteId,
					reqId
				);
				return;
			}

			if (fileTab.contentEvicted === true) return;

			const { fileTabAutoRefreshEnabled } = useSettingsStore.getState();
			if (fileTabAutoRefreshEnabled && !fileTab.editContent) {
				const expectedPath = fileTab.path;
				const expectedSshRemoteId = fileTab.sshRemoteId;
				const refreshReqId = bumpRehydrateRequestId(tabId);
				try {
					const stat = await window.maestro.fs.stat(expectedPath, expectedSshRemoteId);
					if (!stat || !stat.modifiedAt) return;
					if (rehydrateReqIdsRef.current.get(tabId) !== refreshReqId) return;

					const currentMtime = new Date(stat.modifiedAt).getTime();

					if (currentMtime > fileTab.lastModified) {
						const content = await window.maestro.fs.readFile(expectedPath, expectedSshRemoteId);
						if (content === null) return;
						if (rehydrateReqIdsRef.current.get(tabId) !== refreshReqId) return;
						updateSessionWith(currentSession.id, (s) => {
							if (rehydrateReqIdsRef.current.get(tabId) !== refreshReqId) return s;
							const current = s.filePreviewTabs.find((t) => t.id === tabId);
							if (
								!current ||
								current.path !== expectedPath ||
								current.sshRemoteId !== expectedSshRemoteId ||
								current.editContent !== undefined
							) {
								return s;
							}
							const refreshedTabs = mapSessionTab(s.filePreviewTabs, tabId, (tab) => ({
								...withoutProjectedContentHash(tab),
								content,
								lastModified: currentMtime,
								contentEvicted: false,
								loadError: undefined,
							}));
							return {
								...s,
								filePreviewTabs: dehydrateInactiveFileTabs(
									refreshedTabs,
									s.activeFileTabId,
									s.tabGroups
								),
							};
						});
					}
				} catch (error) {
					logger.debug('[handleSelectFileTab] Auto-refresh failed:', undefined, error);
				}
			}
		},
		[bumpRehydrateRequestId, executeRehydrateRead]
	);

	const handleNewFileTab = useCallback(() => {
		const { activeSessionId } = useSessionStore.getState();
		// Captured inside the updater so focus is only requested for a tab that was
		// actually created (no active session leaves every entry untouched).
		let createdTabId: string | null = null;
		updateSessionWith(activeSessionId, (s) => {
			const newFileTab = createUntitledFileTab();
			const newTabId = newFileTab.id;
			createdTabId = newTabId;

			const newTabRef: UnifiedTabRef = { type: 'file', id: newTabId };
			const updatedUnifiedTabOrder = insertAfterActiveInUnifiedTabOrder(s, newTabRef);

			return {
				...s,
				filePreviewTabs: [...s.filePreviewTabs, newFileTab],
				unifiedTabOrder: updatedUnifiedTabOrder,
				activeFileTabId: newTabId,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				activeTerminalTabId: null,
				inputMode: 'ai' as const,
				// A newly-created untitled file tab takes over the panel, so it must
				// leave any active tiled group (mirrors handleSelectFileTab).
				activeGroupId: null,
			};
		});
		// A blank file exists to be typed into, so put the caret in the editor rather
		// than leaving it wherever it was. The request retries until CodeMirror (a
		// lazy import) has mounted.
		if (createdTabId) {
			useUIStore.getState().requestTabFocus({ type: 'file', id: createdTabId });
		}
	}, []);

	const handleClearFilePreviewHistory = useCallback(() => {
		const currentSession = selectActiveSession(useSessionStore.getState());
		if (!currentSession) return;
		useSessionStore
			.getState()
			.updateSession(currentSession.id, { filePreviewHistory: [], filePreviewHistoryIndex: -1 });
	}, []);

	/**
	 * Move one file tab to a position in its own visit history, loading that entry's
	 * file. Back / forward / breadcrumb-click were three byte-identical copies of this
	 * body differing only in how they picked the index, so they now all land here.
	 *
	 * `tabId` addresses the tab explicitly. It defaults to the active file tab (the
	 * single view), but a TILED file pane must pass its own id: focusing a file pane
	 * does not set `activeFileTabId`, so the default would navigate a different file.
	 *
	 * Unsaved edits are typed for ONE file and cannot follow the tab to another: Save
	 * would write them over it (Back, then Cmd+S, overwrote the file just opened). So
	 * a move to a different file asks first, exactly as closing the tab does, and drops
	 * the edits once the user agrees. Nothing changes until they answer.
	 */
	const handleFileTabNavigateToIndex = useCallback(
		async (index: number, tabId?: string) => {
			const currentSession = selectActiveSession(useSessionStore.getState());
			const targetTabId = tabId ?? currentSession?.activeFileTabId;
			if (!currentSession || !targetTabId) return;

			const currentTab = currentSession.filePreviewTabs.find((tab) => tab.id === targetTabId);
			if (!currentTab) return;

			const history = currentTab.navigationHistory ?? [];
			if (index < 0 || index >= history.length) return;
			const historyEntry = history[index];

			const leavesEdits =
				currentTab.editContent !== undefined && historyEntry.path !== currentTab.path;
			const expectedPath = currentTab.path;
			const expectedEditContent = currentTab.editContent;

			const moveToEntry = async () => {
				const requestId = ++nextHistoryNavReqIdRef.current;
				historyNavRequestRef.current.set(currentTab.id, requestId);
				bumpRehydrateRequestId(currentTab.id);
				try {
					const content = await window.maestro.fs.readFile(
						historyEntry.path,
						currentTab.sshRemoteId
					);
					if (content === null) return;
					if (historyNavRequestRef.current.get(currentTab.id) !== requestId) return;
					// The extension decides the renderer (markdown vs plain text), so it
					// must follow the entry. History stores only the bare name, so derive it
					// from the path; keeping the old one renders a `.md` page as the `.txt` it left.
					const { extension } = getFileNameParts(getBasename(historyEntry.path));

					updateSessionWith(currentSession.id, (s) => {
						const current = s.filePreviewTabs.find((t) => t.id === currentTab.id);
						// Revalidate before replacing: the editor stays usable while `readFile` runs
						// (notably over SSH). If the user typed new edits or navigated elsewhere in the
						// meantime, keep their current state instead of silently wiping or carrying edits
						// onto the destination file.
						if (
							!current ||
							current.path !== expectedPath ||
							current.editContent !== expectedEditContent
						) {
							return s;
						}
						const navigatedTabs = mapSessionTab(s.filePreviewTabs, currentTab.id, (tab) => ({
							...withoutProjectedContentHash(tab),
							path: historyEntry.path,
							name: historyEntry.name,
							extension,
							content,
							contentEvicted: false,
							loadError: undefined,
							isLoading: false,
							scrollTop: historyEntry.scrollTop ?? 0,
							navigationIndex: index,
							...(leavesEdits ? { editContent: undefined, editContentPath: undefined } : {}),
						}));
						return {
							...s,
							filePreviewTabs: dehydrateInactiveFileTabs(
								navigatedTabs,
								s.activeFileTabId,
								s.tabGroups
							),
						};
					});
				} catch (error) {
					logger.error('Failed to navigate file tab history:', undefined, error);
				}
			};

			if (leavesEdits) {
				confirmDiscardEdits(
					currentTab,
					`Are you sure you want to open "${getBasename(historyEntry.path)}" here? The changes will be discarded.`,
					() => void moveToEntry()
				);
				return;
			}
			await moveToEntry();
		},
		[bumpRehydrateRequestId]
	);

	/** Current position in a file tab's history, or -1 when it has none. */
	const currentNavIndex = (tabId?: string): number => {
		const currentSession = selectActiveSession(useSessionStore.getState());
		const targetTabId = tabId ?? currentSession?.activeFileTabId;
		const tab = currentSession?.filePreviewTabs.find((t) => t.id === targetTabId);
		if (!tab) return -1;
		const history = tab.navigationHistory ?? [];
		return tab.navigationIndex ?? history.length - 1;
	};

	const handleFileTabNavigateBack = useCallback(
		async (tabId?: string) => {
			const index = currentNavIndex(tabId);
			if (index > 0) await handleFileTabNavigateToIndex(index - 1, tabId);
		},
		[handleFileTabNavigateToIndex]
	);

	const handleFileTabNavigateForward = useCallback(
		async (tabId?: string) => {
			// The upper bound is re-checked inside navigateToIndex, so a stale index
			// past the end is a no-op rather than a crash.
			const index = currentNavIndex(tabId);
			if (index >= 0) await handleFileTabNavigateToIndex(index + 1, tabId);
		},
		[handleFileTabNavigateToIndex]
	);

	return {
		handleOpenFileTab,
		handleSelectFileTab,
		handleCloseFileTab,
		handleFileTabEditModeChange,
		handleFileTabEditContentChange,
		handleFileTabScrollPositionChange,
		handleFileTabSearchQueryChange,
		handleReloadFileTab,
		handleFileTabNavigateBack,
		handleFileTabNavigateForward,
		handleFileTabNavigateToIndex,
		handleClearFilePreviewHistory,
		handleNewFileTab,
	};
}
