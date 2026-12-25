import React, { useCallback, memo, useMemo } from 'react';
import {
	Pencil,
	Terminal,
	Clipboard,
	ArrowRightCircle,
	Share2,
	Play,
	RotateCw,
} from 'lucide-react';
import type { TerminalTab, Theme } from '../../types';
import { getTerminalTabDisplayName, terminalTabComputer } from '../../utils/terminalTabHelpers';
import { safeClipboardWrite } from '../../utils/clipboard';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTabStore } from '../../stores/tabStore';
import { flashCopiedToClipboard } from '../../utils/flashCopiedToClipboard';
import { captureException } from '../../utils/sentry';
import { TerminalComputerBadge } from '../ui/TerminalComputerBadge';
import { TabChipShell } from './TabChipShell';
import {
	TabOverlayDivider,
	TabOverlayMenu,
	TabOverlayMenuItem,
	TabStandardOverlayActions,
} from './TabOverlayMenu';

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
	onDragEnd: () => void;
	onDrop: (tabId: string, e: React.DragEvent) => void;
	isDragging: boolean;
	isDragOver: boolean;
	registerRef?: (el: HTMLDivElement | null) => void;
	/** Park this tab until a chosen moment. Omitted when snoozing is unavailable. */
	onSnooze?: (tabId: string) => void;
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

	const handleDoubleClick = useCallback(() => {
		onRename?.(tab.id);
	}, [onRename, tab.id]);

	const iconColor = useMemo(() => {
		if (tab.state === 'idle') return theme.colors.success;
		if (tab.state === 'busy') return theme.colors.warning;
		if (tab.state === 'exited') {
			return (tab.exitCode ?? 0) !== 0 ? theme.colors.error : theme.colors.textDim;
		}
		return theme.colors.textDim;
	}, [tab.state, tab.exitCode, theme.colors]);

	const computer = terminalTabComputer(tab);
	const displayName = useMemo(
		() => getTerminalTabDisplayName(tab, terminalIndex),
		[tab, terminalIndex]
	);

	const hasBufferActions = !!(onCopyBuffer || onSendBufferToAgent || onPublishBufferGist);

	return (
		<TabChipShell
			tabId={tab.id}
			isActive={isActive}
			theme={theme}
			title={
				(computer ? `On ${computer}\n` : '') +
				(tab.cwd ? `${tab.shellType} - ${tab.cwd}` : tab.shellType) +
				(tab.startupCommand ? `\nStartup: ${tab.startupCommand}` : '')
			}
			onSelect={onSelect}
			onClose={onClose}
			onDoubleClick={handleDoubleClick}
			openOverlayOnFocus
			onDragStart={onDragStart}
			onDragOver={onDragOver}
			onDragEnd={onDragEnd}
			onDrop={onDrop}
			isDragging={isDragging}
			isDragOver={isDragOver}
			registerRef={registerRef}
			shortcutHint={shortcutHint}
			renderOverlay={(closeOverlay) => (
				<TabOverlayMenu theme={theme} onClose={closeOverlay} minWidth="12.5rem">
					{onRename && (
						<TabOverlayMenuItem icon={Pencil} label="Rename" onClick={() => onRename(tab.id)} />
					)}

					{onConfigureStartupCommand && (
						<TabOverlayMenuItem
							icon={Play}
							label="Startup Command…"
							title={
								tab.startupCommand
									? `Current: ${tab.startupCommand}`
									: 'Configure a command to run when this terminal starts'
							}
							onClick={() => onConfigureStartupCommand(tab.id)}
						/>
					)}

					<TabStandardOverlayActions
						tabId={tab.id}
						onSnooze={onSnooze}
						onMoveToFirst={onMoveToFirst}
						onMoveToLast={onMoveToLast}
						isFirstTab={isFirstTab}
						isLastTab={isLastTab}
						betweenMoveAndClose={
							hasBufferActions && (
								<>
									<TabOverlayDivider />
									{onCopyBuffer && (
										<TabOverlayMenuItem
											icon={Clipboard}
											label="Buffer: Copy to Clipboard"
											onClick={() => onCopyBuffer(tab.id)}
										/>
									)}
									{onSendBufferToAgent && (
										<TabOverlayMenuItem
											icon={ArrowRightCircle}
											label="Buffer: Send to Agent"
											onClick={() => onSendBufferToAgent(tab.id)}
										/>
									)}
									{onPublishBufferGist && (
										<TabOverlayMenuItem
											icon={Share2}
											label="Buffer: Publish as GitHub Gist"
											onClick={() => onPublishBufferGist(tab.id)}
										/>
									)}
								</>
							)
						}
						onClose={onClose}
						onSelect={onSelect}
						onCloseOtherTabs={onCloseOtherTabs}
						onCloseTabsLeft={onCloseTabsLeft}
						onCloseTabsRight={onCloseTabsRight}
						totalTabs={totalTabs}
						tabIndex={tabIndex}
					/>
				</TabOverlayMenu>
			)}
		>
			<Terminal className="w-3.5 h-3.5 shrink-0" style={{ color: iconColor }} />

			{tab.startupCommand && (
				<Play
					className="w-3 h-3 shrink-0"
					style={{ color: theme.colors.accent, opacity: 0.85 }}
					aria-label={`Startup command: ${tab.startupCommand}`}
				/>
			)}

			<span
				data-tab-label
				className="text-xs font-medium whitespace-nowrap"
				style={{ color: isActive ? theme.colors.textMain : theme.colors.textDim }}
			>
				{displayName}
			</span>

			<TerminalComputerBadge computer={computer} theme={theme} />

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
		</TabChipShell>
	);
});
