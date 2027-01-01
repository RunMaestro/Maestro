import React, {
	useState,
	useRef,
	useCallback,
	useEffect,
	useLayoutEffect,
	memo,
	useMemo,
} from 'react';
import { Bell, Check, ChevronDown, Plus, Search, X } from 'lucide-react';
import type { AITab, UnifiedTab, UnifiedTabRef } from '../../types';
import {
	aiTabPassesUnreadFilter,
	getSketchTabLabel,
	getTabDisplayName,
	hasDraft,
	hasUnreadVisibleTab,
	nonAiTabPassesUnreadFilter,
	visibleAiTabs,
} from '../../utils/tabHelpers';
import { getBrowserTabLabel } from '../../utils/browserTabPersistence';
import { getTerminalTabDisplayName } from '../../utils/terminalTabHelpers';
import { updateSessionWith } from '../../stores/sessionStore';
import { collectLeafTabRefs, promotePaneToStandalone } from '../../utils/panelLayout';
import {
	writeTabTilePayload,
	readTabTilePayload,
	dragHasTabTilePayload,
} from '../../utils/tabDragPayload';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useStuckTabSignature } from '../../stores/retryStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useModalStore } from '../../stores/modalStore';
import { AITab as AITabComponent } from './AITab';
import { BrowserTabItem } from './BrowserTabItem';
import { SketchTabItem } from './SketchTabItem';
import {
	closeSketchTabInSession,
	createSketchInSession,
	requestSketchTabRename,
	selectSketchTabInSession,
} from '../../services/sketchTabs';
import { FileTab } from './FileTab';
import { TerminalTabItem } from './TerminalTabItem';
import { GroupTabChip } from './GroupTabChip';
import { DevServerTabChips } from './DevServerTabChips';
import { NewTabPopover } from './NewTabPopover';
import { SearchPopover } from './SearchPopover';
import { StudioTabOverflowMenu, type StudioTabOverflowItem } from './StudioTabOverflowMenu';
import { isUnifiedTabActive, getShortcutHint } from './tabBarUtils';
import { buildFileTabDisplayNames } from '../../hooks/tabs/internal/filePreviewTabHelpers';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { useWindowOwnsSession } from '../../contexts/WindowContext';
import { useDragAutoScroll } from '../../hooks/ui/useDragAutoScroll';
import { usePublishTabBarHeight } from '../../hooks/ui/useTabBarHeight';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { PhoneBottomSheet } from '../ui/PhoneBottomSheet';
import type { TabBarProps } from './types';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { ScrollPositionRail } from '../ui/ScrollPositionRail';
import { logger } from '../../utils/logger';
import { canUseSketchBook } from '../../utils/sketchBookAvailability';
import { canStarTab } from '../../utils/starredSessions';

/** Approximate width of the sticky right "+" button area (px) */
const STICKY_RIGHT_WIDTH = 48;

/**
 * TabBar component for displaying the unified tab strip.
 * Shows AI, file, browser, and terminal tabs within a Maestro session.
 */
function TabBarInner({
	tabs,
	activeTabId,
	theme,
	sessionId,
	sessionAgentSessionId,
	onTabSelect,
	onTabClose,
	onNewTab,
	onNewFileTab,
	onNewBrowserTab,
	onNewTerminalTab,
	onRequestRename,
	onTabReorder,
	onTabStar,
	onTabMarkUnread,
	onPreviewContinuity,
	onMergeWith,
	onSendToAgent,
	onSummarizeAndContinue,
	onCopyContext,
	onExportHtml,
	onSnooze,
	onPublishGist,
	ghCliAvailable,
	showUnreadOnly: showUnreadOnlyProp,
	onToggleUnreadFilter,
	onOpenTabSearch,
	onOpenOutputSearch,
	onCloseAllTabs,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
	unifiedTabs,
	activeFileTabId,
	onFileTabSelect,
	onFileTabClose,
	onFileTabRename,
	activeBrowserTabId,
	onBrowserTabSelect,
	onBrowserTabClose,
	onBrowserTabRename,
	onBrowserTabResetName,
	activeSketchTabId,
	onUnifiedTabReorder,
	activeTerminalTabId,
	inputMode = 'ai',
	onTerminalTabSelect,
	onTerminalTabClose,
	onTerminalTabRename,
	onCopyTerminalBuffer,
	onPublishTerminalBufferGist,
	onPublishFileGist,
	onSendTerminalBufferToAgent,
	onTerminalTabConfigureStartupCommand,
	onCopyBrowserContent,
	onSendBrowserContentToAgent,
	activeGroupId,
	unreadGroupIds,
	queuedTabIds,
	onGroupSelect,
	onGroupRename,
	onGroupSetEmoji,
	onGroupBreakApart,
	onGroupClose,
	colorBlindMode,
	sshRemoteId,
	leadingSlot,
}: TabBarProps) {
	// Dev-time warnings for missing handlers when unified tabs are provided
	if (process.env.NODE_ENV !== 'production' && unifiedTabs) {
		if (!onFileTabSelect || !onFileTabClose) {
			logger.warn('[TabBar] unifiedTabs provided but onFileTabSelect/onFileTabClose missing');
		}
		if (!onTerminalTabSelect || !onTerminalTabClose) {
			logger.warn(
				'[TabBar] unifiedTabs provided but onTerminalTabSelect/onTerminalTabClose missing'
			);
		}
	}

	const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
	const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);
	const [showUnreadOnlyLocal, setShowUnreadOnlyLocal] = useState(false);
	const showUnreadOnly = showUnreadOnlyProp ?? showUnreadOnlyLocal;
	// Agent Resilience: tabs stuck auto-retrying an outage surface in the unread
	// filter (needs attention). Stable Set keyed on a primitive store signature.
	const stuckTabSignature = useStuckTabSignature(sessionId ?? '');
	const stuckTabIds = useMemo(
		() => new Set(stuckTabSignature ? stuckTabSignature.split(',') : []),
		[stuckTabSignature]
	);
	const toggleUnreadFilter =
		onToggleUnreadFilter ?? (() => setShowUnreadOnlyLocal((prev) => !prev));

	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const tabShortcuts = useSettingsStore((s) => s.tabShortcuts);
	const sketchBookAvailable = useSettingsStore((s) => canUseSketchBook(s.encoreFeatures));
	const handleNewSketchBook = useCallback(() => {
		if (sessionId) void createSketchInSession(sessionId);
	}, [sessionId]);

	// Snoozed tabs are a cross-agent concept, so the count and the list opener
	// come straight from the stores rather than through TabBar's prop surface.
	const snoozedTabCount = useSessionStore((s) =>
		s.sessions.reduce((total, session) => total + (session.snoozedTabs?.length ?? 0), 0)
	);
	const openSnoozedTabs = useCallback(() => {
		useModalStore.getState().openModal('snoozedTabs');
	}, []);
	// Every agent's sketches, like See All Snoozed Tabs beside it; the modal's
	// search narrows the list to one agent by name.
	const openSketchBooks = useCallback(() => {
		useModalStore.getState().openModal('sketchBooks');
	}, []);
	const openRecall = useCallback(() => {
		useModalStore.getState().openModal('recall');
	}, []);
	const showStarredInUnreadFilter = useSettingsStore((s) => s.showStarredInUnreadFilter);
	const showFilePreviewsInUnreadFilter = useSettingsStore((s) => s.showFilePreviewsInUnreadFilter);
	const showTerminalTabsInUnreadFilter = useSettingsStore((s) => s.showTerminalTabsInUnreadFilter);
	const showBrowserTabsInUnreadFilter = useSettingsStore((s) => s.showBrowserTabsInUnreadFilter);
	const useCmd0AsLastTab = useSettingsStore((s) => s.useCmd0AsLastTab);
	const tabBarWheelScroll = useSettingsStore((s) => s.tabBarWheelScroll);

	const tabBarRef = useRef<HTMLDivElement>(null);
	usePublishTabBarHeight(tabBarRef);
	const stickyLeftRef = useRef<HTMLDivElement>(null);
	const stickyRightRef = useRef<HTMLDivElement>(null);
	const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());
	const [isOverflowing, setIsOverflowing] = useState(false);
	// Studio: the chips not fully inside the visible span, in strip order, for
	// the "+N" overflow menu; and the width of the sticky "+" group, which the
	// overflow button pins itself beside.
	const studio = useSettingsStore(selectStudioEnabled);
	const isPhone = usePhoneLayout();
	const [mobileTabSheetOpen, setMobileTabSheetOpen] = useState(false);
	const [mobileTabFilter, setMobileTabFilter] = useState('');
	const [hiddenTabIds, setHiddenTabIds] = useState<string[]>([]);
	const [newTabGroupWidth, setNewTabGroupWidth] = useState(0);

	const activeTab = tabs.find((t) => t.id === activeTabId);
	const activeTabName = activeTab?.name ?? null;

	// Multi-window scoping: a window only renders the tab strip of an agent it
	// owns. The primary window is the catch-all owner; a secondary window owns
	// only its scoped agents, so it shows an empty tab area for any agent it
	// doesn't own. Outside a WindowProvider (isolation tests) or without a
	// sessionId, this resolves to true - single-window behaviour is unchanged.
	const ownsActiveAgent = useWindowOwnsSession(sessionId);

	// A tiled group takes over the panel and IS the current tab, so it must win
	// here too - its chip carries data-tab-id={group.id}, while the standalone
	// active ids are cleared (and activeTabId is synced to a leaf pane that has
	// no standalone chip). Without this, jumping to a group (e.g. Cmd+0 to a
	// rightmost group) never scrolls the group chip into view.
	const activeChipId = activeGroupId
		? activeGroupId
		: inputMode === 'terminal'
			? activeTerminalTabId || activeTabId
			: activeFileTabId || activeBrowserTabId || activeSketchTabId || activeTabId;

	// The span of the strip the sticky groups leave uncovered. Studio measures
	// the groups actually painted over the right end (the "+N" overflow button
	// widens it beyond the "+"); Classic keeps its fixed estimate of the "+".
	const getVisibleSpan = useCallback(
		(container: HTMLElement) => {
			const containerRect = container.getBoundingClientRect();
			let left = containerRect.left + (stickyLeftRef.current?.offsetWidth ?? 0);
			if (!studio) return { left, right: containerRect.right - STICKY_RIGHT_WIDTH };
			let right = containerRect.right;
			const overflowGroup = container.querySelector(':scope > [data-studio-tab-overflow]');
			for (const group of [overflowGroup, stickyRightRef.current]) {
				if (group && group !== stickyLeftRef.current) {
					const bounds = group.getBoundingClientRect();
					if (group === overflowGroup && container.hasAttribute('data-tabs-at-end')) {
						left = bounds.right;
					} else {
						right = Math.min(right, bounds.left);
					}
				}
			}
			return { left, right };
		},
		[studio]
	);

	// Scroll a chip clear of the sticky groups at either end of the strip.
	const revealTab = useCallback(
		(tabId: string | null | undefined) => {
			const container = tabBarRef.current;
			if (!container || !tabId) return;
			const tabElement = container.querySelector(`[data-tab-id="${tabId}"]`) as HTMLElement | null;
			if (!tabElement) return;
			const { left, right } = getVisibleSpan(container);
			const tabRect = tabElement.getBoundingClientRect();

			const rightOverflow = tabRect.right - right;
			if (rightOverflow > 0) {
				container.scrollLeft += rightOverflow + 8;
			}

			const leftOverflow = left - tabRect.left;
			if (leftOverflow > 0) {
				container.scrollLeft -= leftOverflow + 8;
			}
		},
		[getVisibleSpan]
	);

	// Scroll active tab into view
	useEffect(() => {
		requestAnimationFrame(() => {
			requestAnimationFrame(() => revealTab(activeChipId));
		});
	}, [
		activeTabId,
		activeFileTabId,
		activeBrowserTabId,
		activeSketchTabId,
		activeTerminalTabId,
		activeGroupId,
		inputMode,
		activeTabName,
		showUnreadOnly,
		activeChipId,
		revealTab,
	]);

	// Pan the horizontally-overflowing tab strip with the mouse wheel. A plain
	// vertical wheel (deltaY) is translated into horizontal scroll, matching the
	// VS Code convention; trackpads and Shift+wheel emit deltaX, so we follow
	// whichever axis the device reports. Bound with passive: false because the
	// handler calls preventDefault(), which passive wheel listeners (the browser
	// default, and React's synthetic onWheel) are not allowed to do.
	useEventListener(
		'wheel',
		(event) => {
			const el = tabBarRef.current;
			if (!el) return;
			const e = event as WheelEvent;
			const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
			if (delta === 0) return;
			// Only claim the event when the strip can actually move in the delta's
			// direction. At a clamped edge (or with no overflow at all) the wheel
			// falls through to the surrounding content instead of being swallowed.
			// The 1px slack absorbs fractional scrollLeft values.
			const maxScrollLeft = el.scrollWidth - el.clientWidth;
			const canPan =
				maxScrollLeft > 0 && (delta > 0 ? el.scrollLeft < maxScrollLeft - 1 : el.scrollLeft > 1);
			if (!canPan) return;
			el.scrollLeft += delta;
			e.preventDefault();
		},
		{ target: tabBarRef.current, enabled: tabBarWheelScroll, passive: false }
	);

	// Filter tabs for display. Memoized so the filter only re-runs when the
	// inputs actually change - without this, every TabBar render (e.g. on input
	// keystrokes or unrelated session updates) re-walks the tabs array.
	const displayedTabs = useMemo(() => {
		// Window doesn't own this agent: render an empty tab strip (scoped window).
		if (!ownsActiveAgent) return [];
		// Hidden consult tabs never get a chip, in either filter state. The unified
		// path drops them in buildUnifiedTabs; this legacy path has to drop them itself.
		const visible = visibleAiTabs(tabs);
		return showUnreadOnly
			? visible.filter((t) =>
					aiTabPassesUnreadFilter(
						t,
						inputMode,
						activeTabId,
						showStarredInUnreadFilter,
						queuedTabIds,
						stuckTabIds
					)
				)
			: visible;
	}, [
		tabs,
		showUnreadOnly,
		inputMode,
		activeTabId,
		showStarredInUnreadFilter,
		stuckTabIds,
		ownsActiveAgent,
		queuedTabIds,
	]);

	const displayedUnifiedTabs = useMemo(() => {
		if (!unifiedTabs) return null;
		// Window doesn't own this agent: render an empty tab strip (scoped window).
		if (!ownsActiveAgent) return [];
		if (!showUnreadOnly) return unifiedTabs;
		return unifiedTabs.filter((ut) => {
			if (ut.type === 'ai') {
				return aiTabPassesUnreadFilter(
					ut.data,
					inputMode,
					activeTabId,
					showStarredInUnreadFilter,
					queuedTabIds,
					stuckTabIds
				);
			}
			// A tiled group is shown iff any of its collapsed members is unread. The set
			// is precomputed from the full session (see computeUnreadGroupIds). When it's
			// absent (not provided), fall back to showing the group.
			if (ut.type === 'group') {
				return unreadGroupIds ? unreadGroupIds.has(ut.id) : true;
			}
			return nonAiTabPassesUnreadFilter(
				ut.type,
				ut.id,
				{ activeFileTabId, activeBrowserTabId, activeSketchTabId, activeTerminalTabId },
				{
					showFilePreviewsInUnreadFilter,
					showBrowserTabsInUnreadFilter,
					showTerminalTabsInUnreadFilter,
				}
			);
		});
	}, [
		unifiedTabs,
		showUnreadOnly,
		activeTabId,
		activeFileTabId,
		activeTerminalTabId,
		inputMode,
		showStarredInUnreadFilter,
		showFilePreviewsInUnreadFilter,
		ownsActiveAgent,
		unreadGroupIds,
		showTerminalTabsInUnreadFilter,
		showBrowserTabsInUnreadFilter,
		activeBrowserTabId,
		activeSketchTabId,
		stuckTabIds,
		queuedTabIds,
	]);

	// Dragging a tab toward either end of an overflowing bar scrolls the bar, so
	// a reorder can reach tabs that are off screen instead of stopping at the
	// last visible one. The bands start where the scrolling tabs actually are:
	// the sticky search/filter cluster and the sticky "+" are painted over them.
	const dragScrollStartInset = useCallback(() => {
		const bar = tabBarRef.current;
		return bar ? getVisibleSpan(bar).left - bar.getBoundingClientRect().left : 0;
	}, [getVisibleSpan]);
	const dragScrollEndInset = useCallback(() => {
		const bar = tabBarRef.current;
		return bar ? bar.getBoundingClientRect().right - getVisibleSpan(bar).right : STICKY_RIGHT_WIDTH;
	}, [getVisibleSpan]);
	useDragAutoScroll(tabBarRef, {
		active: draggingTabId !== null,
		startInset: dragScrollStartInset,
		endInset: dragScrollEndInset,
	});

	// Drag handlers
	const handleDragStart = useCallback(
		(tabId: string, e: React.DragEvent) => {
			e.dataTransfer.effectAllowed = 'move';
			// text/plain (the tab id) drives BOTH the in-bar reorder (onDrop against a
			// sibling chip) and the multi-window drag-out/dock gesture. Untouched here.
			e.dataTransfer.setData('text/plain', tabId);
			// ADD (never replace) the tiling payload so a drop onto the tiled panel can
			// identify this tab. Resolve the tab's type from the unified list (legacy
			// mode is AI-only). A GROUP chip is deliberately excluded: a group drags for
			// strip reordering (via text/plain) but carries no tile payload, so dropping
			// it onto a tiled panel can't try to nest a group inside another group.
			const unifiedType = unifiedTabs?.find((ut) => ut.id === tabId)?.type;
			const ref: UnifiedTabRef | null =
				unifiedType && unifiedType !== 'group'
					? { type: unifiedType, id: tabId }
					: unifiedTabs
						? null
						: { type: 'ai', id: tabId };
			if (ref) writeTabTilePayload(e.dataTransfer, { ref, source: 'tab-bar' });
			setDraggingTabId(tabId);
		},
		[unifiedTabs]
	);

	const handleDragOver = useCallback(
		(tabId: string, e: React.DragEvent) => {
			e.preventDefault();
			e.dataTransfer.dropEffect = 'move';
			if (tabId !== draggingTabId) setDragOverTabId(tabId);
		},
		[draggingTabId]
	);

	const handleDragEnd = useCallback(() => {
		setDraggingTabId(null);
		setDragOverTabId(null);
	}, []);

	// Defensive cleanup for a stuck drag highlight. When a chip is dragged out of
	// the strip and into a tiled group, its ref is pulled from unifiedTabOrder and
	// the chip unmounts the instant the group takes over - often before the browser
	// fires `dragend` on the source node, so handleDragEnd never runs and
	// draggingTabId stays pinned to that id. It then rides along as `opacity-50`
	// when the tab is later promoted back out (break-apart), leaving the chip
	// visibly dimmed. Once the dragged tab is no longer in the strip, drop the stale
	// id so a normal re-render restores full opacity.
	useEffect(() => {
		if (!draggingTabId) return;
		const stillPresent = unifiedTabs
			? unifiedTabs.some((ut) => ut.id === draggingTabId)
			: tabs.some((t) => t.id === draggingTabId);
		if (!stillPresent) {
			setDraggingTabId(null);
			setDragOverTabId(null);
		}
	}, [draggingTabId, unifiedTabs, tabs]);

	// Promote a tiled pane back to a standalone tab when its title bar is dropped
	// onto the tab bar. `insertIndex` is the target position in unifiedTabOrder
	// (append when null). Reuses the pure promote helper (removes the leaf, re-adds
	// the ref, auto-dissolves the group below two panes). No-op when the payload is
	// not a pane drag or lacks the group/leaf ids.
	const promotePaneFromDrag = useCallback(
		(e: React.DragEvent, targetTabId: string | null): boolean => {
			const payload = readTabTilePayload(e.dataTransfer);
			if (!payload || payload.source !== 'pane' || !payload.groupId || !payload.leafId) {
				return false;
			}
			if (!sessionId) return false;
			const groupId = payload.groupId;
			const leafId = payload.leafId;
			updateSessionWith(sessionId, (s) => {
				// Resolve the landing slot inside the updater, against the order itself:
				// the chip's position in the STRIP is a different index space (hidden and
				// tiled tabs keep refs the strip never renders).
				const idx = targetTabId ? s.unifiedTabOrder.findIndex((r) => r.id === targetTabId) : -1;
				return promotePaneToStandalone(
					s,
					groupId,
					leafId,
					idx === -1 ? s.unifiedTabOrder.length : idx
				);
			});
			return true;
		},
		[sessionId]
	);

	const handleDrop = useCallback(
		(targetTabId: string, e: React.DragEvent) => {
			e.preventDefault();
			// A tiled pane dropped onto a chip promotes out at that chip's position.
			if (promotePaneFromDrag(e, targetTabId)) {
				setDraggingTabId(null);
				setDragOverTabId(null);
				return;
			}
			const sourceTabId = e.dataTransfer.getData('text/plain');
			if (sourceTabId && sourceTabId !== targetTabId) {
				if (unifiedTabs && onUnifiedTabReorder) {
					onUnifiedTabReorder(sourceTabId, targetTabId);
				} else if (onTabReorder) {
					const si = tabs.findIndex((t) => t.id === sourceTabId);
					const ti = tabs.findIndex((t) => t.id === targetTabId);
					if (si !== -1 && ti !== -1) onTabReorder(si, ti);
				}
			}
			setDraggingTabId(null);
			setDragOverTabId(null);
		},
		[tabs, onTabReorder, unifiedTabs, onUnifiedTabReorder, promotePaneFromDrag]
	);

	// Drop onto the empty area of the tab bar (not a chip): only reacts to a pane
	// promote-out (appended to the end of the strip). A plain tab-chip reorder or a
	// multi-window drag-out is unaffected - those never target the bar background.
	const handleBarDragOver = useCallback((e: React.DragEvent) => {
		if (dragHasTabTilePayload(e.dataTransfer)) {
			e.preventDefault();
			e.dataTransfer.dropEffect = 'move';
		}
	}, []);

	const handleBarDrop = useCallback(
		(e: React.DragEvent) => {
			// Only handle drops that land on the bar background, not bubbling from a
			// chip (chips call handleDrop and stop there).
			if (e.defaultPrevented) return;
			if (promotePaneFromDrag(e, null)) {
				e.preventDefault();
				setDraggingTabId(null);
				setDragOverTabId(null);
				return;
			}

			// A chip released on the bar's own background: the strip's padding, the
			// gap between two chips, or the empty space past the last one.
			//
			// This used to be inert for a defensible reason - the bar had no
			// `dragover` handler at all, so the browser rejected the drop and the
			// chip snapped back. Nothing happened, and the cursor said so. Tiling
			// changed that without meaning to: every tab drag now carries a tile
			// payload, `handleBarDragOver` accepts anything carrying one, and the
			// cursor started promising a move that this handler then declined,
			// because the only thing it knew was promoting a tiled pane.
			//
			// A target that advertises a drop has to honour it. Past the last chip
			// reads as "put it at the end", so that is what it does.
			const sourceTabId = e.dataTransfer.getData('text/plain');
			if (!sourceTabId) return;
			e.preventDefault();
			if (unifiedTabs && onUnifiedTabReorder) {
				// "Past the last chip" = dropped onto the last one, dragging forwards,
				// which lands the tab just past it.
				const lastId = unifiedTabs[unifiedTabs.length - 1]?.id;
				if (lastId) onUnifiedTabReorder(sourceTabId, lastId);
			} else if (onTabReorder) {
				const si = tabs.findIndex((t) => t.id === sourceTabId);
				const ti = tabs.length - 1;
				if (si !== -1 && si !== ti) onTabReorder(si, ti);
			}
			setDraggingTabId(null);
			setDragOverTabId(null);
		},
		[promotePaneFromDrag, tabs, onTabReorder, unifiedTabs, onUnifiedTabReorder]
	);

	const handleRenameRequest = useCallback(
		(tabId: string) => onRequestRename?.(tabId),
		[onRequestRename]
	);

	// Overflow detection
	useEffect(() => {
		const checkOverflow = () => {
			if (tabBarRef.current) {
				setIsOverflowing(tabBarRef.current.scrollWidth > tabBarRef.current.clientWidth);
			}
		};
		const timeoutId = setTimeout(checkOverflow, 0);
		window.addEventListener('resize', checkOverflow);
		return () => {
			clearTimeout(timeoutId);
			window.removeEventListener('resize', checkOverflow);
		};
	}, [tabs.length, displayedTabs.length, unifiedTabs?.length, displayedUnifiedTabs?.length]);

	// Move-to-first/last handlers
	const handleMoveToFirst = useCallback(
		(tabId: string) => {
			if (unifiedTabs && onUnifiedTabReorder) {
				// Dropped on the first chip, dragging backwards: lands in its slot.
				const firstId = unifiedTabs[0]?.id;
				if (firstId && firstId !== tabId) onUnifiedTabReorder(tabId, firstId);
			} else if (onTabReorder) {
				const i = tabs.findIndex((t) => t.id === tabId);
				if (i > 0) onTabReorder(i, 0);
			}
		},
		[tabs, onTabReorder, unifiedTabs, onUnifiedTabReorder]
	);

	const handleMoveToLast = useCallback(
		(tabId: string) => {
			if (unifiedTabs && onUnifiedTabReorder) {
				// Dropped on the last chip, dragging forwards: lands just past it.
				const lastId = unifiedTabs[unifiedTabs.length - 1]?.id;
				if (lastId && lastId !== tabId) onUnifiedTabReorder(tabId, lastId);
			} else if (onTabReorder) {
				const i = tabs.findIndex((t) => t.id === tabId);
				if (i < tabs.length - 1) onTabReorder(i, tabs.length - 1);
			}
		},
		[tabs, onTabReorder, unifiedTabs, onUnifiedTabReorder]
	);

	// Close wrappers - forward the clicked tab id as the pivot so the operation
	// closes relative to the tab whose menu was used, not whatever happens to be
	// the active tab. Dropping the id here was the cause of catastrophic
	// wrong-set closes (e.g. "close tabs to right" closing every other tab).
	const handleTabCloseOther = useCallback(
		(tabId: string) => onCloseOtherTabs?.(tabId),
		[onCloseOtherTabs]
	);
	const handleTabCloseLeft = useCallback(
		(tabId: string) => onCloseTabsLeft?.(tabId),
		[onCloseTabsLeft]
	);
	const handleTabCloseRight = useCallback(
		(tabId: string) => onCloseTabsRight?.(tabId),
		[onCloseTabsRight]
	);

	const registerTabRef = useCallback((tabId: string, el: HTMLDivElement | null) => {
		if (el) tabRefs.current.set(tabId, el);
		else tabRefs.current.delete(tabId);
	}, []);

	// Shared props computed once for the rendering loop
	const allTabs = unifiedTabs ?? [];

	// Map of terminal-tab id → display index, ordered by creation time so the
	// "Terminal N" label reflects the order the user opened them - not the
	// position in the visual tab strip. Without this, opening a 2nd terminal
	// while an AI tab is active inserts the new terminal to the LEFT of the
	// existing one (insertAfterActiveInUnifiedTabOrder), which would otherwise
	// make the new tab "Terminal 1" and rename the original to "Terminal 2".
	const terminalIndexById = useMemo(() => {
		const terminals = allTabs.flatMap((ut) =>
			ut.type === 'terminal' ? [{ id: ut.id, createdAt: ut.data.createdAt }] : []
		);
		terminals.sort((a, b) => a.createdAt - b.createdAt);
		const map = new Map<string, number>();
		terminals.forEach((t, idx) => map.set(t.id, idx));
		return map;
	}, [allTabs]);

	// Folder-disambiguated display names for file tabs that share a filename.
	// Computed over all file tabs (not just displayed) so labels stay stable when
	// the unread filter hides siblings.
	const fileTabDisplayNames = useMemo(
		() => buildFileTabDisplayNames(allTabs.flatMap((ut) => (ut.type === 'file' ? [ut.data] : []))),
		[allTabs]
	);

	// Studio overflow menu: which chips the strip cannot fully show. A chip
	// counts as hidden when any part of it is outside the span the sticky groups
	// leave uncovered, so a half-clipped tab is listed too.
	const measureHiddenTabs = useCallback(() => {
		const container = tabBarRef.current;
		if (!container) return;
		const { left, right } = getVisibleSpan(container);
		const menu = container.querySelector<HTMLElement>(':scope > [data-studio-tab-overflow]');
		const gap = parseFloat(getComputedStyle(container).columnGap);
		// The counter takes space itself. Drop it once the strip would fit without it.
		const fits = menu && container.scrollWidth - menu.offsetWidth - gap <= container.clientWidth;
		const atEnd =
			!fits &&
			container.scrollLeft > 0 &&
			container.scrollLeft + container.clientWidth >= container.scrollWidth - gap;
		const hidden: string[] = [];
		const changed: HTMLElement[] = [];
		container.querySelectorAll<HTMLElement>('[data-tab-id]').forEach((chip) => {
			const rect = chip.getBoundingClientRect();
			// The 1px slack absorbs fractional layout positions.
			const clipped = !fits && rect.width > 0 && (rect.left < left - 1 || rect.right > right + 1);
			// Keep the measured space for scrolling and reveal, but don't paint a
			// label fragment, unread dot or shortcut under the sticky controls.
			if (chip.hasAttribute('data-studio-clipped') !== (clipped && rect.width <= right - left)) {
				changed.push(chip);
			}
			if (clipped && chip.dataset.tabId) hidden.push(chip.dataset.tabId);
		});
		setHiddenTabIds((prev) =>
			prev.length === hidden.length && prev.every((id, i) => id === hidden[i]) ? prev : hidden
		);
		if (stickyRightRef.current) setNewTabGroupWidth(stickyRightRef.current.offsetWidth);
		// Finish all geometry reads before changing any chip's visibility.
		container.toggleAttribute('data-tabs-at-end', atEnd);
		for (const chip of changed) chip.toggleAttribute('data-studio-clipped');
	}, [getVisibleSpan]);

	// Changes only when the chips themselves come or go, not on every update to
	// a tab's data, so the observer below is not rebuilt while an agent streams.
	const chipIdsKey = useMemo(
		() => (displayedUnifiedTabs ?? displayedTabs).map((t) => t.id).join('\n'),
		[displayedUnifiedTabs, displayedTabs]
	);

	// Resizing the strip always reveals the selection. A chip resize should only
	// restore a previously visible selection, not undo a deliberate scroll.
	const stripWidthRef = useRef<number | null>(null);
	const measureFrameRef = useRef(0);
	const scheduleMeasure = useCallback(() => {
		cancelAnimationFrame(measureFrameRef.current);
		measureFrameRef.current = requestAnimationFrame(measureHiddenTabs);
	}, [measureHiddenTabs]);
	useEventListener('scroll', scheduleMeasure, {
		target: tabBarRef.current,
		enabled: studio,
		passive: true,
	});
	const showOverflowMenu = studio && hiddenTabIds.length > 0;
	useLayoutEffect(() => {
		if (!studio || isPhone) return;
		const container = tabBarRef.current;
		if (!container) return;
		const chips = container.querySelectorAll<HTMLElement>(':scope > [data-tab-id]');
		const search = stickyLeftRef.current;
		const add = stickyRightRef.current;
		const overflow = container.querySelector<HTMLElement>(':scope > [data-studio-tab-overflow]');
		const selected = container.querySelector<HTMLElement>(
			':scope > [data-tab-id][aria-selected="true"]'
		);
		const label = selected?.querySelector<HTMLElement>('[data-tab-label]');
		const layout = () => {
			const width = container.clientWidth;
			if (search) container.style.setProperty('--studio-search-width', `${search.offsetWidth}px`);
			// Fit a whole number of readable chips between the sticky groups.
			// First check whether we can drop the hidden-count control entirely.
			if (chips.length > 3 && search && add instanceof HTMLElement) {
				const gap = parseFloat(getComputedStyle(container).columnGap);
				const room = width - search.offsetWidth - add.offsetWidth - gap;
				// Keep the slot count independent of the title. Spend the extra
				// allowance only on text that needs it, not a short selected tab.
				const allowance = activeChipId ? 52 : 0;
				const minSlot = 112 + gap;
				const needsMenu = chips.length * minSlot + allowance > room;
				const span = needsMenu && overflow ? room - overflow.offsetWidth - gap : room;
				const slots = Math.max(1, Math.min(chips.length, Math.floor((span - allowance) / minSlot)));
				const share = span / slots - gap;
				// Measure the label, not its flexible trailing space. Otherwise
				// every resize feeds the last allocation back into the next one.
				// Include the close control, gap and border. DOM text widths
				// are integer pixels, but a fractional overflow still ellipsizes.
				const natural = label ? label.offsetLeft + label.scrollWidth + 25 : share;
				const extra =
					slots > 1
						? Math.min(allowance, Math.max(0, ((natural - share) * slots) / (slots - 1)))
						: 0;
				const chipWidth = Math.max(0, (span - extra) / slots - gap);
				container.style.setProperty('--studio-active-width', `${chipWidth + extra}px`);
				container.style.setProperty('--studio-packed-width', `${chipWidth}px`);
			}
			setIsOverflowing(container.scrollWidth > width);
			if (
				stripWidthRef.current !== width ||
				(selected && !selected.hasAttribute('data-studio-clipped'))
			) {
				stripWidthRef.current = width;
				revealTab(activeChipId);
			}
			scheduleMeasure();
		};
		// When the count appears or disappears, repack before reveal measures
		// the new strip. Waiting for ResizeObserver lets the natural-width
		// chips briefly put the count back, oscillating at the fit threshold.
		layout();
		let observer: ResizeObserver | undefined;
		if (typeof ResizeObserver !== 'undefined') {
			const resizeObserver = new ResizeObserver(layout);
			resizeObserver.observe(container);
			chips.forEach((chip) => resizeObserver.observe(chip));
			if (search) resizeObserver.observe(search);
			if (add) resizeObserver.observe(add);
			if (overflow) resizeObserver.observe(overflow);
			observer = resizeObserver;
		}
		return () => {
			cancelAnimationFrame(measureFrameRef.current);
			observer?.disconnect();
			container.style.removeProperty('--studio-packed-width');
			container.style.removeProperty('--studio-active-width');
			container.style.removeProperty('--studio-search-width');
			container.removeAttribute('data-tabs-at-end');
		};
	}, [studio, isPhone, chipIdsKey, activeChipId, showOverflowMenu, scheduleMeasure, revealTab]);

	// The overflow button narrows the visible span when it appears: measure
	// again against it, and keep the active tab clear of it.
	useLayoutEffect(() => {
		if (!showOverflowMenu) return;
		revealTab(activeChipId);
		measureHiddenTabs();
	}, [showOverflowMenu, activeChipId, revealTab, measureHiddenTabs]);

	// The hidden tabs, named exactly as their chips name them.
	const overflowItems = useMemo<StudioTabOverflowItem[]>(() => {
		if (!showOverflowMenu) return [];
		const labelOf = (ut: UnifiedTab): string => {
			switch (ut.type) {
				case 'ai':
					return getTabDisplayName(ut.data, sessionAgentSessionId);
				case 'file':
					return ut.data.customName || fileTabDisplayNames.get(ut.id) || ut.data.name;
				case 'terminal':
					return getTerminalTabDisplayName(ut.data, terminalIndexById.get(ut.id) ?? 0);
				case 'browser':
					return getBrowserTabLabel(ut.data);
				case 'sketch':
					return getSketchTabLabel(ut.data);
				case 'group':
					return ut.data.name;
			}
		};
		return hiddenTabIds.flatMap((id) => {
			if (displayedUnifiedTabs) {
				const unifiedTab = displayedUnifiedTabs.find((ut) => ut.id === id);
				return unifiedTab
					? [
							{
								id,
								label: labelOf(unifiedTab),
								unread:
									unifiedTab.type === 'group'
										? collectLeafTabRefs(unifiedTab.data.layout).some(
												(ref) =>
													ref.type === 'ai' &&
													tabs.some((tab) => tab.id === ref.id && tab.hasUnread)
											)
										: unifiedTab.type === 'ai' && !!unifiedTab.data.hasUnread,
							},
						]
					: [];
			}
			const tab = displayedTabs.find((t) => t.id === id);
			return tab
				? [{ id, label: getTabDisplayName(tab, sessionAgentSessionId), unread: !!tab.hasUnread }]
				: [];
		});
	}, [
		showOverflowMenu,
		hiddenTabIds,
		displayedUnifiedTabs,
		displayedTabs,
		tabs,
		sessionAgentSessionId,
		fileTabDisplayNames,
		terminalIndexById,
	]);

	// Picking a hidden tab does what clicking its chip does, then brings the
	// chip into view (clear of the sticky groups, which scrollIntoView ignores).
	const handleOverflowSelect = useCallback(
		(tabId: string) => {
			if (!displayedUnifiedTabs) {
				onTabSelect(tabId);
			} else {
				const unifiedTab = displayedUnifiedTabs.find((ut) => ut.id === tabId);
				if (!unifiedTab) return;
				switch (unifiedTab.type) {
					case 'ai':
						onTabSelect(tabId);
						break;
					case 'file':
						onFileTabSelect?.(tabId);
						break;
					case 'terminal':
						onTerminalTabSelect?.(tabId);
						break;
					case 'browser':
						onBrowserTabSelect?.(tabId);
						break;
					case 'group':
						onGroupSelect?.(tabId);
						break;
				}
			}
			requestAnimationFrame(() => revealTab(tabId));
		},
		[
			displayedUnifiedTabs,
			onTabSelect,
			onFileTabSelect,
			onTerminalTabSelect,
			onBrowserTabSelect,
			onGroupSelect,
			revealTab,
		]
	);

	/** Render a separator bar between inactive tabs */
	const separator = (
		<div
			className="w-px h-4 self-center shrink-0"
			data-tab-separator
			style={{ backgroundColor: theme.colors.border }}
		/>
	);

	/** Build shared props that are common across AI tab instances (unified and legacy) */
	const buildAITabProps = (
		tab: AITab,
		isActive: boolean,
		isFirstTab: boolean,
		isLastTab: boolean,
		shortcutHint: number | null,
		originalIndex: number,
		totalTabs: number,
		useUnifiedReorder: boolean
	) => ({
		tab,
		tabId: tab.id,
		isActive,
		theme,
		sessionId,
		sessionAgentSessionId,
		canClose: true,
		onSelect: onTabSelect,
		onClose: onTabClose,
		onDragStart: handleDragStart,
		onDragOver: handleDragOver,
		onDragEnd: handleDragEnd,
		onDrop: handleDrop,
		isDragging: draggingTabId === tab.id,
		isDragOver: dragOverTabId === tab.id,
		onRename: handleRenameRequest,
		onStar: onTabStar && canStarTab(tab) ? onTabStar : undefined,
		onMarkUnread: onTabMarkUnread || undefined,
		onPreviewContinuity: onPreviewContinuity || undefined,
		onMergeWith: onMergeWith || undefined,
		onSendToAgent: onSendToAgent || undefined,
		onSummarizeAndContinue: onSummarizeAndContinue || undefined,
		onCopyContext: onCopyContext || undefined,
		onExportHtml: onExportHtml || undefined,
		onSnooze: onSnooze || undefined,
		onPublishGist: onPublishGist && ghCliAvailable ? onPublishGist : undefined,
		onMoveToFirst:
			!isFirstTab && (useUnifiedReorder ? onUnifiedTabReorder : onTabReorder)
				? handleMoveToFirst
				: undefined,
		onMoveToLast:
			!isLastTab && (useUnifiedReorder ? onUnifiedTabReorder : onTabReorder)
				? handleMoveToLast
				: undefined,
		isFirstTab,
		isLastTab,
		shortcutHint,
		hasDraft: hasDraft(tab),
		registerRef: (el: HTMLDivElement | null) => registerTabRef(tab.id, el),
		onCloseAllTabs,
		onCloseOtherTabs: onCloseOtherTabs ? handleTabCloseOther : undefined,
		onCloseTabsLeft: onCloseTabsLeft ? handleTabCloseLeft : undefined,
		onCloseTabsRight: onCloseTabsRight ? handleTabCloseRight : undefined,
		totalTabs,
		tabIndex: originalIndex,
	});

	if (studio && isPhone) {
		const allMobileItems: Array<{
			id: string;
			kind: 'ai' | 'file' | 'browser' | 'terminal';
			label: string;
			isActive: boolean;
			isBusy?: boolean;
			hasUnread?: boolean;
			canClose: boolean;
			onSelect: () => void;
			onClose?: () => void;
		}> = [];

		if (unifiedTabs && unifiedTabs.length > 0) {
			for (const ut of unifiedTabs) {
				if (ut.type === 'ai') {
					allMobileItems.push({
						id: ut.id,
						kind: 'ai',
						label: getTabDisplayName(ut.data),
						isActive: isUnifiedTabActive(
							ut,
							activeTabId,
							activeFileTabId,
							activeBrowserTabId,
							activeTerminalTabId,
							inputMode,
							activeGroupId
						),
						isBusy: ut.data.state === 'busy',
						hasUnread: ut.data.hasUnread,
						canClose: tabs.length > 1,
						onSelect: () => onTabSelect(ut.id),
						onClose: () => onTabClose(ut.id),
					});
				} else if (ut.type === 'file') {
					allMobileItems.push({
						id: ut.id,
						kind: 'file',
						label: fileTabDisplayNames.get(ut.id) ?? ut.data.name,
						isActive: ut.id === activeFileTabId,
						canClose: Boolean(onFileTabClose),
						onSelect: () => onFileTabSelect?.(ut.id),
						onClose: onFileTabClose ? () => onFileTabClose(ut.id) : undefined,
					});
				} else if (ut.type === 'browser') {
					allMobileItems.push({
						id: ut.id,
						kind: 'browser',
						label: getBrowserTabLabel(ut.data),
						isActive: ut.id === activeBrowserTabId,
						canClose: Boolean(onBrowserTabClose),
						onSelect: () => onBrowserTabSelect?.(ut.id),
						onClose: onBrowserTabClose ? () => onBrowserTabClose(ut.id) : undefined,
					});
				} else if (ut.type === 'terminal') {
					allMobileItems.push({
						id: ut.id,
						kind: 'terminal',
						label: getTerminalTabDisplayName(ut.data, terminalIndexById.get(ut.id) ?? 0),
						isActive: ut.id === activeTerminalTabId && inputMode === 'terminal',
						canClose: Boolean(onTerminalTabClose),
						onSelect: () => onTerminalTabSelect?.(ut.id),
						onClose: onTerminalTabClose ? () => onTerminalTabClose(ut.id) : undefined,
					});
				}
			}
		} else {
			for (const tab of tabs) {
				allMobileItems.push({
					id: tab.id,
					kind: 'ai',
					label: getTabDisplayName(tab),
					isActive: tab.id === activeTabId && !activeFileTabId,
					isBusy: tab.state === 'busy',
					hasUnread: tab.hasUnread,
					canClose: tabs.length > 1,
					onSelect: () => onTabSelect(tab.id),
					onClose: () => onTabClose(tab.id),
				});
			}
		}

		const activeMobileItem = allMobileItems.find((item) => item.isActive) ?? allMobileItems[0];
		const filteredMobileItems = mobileTabFilter.trim()
			? allMobileItems.filter((item) =>
					item.label.toLowerCase().includes(mobileTabFilter.trim().toLowerCase())
				)
			: allMobileItems;
		const unreadCount = allMobileItems.filter((item) => item.hasUnread && !item.isActive).length;

		return (
			<>
				<div
					ref={tabBarRef}
					data-tour="tab-bar"
					data-studio-mobile-tab-switcher
					className="flex items-center justify-between gap-2 px-3 py-1.5 border-b shrink-0"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
				>
					{leadingSlot && <div className="shrink-0 flex items-center">{leadingSlot}</div>}
					<button
						type="button"
						onClick={() => {
							setMobileTabFilter('');
							setMobileTabSheetOpen(true);
						}}
						data-testid="studio-mobile-tab-trigger"
						className="flex-1 min-w-0 min-h-[36px] px-2.5 py-1 rounded-lg flex items-center gap-2 text-left transition-colors active:bg-white/10"
						style={{
							backgroundColor: `${theme.colors.textMain}08`,
							color: theme.colors.textMain,
						}}
						aria-label={`Switch tab: ${activeMobileItem?.label ?? 'New Session'}`}
						aria-haspopup="dialog"
						aria-expanded={mobileTabSheetOpen}
					>
						<span className="flex-1 text-xs-plus font-medium truncate">
							{activeMobileItem?.label ?? 'New Session'}
						</span>
						{allMobileItems.length > 1 && (
							<span
								className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-2xs font-medium tabular-nums shrink-0"
								style={{
									backgroundColor:
										unreadCount > 0 ? `${theme.colors.accent}22` : `${theme.colors.textMain}0E`,
									color: unreadCount > 0 ? theme.colors.accent : theme.colors.textDim,
								}}
							>
								{allMobileItems.length}
							</span>
						)}
						<ChevronDown
							className="w-3.5 h-3.5 shrink-0 opacity-65"
							style={{ color: theme.colors.textDim }}
						/>
					</button>

					<button
						type="button"
						onClick={onNewTab}
						aria-label="New tab"
						title="New tab"
						className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors active:bg-white/10"
						style={{ color: theme.colors.textDim }}
					>
						<Plus className="w-4 h-4" />
					</button>
				</div>

				<PhoneBottomSheet
					open={mobileTabSheetOpen}
					onClose={() => setMobileTabSheetOpen(false)}
					theme={theme}
					ariaLabel="Open tabs"
					title="Open Tabs"
					subtitle={`${allMobileItems.length} tab${allMobileItems.length === 1 ? '' : 's'}`}
					scrimArmMs={0}
					maxHeight="76dvh"
					testId="studio-mobile-tab-sheet"
				>
					<div className="px-3 py-2.5 flex flex-col gap-2">
						{allMobileItems.length > 3 && (
							<div
								className="flex items-center gap-2 px-3 py-2 rounded-xl border"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								<Search className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
								<input
									type="text"
									value={mobileTabFilter}
									onChange={(e) => setMobileTabFilter(e.target.value)}
									placeholder="Filter tabs..."
									className="flex-1 bg-transparent outline-none text-sm"
									style={{ color: theme.colors.textMain }}
								/>
							</div>
						)}

						<button
							type="button"
							onClick={() => {
								setMobileTabSheetOpen(false);
								onNewTab();
							}}
							className="w-full min-h-[44px] px-3 py-2 rounded-xl border flex items-center gap-2.5 text-sm font-medium transition-colors active:bg-white/10"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.accent,
								backgroundColor: `${theme.colors.accent}0E`,
							}}
						>
							<Plus className="w-4 h-4 shrink-0" />
							<span>New tab</span>
						</button>

						<div className="flex flex-col gap-0.5">
							{filteredMobileItems.map((item) => (
								<div
									key={item.id}
									className="flex items-center gap-1 rounded-xl transition-colors"
									style={{
										backgroundColor: item.isActive ? `${theme.colors.textMain}0E` : 'transparent',
									}}
								>
									<button
										type="button"
										onClick={() => {
											setMobileTabSheetOpen(false);
											item.onSelect();
										}}
										className="flex-1 min-w-0 min-h-[48px] px-3 py-2 flex items-center gap-2.5 text-left outline-none active:bg-white/10 rounded-xl"
										style={{ color: theme.colors.textMain }}
									>
										{item.isBusy ? (
											<span
												className="w-2 h-2 rounded-full animate-pulse shrink-0"
												style={{ backgroundColor: theme.colors.warning }}
											/>
										) : item.hasUnread ? (
											<span
												className="w-2 h-2 rounded-full shrink-0"
												style={{ backgroundColor: theme.colors.accent }}
											/>
										) : item.isActive ? (
											<Check
												className="w-3.5 h-3.5 shrink-0"
												style={{ color: theme.colors.accent }}
											/>
										) : (
											<span className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
										)}
										<span
											className={`flex-1 text-sm truncate ${item.isActive ? 'font-semibold' : 'font-normal'}`}
										>
											{item.label}
										</span>
									</button>
									{item.canClose && item.onClose && (
										<button
											type="button"
											onClick={() => item.onClose?.()}
											aria-label={`Close ${item.label}`}
											title={`Close ${item.label}`}
											className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors active:bg-white/10"
											style={{ color: theme.colors.textDim }}
										>
											<X className="w-4 h-4" />
										</button>
									)}
								</div>
							))}
						</div>
					</div>
				</PhoneBottomSheet>
			</>
		);
	}

	return (
		<div
			ref={tabBarRef}
			role="tablist"
			aria-label="Open tabs"
			className="chrome-sheen flex items-end gap-0.5 pt-2 border-b overflow-x-auto overflow-y-hidden no-scrollbar transition-shadow duration-150"
			data-tour="tab-bar"
			// Accept a tiled pane's title-bar drag dropped onto the bar background to
			// promote it back to a standalone tab. Chip reorder is unaffected (it
			// targets sibling chips).
			onDragOver={handleBarDragOver}
			onDrop={handleBarDrop}
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
		>
			{/* Sticky left: search + unread filter. It paints an opaque background so
			    scrolling tabs pass underneath, so it has to carry the bar's own sheen
			    and reach the bar's top edge (-mt-2 cancels the container's pt-2, and
			    pt-2 puts the icons back where they were). Without that it reads as a
			    flat patch with a gradient strip floating above it. */}
			<div
				ref={stickyLeftRef}
				className="chrome-sheen sticky left-0 flex items-center shrink-0 -mt-2 pt-2 pl-2 pr-1 gap-1 self-stretch"
				style={{ backgroundColor: theme.colors.bgSidebar, zIndex: 5 }}
			>
				{onOpenTabSearch && (
					<SearchPopover
						theme={theme}
						onSearchTabs={onOpenTabSearch}
						onSearchMessages={onOpenOutputSearch ?? onOpenTabSearch}
						tabSwitcherKeys={tabShortcuts.tabSwitcher?.keys ?? ['Alt', 'Meta', 't']}
						searchOutputKeys={shortcuts.searchOutput?.keys ?? ['Meta', 'f']}
						onSearchAllAgents={openRecall}
						searchAllAgentsKeys={shortcuts.recall?.keys}
						openTabCount={unifiedTabs?.length ?? tabs.length}
						onShowSnoozedTabs={openSnoozedTabs}
						snoozedTabCount={snoozedTabCount}
						onShowSketchBooks={sketchBookAvailable ? openSketchBooks : undefined}
					/>
				)}
				<button
					type="button"
					onClick={toggleUnreadFilter}
					aria-label={showUnreadOnly ? 'Show all tabs' : 'Filter unread tabs'}
					aria-pressed={showUnreadOnly}
					className="relative flex items-center justify-center w-6 h-6 rounded transition-colors"
					// Styling hook only (studio.css): Studio hides the filter until it is on.
					data-tab-unread-filter={showUnreadOnly ? 'on' : 'off'}
					style={{
						color: showUnreadOnly ? theme.colors.accentForeground : theme.colors.textDim,
						backgroundColor: showUnreadOnly ? theme.colors.accent : undefined,
					}}
					title={
						showUnreadOnly
							? `Showing unread only (${formatShortcutKeys(tabShortcuts.filterUnreadTabs?.keys ?? ['Meta', 'u'])})`
							: `Filter unread tabs (${formatShortcutKeys(tabShortcuts.filterUnreadTabs?.keys ?? ['Meta', 'u'])})`
					}
				>
					<Bell className="w-4 h-4" />
					{hasUnreadVisibleTab(tabs) && (
						<div
							className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full"
							style={{ backgroundColor: theme.colors.error }}
						/>
					)}
				</button>
				{leadingSlot && (
					<span
						aria-hidden="true"
						className="mx-0.5 h-4 w-px shrink-0"
						style={{ backgroundColor: theme.colors.border }}
					/>
				)}
				{leadingSlot}
			</div>

			{/* Empty state when filter is on but no unread tabs (only for an owned agent;
				a scoped window with no owned agent renders a plain empty tab area) */}
			{showUnreadOnly &&
				ownsActiveAgent &&
				(displayedUnifiedTabs ? displayedUnifiedTabs.length === 0 : displayedTabs.length === 0) && (
					<div
						className="flex items-center px-3 py-1.5 text-xs italic shrink-0 self-center mb-1"
						style={{ color: theme.colors.textDim }}
					>
						No unread or draft tabs
					</div>
				)}

			{/* Tab rendering - unified mode (AI + file + terminal tabs) */}
			{displayedUnifiedTabs
				? displayedUnifiedTabs.map((unifiedTab, index) => {
						const isActive = isUnifiedTabActive(
							unifiedTab,
							activeTabId,
							activeFileTabId,
							activeBrowserTabId,
							activeTerminalTabId,
							inputMode,
							activeGroupId,
							activeSketchTabId
						);
						const prevTab = index > 0 ? displayedUnifiedTabs[index - 1] : null;
						const isPrevActive = prevTab
							? isUnifiedTabActive(
									prevTab,
									activeTabId,
									activeFileTabId,
									activeBrowserTabId,
									activeTerminalTabId,
									inputMode,
									activeGroupId,
									activeSketchTabId
								)
							: false;

						const originalIndex = allTabs.findIndex((ut) => ut.id === unifiedTab.id);
						const showSeparator = index > 0 && !isActive && !isPrevActive;
						const isFirstTab = originalIndex === 0;
						const isLastTab = originalIndex === allTabs.length - 1;
						// When the unread filter is active, jump shortcuts (Cmd+N / Cmd+0) operate on
						// the filtered list - so hints must reflect the displayed position, not the
						// underlying unifiedTabs index.
						const isLastDisplayed = index === displayedUnifiedTabs.length - 1;
						const shortcutHint = showUnreadOnly
							? getShortcutHint(index, isLastDisplayed, useCmd0AsLastTab)
							: getShortcutHint(originalIndex, isLastTab, useCmd0AsLastTab);

						if (unifiedTab.type === 'ai') {
							return (
								<React.Fragment key={unifiedTab.id}>
									{showSeparator && separator}
									<AITabComponent
										{...buildAITabProps(
											unifiedTab.data,
											isActive,
											isFirstTab,
											isLastTab,
											shortcutHint,
											originalIndex,
											allTabs.length,
											true
										)}
									/>
								</React.Fragment>
							);
						} else if (unifiedTab.type === 'file') {
							const fileTab = unifiedTab.data;
							return (
								<React.Fragment key={unifiedTab.id}>
									{showSeparator && separator}
									<FileTab
										tab={fileTab}
										isActive={isActive}
										theme={theme}
										onSelect={onFileTabSelect || (() => {})}
										onClose={onFileTabClose || (() => {})}
										onDragStart={handleDragStart}
										onDragOver={handleDragOver}
										onDragEnd={handleDragEnd}
										onDrop={handleDrop}
										isDragging={draggingTabId === fileTab.id}
										isDragOver={dragOverTabId === fileTab.id}
										registerRef={(el) => registerTabRef(fileTab.id, el)}
										onRename={onFileTabRename}
										onSnooze={onSnooze || undefined}
										onPublishGist={ghCliAvailable ? onPublishFileGist : undefined}
										onMoveToFirst={
											!isFirstTab && onUnifiedTabReorder ? handleMoveToFirst : undefined
										}
										onMoveToLast={!isLastTab && onUnifiedTabReorder ? handleMoveToLast : undefined}
										isFirstTab={isFirstTab}
										isLastTab={isLastTab}
										onCloseOtherTabs={onCloseOtherTabs ? handleTabCloseOther : undefined}
										onCloseTabsLeft={onCloseTabsLeft ? handleTabCloseLeft : undefined}
										onCloseTabsRight={onCloseTabsRight ? handleTabCloseRight : undefined}
										totalTabs={allTabs.length}
										tabIndex={originalIndex}
										colorBlindMode={colorBlindMode}
										shortcutHint={shortcutHint}
										sshRemoteId={sshRemoteId}
										displayName={fileTabDisplayNames.get(fileTab.id)}
									/>
								</React.Fragment>
							);
						} else if (unifiedTab.type === 'terminal') {
							const terminalTab = unifiedTab.data;
							const terminalIndex = terminalIndexById.get(unifiedTab.id) ?? 0;
							return (
								<React.Fragment key={unifiedTab.id}>
									{showSeparator && separator}
									<TerminalTabItem
										tab={terminalTab}
										terminalIndex={terminalIndex >= 0 ? terminalIndex : 0}
										isActive={isActive}
										theme={theme}
										onSelect={onTerminalTabSelect || (() => {})}
										onClose={onTerminalTabClose || (() => {})}
										onRename={onTerminalTabRename}
										onDragStart={handleDragStart}
										onDragOver={handleDragOver}
										onDragEnd={handleDragEnd}
										onDrop={handleDrop}
										isDragging={draggingTabId === terminalTab.id}
										isDragOver={dragOverTabId === terminalTab.id}
										registerRef={(el) => registerTabRef(terminalTab.id, el)}
										onSnooze={onSnooze || undefined}
										onMoveToFirst={
											!isFirstTab && onUnifiedTabReorder ? handleMoveToFirst : undefined
										}
										onMoveToLast={!isLastTab && onUnifiedTabReorder ? handleMoveToLast : undefined}
										isFirstTab={isFirstTab}
										isLastTab={isLastTab}
										onCloseOtherTabs={onCloseOtherTabs ? handleTabCloseOther : undefined}
										onCloseTabsLeft={onCloseTabsLeft ? handleTabCloseLeft : undefined}
										onCloseTabsRight={onCloseTabsRight ? handleTabCloseRight : undefined}
										onCopyBuffer={onCopyTerminalBuffer}
										onPublishBufferGist={ghCliAvailable ? onPublishTerminalBufferGist : undefined}
										onSendBufferToAgent={onSendTerminalBufferToAgent}
										onConfigureStartupCommand={onTerminalTabConfigureStartupCommand}
										totalTabs={allTabs.length}
										tabIndex={originalIndex}
										shortcutHint={shortcutHint}
									/>
								</React.Fragment>
							);
						} else if (unifiedTab.type === 'browser') {
							const browserTab = unifiedTab.data;
							return (
								<React.Fragment key={unifiedTab.id}>
									{showSeparator && separator}
									<BrowserTabItem
										tab={browserTab}
										isActive={isActive}
										theme={theme}
										onSelect={onBrowserTabSelect || (() => {})}
										onClose={onBrowserTabClose || (() => {})}
										onRename={onBrowserTabRename}
										onResetName={onBrowserTabResetName}
										onDragStart={handleDragStart}
										onDragOver={handleDragOver}
										onDragEnd={handleDragEnd}
										onDrop={handleDrop}
										isDragging={draggingTabId === browserTab.id}
										isDragOver={dragOverTabId === browserTab.id}
										registerRef={(el) => registerTabRef(browserTab.id, el)}
										onSnooze={onSnooze || undefined}
										onMoveToFirst={
											!isFirstTab && onUnifiedTabReorder ? handleMoveToFirst : undefined
										}
										onMoveToLast={!isLastTab && onUnifiedTabReorder ? handleMoveToLast : undefined}
										isFirstTab={isFirstTab}
										isLastTab={isLastTab}
										onCloseOtherTabs={onCloseOtherTabs ? handleTabCloseOther : undefined}
										onCloseTabsLeft={onCloseTabsLeft ? handleTabCloseLeft : undefined}
										onCloseTabsRight={onCloseTabsRight ? handleTabCloseRight : undefined}
										onCopyContent={onCopyBrowserContent}
										onSendContentToAgent={onSendBrowserContentToAgent}
										totalTabs={allTabs.length}
										tabIndex={originalIndex}
										shortcutHint={shortcutHint}
									/>
								</React.Fragment>
							);
						} else if (unifiedTab.type === 'sketch') {
							const sketchTab = unifiedTab.data;
							return (
								<React.Fragment key={unifiedTab.id}>
									{showSeparator && separator}
									<SketchTabItem
										tab={sketchTab}
										isActive={isActive}
										theme={theme}
										onSelect={(tabId) => sessionId && selectSketchTabInSession(sessionId, tabId)}
										onClose={(tabId) => sessionId && closeSketchTabInSession(sessionId, tabId)}
										onRename={(tabId) => sessionId && requestSketchTabRename(sessionId, tabId)}
										onDragStart={handleDragStart}
										onDragOver={handleDragOver}
										onDragEnd={handleDragEnd}
										onDrop={handleDrop}
										isDragging={draggingTabId === sketchTab.id}
										isDragOver={dragOverTabId === sketchTab.id}
										registerRef={(el) => registerTabRef(sketchTab.id, el)}
										onSnooze={onSnooze || undefined}
										onMoveToFirst={
											!isFirstTab && onUnifiedTabReorder ? handleMoveToFirst : undefined
										}
										onMoveToLast={!isLastTab && onUnifiedTabReorder ? handleMoveToLast : undefined}
										isFirstTab={isFirstTab}
										isLastTab={isLastTab}
										onCloseOtherTabs={onCloseOtherTabs ? handleTabCloseOther : undefined}
										onCloseTabsLeft={onCloseTabsLeft ? handleTabCloseLeft : undefined}
										onCloseTabsRight={onCloseTabsRight ? handleTabCloseRight : undefined}
										totalTabs={allTabs.length}
										tabIndex={originalIndex}
										shortcutHint={shortcutHint}
									/>
								</React.Fragment>
							);
						} else if (unifiedTab.type === 'group') {
							// A tiled group is one unified tab: render its chip inline at its order
							// position (so navigation, indexing, and display all agree). Only the
							// window that owns this agent shows the interactive chip.
							if (!ownsActiveAgent) return null;
							return (
								<React.Fragment key={unifiedTab.id}>
									{showSeparator && separator}
									<GroupTabChip
										group={unifiedTab.data}
										isActive={isActive}
										theme={theme}
										onSelect={(groupId) => onGroupSelect?.(groupId)}
										onRename={onGroupRename}
										onSetEmoji={onGroupSetEmoji}
										onBreakApart={onGroupBreakApart}
										onClose={onGroupClose}
										// Same handler the tab items use: the modal it opens resolves the
										// id's kind for itself, so a group needs no separate entry point.
										onSnooze={onSnooze || undefined}
										onDragStart={handleDragStart}
										onDragOver={handleDragOver}
										onDragEnd={handleDragEnd}
										onDrop={handleDrop}
										isDragging={draggingTabId === unifiedTab.id}
										isDragOver={dragOverTabId === unifiedTab.id}
										registerRef={(el) => registerTabRef(unifiedTab.id, el)}
										onMoveToFirst={
											!isFirstTab && onUnifiedTabReorder ? handleMoveToFirst : undefined
										}
										onMoveToLast={!isLastTab && onUnifiedTabReorder ? handleMoveToLast : undefined}
										isFirstTab={isFirstTab}
										isLastTab={isLastTab}
									/>
								</React.Fragment>
							);
						}
						return null;
					})
				: /* Legacy mode - AI tabs only */
					displayedTabs.map((tab, index) => {
						const isActive = tab.id === activeTabId && !activeFileTabId;
						const prevTab = index > 0 ? displayedTabs[index - 1] : null;
						const isPrevActive = prevTab?.id === activeTabId && !activeFileTabId;
						const originalIndex = tabs.findIndex((t) => t.id === tab.id);
						const showSeparator = index > 0 && !isActive && !isPrevActive;
						const isFirstTab = originalIndex === 0;
						const isLastTab = originalIndex === tabs.length - 1;
						// Legacy mode: displayedTabs is the filtered list when unread filter is on.
						const isLastDisplayed = index === displayedTabs.length - 1;
						const shortcutHint = showUnreadOnly
							? getShortcutHint(index, isLastDisplayed, useCmd0AsLastTab)
							: getShortcutHint(originalIndex, isLastTab, useCmd0AsLastTab);

						return (
							<React.Fragment key={tab.id}>
								{showSeparator && separator}
								<AITabComponent
									{...buildAITabProps(
										tab,
										isActive,
										isFirstTab,
										isLastTab,
										shortcutHint,
										originalIndex,
										tabs.length,
										false
									)}
								/>
							</React.Fragment>
						);
					})}

			{/* Tab group chips render inline within the unified tab loop above (each
			    tiled group is a first-class `group` unified tab, ordered by its ref in
			    unifiedTabOrder), so no separate append here. */}

			{/* Trailing plugin actions are host-rendered controls, never tab chips. */}
			<PluginUiItemsSlot surface="tabBar" className="shrink-0 self-center mb-1" />

			{/* Studio: "+N" opens a menu of the tabs the strip cannot show. It sits
			    directly before the "+" group (the strip's last child) and pins
			    itself to that group's left edge. */}
			{showOverflowMenu && overflowItems.length > 0 && (
				<StudioTabOverflowMenu
					theme={theme}
					items={overflowItems}
					stickyRight={newTabGroupWidth}
					onSelect={handleOverflowSelect}
				/>
			)}

			{/* Dedicated dev-site chip for running dev servers on this agent */}
			<DevServerTabChips
				sessionId={sessionId}
				theme={theme}
				activeBrowserTabId={activeBrowserTabId}
				onBrowserTabSelect={onBrowserTabSelect}
			/>

			{/* New tab button + popover */}
			<NewTabPopover
				theme={theme}
				onNewTab={onNewTab}
				onNewFileTab={onNewFileTab}
				onNewBrowserTab={onNewBrowserTab}
				onNewTerminalTab={onNewTerminalTab}
				newTabKeys={tabShortcuts.newTab?.keys ?? ['Meta', 't']}
				fileTabKeys={tabShortcuts.newFileTab?.keys ?? ['Alt', 'n']}
				browserTabKeys={tabShortcuts.newBrowserTab?.keys ?? ['Meta', 'b']}
				terminalKeys={shortcuts.toggleMode?.keys ?? ['Meta', 'j']}
				onNewSketchBook={sketchBookAvailable && sessionId ? handleNewSketchBook : undefined}
				sketchBookKeys={shortcuts.newSketchBook?.keys}
				isOverflowing={isOverflowing}
				stickyRef={stickyRightRef}
			/>

			{/* Shows where the view sits in an overflowing strip, so tabs hidden past
			    either edge are not a secret. Studio's hidden-tab menu says that by name
			    instead. -ml-0.5 cancels the bar's gap-0.5, which would otherwise hand
			    the rail's zero-width anchor a gap of its own. */}
			{!studio && (
				<ScrollPositionRail
					scrollRef={tabBarRef}
					insetStartRef={stickyLeftRef}
					insetEndRef={stickyRightRef}
					color={theme.colors.accent}
					className="-ml-0.5"
				/>
			)}
		</div>
	);
}

export const TabBar = memo(TabBarInner);
