import React, { useCallback, memo, useMemo, useState, useEffect } from 'react';
import {
	Globe,
	X,
	ChevronsLeft,
	Clock,
	ChevronsRight,
	Clipboard,
	ArrowRightCircle,
	Check,
	Pencil,
	RotateCcw,
	VenetianMask,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { BrowserTab } from '../../../shared/browserPage';
import { useTabHoverOverlay } from '../../hooks/tabs/useTabHoverOverlay';
import { safeClipboardWrite } from '../../utils/clipboard';
import { LongPressable } from '../shared/LongPressable';
import { TabOverlayPortal } from './TabOverlayPortal';
import { getBrowserTabLabel } from '../../utils/browserTabPersistence';
import { getTabKindColor } from './tabBarUtils';
import { useSettingsStore } from '../../stores/settingsStore';
import { ShortcutHint, shortcutSuffix } from '../ui/ShortcutHint';
import { TabWindowMenuItem } from './TabWindowMenuItem';

export interface BrowserTabItemProps {
	tab: BrowserTab;
	isActive: boolean;
	theme: Theme;
	onSelect: (tabId: string) => void;
	onClose: (tabId: string) => void;
	/** Open the rename dialog for this tab. */
	onRename?: (tabId: string) => void;
	/** Clear the user-assigned name, letting the website set the title again. */
	onResetName?: (tabId: string) => void;
	onDragStart: (tabId: string, e: React.DragEvent) => void;
	onDragOver: (tabId: string, e: React.DragEvent) => void;
	onDragEnd: (e: React.DragEvent) => void;
	onDrop: (tabId: string, e: React.DragEvent) => void;
	isDragging: boolean;
	isDragOver: boolean;
	registerRef?: (el: HTMLDivElement | null) => void;
	/** Park this tab until a chosen moment. Omitted when snoozing is unavailable. */
	onSnooze?: (tabId: string) => void;
	/** Move this tab to its tab window, or dock it from one (TW-11). Omit to hide the item. */
	onTabWindowMove?: (tabId: string) => void;
	onMoveToFirst?: (tabId: string) => void;
	onMoveToLast?: (tabId: string) => void;
	isFirstTab?: boolean;
	isLastTab?: boolean;
	onCloseOtherTabs?: (tabId: string) => void;
	onCloseTabsLeft?: (tabId: string) => void;
	onCloseTabsRight?: (tabId: string) => void;
	/** Copy the rendered text of the page to the clipboard. */
	onCopyContent?: (tabId: string) => void;
	/** Send the rendered text of the page to another agent. */
	onSendContentToAgent?: (tabId: string) => void;
	totalTabs?: number;
	tabIndex?: number;
	shortcutHint?: number | null;
}

function getBrowserTabHost(url: string): string | null {
	if (!url || url === 'about:blank') return null;

	try {
		const parsed = new URL(url);
		return parsed.host || parsed.protocol.replace(':', '');
	} catch {
		return null;
	}
}

export const BrowserTabItem = memo(function BrowserTabItem({
	tab,
	isActive,
	theme,
	onSelect,
	onClose,
	onRename,
	onResetName,
	onDragStart,
	onDragOver,
	onDragEnd,
	onDrop,
	isDragging,
	isDragOver,
	registerRef,
	onSnooze,
	onTabWindowMove,
	onMoveToFirst,
	onMoveToLast,
	isFirstTab,
	isLastTab,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
	onCopyContent,
	onSendContentToAgent,
	totalTabs,
	tabIndex,
	shortcutHint,
}: BrowserTabItemProps) {
	const [faviconFailed, setFaviconFailed] = useState(false);
	const [urlCopied, setUrlCopied] = useState(false);
	const {
		isHovered,
		overlayOpen,
		setOverlayOpen,
		overlayPosition,
		setOverlayRef,
		positionReady,
		setTabRef,
		openOverlay,
		handleMouseEnter,
		handleMouseLeave,
		overlayMouseEnter,
		overlayMouseLeave,
		isOverOverlayRef,
	} = useTabHoverOverlay({ registerRef });

	const tabShortcuts = useSettingsStore((s) => s.tabShortcuts);
	const showBrowserTabDomain = useSettingsStore((s) => s.showBrowserTabDomain);

	const label = useMemo(() => getBrowserTabLabel(tab), [tab]);
	const host = useMemo(() => getBrowserTabHost(tab.url), [tab.url]);
	const hoverBgColor = theme.mode === 'light' ? 'rgba(0, 0, 0, 0.06)' : 'rgba(255, 255, 255, 0.08)';

	useEffect(() => {
		setFaviconFailed(false);
	}, [tab.favicon]);

	const tabStyle = useMemo(
		() =>
			({
				borderTopLeftRadius: '6px',
				borderTopRightRadius: '6px',
				backgroundColor: isActive ? theme.colors.bgMain : isHovered ? hoverBgColor : 'transparent',
				borderTop: isActive ? `1px solid ${theme.colors.border}` : '1px solid transparent',
				borderLeft: isActive ? `1px solid ${theme.colors.border}` : '1px solid transparent',
				borderRight: isActive ? `1px solid ${theme.colors.border}` : '1px solid transparent',
				borderBottom: isActive ? `1px solid ${theme.colors.bgMain}` : '1px solid transparent',
				marginBottom: isActive ? '-1px' : '0',
				zIndex: isActive ? 1 : 0,
				'--tw-ring-color': isDragOver ? theme.colors.accent : 'transparent',
			}) as React.CSSProperties,
		[
			isActive,
			isHovered,
			isDragOver,
			theme.colors.bgMain,
			theme.colors.border,
			theme.colors.accent,
			hoverBgColor,
		]
	);

	const handleMouseDown = useCallback(
		(e: React.MouseEvent) => {
			if (e.button === 1) {
				e.preventDefault();
				onClose(tab.id);
			}
		},
		[onClose, tab.id]
	);

	// A tap selects, on any tab. Touch has no hover, so the action overlay opens
	// on a LONG-PRESS instead (the chip is a LongPressable below). Mouse/keyboard
	// unchanged.
	const handleTabSelect = useCallback(() => {
		onSelect(tab.id);
	}, [onSelect, tab.id]);
	const handleDoubleClick = useCallback(() => onRename?.(tab.id), [onRename, tab.id]);
	const handleRenameClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onRename?.(tab.id);
			setOverlayOpen(false);
		},
		[onRename, tab.id, setOverlayOpen]
	);
	const handleResetNameClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onResetName?.(tab.id);
			setOverlayOpen(false);
		},
		[onResetName, tab.id, setOverlayOpen]
	);
	const handleTabDragStart = useCallback(
		(e: React.DragEvent) => onDragStart(tab.id, e),
		[onDragStart, tab.id]
	);
	const handleTabDragOver = useCallback(
		(e: React.DragEvent) => onDragOver(tab.id, e),
		[onDragOver, tab.id]
	);
	const handleTabDrop = useCallback((e: React.DragEvent) => onDrop(tab.id, e), [onDrop, tab.id]);

	const handleCloseClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onClose(tab.id);
		},
		[onClose, tab.id]
	);
	const handleSnoozeClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onSnooze?.(tab.id);
			setOverlayOpen(false);
		},
		[onSnooze, tab.id, setOverlayOpen]
	);

	// Tab Windows (TW-11): pop out from an app window, dock from a tab window.
	// The overlay closes first: the tab is about to leave this strip.
	const handleTabWindowClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			setOverlayOpen(false);
			onTabWindowMove?.(tab.id);
		},
		[onTabWindowMove, tab.id, setOverlayOpen]
	);

	const handleMoveToFirstClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onMoveToFirst?.(tab.id);
			setOverlayOpen(false);
		},
		[onMoveToFirst, tab.id, setOverlayOpen]
	);
	const handleMoveToLastClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onMoveToLast?.(tab.id);
			setOverlayOpen(false);
		},
		[onMoveToLast, tab.id, setOverlayOpen]
	);
	const handleCloseTabClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onClose(tab.id);
			setOverlayOpen(false);
		},
		[onClose, tab.id, setOverlayOpen]
	);
	const handleCloseOtherTabsClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onSelect(tab.id);
			onCloseOtherTabs?.(tab.id);
			setOverlayOpen(false);
		},
		[onSelect, onCloseOtherTabs, tab.id, setOverlayOpen]
	);
	const handleCloseTabsLeftClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onSelect(tab.id);
			onCloseTabsLeft?.(tab.id);
			setOverlayOpen(false);
		},
		[onSelect, onCloseTabsLeft, tab.id, setOverlayOpen]
	);
	const handleCloseTabsRightClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onSelect(tab.id);
			onCloseTabsRight?.(tab.id);
			setOverlayOpen(false);
		},
		[onSelect, onCloseTabsRight, tab.id, setOverlayOpen]
	);
	const handleCopyContentClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onCopyContent?.(tab.id);
			setOverlayOpen(false);
		},
		[onCopyContent, tab.id, setOverlayOpen]
	);
	const handleSendContentToAgentClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onSendContentToAgent?.(tab.id);
			setOverlayOpen(false);
		},
		[onSendContentToAgent, tab.id, setOverlayOpen]
	);
	const handleCopyUrlClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			const url = tab.url || 'about:blank';
			void safeClipboardWrite(url).then((copied) => {
				if (!copied) {
					console.error('Failed to copy URL: clipboard unavailable');
					return;
				}
				setUrlCopied(true);
				setTimeout(() => setUrlCopied(false), 1500);
			});
		},
		[tab.url]
	);

	return (
		<LongPressable
			innerRef={setTabRef}
			onLongPress={openOverlay}
			data-tab-id={tab.id}
			tabIndex={0}
			role="tab"
			aria-selected={isActive}
			className={`
				relative flex items-center gap-1.5 px-3 py-1.5 cursor-pointer
				transition-all duration-150 select-none shrink-0 outline-none
				${isDragging ? 'opacity-50' : ''}
				${isDragOver ? 'ring-2 ring-inset' : ''}
			`}
			style={tabStyle}
			title={tab.url || label}
			onClick={handleTabSelect}
			onDoubleClick={handleDoubleClick}
			onFocus={handleMouseEnter}
			onBlur={() => {
				if (isOverOverlayRef.current) return;
				handleMouseLeave();
				setOverlayOpen(false);
			}}
			onKeyDown={(e) => {
				if (e.key === 'Enter' || e.key === ' ') {
					e.preventDefault();
					handleTabSelect();
				}
			}}
			onMouseDown={handleMouseDown}
			onMouseEnter={handleMouseEnter}
			onMouseLeave={handleMouseLeave}
			draggable
			onDragStart={handleTabDragStart}
			onDragOver={handleTabDragOver}
			onDragEnd={onDragEnd}
			onDrop={handleTabDrop}
		>
			{shortcutHint !== null && shortcutHint !== undefined && (
				<span
					className="w-4 h-4 flex items-center justify-center rounded text-2xs font-medium shrink-0 opacity-50"
					style={{ backgroundColor: theme.colors.border, color: theme.colors.textMain }}
				>
					{shortcutHint}
				</span>
			)}

			{tab.favicon && !faviconFailed ? (
				<img
					src={tab.favicon}
					alt=""
					aria-hidden="true"
					className="w-3.5 h-3.5 shrink-0 rounded-sm object-contain"
					onError={() => setFaviconFailed(true)}
				/>
			) : (
				<Globe
					className="w-3.5 h-3.5 shrink-0"
					style={{ color: getTabKindColor('browser', theme) }}
				/>
			)}

			<span
				data-tab-label
				className="text-xs font-medium whitespace-nowrap"
				style={{ color: isActive ? theme.colors.textMain : theme.colors.textDim }}
			>
				{label}
			</span>

			{tab.ephemeral && (
				<span
					className="shrink-0 flex items-center"
					title="Incognito tab - browsing data is kept in memory only and discarded when the app closes"
				>
					<VenetianMask className="w-3 h-3" style={{ color: theme.colors.textDim }} />
				</span>
			)}

			{showBrowserTabDomain && host && host !== label && (
				<span
					className="px-1 rounded text-3xs font-semibold leading-none shrink-0"
					style={{
						backgroundColor: theme.colors.border,
						color: theme.colors.textDim,
						paddingTop: '2px',
						paddingBottom: '2px',
					}}
				>
					{host}
				</span>
			)}

			{(isHovered || isActive) && (
				<button
					onClick={handleCloseClick}
					data-tab-close
					className="p-0.5 rounded hover:bg-white/10 transition-colors shrink-0"
					title={`Close tab${shortcutSuffix(tabShortcuts.closeTab?.keys)}`}
				>
					<X className="w-3 h-3" style={{ color: theme.colors.textDim }} />
				</button>
			)}

			{/* Hover / long-press overlay - a portal (anchored popover on desktop,
			    bottom sheet on a phone) */}
			<TabOverlayPortal
				open={overlayOpen}
				position={overlayPosition}
				positionReady={positionReady}
				setOverlayRef={setOverlayRef}
				onMouseEnter={overlayMouseEnter}
				onMouseLeave={overlayMouseLeave}
				onClose={() => setOverlayOpen(false)}
				theme={theme}
			>
				<div
					className="shadow-xl overflow-hidden"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderLeft: `1px solid ${theme.colors.border}`,
						borderRight: `1px solid ${theme.colors.border}`,
						borderBottom: `1px solid ${theme.colors.border}`,
						borderBottomLeftRadius: '8px',
						borderBottomRightRadius: '8px',
						minWidth: '13.75rem',
						maxWidth: '20rem',
					}}
				>
					<div className="px-3 py-2 border-b" style={{ borderColor: theme.colors.border }}>
						<div className="text-xs font-medium truncate" style={{ color: theme.colors.textMain }}>
							{label}
						</div>
						<div className="flex items-center gap-1.5 mt-0.5 min-w-0">
							<button
								type="button"
								onClick={handleCopyUrlClick}
								className="shrink-0 p-0.5 rounded hover:bg-white/10 transition-colors"
								title={urlCopied ? 'Copied!' : 'Copy URL'}
								aria-label={urlCopied ? 'URL copied' : 'Copy URL'}
							>
								{urlCopied ? (
									<Check
										className="w-3 h-3"
										style={{ color: theme.colors.success || theme.colors.textDim }}
									/>
								) : (
									<Clipboard className="w-3 h-3" style={{ color: theme.colors.textDim }} />
								)}
							</button>
							<button
								type="button"
								onClick={handleCopyUrlClick}
								className="text-xs-plus truncate min-w-0 flex-1 text-left hover:underline"
								style={{ color: theme.colors.textDim }}
								title={urlCopied ? 'Copied!' : `${tab.url || 'about:blank'} (click to copy)`}
							>
								{tab.url || 'about:blank'}
							</button>
						</div>
					</div>

					<div className="p-1">
						{onRename && (
							<button
								onClick={handleRenameClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Pencil className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Rename
							</button>
						)}

						{onResetName && tab.customTitle && (
							<button
								onClick={handleResetNameClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
								title="Clear the custom name and let the website set the tab title again"
							>
								<RotateCcw className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Reset Name
							</button>
						)}

						{onRename && (
							<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
						)}

						{onSnooze && (
							<button
								onClick={handleSnoozeClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs transition-colors hover:bg-white/10"
								style={{ color: theme.colors.textMain }}
							>
								<Clock className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Snooze Tab
								{tabShortcuts.snoozeTab && (
									<ShortcutHint keys={tabShortcuts.snoozeTab.keys} theme={theme} />
								)}
							</button>
						)}

						{onTabWindowMove && <TabWindowMenuItem theme={theme} onClick={handleTabWindowClick} />}

						{(onMoveToFirst || onMoveToLast) && (
							<>
								{onMoveToFirst && !isFirstTab && (
									<button
										onClick={handleMoveToFirstClick}
										className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
										style={{ color: theme.colors.textMain }}
									>
										<ChevronsLeft className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
										Move to First Position
										{tabShortcuts.moveTabToStart && (
											<ShortcutHint keys={tabShortcuts.moveTabToStart.keys} theme={theme} />
										)}
									</button>
								)}
								{onMoveToLast && !isLastTab && (
									<button
										onClick={handleMoveToLastClick}
										className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
										style={{ color: theme.colors.textMain }}
									>
										<ChevronsRight
											className="w-3.5 h-3.5"
											style={{ color: theme.colors.textDim }}
										/>
										Move to Last Position
										{tabShortcuts.moveTabToEnd && (
											<ShortcutHint keys={tabShortcuts.moveTabToEnd.keys} theme={theme} />
										)}
									</button>
								)}
								<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
							</>
						)}

						{/* Content actions - operate on the rendered text of the page */}
						{onCopyContent && (
							<button
								onClick={handleCopyContentClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Clipboard className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Content: Copy to Clipboard
							</button>
						)}

						{onSendContentToAgent && (
							<button
								onClick={handleSendContentToAgentClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<ArrowRightCircle className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Content: Send to Agent
							</button>
						)}

						{(onCopyContent || onSendContentToAgent) && (
							<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
						)}

						<button
							onClick={handleCloseTabClick}
							className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
							style={{ color: theme.colors.textMain }}
						>
							<X className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
							Close Tab
							{tabShortcuts.closeTab && (
								<ShortcutHint keys={tabShortcuts.closeTab.keys} theme={theme} />
							)}
						</button>

						{onCloseOtherTabs && (
							<button
								onClick={handleCloseOtherTabsClick}
								className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs transition-colors ${
									totalTabs === 1 ? 'opacity-40 cursor-default' : 'hover:bg-white/10'
								}`}
								style={{ color: theme.colors.textMain }}
								disabled={totalTabs === 1}
							>
								<X className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Close Other Tabs
								{tabShortcuts.closeOtherTabs && (
									<ShortcutHint keys={tabShortcuts.closeOtherTabs.keys} theme={theme} />
								)}
							</button>
						)}

						{onCloseTabsLeft && (
							<button
								onClick={handleCloseTabsLeftClick}
								className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs transition-colors ${
									tabIndex === 0 ? 'opacity-40 cursor-default' : 'hover:bg-white/10'
								}`}
								style={{ color: theme.colors.textMain }}
								disabled={tabIndex === 0}
							>
								<ChevronsLeft className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Close Tabs to Left
								{tabShortcuts.closeTabsLeft && (
									<ShortcutHint keys={tabShortcuts.closeTabsLeft.keys} theme={theme} />
								)}
							</button>
						)}

						{onCloseTabsRight && (
							<button
								onClick={handleCloseTabsRightClick}
								className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs transition-colors ${
									tabIndex === (totalTabs ?? 1) - 1
										? 'opacity-40 cursor-default'
										: 'hover:bg-white/10'
								}`}
								style={{ color: theme.colors.textMain }}
								disabled={tabIndex === (totalTabs ?? 1) - 1}
							>
								<ChevronsRight className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Close Tabs to Right
								{tabShortcuts.closeTabsRight && (
									<ShortcutHint keys={tabShortcuts.closeTabsRight.keys} theme={theme} />
								)}
							</button>
						)}
					</div>
				</div>
			</TabOverlayPortal>
		</LongPressable>
	);
});
