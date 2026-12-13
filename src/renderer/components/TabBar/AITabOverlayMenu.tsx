import React, { memo } from 'react';
import {
	Copy,
	Edit2,
	Eye,
	Star,
	Link,
	Link2,
	Mail,
	GitMerge,
	ArrowRightCircle,
	Minimize2,
	Download,
	Clipboard,
	Share2,
	Clock,
} from 'lucide-react';
import type { AITab, Theme } from '../../types';
import { buildSessionDeepLink } from '../../../shared/deep-link-urls';
import { useSettingsStore } from '../../stores/settingsStore';
import { hasThinkingEntries } from '../../utils/contextExtractor';
import type { CopyContextOptions } from '../../hooks/tabs/useTabExportHandlers';
import {
	TabOverlayDivider,
	TabOverlayMenu,
	TabOverlayMenuItem,
	TabStandardOverlayActions,
} from './TabOverlayMenu';

export interface AITabOverlayMenuProps {
	tab: AITab;
	tabId: string;
	sessionId?: string;
	theme: Theme;
	showCopied: 'sessionId' | 'deepLink' | false;
	totalTabs?: number;
	tabIndex?: number;
	onCloseOverlay: () => void;
	onCopySessionId: () => void;
	onCopyDeepLink: () => void;
	/** Present only while Prompt Links is available; absent hides the item. */
	onCreatePromptLink?: () => void;
	onSelect: (tabId: string) => void;
	onClose: (tabId: string) => void;
	onRename: (tabId: string) => void;
	onStar?: (tabId: string, starred: boolean) => void;
	onMarkUnread?: (tabId: string) => void;
	onMergeWith?: (tabId: string) => void;
	onSendToAgent?: (tabId: string) => void;
	onSummarizeAndContinue?: (tabId: string) => void;
	/** Read-only evidence preview of this tab (Context: Preview Continuity). */
	onPreviewContinuity?: (tabId: string) => void;
	onCopyContext?: (tabId: string, options?: CopyContextOptions) => void;
	onExportHtml?: (tabId: string) => void;
	onSnooze?: (tabId: string) => void;
	onPublishGist?: (tabId: string) => void;
	onMoveToFirst?: (tabId: string) => void;
	onMoveToLast?: (tabId: string) => void;
	onCloseOtherTabs?: (tabId: string) => void;
	onCloseTabsLeft?: (tabId: string) => void;
	onCloseTabsRight?: (tabId: string) => void;
}

/**
 * Overlay menu content for AI tabs.
 * Pure presentational - all handlers passed as props.
 */
export const AITabOverlayMenu = memo(function AITabOverlayMenu({
	tab,
	tabId,
	sessionId,
	theme,
	showCopied,
	totalTabs,
	tabIndex,
	onCloseOverlay,
	onCopySessionId,
	onCopyDeepLink,
	onCreatePromptLink,
	onSelect,
	onClose,
	onRename,
	onStar,
	onMarkUnread,
	onMergeWith,
	onSendToAgent,
	onSummarizeAndContinue,
	onPreviewContinuity,
	onCopyContext,
	onExportHtml,
	onSnooze,
	onPublishGist,
	onMoveToFirst,
	onMoveToLast,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
}: AITabOverlayMenuProps) {
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const tabShortcuts = useSettingsStore((s) => s.tabShortcuts);
	const logCount = tab.logs?.length ?? 0;

	const header = tab.agentSessionId ? (
		<div
			className="border-b"
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: theme.colors.border,
			}}
		>
			{tab.name && (
				<div className="px-3 py-2 text-sm font-medium" style={{ color: theme.colors.textMain }}>
					{tab.name}
				</div>
			)}
			<div className="px-3 py-2 text-2xs font-mono" style={{ color: theme.colors.textDim }}>
				{tab.agentSessionId}
			</div>
		</div>
	) : null;

	return (
		<TabOverlayMenu theme={theme} onClose={onCloseOverlay} header={header}>
			{tab.agentSessionId && (
				<TabOverlayMenuItem
					icon={Copy}
					label={showCopied === 'sessionId' ? 'Copied!' : 'Copy Session ID'}
					title={`Full ID: ${tab.agentSessionId}`}
					closeOnClick={false}
					onClick={onCopySessionId}
				/>
			)}

			{sessionId && (
				<TabOverlayMenuItem
					icon={Link}
					label={showCopied === 'deepLink' ? 'Copied!' : 'Copy Deep Link'}
					title={buildSessionDeepLink(sessionId, tabId)}
					closeOnClick={false}
					onClick={onCopyDeepLink}
				/>
			)}

			{sessionId && onCreatePromptLink && (
				<TabOverlayMenuItem
					icon={Link2}
					label="Create Prompt Link"
					data-testid="ai-tab-create-prompt-link"
					title="A maestro://run link that opens a new tab in this agent and sends a prompt"
					shortcutKeys={shortcuts.openPromptLinks?.keys}
					onClick={onCreatePromptLink}
				/>
			)}

			{tab.agentSessionId && (
				<TabOverlayMenuItem
					icon={Star}
					iconClassName={tab.starred ? 'fill-current' : undefined}
					iconColor={tab.starred ? theme.colors.warning : undefined}
					label={tab.starred ? 'Unstar Session' : 'Star Session'}
					shortcutKeys={shortcuts.toggleTabStar?.keys}
					closeOnClick={false}
					onClick={() => onStar?.(tabId, !tab.starred)}
				/>
			)}

			<TabOverlayMenuItem
				icon={Edit2}
				label="Rename Tab"
				shortcutKeys={tabShortcuts.renameTab?.keys}
				onClick={() => onRename(tabId)}
			/>

			{tab.agentSessionId && (
				<TabOverlayMenuItem
					icon={Mail}
					label="Mark as Unread"
					shortcutKeys={tabShortcuts.toggleTabUnread?.keys}
					onClick={() => onMarkUnread?.(tabId)}
				/>
			)}

			{onSnooze && (
				<TabOverlayMenuItem
					icon={Clock}
					label="Snooze Tab"
					shortcutKeys={tabShortcuts.snoozeTab?.keys}
					onClick={() => onSnooze(tabId)}
				/>
			)}

			{/* Export as HTML - last in the group: the one item with no shortcut, so the chords stay one block. */}
			{logCount >= 1 && onExportHtml && (
				<TabOverlayMenuItem
					icon={Download}
					label="Export as HTML"
					onClick={() => onExportHtml(tabId)}
				/>
			)}

			{(tab.agentSessionId || logCount >= 1) &&
				(onMergeWith ||
					onSendToAgent ||
					onSummarizeAndContinue ||
					onPreviewContinuity ||
					onCopyContext) && <TabOverlayDivider />}

			{logCount >= 1 && onCopyContext && (
				<TabOverlayMenuItem
					icon={Clipboard}
					label="Context: Copy to Clipboard"
					onClick={() => onCopyContext(tabId)}
				/>
			)}

			{onCopyContext && hasThinkingEntries(tab.logs) && (
				<TabOverlayMenuItem
					icon={Clipboard}
					label="Context: Copy with Reasoning"
					onClick={() => onCopyContext(tabId, { includeThinking: true })}
				/>
			)}

			{logCount >= 5 && onSummarizeAndContinue && (
				<TabOverlayMenuItem
					icon={Minimize2}
					label="Context: Compact"
					onClick={() => onSummarizeAndContinue(tabId)}
				/>
			)}

			{/* Context: Preview Continuity - read only, so it needs only one entry to read */}
			{logCount >= 1 && onPreviewContinuity && (
				<TabOverlayMenuItem
					icon={Eye}
					label="Context: Preview Continuity"
					onClick={() => onPreviewContinuity(tabId)}
				/>
			)}

			{logCount >= 1 && onMergeWith && (
				<TabOverlayMenuItem
					icon={GitMerge}
					label="Context: Merge Into"
					onClick={() => onMergeWith(tabId)}
				/>
			)}

			{logCount >= 1 && onSendToAgent && (
				<TabOverlayMenuItem
					icon={ArrowRightCircle}
					label="Context: Send to Agent"
					onClick={() => onSendToAgent(tabId)}
				/>
			)}

			{logCount >= 1 && onPublishGist && (
				<TabOverlayMenuItem
					icon={Share2}
					label="Context: Publish as GitHub Gist"
					onClick={() => onPublishGist(tabId)}
				/>
			)}

			<TabStandardOverlayActions
				tabId={tabId}
				onMoveToFirst={onMoveToFirst}
				onMoveToLast={onMoveToLast}
				onClose={onClose}
				disableCloseWhenSingle
				onSelect={onSelect}
				onCloseOtherTabs={onCloseOtherTabs}
				onCloseTabsLeft={onCloseTabsLeft}
				onCloseTabsRight={onCloseTabsRight}
				totalTabs={totalTabs}
				tabIndex={tabIndex}
			/>
		</TabOverlayMenu>
	);
});
