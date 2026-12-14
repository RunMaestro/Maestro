import React, { memo, useCallback } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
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
import { useSessionStore } from '../../stores/sessionStore';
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

interface TabTranscriptFlags {
	hasLogs: boolean;
	canSummarize: boolean;
	hasThinking: boolean;
}

const STORE_UNAVAILABLE = Symbol('store-unavailable');
type LiveTranscriptFlagsResult = TabTranscriptFlags | typeof STORE_UNAVAILABLE;

function transcriptFlagsEqual(a: LiveTranscriptFlagsResult, b: LiveTranscriptFlagsResult): boolean {
	if (a === b) return true;
	if (a === STORE_UNAVAILABLE || b === STORE_UNAVAILABLE) return false;
	return (
		a.hasLogs === b.hasLogs && a.canSummarize === b.canSummarize && a.hasThinking === b.hasThinking
	);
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
	// Subscribe narrowly to live transcript eligibility booleans only while this
	// overlay menu is mounted (open), with prop fallback for standalone tests.
	const selectLiveFlags = useCallback(
		(s: ReturnType<typeof useSessionStore.getState>): LiveTranscriptFlagsResult => {
			if (!sessionId) return STORE_UNAVAILABLE;
			const liveTab = s.sessions
				.find((item) => item.id === sessionId)
				?.aiTabs?.find((item) => item.id === tabId);
			if (!liveTab) return STORE_UNAVAILABLE;
			const logs = liveTab.logs;
			const count = logs?.length ?? 0;
			return {
				hasLogs: count >= 1,
				canSummarize: count >= 5,
				hasThinking: count >= 1 && hasThinkingEntries(logs),
			};
		},
		[sessionId, tabId]
	);
	const storeFlags = useStoreWithEqualityFn(useSessionStore, selectLiveFlags, transcriptFlagsEqual);
	const propLogCount = tab.logs?.length ?? 0;
	const hasLogs = storeFlags === STORE_UNAVAILABLE ? propLogCount >= 1 : storeFlags.hasLogs;
	const canSummarize =
		storeFlags === STORE_UNAVAILABLE ? propLogCount >= 5 : storeFlags.canSummarize;
	const hasThinking =
		storeFlags === STORE_UNAVAILABLE
			? propLogCount >= 1 && hasThinkingEntries(tab.logs)
			: storeFlags.hasThinking;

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
			{hasLogs && onExportHtml && (
				<TabOverlayMenuItem
					icon={Download}
					label="Export as HTML"
					onClick={() => onExportHtml(tabId)}
				/>
			)}

			{(tab.agentSessionId || hasLogs) &&
				(onMergeWith ||
					onSendToAgent ||
					(canSummarize && onSummarizeAndContinue) ||
					(hasLogs && onPreviewContinuity) ||
					(hasLogs && onCopyContext)) && <TabOverlayDivider />}

			{hasLogs && onCopyContext && (
				<TabOverlayMenuItem
					icon={Clipboard}
					label="Context: Copy to Clipboard"
					onClick={() => onCopyContext(tabId)}
				/>
			)}

			{onCopyContext && hasThinking && (
				<TabOverlayMenuItem
					icon={Clipboard}
					label="Context: Copy with Reasoning"
					onClick={() => onCopyContext(tabId, { includeThinking: true })}
				/>
			)}

			{canSummarize && onSummarizeAndContinue && (
				<TabOverlayMenuItem
					icon={Minimize2}
					label="Context: Compact"
					onClick={() => onSummarizeAndContinue(tabId)}
				/>
			)}

			{/* Context: Preview Continuity - read only, so it needs only one entry to read */}
			{hasLogs && onPreviewContinuity && (
				<TabOverlayMenuItem
					icon={Eye}
					label="Context: Preview Continuity"
					onClick={() => onPreviewContinuity(tabId)}
				/>
			)}

			{hasLogs && onMergeWith && (
				<TabOverlayMenuItem
					icon={GitMerge}
					label="Context: Merge Into"
					onClick={() => onMergeWith(tabId)}
				/>
			)}

			{hasLogs && onSendToAgent && (
				<TabOverlayMenuItem
					icon={ArrowRightCircle}
					label="Context: Send to Agent"
					onClick={() => onSendToAgent(tabId)}
				/>
			)}

			{hasLogs && onPublishGist && (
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
