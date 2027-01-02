import type React from 'react';
import type { GroupChat } from '../../../shared/group-chat-types';
import type {
	Group,
	RightPanelTab,
	Session,
	SessionState,
	SettingsTab,
	Shortcut,
	Theme,
} from '../../types';
import type { WizardStep } from '../Wizard/WizardContext';
import type { MainPanelHandle } from '../MainPanel/types';
import type { ShortcutId, TabShortcutId } from '../../constants/shortcuts';

export type QuickActionMode = 'main' | 'move-to-group' | 'agents';

export interface QuickAction {
	id: string;
	label: string;
	action: () => void | Promise<void>;
	subtext?: string;
	/**
	 * Extra words this command should match, for when the label is not what a
	 * user would type.
	 *
	 * Search is over the label, which is right for almost everything: the label
	 * is the command's name. It breaks down when a feature's name and its verb
	 * are different words - "Talk to Backend" is the clearest possible label for
	 * starting a voice session, and it is invisible to someone typing "voice".
	 *
	 * Opt-in, so a command with no keywords matches exactly as it always did.
	 * Keep them to words a user would actually type; this is a search hint, not a
	 * place to stuff synonyms until everything matches everything.
	 */
	keywords?: string[];
	shortcut?: Shortcut;
	// Agents-mode only: marks an agent whose state is not 'idle' so we can
	// bucket "active" agents at the top with a divider beneath them. Also true
	// for agents in an active Auto Run batch.
	isRunningAgent?: boolean;
	// Agents-mode only: session is in an active (non-paused) Auto Run batch.
	isInBatch?: boolean;
	// Agents-mode only: how far the active Auto Run is, drawn as a fill inside
	// the AUTO pill. `goalMode` marks the percent as the agent's own estimate.
	autoRunProgress?: { percent: number; goalMode: boolean };
	// Agents-mode only: data needed to render rich live status for running agents.
	runningInfo?: {
		state: SessionState;
		thinkingStartTime?: number;
		busyTabName?: string;
		queueCount: number;
		/**
		 * Replaces the leading elapsed-time segment of the subtext. Group chat
		 * rooms have no per-run start timestamp, so they describe what is running
		 * ("Moderator thinking") instead of how long it has been running.
		 */
		statusLabel?: string;
	};
	// Jump-to-agent actions only: bookmark state and stable sort key.
	bookmarked?: boolean;
	agentSortKey?: string;
	/**
	 * Jump-to-agent actions only: the agent sits in a group parked out of the
	 * Left Bar. It stays fully reachable here - hiding suppresses a group from
	 * the list, it never restricts access - it just sorts into the last tier.
	 */
	inHiddenGroup?: boolean;
	/** Studio thread rows only: when it last had activity, which orders them. */
	recentAt?: number;
	/** Studio's main list only: the heading this row sits under, set by the sort. */
	section?: string;
}

/**
 * Which section of the agents-mode list an entry belongs to, in display order.
 * Derived rather than stored so the bucket, the section headers, and the sort
 * can never disagree.
 */
export type AgentBucket = 'live' | 'idle' | 'hidden';

/**
 * A hidden group outranks `isRunningAgent`: the tier is a property of where the
 * agent was PARKED, not of what it happens to be doing, so an agent does not
 * jump between tiers as a turn starts and finishes. That is also what keeps the
 * hidden tier stable enough to skip past without reading it.
 */
export function getAgentBucket(action: QuickAction): AgentBucket {
	if (action.inHiddenGroup) return 'hidden';
	return action.isRunningAgent ? 'live' : 'idle';
}

export const AGENT_BUCKET_ORDER: readonly AgentBucket[] = ['live', 'idle', 'hidden'];

export interface ActiveTabInfo {
	isTerminalMode: boolean;
	hasActiveTab: boolean;
	activeUnifiedIndex: number;
	unifiedTabCount: number;
	/**
	 * Resolved type of the currently-visible tab (browser > terminal > file > ai
	 * precedence). Null only when there is no active session. Drives which
	 * noun the Command K palette uses: Context (ai) / Buffer (terminal) /
	 * Content (browser) / none (file).
	 */
	activeTabType: 'ai' | 'file' | 'terminal' | 'browser' | 'sketch' | null;
}

export interface QuickActionsModalProps {
	theme: Theme;
	sessions: Session[];
	/**
	 * Agents in the order the Left Bar draws them; the first ten own the
	 * Opt+Cmd+1..0 slots, so their jump rows show that chord.
	 */
	visibleSessions?: Session[];
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	activeSessionId: string;
	groups: Group[];
	setGroups: React.Dispatch<React.SetStateAction<Group[]>>;
	shortcuts: Record<ShortcutId, Shortcut>;
	initialMode?: QuickActionMode;
	/**
	 * Render nothing and publish the main command list to
	 * `paletteCommandRegistry`, so `maestro-cli nav run` and the voice Operator
	 * run the palette's own commands without the palette on screen. A headless
	 * instance never focuses, never registers a layer, and stays in main mode.
	 */
	headless?: boolean;
	setQuickActionOpen: (open: boolean) => void;
	setActiveSessionId: (id: string) => void;
	setRenameInstanceModalOpen: (open: boolean) => void;
	setRenameInstanceValue: (value: string) => void;
	setRenameGroupModalOpen: (open: boolean) => void;
	setRenameGroupId: (id: string) => void;
	setRenameGroupValue: (value: string) => void;
	setRenameGroupEmoji: (emoji: string) => void;
	setRenameGroupIcon: (icon: string | undefined) => void;
	setRenameGroupColor: (color: string | undefined) => void;
	setCreateGroupModalOpen: (open: boolean) => void;
	setLeftSidebarOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	setRightPanelOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
	setActiveRightTab: (tab: RightPanelTab) => void;
	toggleInputMode: () => void;
	deleteSession: (id: string) => void;
	addNewSession: () => void;
	setSettingsModalOpen: (open: boolean) => void;
	setSettingsTab: (tab: SettingsTab) => void;
	setShortcutsHelpOpen: (open: boolean) => void;
	setAboutModalOpen: (open: boolean) => void;
	setFeedbackModalOpen: (open: boolean) => void;
	setLogViewerOpen: (open: boolean) => void;
	setProcessMonitorOpen: (open: boolean) => void;
	setUsageDashboardOpen?: (open: boolean) => void;
	setAgentSessionsOpen: (open: boolean) => void;
	setMemoryViewerOpen?: (open: boolean) => void;
	setActiveAgentSessionId: (id: string | null) => void;
	onRenameTab?: () => void;
	onToggleReadOnlyMode?: () => void;
	onToggleTabShowThinking?: () => void;
	onToggleTabEnterToSend?: () => void;
	onOpenTabSwitcher?: () => void;
	tabShortcuts?: Record<TabShortcutId, Shortcut>;
	isAiMode?: boolean;
	setPlaygroundOpen?: (open: boolean) => void;
	onRefreshGitFileState?: () => Promise<void>;
	onDebugReleaseQueuedItem?: () => void;
	markdownEditMode?: boolean;
	onToggleMarkdownEditMode?: () => void;
	setUpdateCheckModalOpen?: (open: boolean) => void;
	openWizard?: () => void;
	wizardGoToStep?: (step: WizardStep) => void;
	setDebugPackageModalOpen?: (open: boolean) => void;
	setDebugApplicationStatsOpen?: (open: boolean) => void;
	startTour?: () => void;
	setFuzzyFileSearchOpen?: (open: boolean) => void;
	onEditAgent?: (session: Session) => void;
	groupChats?: GroupChat[];
	onNewGroupChat?: () => void;
	onOpenGroupChat?: (id: string) => void;
	onCloseGroupChat?: () => void;
	onDeleteGroupChat?: (id: string) => void;
	activeGroupChatId?: string | null;
	hasActiveSessionCapability?: (
		capability:
			| 'supportsSessionStorage'
			| 'supportsSlashCommands'
			| 'supportsContextMerge'
			| 'supportsProjectMemory'
	) => boolean;
	onOpenMergeSession?: () => void;
	onOpenSendToAgent?: () => void;
	onToggleRemoteControl?: () => void;
	onQuickCreateWorktree?: (session: Session) => void;
	onOpenCreatePR?: (session: Session) => void;
	onSummarizeAndContinue?: () => void;
	/** Send a plugin command-macro's templated prompt to the active agent. */
	onRunPromptMacro?: (prompt: string) => void;
	canSummarizeActiveTab?: boolean;
	autoRunSelectedDocument?: string | null;
	autoRunCompletedTaskCount?: number;
	onAutoRunResetTasks?: () => void;
	onToggleAutoRunExpanded?: () => void;
	onClearActiveTerminal?: () => void;
	onCloseAllTabs?: () => void;
	onCloseOtherTabs?: () => void;
	onCloseTabsLeft?: () => void;
	onCloseTabsRight?: () => void;
	/** Close every tab in a tiled group (confirmed by the command first) */
	onCloseTabGroup?: (groupId: string) => void;
	onCloseCurrentTab?: () => void;
	onMoveTabToFirst?: () => void;
	onMoveTabToLast?: () => void;
	onFocusActiveTab?: () => void;
	onCopyTabContext?: (tabId: string) => void;
	onExportTabHtml?: (tabId: string) => void;
	onPublishTabGist?: (tabId: string) => void;
	/**
	 * Imperative handle to MainPanel, used to run terminal "Buffer" and browser
	 * "Content" actions on the active tab (the underlying scrollback / page text
	 * lives behind refs that only MainPanel can reach).
	 */
	mainPanelRef?: React.RefObject<MainPanelHandle | null>;
	isFilePreviewOpen?: boolean;
	ghCliAvailable?: boolean;
	onPublishGist?: () => void;
	onOpenPlaybookExchange?: () => void;
	lastGraphFocusFile?: string;
	onOpenLastDocumentGraph?: () => void;
	/** Name of the active markdown file, set only when one is open in the preview. */
	currentGraphFile?: string;
	onOpenCurrentFileInGraph?: () => void;
	onOpenSymphony?: () => void;
	onOpenDirectorNotes?: () => void;
	onOpenMaestroCue?: () => void;
	onOpenPianola?: () => void;
	setAgentRunDashboardOpen?: (open: boolean) => void;
	onConfigureCue?: (session: Session) => void;
	onOpenQueueBrowser?: () => void;
	onNewTab?: () => void;
	onNewFileTab?: () => void;
	onNewBrowserTab?: () => void;
	onNewTerminalTab?: () => void;
	/**
	 * Shared "Next Unread / Draft Tab" action - same callback bound to the
	 * Alt+Cmd+Down keyboard shortcut in App.tsx so both invocation paths use
	 * the sidebar's visible ordering.
	 */
	onGoToNextUnread?: () => void;
	onGoToPreviousUnread?: () => void;
	/**
	 * Shared session/tab history navigation - same callbacks bound to the
	 * Cmd+Shift+, / Cmd+Shift+. keyboard shortcuts in App.tsx so the palette and
	 * keyboard walk the same navigation history.
	 */
	onNavBack?: () => void;
	onNavForward?: () => void;
}
