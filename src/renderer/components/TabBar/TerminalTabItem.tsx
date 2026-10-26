import React, { useCallback, memo, useMemo } from 'react';
import {
	X,
	Pencil,
	Terminal,
	ChevronsLeft,
	Clock,
	ChevronsRight,
	Clipboard,
	ArrowRightCircle,
	Share2,
	Play,
	RotateCw,
} from 'lucide-react';
import type { TerminalTab, Theme } from '../../types';
import { getTerminalTabDisplayName } from '../../utils/terminalTabHelpers';
import { useTabHoverOverlay } from '../../hooks/tabs/useTabHoverOverlay';
import { safeClipboardWrite } from '../../utils/clipboard';
import { LongPressable } from '../shared/LongPressable';
import { TabOverlayPortal } from './TabOverlayPortal';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTabStore } from '../../stores/tabStore';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { captureException } from '../../utils/sentry';
import { ShortcutHint, shortcutSuffix } from '../ui/ShortcutHint';
import { TabWindowMenuItem } from './TabWindowMenuItem';

/**
 * Props for the TerminalTabItem component.
 * Similar to FileTabProps but tailored for terminal tab rendering.
 */
export interface TerminalTabItemProps {
	tab: TerminalTab;
	/** Zero-based index among terminal tabs only (for display name generation) */
	terminalIndex: number;
	isActive: boolean;
	theme: Theme;
	onSelect: (tabId: string) => void;
	onClose: (tabId: string) => void;
	onRename?: (tabId: string) => void;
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
	/** Copy the full terminal buffer to the clipboard. */
	onCopyBuffer?: (tabId: string) => void;
	/** Publish the terminal buffer as a GitHub Gist. */
	onPublishBufferGist?: (tabId: string) => void;
	/** Send the terminal buffer to another agent. */
	onSendBufferToAgent?: (tabId: string) => void;
	/** Open the startup-command configuration modal for this tab. */
	onConfigureStartupCommand?: (tabId: string) => void;
	totalTabs?: number;
	tabIndex?: number;
	shortcutHint?: number | null;
}

/**
 * Individual terminal tab component.
 * Shows a Terminal icon with state-color indicator, the tab display name,
 * an optional exit-code badge, and a hover overlay with tab management actions.
 */
export const TerminalTabItem = memo(function TerminalTabItem({
	tab,
	terminalIndex,
	isActive,
	theme,
	onSelect,
	onClose,
	onRename,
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
	onCopyBuffer,
	onPublishBufferGist,
	onSendBufferToAgent,
	onConfigureStartupCommand,
	totalTabs,
	tabIndex,
	shortcutHint,
}: TerminalTabItemProps) {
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
	const coworkingEnabled = useSettingsStore((s) => s.encoreFeatures?.coworking ?? false);
	const coworkingPillId =
		coworkingEnabled && typeof tab.coworkingId === 'number' ? `term:${tab.coworkingId}` : null;
	const handleCoworkingPillClick = useCallback(
		async (e: React.MouseEvent) => {
			if (!coworkingPillId) return;
			e.stopPropagation();
			if (await safeClipboardWrite(coworkingPillId)) {
				flashCopiedToClipboard();
				return;
			}
			// safeClipboardWrite has already tried every path it has (browser API,
			// host bridge, execCommand) and swallowed their errors, so the cause is
			// gone by the time we get here. All that is left to report is that the
			// copy never landed; capture that so a clipboard broken for this pill
			// still shows up in production instead of failing silently.
			void captureException(new Error('clipboard write refused'), {
				extra: { context: 'TerminalTabItem.copyCoworkingId', coworkingPillId },
			});
		},
		[coworkingPillId]
	);
	const restartTerminalTab = useTabStore((s) => s.restartTerminalTab);

	const handleRestartClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			restartTerminalTab(tab.id);
		},
		[restartTerminalTab, tab.id]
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

	const handleDoubleClick = useCallback(() => {
		onRename?.(tab.id);
	}, [onRename, tab.id]);

	const handleCloseClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onClose(tab.id);
		},
		[onClose, tab.id]
	);

	// A tap selects, on any tab. Touch has no hover, so the action overlay opens
	// on a LONG-PRESS instead (the chip is a LongPressable below). Mouse/keyboard
	// unchanged.
	const handleTabSelect = useCallback(() => {
		onSelect(tab.id);
	}, [onSelect, tab.id]);
	const handleTabDragStart = useCallback(
		(e: React.DragEvent) => onDragStart(tab.id, e),
		[onDragStart, tab.id]
	);
	const handleTabDragOver = useCallback(
		(e: React.DragEvent) => onDragOver(tab.id, e),
		[onDragOver, tab.id]
	);
	const handleTabDrop = useCallback((e: React.DragEvent) => onDrop(tab.id, e), [onDrop, tab.id]);

	// Overlay action handlers
	const handleRenameClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onRename?.(tab.id);
			setOverlayOpen(false);
		},
		[onRename, tab.id, setOverlayOpen]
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
	const handleCopyBufferClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onCopyBuffer?.(tab.id);
			setOverlayOpen(false);
		},
		[onCopyBuffer, tab.id, setOverlayOpen]
	);
	const handlePublishBufferGistClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onPublishBufferGist?.(tab.id);
			setOverlayOpen(false);
		},
		[onPublishBufferGist, tab.id, setOverlayOpen]
	);
	const handleSendBufferToAgentClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onSendBufferToAgent?.(tab.id);
			setOverlayOpen(false);
		},
		[onSendBufferToAgent, tab.id, setOverlayOpen]
	);
	const handleConfigureStartupCommandClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onConfigureStartupCommand?.(tab.id);
			setOverlayOpen(false);
		},
		[onConfigureStartupCommand, tab.id, setOverlayOpen]
	);

	// Determine icon state color
	const iconColor = useMemo(() => {
		if (tab.state === 'idle') return theme.colors.success;
		if (tab.state === 'busy') return theme.colors.warning;
		if (tab.state === 'exited') {
			return (tab.exitCode ?? 0) !== 0 ? theme.colors.error : theme.colors.textDim;
		}
		return theme.colors.textDim;
	}, [tab.state, tab.exitCode, theme.colors]);

	const displayName = useMemo(
		() => getTerminalTabDisplayName(tab, terminalIndex),
		[tab, terminalIndex]
	);

	const hoverBgColor = theme.mode === 'light' ? 'rgba(0, 0, 0, 0.06)' : 'rgba(255, 255, 255, 0.08)';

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
			title={
				(tab.cwd ? `${tab.shellType} - ${tab.cwd}` : tab.shellType) +
				(tab.startupCommand ? `\nStartup: ${tab.startupCommand}` : '')
			}
			onClick={handleTabSelect}
			onFocus={handleMouseEnter}
			onBlur={() => {
				// Don't close overlay if user is interacting with it (e.g. clicking a button)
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
			onDoubleClick={handleDoubleClick}
			onMouseDown={handleMouseDown}
			onMouseEnter={handleMouseEnter}
			onMouseLeave={handleMouseLeave}
			draggable
			onDragStart={handleTabDragStart}
			onDragOver={handleTabDragOver}
			onDragEnd={onDragEnd}
			onDrop={handleTabDrop}
		>
			{/* Shortcut hint badge */}
			{shortcutHint !== null && shortcutHint !== undefined && (
				<span
					className="w-4 h-4 flex items-center justify-center rounded text-2xs font-medium shrink-0 opacity-50"
					style={{ backgroundColor: theme.colors.border, color: theme.colors.textMain }}
				>
					{shortcutHint}
				</span>
			)}

			{/* Terminal icon with state color */}
			<Terminal className="w-3.5 h-3.5 shrink-0" style={{ color: iconColor }} />

			{/* Startup command marker - signals the tab will auto-run a command on
				 next PTY spawn. Subtle accent-colored Play icon next to the terminal icon. */}
			{tab.startupCommand && (
				<Play
					className="w-3 h-3 shrink-0"
					style={{ color: theme.colors.accent, opacity: 0.85 }}
					aria-label={`Startup command: ${tab.startupCommand}`}
				/>
			)}

			{/* Tab display name */}
			<span
				data-tab-label
				className="text-xs font-medium whitespace-nowrap"
				style={{ color: isActive ? theme.colors.textMain : theme.colors.textDim }}
			>
				{displayName}
			</span>

			{/* Coworking id pill - agents address terminals via this id (e.g. "term:3"). Click to copy. */}
			{coworkingPillId && (
				<button
					type="button"
					onClick={handleCoworkingPillClick}
					className="px-1 py-px rounded text-3xs font-mono shrink-0 transition-colors hover:bg-white/10"
					title={`Coworking id - click to copy "${coworkingPillId}"`}
					style={{
						backgroundColor: theme.colors.bgActivity,
						color: theme.colors.textDim,
						border: `1px solid ${theme.colors.border}`,
					}}
				>
					{coworkingPillId}
				</button>
			)}

			{/* Exit code badge - only when exited with non-zero code */}
			{tab.state === 'exited' && (tab.exitCode ?? 0) !== 0 && (
				<span
					className="px-1 rounded text-3xs font-semibold shrink-0"
					style={{
						backgroundColor: theme.colors.error + '30',
						color: theme.colors.error,
						paddingTop: '2px',
						paddingBottom: '2px',
					}}
				>
					{tab.exitCode}
				</span>
			)}

			{/* Restart button - only for an exited terminal, so the tab is recoverable
				 (e.g. after an SSH drop) instead of being a dead husk. */}
			{tab.state === 'exited' && (
				<button
					onClick={handleRestartClick}
					className="p-0.5 rounded hover:bg-white/10 transition-colors shrink-0"
					title="Restart terminal"
				>
					<RotateCw className="w-3 h-3" style={{ color: theme.colors.accent }} />
				</button>
			)}

			{/* Close button - visible on hover or active */}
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

			{/* Hover / long-press overlay with tab actions - a portal (anchored popover
			    on desktop, bottom sheet on a phone) */}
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
					className="shadow-xl overflow-hidden whitespace-nowrap"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderLeft: `1px solid ${theme.colors.border}`,
						borderRight: `1px solid ${theme.colors.border}`,
						borderBottom: `1px solid ${theme.colors.border}`,
						borderBottomLeftRadius: '8px',
						borderBottomRightRadius: '8px',
						minWidth: '12.5rem',
					}}
				>
					<div className="p-1">
						{/* Rename */}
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

						{/* Startup Command */}
						{onConfigureStartupCommand && (
							<button
								onClick={handleConfigureStartupCommandClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
								title={
									tab.startupCommand
										? `Current: ${tab.startupCommand}`
										: 'Configure a command to run when this terminal starts'
								}
							>
								<Play className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Startup Command…
							</button>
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

						{/* Move to First/Last */}
						{(onMoveToFirst || onMoveToLast) && (
							<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
						)}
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
								<ChevronsRight className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Move to Last Position
								{tabShortcuts.moveTabToEnd && (
									<ShortcutHint keys={tabShortcuts.moveTabToEnd.keys} theme={theme} />
								)}
							</button>
						)}

						{/* Buffer actions - operate on the terminal's full scrollback */}
						{(onCopyBuffer || onSendBufferToAgent || onPublishBufferGist) && (
							<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
						)}

						{onCopyBuffer && (
							<button
								onClick={handleCopyBufferClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Clipboard className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Buffer: Copy to Clipboard
							</button>
						)}

						{onSendBufferToAgent && (
							<button
								onClick={handleSendBufferToAgentClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<ArrowRightCircle className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Buffer: Send to Agent
							</button>
						)}

						{onPublishBufferGist && (
							<button
								onClick={handlePublishBufferGistClick}
								className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Share2 className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
								Buffer: Publish as GitHub Gist
							</button>
						)}

						{/* Close actions */}
						<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />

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
