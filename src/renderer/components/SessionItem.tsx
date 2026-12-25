import { useHasHeadlessActivity } from '../stores/headlessActivityStore';
import React, { lazy, memo, Suspense } from 'react';
import { shallow } from 'zustand/shallow';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import {
	Activity,
	GitBranch,
	Bot,
	Bookmark,
	AlertCircle,
	FolderTree,
	ChevronRight,
	Crown,
	MessageSquare,
	MoreHorizontal,
	Pin,
	Terminal,
} from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import { revealActiveProps } from '../hooks/ui/useRevealActiveItem';
import { LongPressable, longPressMouseEvent } from './shared/LongPressable';
import { WorktreePill } from './ui/WorktreePill';
import { CueIndicator } from './SessionList/CueIndicator';
import { StartupCommandIndicator } from './SessionList/StartupCommandIndicator';
import { WizardIndicator } from './SessionList/WizardIndicator';
import { WindowBadge } from './SessionList/WindowBadge';
import { AgentModePill } from './SessionList/AgentModePill';
import { AutoRunErrorBadge } from './SessionList/AutoRunErrorBadge';
import { PluginUiItemsSlot } from './plugins/PluginUiItemsSlot';
import { selectStudioEnabled, useSettingsStore } from '../stores/settingsStore';
import { useSessionHasActiveOutage } from '../stores/retryStore';
import { useBatchStore } from '../stores/batchStore';
import { useAutoResumeEntry } from '../stores/autoRunResumeStore';
import { selectReviewWaiting, useAutoRunReviewStore } from '../stores/autoRunReviewStore';
import { useSessionIsBeingConsulted } from '../stores/crossAgentInFlightStore';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { COLORBLIND_STATUS_COLORS } from '../constants/colorblindPalettes';
import { activeStatusHalo, getConnectingColor } from '../utils/theme';
import { isImeComposing } from '../utils/ime';
import { getTabDisplayName, hasUnreadVisibleTab } from '../utils/tabHelpers';
import { abbreviateGroupName } from '../../shared/formatters';
import {
	isConversationSession,
	projectFolderDisplayName,
	studioActivityAge,
} from '../utils/studioThreads';
import { studioStatus } from '../utils/studioStatus';
import { StudioStatusMark, StudioStatusWord } from './SessionList/StudioStatus';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import { inlineErrorText } from '../../shared/failureScreen';
import type { Session, Group, Theme } from '../types';

const PianolaNeedsBadge = lazy(() =>
	import('./PianolaDashboard/PianolaTabControls').then((m) => ({ default: m.PianolaNeedsBadge }))
);

/**
 * The active tab and the most recent activity for a Studio agent row.
 * Null when the agent has no AI tab.
 */
function studioRecent(session: Session): { tabName: string; at: number | null } | null {
	const tabs = session.aiTabs ?? [];
	const tab = tabs.find((t) => t.id === session.activeTabId) ?? tabs[0];
	if (!tab) return null;
	let at: number | null = session.deferredContent?.lastActivityAt ?? null;
	for (const t of tabs) {
		const last = t.logs[t.logs.length - 1]?.timestamp;
		if (last !== undefined && (at === null || last > at)) at = last;
	}
	return { tabName: getTabDisplayName(tab), at };
}

// ============================================================================
// SessionItem - Unified session item component for all list contexts
// ============================================================================

/**
 * True when a Claude Code agent has not bound to any provider session yet.
 *
 * `Session.agentSessionId` was deprecated by commit 505ce17c6 - Claude Code
 * stopped writing it to avoid storing throwaway fork IDs that break `--resume`.
 * Per-tab `aiTabs[].agentSessionId` is now the source of truth, so check both:
 * the agent is only "unbound" when no tab has an ID either.
 */
export function hasNoClaudeProviderSession(session: Session): boolean {
	if (session.toolType !== 'claude-code') return false;
	if (session.agentSessionId) return false;
	return !session.aiTabs?.some((tab) => tab.agentSessionId);
}

/**
 * Maps session state (plus batch / disconnected overrides) to a status color,
 * an `active` flag (draws the static busy glow), and a human-readable label
 * used for the status dot tooltip.
 *
 * Special cases:
 * - `isInBatch`: always warning + busy halo (Auto Run takes precedence over agent state)
 * - `isBeingConsulted`: a cross-agent `@mention` runs under a synthetic process
 *   id and a hidden tab, so it never reaches `session.state` - without this the
 *   agent draws a green "Ready" dot for the whole time it is working
 * - Claude Code with no tab bound to a provider session: hollow dot signal
 */
export function getEnhancedStatusColor(
	session: Session,
	theme: Theme,
	isInBatch: boolean,
	colorBlindMode: boolean = false,
	hasActiveOutage: boolean = false,
	isBeingConsulted: boolean = false,
	hasHeadlessActivity: boolean = false
): { color: string; active: boolean; label: string } {
	const success = colorBlindMode ? COLORBLIND_STATUS_COLORS.success : theme.colors.success;
	const warning = colorBlindMode ? COLORBLIND_STATUS_COLORS.warning : theme.colors.warning;
	const error = colorBlindMode ? COLORBLIND_STATUS_COLORS.error : theme.colors.error;
	const connecting = colorBlindMode
		? COLORBLIND_STATUS_COLORS.connecting
		: getConnectingColor(theme);

	// Agent Resilience: an active outage (auto-retry backing off) is a "stuck,
	// needs attention" state. Orange with the busy halo, ranked above batch/agent state so a
	// stalled agent is unmistakable in the Left Bar.
	if (hasActiveOutage) {
		return { color: connecting, active: true, label: 'Auto-retrying (stuck)' };
	}

	if (isInBatch) {
		return { color: warning, active: true, label: 'Auto Run active' };
	}

	// Ranked ABOVE the hollow-dot signal on purpose. A consult spawns into a tab
	// that has no provider session of its own until the agent answers, and for an
	// agent the user has never opened there is no other bound tab either - so the
	// unbound check would paint a dim, static dot over exactly the case this
	// exists to show. Ranked BELOW the agent's own `busy`, which keeps its more
	// specific "Thinking" / "Running command" label; both draw the same dot.
	if (isBeingConsulted && session.state !== 'busy') {
		return { color: warning, active: true, label: 'Answering a consult' };
	}

	if (hasHeadlessActivity) {
		return { color: warning, active: true, label: 'Running headless turn' };
	}

	if (hasNoClaudeProviderSession(session)) {
		return { color: theme.colors.textDim, active: false, label: 'No active Claude session' };
	}

	switch (session.state) {
		case 'idle':
			return { color: success, active: false, label: 'Ready' };
		case 'busy':
			// `busySource` separates an agent turn from a shell command run in the
			// same row. Both are legitimately busy, but only the AI one is counted
			// by the thinking pill, so labelling a shell run "Thinking" makes the
			// Left Bar look like it is lying when the pill lists no such agent.
			return {
				color: warning,
				active: true,
				label: session.busySource === 'terminal' ? 'Running command' : 'Thinking',
			};
		case 'error':
			return { color: error, active: false, label: 'Error' };
		case 'connecting':
			return { color: connecting, active: true, label: 'Connecting' };
		case 'waiting_input':
			return { color: theme.colors.accent, active: true, label: 'Waiting for input' };
		default:
			return { color: theme.colors.textDim, active: false, label: 'Unknown' };
	}
}

/**
 * Variant determines the context in which the session item is rendered:
 * - 'bookmark': Session in the Bookmarks folder (shows group badge if session belongs to a group)
 * - 'group': Session inside a group folder
 * - 'flat': Session in flat list (when no groups exist)
 * - 'ungrouped': Session in the Ungrouped folder (when groups exist)
 * - 'worktree': Worktree child session nested under parent (shows branch name)
 */
export type SessionItemVariant = 'bookmark' | 'group' | 'flat' | 'ungrouped' | 'worktree';

/**
 * Shared sidebar display settings lifted once in `SessionList` and passed down
 * to each `SessionItem` so N mounted rows share 1 `useSettingsStore` subscription
 * instead of ~13*N individual subscriptions.
 */
export interface SessionItemDisplayPrefs {
	showWorktreePill: boolean;
	showWorktreeBranchName: boolean;
	showWorktreeProvider: boolean;
	showLeftPanelLocationPills: boolean;
	showLeftPanelGitIndicator: boolean;
	showLeftPanelCueIndicator: boolean;
	showLeftPanelStartupCommandIndicator: boolean;
	showGroupLabelInBookmarks: boolean;
	showFullGroupLabelInBookmarks: boolean;
	maestroCueEnabled: boolean;
	colorBlindMode: boolean;
	primaryAgentId: string | null;
	studio: boolean;
}

export function selectSessionItemDisplayPrefs(
	s: ReturnType<typeof useSettingsStore.getState>
): SessionItemDisplayPrefs {
	return {
		showWorktreePill: s.showWorktreePill,
		showWorktreeBranchName: s.showWorktreeBranchName,
		showWorktreeProvider: s.showWorktreeProvider,
		showLeftPanelLocationPills: s.showLeftPanelLocationPills,
		showLeftPanelGitIndicator: s.showLeftPanelGitIndicator,
		showLeftPanelCueIndicator: s.showLeftPanelCueIndicator,
		showLeftPanelStartupCommandIndicator: s.showLeftPanelStartupCommandIndicator,
		showGroupLabelInBookmarks: s.showGroupLabelInBookmarks,
		showFullGroupLabelInBookmarks: s.showFullGroupLabelInBookmarks,
		maestroCueEnabled: Boolean(s.encoreFeatures.maestroCue),
		colorBlindMode: s.colorBlindMode,
		primaryAgentId: s.primaryAgentId ?? null,
		studio: selectStudioEnabled(s),
	};
}

export interface SessionItemProps {
	session: Session;
	variant: SessionItemVariant;
	theme: Theme;
	/** Pre-selected sidebar display preferences from `SessionList` (optional fallback to store for standalone tests). */
	displayPrefs?: SessionItemDisplayPrefs;

	// State
	isActive: boolean;
	isKeyboardSelected: boolean;
	isDragging: boolean;
	isEditing: boolean;
	leftSidebarOpen: boolean;

	/**
	 * Stable DOM key for keyboard auto-scroll. Rendered as `data-nav-key` so the
	 * Left Bar can locate this row and scroll it into view when it becomes the
	 * keyboard selection. Format: `idx:<navIndex>`.
	 */
	navDomKey?: string;

	// Optional data
	group?: Group; // The group this session belongs to (for bookmark variant to show group badge)
	groupId?: string; // The group ID context for generating editing key
	gitFileCount?: number;
	isInBatch?: boolean;
	jumpNumber?: string | null; // Session jump shortcut number (1-9, 0)
	cueSubscriptionCount?: number; // Number of active Cue subscriptions (0 or undefined = no indicator)
	cueActiveRun?: boolean; // Whether a Cue pipeline is currently running for this agent
	cueFailingCount?: number; // Cue subscriptions on this agent past their failure-alert threshold
	wizardActive?: boolean; // Inline wizard active on at least one tab of this agent
	wizardGeneratingDocs?: boolean; // Wizard is generating Auto Run documents (drives pulse)
	worktreeChildCount?: number; // Number of worktree children (used for collapsed count badge)
	otherWindowNumber?: number; // 1-based window number when this agent is open in a DIFFERENT window (multi-window)

	/**
	 * When true, the row can neither be dragged nor accept drops. Used for the
	 * Bookmarks section, which is a filtered view: reordering/regrouping there
	 * would be meaningless (and dropping fell through to "ungroup").
	 */
	dragDisabled?: boolean;

	// Handlers
	onSelect: () => void;
	onDragStart: () => void;
	onDragOver?: (e: React.DragEvent) => void;
	onDrop?: () => void;
	onContextMenu: (e: React.MouseEvent) => void;
	onFinishRename: (newName: string) => void;
	onStartRename: () => void;
	onToggleBookmark: () => void;
	onToggleWorktrees?: (sessionId: string) => void;
}

/**
 * SessionItem renders a single session in the sidebar list.
 *
 * This component unifies 4 previously separate implementations:
 * 1. Bookmark items - sessions pinned to the Bookmarks folder
 * 2. Group items - sessions inside a group folder
 * 3. Flat items - sessions in a flat list (no groups)
 * 4. Ungrouped items - sessions in the Ungrouped folder
 *
 * Key differences between variants are handled via props:
 * - Bookmark variant shows group badge and always shows filled bookmark icon
 * - Group/Flat/Ungrouped variants show bookmark icon on hover (unless bookmarked)
 * - Flat variant has slightly different styling (mx-3 vs ml-4)
 */
type SessionItemInnerProps = SessionItemProps & {
	displayPrefs: SessionItemDisplayPrefs;
};

const SessionItemInner = memo(function SessionItemInner({
	session,
	variant,
	theme,
	displayPrefs,
	isActive,
	isKeyboardSelected,
	isDragging,
	isEditing,
	leftSidebarOpen,
	navDomKey,
	group,
	groupId,
	gitFileCount,
	isInBatch = false,
	jumpNumber,
	cueSubscriptionCount,
	cueActiveRun,
	cueFailingCount,
	wizardActive = false,
	wizardGeneratingDocs = false,
	worktreeChildCount,
	otherWindowNumber,
	dragDisabled = false,
	onSelect,
	onDragStart,
	onDragOver,
	onDrop,
	onContextMenu,
	onFinishRename,
	onStartRename,
	onToggleBookmark,
	onToggleWorktrees,
}: SessionItemInnerProps) {
	const {
		showWorktreePill,
		showWorktreeBranchName,
		showWorktreeProvider,
		showLeftPanelLocationPills,
		showLeftPanelGitIndicator,
		showLeftPanelCueIndicator,
		showLeftPanelStartupCommandIndicator,
		showGroupLabelInBookmarks,
		showFullGroupLabelInBookmarks,
		maestroCueEnabled,
		colorBlindMode,
		primaryAgentId,
		studio,
	} = displayPrefs;
	const isPrimaryAgent = primaryAgentId === session.id;
	// Phone: the row is the name and the status dot. The provider line, location
	// pills, git count, bookmark toggle, and the Cue / startup-command glyphs all
	// come off - on a 390px drawer they crowded the name down to a few characters,
	// and a user on a handheld already knows which agent is which. State that
	// needs attention (AUTO, ERR, unread, wizard) stays.
	const phone = usePhoneLayout();
	const worktreeProviderName =
		showWorktreeProvider && !phone ? getAgentDisplayName(session.toolType) : undefined;
	const worktreeBranchName = showWorktreeBranchName ? session.worktreeBranch : undefined;
	const cueIndicatorVisible = maestroCueEnabled && showLeftPanelCueIndicator && !phone;
	const startupCommandTabCount =
		session.terminalTabs?.reduce(
			(acc, tab) => (tab.startupCommand && tab.startupCommand.trim().length > 0 ? acc + 1 : acc),
			0
		) ?? 0;
	const startupCommandIndicatorActive =
		showLeftPanelStartupCommandIndicator && startupCommandTabCount > 0 && !phone;

	// Parent agents get an inline chevron toggle, keyed off the LIVE child count
	// and nothing else. `worktreeConfig` is a persistent per-agent SETTING (base
	// path, watcher, setup script) that outlives the worktrees created under it,
	// so gating on it left a chevron on a parent whose last worktree was removed:
	// it toggled an empty subtree and came back after a restart, because the
	// setting is what is on disk (#1616). The count also covers the parents
	// worktreeConfig never described - several spawn paths (Auto Run worktree
	// dispatch in worktreeSpawn.ts, quick-create, watcher discovery) attach
	// children via parentSessionId without writing worktreeConfig, and those
	// parents used to render a permanently expanded, uncollapsible subtree
	// (#1292). SessionList renders the subtree off this same count, so the
	// toggle is present exactly when there is something to toggle.
	// Default to expanded when worktreesExpanded is undefined to match useSortedSessions.
	const isWorktreeParent = variant !== 'worktree' && (worktreeChildCount ?? 0) > 0;
	const worktreesExpanded = session.worktreesExpanded ?? true;
	const showCollapsedCountBadge =
		isWorktreeParent && !worktreesExpanded && (worktreeChildCount ?? 0) > 0;
	// The GIT pill. Where prompts run (LOCAL / REMOTE / HOSTED) is the mode pill in the meta row,
	// the same for every mode, so this pill says only "git repository" and is suppressed in the
	// bookmark variant to keep the row compact.
	const showGitPill =
		showLeftPanelLocationPills &&
		variant !== 'worktree' &&
		variant !== 'bookmark' &&
		session.toolType !== 'terminal' &&
		!phone &&
		session.isGitRepo;

	// Studio: the active tab and last-activity line under the name.
	const recent = studio ? studioRecent(session) : null;

	// Status indicator: enhanced color/animation/label, plus hollow signal for
	// Claude Code agents that haven't bound to a provider session yet. A stuck
	// Agent Resilience outage overrides to orange (needs attention).
	const hasActiveOutage = useSessionHasActiveOutage(session.id);
	// Auto Run stopped on an error. Read straight from the stores rather than
	// threaded down as props: SessionList renders this row from two call sites
	// and neither knows about auto-resume. `isInBatch` above cannot stand in -
	// a paused run is still running, so it is true either way.
	const autoRunErrorPaused = useBatchStore(
		(s) => s.batchRunStates[session.id]?.errorPaused === true
	);
	const autoResumeEntry = useAutoResumeEntry(session.id);
	// A finished Auto Run whose review opens when the user comes to this agent.
	const reviewWaiting = useAutoRunReviewStore(selectReviewWaiting(session.id));
	// A cross-agent consult is invisible to `session.state` by design, so the dot
	// asks the in-flight store directly.
	const isBeingConsulted = useSessionIsBeingConsulted(session.id);
	const hasHeadlessActivity = useHasHeadlessActivity(session.id);
	const statusInfo = getEnhancedStatusColor(
		session,
		theme,
		isInBatch,
		colorBlindMode,
		hasActiveOutage,
		isBeingConsulted,
		hasHeadlessActivity
	);
	const isDisconnected =
		!isInBatch && !isBeingConsulted && !hasHeadlessActivity && hasNoClaudeProviderSession(session);
	const status = !studio
		? null
		: autoRunErrorPaused
			? 'failed'
			: studioStatus(session, {
					isActive,
					working: isInBatch || isBeingConsulted || hasHeadlessActivity,
					retrying: hasActiveOutage,
					unread: reviewWaiting,
				});
	const isThread = studio && isConversationSession(session);
	// A tooltip that says what the row is and, for a pinned one, where it came from.
	const studioTitle = !studio
		? undefined
		: isThread
			? `${session.name}, thread in ${projectFolderDisplayName(session.projectRoot || session.cwd)}`
			: `${session.name}, ${getAgentDisplayName(session.toolType)} agent${group ? ` in ${group.name}` : ''}`;

	// Determine container styling based on variant
	const getContainerClassName = () => {
		// Worktree items get a dashed left border to visually distinguish from regular agents
		const borderClass = variant === 'worktree' ? 'border-l-2 border-dashed' : 'border-l-2';
		// `session-row` switches the row to the two-line grid in index.css: title
		// on line one at full width, meta and actions on line two. The worktree
		// variant is deliberately excluded because it renders no meta row at all,
		// so the grid would put its actions on an otherwise empty second line and
		// turn a compact child row into a two-line one. The phone row drops its
		// meta line for the same reason, so it is a single flex line too.
		const layoutClass = variant === 'worktree' || phone ? '' : 'session-row ';
		const base = `${layoutClass}cursor-move flex items-center justify-between group ${borderClass} transition-all row-hover ${isDragging ? 'opacity-50' : ''}`;

		if (variant === 'flat') {
			return `mx-3 px-3 py-2 rounded mb-1 ${base}`;
		}
		if (variant === 'worktree') {
			// Worktree children have extra left padding and smaller text
			return `pl-8 pr-4 py-1.5 ${base}`;
		}
		// mr-px keeps the active/selected highlight from bleeding into the
		// sidebar's right divider (border-r / focused inset accent shadow).
		return `px-4 py-2 mr-px ${base}`;
	};

	return (
		<LongPressable
			key={`${variant}-${groupId || ''}-${session.id}`}
			data-nav-key={navDomKey}
			{...revealActiveProps(studio && isActive)}
			// Styling hook only (studio.css); the inline style below stays the source of truth.
			data-row-active={isActive || undefined}
			draggable={!dragDisabled}
			onDragStart={dragDisabled ? undefined : onDragStart}
			onDragOver={dragDisabled ? undefined : onDragOver}
			onDrop={dragDisabled ? undefined : onDrop}
			onClick={onSelect}
			onContextMenu={onContextMenu}
			// Touch: a long-press opens the same context menu right-click opens.
			onLongPress={(rect) => onContextMenu(longPressMouseEvent(rect))}
			className={getContainerClassName()}
			style={{
				borderColor: isActive || isKeyboardSelected ? theme.colors.accent : 'transparent',
				backgroundColor: isActive
					? variant === 'worktree'
						? theme.colors.accent + '15'
						: theme.colors.bgActivity
					: isKeyboardSelected
						? theme.colors.bgActivity + '40'
						: 'transparent',
			}}
		>
			{/* Left side: Session name and metadata */}
			<div className="row-main min-w-0 flex-1">
				{isEditing ? (
					<input
						autoFocus
						className="bg-transparent text-sm font-medium outline-none w-full border-b"
						style={{ borderColor: theme.colors.accent }}
						defaultValue={session.name}
						onClick={(e) => e.stopPropagation()}
						onBlur={(e) => onFinishRename(e.target.value)}
						onKeyDown={(e) => {
							e.stopPropagation();
							// Commit through onBlur only - calling onFinishRename here AND
							// letting blur fire would double-fire the IPC. Forcing blur on
							// Enter funnels both code paths through the single handler.
							// An Enter that confirms an IME candidate is left to the input method.
							if (e.key === 'Enter' && !isImeComposing(e)) {
								e.preventDefault();
								e.currentTarget.blur();
							}
						}}
					/>
				) : (
					<div className="row-title flex items-center gap-1.5" onDoubleClick={onStartRename}>
						{/* Worktree expand/collapse chevron for parent agents (rotates 90deg when expanded) */}
						{isWorktreeParent && onToggleWorktrees && (
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									onToggleWorktrees(session.id);
								}}
								className="w-4 h-4 rounded hover:bg-white/10 shrink-0 flex items-center justify-center transition-colors"
								title={worktreesExpanded ? 'Collapse worktrees' : 'Expand worktrees'}
								aria-label={worktreesExpanded ? 'Collapse worktrees' : 'Expand worktrees'}
								aria-expanded={worktreesExpanded}
							>
								<ChevronRight
									className={`w-3 h-3 transition-transform duration-200 ${worktreesExpanded ? 'rotate-90' : ''}`}
									style={{ color: theme.colors.textDim }}
								/>
							</button>
						)}
						{/* Collapsed worktree child count badge */}
						{showCollapsedCountBadge && (
							<span
								className="text-3xs px-1.5 py-0.5 rounded-full shrink-0 font-medium"
								style={{
									backgroundColor: theme.colors.accent + '33',
									color: theme.colors.accent,
								}}
								title={`${worktreeChildCount} hidden worktree${worktreeChildCount === 1 ? '' : 's'}`}
							>
								{worktreeChildCount}
							</span>
						)}
						{/* Branch icon for worktree children */}
						{variant === 'worktree' && !status && (
							<GitBranch className="w-3 h-3 shrink-0" style={{ color: theme.colors.accent }} />
						)}
						{variant === 'worktree' && status && (
							<span className="w-3 shrink-0 inline-flex justify-center">
								<StudioStatusMark status={status} theme={theme} />
							</span>
						)}
						{/* Parent agent indicator: shown for sessions that have spawned worktree children */}
						{variant !== 'worktree' && session.worktreeConfig && (
							<span
								className="shrink-0 inline-flex"
								title="Parent agent with worktrees"
								aria-label="Parent agent with worktrees"
							>
								<FolderTree size={10} style={{ color: theme.colors.textDim }} />
							</span>
						)}
						{/* Pinned-manager marker: the single Pianola agent is pinned at the top
						    of the Left Bar; the pin distinguishes it without a section header. */}
						{session.isPianola && (
							<span
								className="shrink-0 inline-flex"
								title="Pinned manager agent"
								aria-label="Pinned manager agent"
							>
								<Pin size={11} style={{ color: theme.colors.accent }} />
							</span>
						)}
						{/* Primary Agent marker (#2050): the app-level default receiver of
						    the user's input. Settings > General > Primary Agent. */}
						{isPrimaryAgent && (
							<span
								className="shrink-0 inline-flex"
								title="Primary Agent"
								aria-label="Primary Agent"
							>
								<Crown size={11} style={{ color: theme.colors.accent }} />
							</span>
						)}
						{/* Studio's leading slot: the row's state, or at rest what it is. A
						    chat bubble is a thread, as in Threads; a robot is an agent. */}
						{studio && variant !== 'worktree' && (
							<span
								className="shrink-0 inline-flex items-center justify-center"
								data-studio-agent-icon
								aria-hidden="true"
							>
								{status ? (
									<StudioStatusMark status={status} theme={theme} />
								) : session.toolType === 'terminal' ? (
									<Terminal className="w-3.5 h-3.5" />
								) : isThread ? (
									<MessageSquare className="w-3 h-3" />
								) : (
									<Bot className="w-3.5 h-3.5" />
								)}
							</span>
						)}
						<span
							className={`row-name font-medium truncate ${variant === 'worktree' ? 'text-xs' : 'text-sm'}`}
							title={studioTitle}
							style={{ color: theme.colors.textMain }}
						>
							{session.name}
						</span>
						{session.isPianola && (
							<Suspense fallback={null}>
								<PianolaNeedsBadge theme={theme} />
							</Suspense>
						)}
						{studio && variant !== 'worktree' && session.toolType !== 'terminal' && !phone && (
							<span data-studio-agent-cli aria-hidden="true">
								{getAgentDisplayName(session.toolType)}
							</span>
						)}
						{/* Maestro Cue indicator: subscriptions registered (and glowing when running).
						    Hidden when the Cue Encore Feature is off, or when the user has hidden it. */}
						{cueIndicatorVisible && (
							<CueIndicator
								subscriptionCount={cueSubscriptionCount ?? 0}
								activeRun={!!cueActiveRun}
								failingCount={cueFailingCount ?? 0}
							/>
						)}
						{/* Persistent-terminal indicator: agent has at least one terminal tab with
						    a saved startup command. Hidden when the user disables the setting. */}
						<StartupCommandIndicator
							active={startupCommandIndicatorActive}
							count={startupCommandTabCount}
						/>
						{/* Inline wizard indicator: shown while /wizard is in dialog or doc-gen phase. */}
						<WizardIndicator active={wizardActive} generatingDocs={wizardGeneratingDocs} />
						{/* Auto Run parked on an error: amber while an automatic resume is
						    still coming, red once only a person can continue it. */}
						<AutoRunErrorBadge
							errorPaused={autoRunErrorPaused}
							attempts={autoResumeEntry?.attempts}
							maxAttempts={autoResumeEntry?.maxAttempts}
							nextResumeAt={autoResumeEntry?.nextResumeAt}
							exhausted={autoResumeEntry?.exhausted}
						/>
						{/* Worktree badge to visually mark worktree children */}
						{variant === 'worktree' && showWorktreePill && <WorktreePill theme={theme} />}
					</div>
				)}

				{/* Optional provider and branch share one line beneath worktree child names. */}
				{variant === 'worktree' && (worktreeProviderName || worktreeBranchName) && !isEditing && (
					<div
						className="flex items-center gap-1 min-w-0 text-2xs mt-0.5"
						style={{ color: theme.colors.textDim }}
					>
						{worktreeProviderName && (
							<span className="shrink-0" title={`Provider: ${worktreeProviderName}`}>
								{worktreeProviderName}
							</span>
						)}
						{worktreeProviderName && worktreeBranchName && (
							<span className="shrink-0" aria-hidden="true">
								·
							</span>
						)}
						{worktreeBranchName && (
							<span className="truncate" title={worktreeBranchName}>
								{worktreeBranchName}
							</span>
						)}
					</div>
				)}

				{/* Session metadata row (hidden for compact worktree variant, and on a phone) */}
				{variant !== 'worktree' && !phone && (
					<div className="row-meta flex items-center gap-2 text-2xs mt-0.5 opacity-70">
						{/* Session Jump Number Badge (Opt+Cmd+NUMBER) */}
						{jumpNumber && (
							<div
								className="w-4 h-4 rounded flex items-center justify-center text-2xs font-bold shrink-0"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								{jumpNumber}
							</div>
						)}
						<Activity className="row-provider-icon w-3 h-3" />{' '}
						<span className="row-provider">{getAgentDisplayName(session.toolType)}</span>
						<AgentModePill theme={theme} session={session} />
					</div>
				)}
				{status ? (
					<span
						data-row-status
						title={
							session.agentError
								? inlineErrorText(session.agentError.message)
								: status === 'unread'
									? undefined
									: statusInfo.label
						}
					>
						<StudioStatusWord status={status} theme={theme} />
						{recent && recent.at !== null && (
							<span data-studio-status-age>{studioActivityAge(recent.at)}</span>
						)}
					</span>
				) : (
					recent &&
					variant !== 'worktree' && (
						<div className="row-recent text-2xs" data-row-recent>
							<span data-row-recent-tab title={recent.tabName}>
								{recent.tabName}
							</span>
							{recent.at !== null && <span data-row-recent-at>{studioActivityAge(recent.at)}</span>}
						</div>
					)
				)}
				{/* Host-owned secondary actions stay outside session identity and SSH/status indicators. */}
				{variant !== 'worktree' && <PluginUiItemsSlot surface="sessionRowBadge" className="mt-1" />}
			</div>

			{/* Right side: Indicators and actions */}
			<div className="row-actions flex items-center gap-2 ml-2">
				{/* Multi-window badge: this agent is open in a different window. Clicking
				    the row focuses that window rather than stealing the agent. */}
				{!phone && <WindowBadge windowNumber={otherWindowNumber} />}
				{/* Group badge (only in bookmark variant when session belongs to a group).
				    Hidden entirely when showGroupLabelInBookmarks is off. Abbreviated by
				    default; the showFullGroupLabelInBookmarks setting swaps in the full group
				    name, truncated with the complete value available on hover. */}
				{variant === 'bookmark' && group && showGroupLabelInBookmarks && !phone && (
					<span
						className={`row-group-chip text-3xs px-1 py-0.5 rounded${
							showFullGroupLabelInBookmarks ? ' max-w-[140px] truncate' : ''
						}`}
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
						title={group.name}
					>
						{showFullGroupLabelInBookmarks ? group.name : abbreviateGroupName(group.name)}
					</span>
				)}
				{/* Git Dirty Indicator (only in wide mode) - placed before GIT for vertical alignment */}
				{showLeftPanelGitIndicator &&
					leftSidebarOpen &&
					!phone &&
					session.isGitRepo &&
					gitFileCount !== undefined &&
					gitFileCount > 0 && (
						<div
							className="flex items-center gap-0.5 text-2xs"
							style={{ color: theme.colors.warning }}
						>
							<GitBranch className="w-2.5 h-2.5" />
							<span>{gitFileCount}</span>
						</div>
					)}

				{showGitPill && (
					<div
						className="px-1.5 py-0.5 rounded text-3xs font-bold uppercase"
						style={{
							backgroundColor: theme.colors.accent + '30',
							color: theme.colors.accent,
						}}
						title="Git repository"
					>
						GIT
					</div>
				)}

				{/* AUTO Mode Indicator */}
				{isInBatch && !studio && (
					<div
						className="flex items-center gap-1 px-1.5 py-0.5 rounded text-3xs font-bold uppercase"
						style={{
							backgroundColor: theme.colors.warning + '30',
							color: theme.colors.warning,
						}}
						title="Auto Run active"
					>
						<Bot className="w-2.5 h-2.5" />
						AUTO
					</div>
				)}

				{/* Agent Error Indicator */}
				{session.agentError && !studio && (
					<div
						className="flex items-center gap-1 px-1.5 py-0.5 rounded text-3xs font-bold uppercase"
						style={{ backgroundColor: theme.colors.error + '30', color: theme.colors.error }}
						title={`Error: ${inlineErrorText(session.agentError.message)}`}
					>
						<AlertCircle className="w-2.5 h-2.5" />
						ERR
					</div>
				)}

				{/* Bookmark toggle - hidden for worktree children (they inherit from parent)
				    and on a phone, where the row keeps only the name and the status dot. */}
				{!studio &&
					!session.parentSessionId &&
					!phone &&
					(variant !== 'bookmark' ? (
						<button
							onClick={(e) => {
								e.stopPropagation();
								onToggleBookmark();
							}}
							className="p-0.5 rounded hover:bg-white/10 transition-all"
							title={session.bookmarked ? 'Remove bookmark' : 'Add bookmark'}
						>
							<Bookmark
								className="w-3 h-3"
								style={{ color: theme.colors.accent }}
								fill={session.bookmarked ? theme.colors.accent : 'none'}
							/>
						</button>
					) : (
						<GhostIconButton
							onClick={(e) => {
								e.stopPropagation();
								onToggleBookmark();
							}}
							padding="p-0.5"
							title="Remove bookmark"
						>
							<Bookmark
								className="w-3 h-3"
								style={{ color: theme.colors.accent }}
								fill={theme.colors.accent}
							/>
						</GhostIconButton>
					))}
				{studio && !phone && (
					<GhostIconButton
						onClick={onContextMenu}
						padding="p-1"
						title="More actions"
						ariaLabel={`More actions for ${session.name}`}
						color={theme.colors.textDim}
					>
						<MoreHorizontal className="w-3.5 h-3.5" />
					</GhostIconButton>
				)}

				{/* AI Status Indicator with Unread Badge. Studio's leading slot carries both. */}
				{!studio && (
					<div className="relative w-2 h-2 ml-auto">
						{/* Core status dot: filled by default, hollow when Claude has no provider session.
						    Busy CLI activity overrides the generic "Thinking" tooltip with the playbook name. */}
						<div
							className="relative w-2 h-2 rounded-full"
							style={
								isDisconnected
									? {
											border: `1.5px solid ${theme.colors.textDim}`,
											backgroundColor: 'transparent',
										}
									: {
											backgroundColor: statusInfo.color,
											// Static, never a looping ring: one `animate-ping` per busy
											// row was 30,102 style recalcs in a 45s idle trace.
											boxShadow: statusInfo.active ? activeStatusHalo(statusInfo.color) : undefined,
										}
							}
							title={
								session.state === 'busy' && session.cliActivity && !isInBatch
									? `CLI: Running playbook "${session.cliActivity.playbookName}"`
									: statusInfo.label
							}
						/>
						{/* Unread Notification Badge: unread messages, or a finished Auto Run's review waiting */}
						{!isActive && (reviewWaiting || hasUnreadVisibleTab(session.aiTabs)) && (
							<div
								className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full"
								style={{ backgroundColor: theme.colors.error }}
								title={
									reviewWaiting
										? 'Auto Run finished: its programme opens when you select this agent'
										: 'Unread messages'
								}
								data-unread-badge
								data-review-waiting={reviewWaiting || undefined}
							/>
						)}
					</div>
				)}
			</div>
		</LongPressable>
	);
});

const SessionItemWithStorePrefs = memo(function SessionItemWithStorePrefs(props: SessionItemProps) {
	const displayPrefs = useStoreWithEqualityFn(
		useSettingsStore,
		selectSessionItemDisplayPrefs,
		shallow
	);
	return <SessionItemInner {...props} displayPrefs={displayPrefs} />;
});

export const SessionItem = memo(function SessionItem(props: SessionItemProps) {
	if (props.displayPrefs) {
		return <SessionItemInner {...props} displayPrefs={props.displayPrefs} />;
	}
	return <SessionItemWithStorePrefs {...props} />;
});

export default SessionItem;
