import React, { useState, useCallback, useEffect, useRef, memo, useMemo } from 'react';
import { Star, Pencil, AlertCircle, MessageSquare } from 'lucide-react';
import { Spinner } from '../ui/Spinner';
import type { AITab as AITabType, Theme } from '../../types';
import type { CopyContextOptions } from '../../hooks/tabs/useTabExportHandlers';
import { safeClipboardWrite } from '../../utils/clipboard';
import { buildSessionDeepLink } from '../../../shared/deep-link-urls';
import { inlineErrorText } from '../../../shared/failureScreen';
import { setTabDragImage } from '../../utils/tabDragImage';
import { getTabKindColor } from './tabBarUtils';
import { activeStatusHalo, getConnectingColor } from '../../utils/theme';
import { AITabOverlayMenu } from './AITabOverlayMenu';
import { TabChipShell } from './TabChipShell';
import { WizardIndicator } from '../SessionList/WizardIndicator';
import { TabVoiceIndicator } from './TabVoiceIndicator';
import { useTabHasActiveOutage } from '../../stores/retryStore';
import { useComposerInputStore } from '../../stores/composerInputStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { openPromptLinks, promptLinksAvailable } from '../../services/promptLinks';
import { normalizeComposerCommandMode } from '../../utils/shellCommandInput';
import { getTabDisplayName } from '../../utils/tabHelpers';

// Re-export for consumers that import from here
export { getTabDisplayName };

export interface AITabProps {
	tab: AITabType;
	tabId: string;
	isActive: boolean;
	theme: Theme;
	/** The Maestro session/agent ID that owns these tabs */
	sessionId?: string;
	/** Session-level agentSessionId fallback for tab title display */
	sessionAgentSessionId?: string | null;
	canClose: boolean;
	/** Stable callback - receives tabId as first argument */
	onSelect: (tabId: string) => void;
	/** Stable callback - receives tabId as first argument */
	onClose: (tabId: string) => void;
	/** Stable callback - receives tabId and event */
	onDragStart: (tabId: string, e: React.DragEvent) => void;
	/**
	 * Stable callback - continuous drag sampling (HTML5 `onDrag`) used for
	 * cross-window drag-out detection. No tabId: the dragged tab is already known
	 * from onDragStart, and drag-out concerns the whole agent/window. Optional, so
	 * tab types that can't be detached simply omit it.
	 */
	onDrag?: (e: React.DragEvent) => void;
	/** Stable callback - receives tabId and event */
	onDragOver: (tabId: string, e: React.DragEvent) => void;
	onDragEnd: () => void;
	/** Stable callback - receives tabId and event */
	onDrop: (tabId: string, e: React.DragEvent) => void;
	isDragging: boolean;
	isDragOver: boolean;
	/** Stable callback - receives tabId */
	onRename: (tabId: string) => void;
	/** Stable callback - receives tabId and starred boolean */
	onStar?: (tabId: string, starred: boolean) => void;
	/** Stable callback - receives tabId */
	onMarkUnread?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onPreviewContinuity?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onMergeWith?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onSendToAgent?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onSummarizeAndContinue?: (tabId: string) => void;
	/** Stable callback - receives tabId (and optional CopyContextOptions for variants like "with reasoning") */
	onCopyContext?: (tabId: string, options?: CopyContextOptions) => void;
	/** Stable callback - receives tabId */
	onExportHtml?: (tabId: string) => void;
	onSnooze?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onPublishGist?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onMoveToFirst?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onMoveToLast?: (tabId: string) => void;
	/** Is this the first tab? */
	isFirstTab?: boolean;
	/** Is this the last tab? */
	isLastTab?: boolean;
	shortcutHint?: number | null;
	registerRef?: (el: HTMLDivElement | null) => void;
	hasDraft?: boolean;
	/** Stable callback - closes all tabs */
	onCloseAllTabs?: () => void;
	/** Stable callback - receives tabId */
	onCloseOtherTabs?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onCloseTabsLeft?: (tabId: string) => void;
	/** Stable callback - receives tabId */
	onCloseTabsRight?: (tabId: string) => void;
	/** Total number of tabs */
	totalTabs?: number;
	/** Tab index in the full list (0-based) */
	tabIndex?: number;
}

/**
 * Individual tab component styled like browser tabs (Safari/Chrome).
 * All tabs have visible borders; active tab connects to content area.
 * Includes hover overlay with session info and actions.
 *
 * Wrapped with React.memo to prevent unnecessary re-renders when sibling tabs change.
 */
export const AITab = memo(function AITab({
	tab,
	tabId,
	isActive,
	theme,
	sessionId,
	sessionAgentSessionId,
	canClose,
	onSelect,
	onClose,
	onDragStart,
	onDrag,
	onDragOver,
	onDragEnd,
	onDrop,
	isDragging,
	isDragOver,
	onRename,
	onStar,
	onMarkUnread,
	onPreviewContinuity,
	onMergeWith,
	onSendToAgent,
	onSummarizeAndContinue,
	onCopyContext,
	onExportHtml,
	onSnooze,
	onPublishGist,
	onMoveToFirst,
	onMoveToLast,
	isFirstTab,
	isLastTab,
	shortcutHint,
	registerRef,
	hasDraft,
	onCloseAllTabs: _onCloseAllTabs,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
	totalTabs,
	tabIndex,
}: AITabProps) {
	const [showCopied, setShowCopied] = useState<'sessionId' | 'deepLink' | false>(false);
	const copyTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	// Agent Resilience: pulsing orange dot when this tab is stuck auto-retrying.
	const hasActiveOutage = useTabHasActiveOutage(sessionId ?? '', tabId);

	useEffect(() => {
		return () => {
			if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		};
	}, []);

	const shouldOpenOverlay = useCallback(() => {
		// Only show overlay if there's something meaningful to show:
		// - Tabs with sessions or logs: always show (for session/context actions)
		// - Tabs without sessions or logs: show only when a reorder action is
		//   available (not the sole tab)
		// Read live logs from sessionStore (with prop fallback for standalone tests)
		// because TabBar receives chrome-filtered snapshots that skip log-only updates.
		const liveLogs = sessionId
			? useSessionStore
					.getState()
					.sessions.find((s) => s.id === sessionId)
					?.aiTabs?.find((t) => t.id === tabId)?.logs
			: undefined;
		const effectiveLogs = liveLogs ?? tab.logs;
		if (!tab.agentSessionId && !effectiveLogs?.length && isFirstTab && isLastTab) return false;
		return true;
	}, [sessionId, tabId, tab.agentSessionId, tab.logs, isFirstTab, isLastTab]);

	const handleCopySessionId = useCallback(() => {
		if (!tab.agentSessionId) return;
		safeClipboardWrite(tab.agentSessionId);
		setShowCopied('sessionId');
		if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		copyTimeoutRef.current = setTimeout(() => setShowCopied(false), 1500);
	}, [tab.agentSessionId]);

	const handleCopyDeepLink = useCallback(() => {
		if (!sessionId) return;
		safeClipboardWrite(buildSessionDeepLink(sessionId, tabId));
		setShowCopied('deepLink');
		if (copyTimeoutRef.current) clearTimeout(copyTimeoutRef.current);
		copyTimeoutRef.current = setTimeout(() => setShowCopied(false), 1500);
	}, [sessionId, tabId]);

	// Prompt Links: open the window on this tab's agent, with the tab's unsent
	// draft as the prompt (a shell command line is not a prompt, so it is left out).
	const promptLinksEnabled = useSettingsStore((s) =>
		promptLinksAvailable(s.encoreFeatures.promptLinks)
	);
	const handleCreatePromptLink = useCallback(() => {
		if (!sessionId) return;
		const composer = useComposerInputStore.getState();
		let commandMode = tab.commandMode;
		let inputValue = tab.inputValue;
		if (composer.aiValueTabId === tab.id) {
			commandMode = composer.aiCommandMode;
			inputValue = composer.aiValue;
		} else {
			const liveTab = useSessionStore
				.getState()
				.sessions.find((s) => s.id === sessionId)
				?.aiTabs?.find((t) => t.id === tab.id);
			if (liveTab) {
				commandMode = liveTab.commandMode;
				inputValue = liveTab.inputValue;
			}
		}
		const draft =
			normalizeComposerCommandMode(commandMode) === 'off' ? (inputValue ?? '').trim() : '';
		openPromptLinks({ agentId: sessionId, compose: true, ...(draft ? { prompt: draft } : {}) });
	}, [sessionId, tab.id, tab.commandMode, tab.inputValue]);

	const handleTabDragStart = useCallback(
		(id: string, e: React.DragEvent) => {
			// Floating themed preview that follows the cursor across windows / empty
			// space during a drag-out (the OS renders it, unlike a clipped fixed div).
			setTabDragImage(e, { label: getTabDisplayName(tab, sessionAgentSessionId), theme });
			onDragStart(id, e);
		},
		[onDragStart, tab, sessionAgentSessionId, theme]
	);

	// Memoize display name to avoid recalculation on every render.
	// Deps are the specific fields getTabDisplayName reads (name, agentSessionId, fallback) -
	// using [tab] would invalidate on every logs/state change which is too aggressive.
	const displayName = useMemo(
		() => getTabDisplayName(tab, sessionAgentSessionId),
		[tab.name, tab.agentSessionId, sessionAgentSessionId]
	);

	// Wizard tabs show the purple wand instead of the chat-kind bubble; once the
	// wizard converts back to a regular chat the wand disappears and the bubble
	// takes its place (swap, not stacked - avoids two icons crowding the tab).
	const isWizard = !!(tab.wizardState?.isActive || tab.wizardState?.isGeneratingDocs);

	const leadingIndicators = (
		<>
			{tab.agentError && (
				<div
					className="flex items-center gap-0.5 px-1 py-0.5 rounded text-3xs font-bold uppercase shrink-0"
					style={{ backgroundColor: theme.colors.error + '30', color: theme.colors.error }}
					title={`Error: ${inlineErrorText(tab.agentError.message)}`}
				>
					<AlertCircle className="w-2.5 h-2.5" />
					ERR
				</div>
			)}

			{hasActiveOutage && (
				<div
					className="w-2 h-2 rounded-full shrink-0"
					style={{
						backgroundColor: getConnectingColor(theme),
						boxShadow: activeStatusHalo(getConnectingColor(theme)),
					}}
					title="Stuck - auto-retrying after an outage"
				/>
			)}

			{/* Busy indicator - static live dot (an infinite pulse per busy tab kept
			    the renderer drawing every frame; see activeStatusHalo) */}
			{!hasActiveOutage && tab.state === 'busy' && (
				<div
					className="w-2 h-2 rounded-full shrink-0"
					// Styling hook only (studio.css): Studio draws the shared busy spinner.
					data-tab-busy
					style={{
						backgroundColor: theme.colors.warning,
						boxShadow: activeStatusHalo(theme.colors.warning),
					}}
				/>
			)}

			<WizardIndicator active={isWizard} generatingDocs={!!tab.wizardState?.isGeneratingDocs} />

			{/* A Cappella - this is the tab voice-dispatched prompts are landing in.
			    Reads the voice store itself and renders null when the Encore Feature
			    is off, so nothing needs threading through the tab bar. */}
			<TabVoiceIndicator tabId={tabId} theme={theme} />

			{tab.isGeneratingName && (
				<span title="Generating tab name...">
					<Spinner size={12} color={theme.colors.textDim} decorative />
				</span>
			)}

			{tab.state !== 'busy' && tab.hasUnread && (
				<div
					className="w-2 h-2 rounded-full shrink-0"
					data-tab-unread
					style={{ backgroundColor: theme.colors.error }}
					title="New messages"
				/>
			)}

			{tab.starred && tab.agentSessionId && (
				<Star className="w-3 h-3 fill-current shrink-0" style={{ color: theme.colors.warning }} />
			)}

			{hasDraft && (
				<span data-tab-draft title="Has draft message">
					<Pencil className="w-3 h-3 shrink-0" style={{ color: theme.colors.warning }} />
				</span>
			)}
		</>
	);

	return (
		<TabChipShell
			tabId={tabId}
			dataTabId={tab.id}
			isActive={isActive}
			theme={theme}
			className={isActive ? 'chrome-raised-active' : undefined}
			onSelect={onSelect}
			onClose={onClose}
			canClose={canClose}
			onDragStart={handleTabDragStart}
			onDrag={onDrag}
			onDragOver={onDragOver}
			onDragEnd={onDragEnd}
			onDrop={onDrop}
			isDragging={isDragging}
			isDragOver={isDragOver}
			registerRef={registerRef}
			shouldOpenOverlay={shouldOpenOverlay}
			shortcutHint={shortcutHint}
			leadingIndicators={leadingIndicators}
			renderOverlay={(closeOverlay) => (
				<AITabOverlayMenu
					tab={tab}
					tabId={tabId}
					sessionId={sessionId}
					theme={theme}
					showCopied={showCopied}
					totalTabs={totalTabs}
					tabIndex={tabIndex}
					onCloseOverlay={closeOverlay}
					onCopySessionId={handleCopySessionId}
					onCopyDeepLink={handleCopyDeepLink}
					onCreatePromptLink={promptLinksEnabled ? handleCreatePromptLink : undefined}
					onSelect={onSelect}
					onClose={onClose}
					onRename={onRename}
					onStar={onStar}
					onMarkUnread={onMarkUnread}
					onMergeWith={onMergeWith}
					onSendToAgent={onSendToAgent}
					onSummarizeAndContinue={onSummarizeAndContinue}
					onPreviewContinuity={onPreviewContinuity}
					onCopyContext={onCopyContext}
					onExportHtml={onExportHtml}
					onSnooze={onSnooze}
					onPublishGist={onPublishGist}
					onMoveToFirst={onMoveToFirst}
					onMoveToLast={onMoveToLast}
					onCloseOtherTabs={onCloseOtherTabs}
					onCloseTabsLeft={onCloseTabsLeft}
					onCloseTabsRight={onCloseTabsRight}
				/>
			)}
		>
			{!isWizard && (
				<MessageSquare
					className="w-3.5 h-3.5 shrink-0"
					data-tab-kind-icon
					style={{ color: getTabKindColor('ai', theme) }}
					aria-hidden="true"
				/>
			)}

			<span
				data-tab-label
				title={displayName}
				className="text-xs font-medium whitespace-nowrap"
				style={{ color: isActive ? theme.colors.textMain : theme.colors.textDim }}
			>
				{displayName}
			</span>

			{tab.origin === 'relay' && (
				<span
					className="text-3xs px-1 py-0.5 rounded shrink-0"
					style={{ color: theme.colors.accent, backgroundColor: `${theme.colors.accent}20` }}
					title="Conversation started through Relay"
				>
					Relay
				</span>
			)}
		</TabChipShell>
	);
});
