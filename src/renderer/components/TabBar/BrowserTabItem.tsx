import React, { useCallback, memo, useMemo, useState, useEffect } from 'react';
import {
	Globe,
	Clipboard,
	ArrowRightCircle,
	Check,
	Pencil,
	RotateCcw,
	VenetianMask,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { BrowserTab } from '../../../shared/browserPage';
import { safeClipboardWrite } from '../../utils/clipboard';
import { getBrowserTabLabel } from '../../utils/browserTabPersistence';
import { getTabKindColor } from './tabBarUtils';
import { useSettingsStore } from '../../stores/settingsStore';
import { TabChipShell } from './TabChipShell';
import {
	TabOverlayDivider,
	TabOverlayMenu,
	TabOverlayMenuItem,
	TabStandardOverlayActions,
} from './TabOverlayMenu';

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
	const showBrowserTabDomain = useSettingsStore((s) => s.showBrowserTabDomain);

	const label = useMemo(() => getBrowserTabLabel(tab), [tab]);
	const host = useMemo(() => getBrowserTabHost(tab.url), [tab.url]);

	useEffect(() => {
		setFaviconFailed(false);
	}, [tab.favicon]);

	const handleDoubleClick = useCallback(() => onRename?.(tab.id), [onRename, tab.id]);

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

	const hasContentActions = !!(onCopyContent || onSendContentToAgent);
	const hasSnoozeOrMove = !!(
		onSnooze ||
		(onMoveToFirst && !isFirstTab) ||
		(onMoveToLast && !isLastTab)
	);

	return (
		<TabChipShell
			tabId={tab.id}
			isActive={isActive}
			theme={theme}
			title={tab.url || label}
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
				<TabOverlayMenu
					theme={theme}
					onClose={closeOverlay}
					minWidth="13.75rem"
					maxWidth="20rem"
					allowWrap
					header={
						<div className="px-3 py-2 border-b" style={{ borderColor: theme.colors.border }}>
							<div
								className="text-xs font-medium truncate"
								style={{ color: theme.colors.textMain }}
							>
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
					}
				>
					{onRename && (
						<TabOverlayMenuItem icon={Pencil} label="Rename" onClick={() => onRename(tab.id)} />
					)}

					{onResetName && tab.customTitle && (
						<TabOverlayMenuItem
							icon={RotateCcw}
							label="Reset Name"
							title="Clear the custom name and let the website set the tab title again"
							onClick={() => onResetName(tab.id)}
						/>
					)}

					{onRename && <TabOverlayDivider />}

					<TabStandardOverlayActions
						tabId={tab.id}
						onSnooze={onSnooze}
						onMoveToFirst={onMoveToFirst}
						onMoveToLast={onMoveToLast}
						isFirstTab={isFirstTab}
						isLastTab={isLastTab}
						dividerBeforeMove={false}
						betweenMoveAndClose={
							hasContentActions && (
								<>
									{hasSnoozeOrMove && <TabOverlayDivider />}
									{onCopyContent && (
										<TabOverlayMenuItem
											icon={Clipboard}
											label="Content: Copy to Clipboard"
											onClick={() => onCopyContent(tab.id)}
										/>
									)}
									{onSendContentToAgent && (
										<TabOverlayMenuItem
											icon={ArrowRightCircle}
											label="Content: Send to Agent"
											onClick={() => onSendContentToAgent(tab.id)}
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
		</TabChipShell>
	);
});
