import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowActionResult,
} from '../../shared/group-chat-workflow-types';
import type { CueBatteryList } from '../../shared/cue/battery-list';
import type { CueTriggerOrigin, CueTriggerOutcome } from '../../shared/cue/trigger-origin';
import type { QueuedItemSnapshot } from '../../shared/queueSnapshot';
import type { PianolaQueueControl } from '../../shared/pianola/pianola-dispatch';
import type {
	QueuedTurnEdit,
	TurnAgentText,
	TurnOverrides,
} from '../../shared/maestro-lib/client/types';
import type { GoalRunLaunchInput } from '../../shared/maestro-lib/autorun/launch';

/**
 * Shared type definitions for the web server module.
 * All web server components should import types from this file to avoid duplication.
 */

import type { AutoRunBroadcastState } from '../../shared/autoRunBroadcast';
import type { GroupSeededCreateReport } from '../../shared/groupAgentDefaults';
import type { ConfigureAutoRunConfig } from '../../shared/autoRunQueue';
import type { CueFleetRequest, CueFleetResponse } from '../../shared/cue/fleet-summary';
import type { QueueSteerResult } from '../../shared/chatSteering';
import type { RemoteAskerContext } from '../../shared/crossAgentTypes';
import type { InterruptTurnResult } from '../../shared/turnInterrupt';
import type { GroupChatSteerResult } from '../../shared/groupChatSteering';
import type { GroupChatQueueEditOutcome } from '../../shared/groupChatQueueModel';
import type {
	DesktopTabEntry,
	DesktopSessionsSnapshot,
	TabProviderInspection,
	TabConfigResult,
} from '../../shared/desktopTabs';
import type { OpenUiSurfaceRequest } from '../../shared/uiSurfaces';
import type {
	GetSessionHistoryOptions,
	SessionHistoryMessage,
} from '../../shared/sessionHistoryMessages';
import type { SnoozeCommandRequest, SnoozeCommandResult } from '../../shared/snoozeCommands';
import type { DraftCommandRequest, DraftCommandResult } from '../../shared/draftCommands';
import type {
	ClosedTabCommandRequest,
	ClosedTabCommandResult,
} from '../../shared/closedTabCommands';
import type { RecallCommandRequest, RecallCommandResult } from '../../shared/recallCommands';
import type {
	MessagePinCommandRequest,
	MessagePinCommandResult,
} from '../../shared/messagePinCommands';
import type {
	DeclinedStepCommandRequest,
	DeclinedStepCommandResult,
} from '../../shared/declinedStepCommands';
import type {
	AutoDriveFilterCommandRequest,
	AutoDriveFilterCommandResult,
} from '../../shared/autoDriveFilterCommand';
import type { TabContextOpRequest, TabContextOpResult } from '../../shared/tabContextOps';
import type { MessageDeleteRequest, MessageDeleteResult } from '../../shared/messageDeletion';
import type { SessionRefreshRequest, SessionRefreshResult } from '../../shared/sessionRefresh';
import type { AgentErrorClearRequest, AgentErrorClearResult } from '../../shared/agentErrorClear';
import type {
	AccountCommandRequest,
	AccountCommandResult,
} from '../../shared/agentAccountCommands';
import type {
	ChatShellCommandRequest,
	ChatShellCommandResult,
} from '../../shared/chatShellCommands';
import type { StarTabResult } from '../../shared/starTab';
import type { ReorderTabResult } from '../../shared/reorderTab';
import type { OpenSurfaceResult } from '../../shared/uiSurfaces';
import type {
	SteeringCommandRequest,
	SteeringCommandResult,
} from '../../shared/autoRunSteeringCommands';
import type {
	ProgrammeCommandRequest,
	ProgrammeCommandResult,
} from '../../shared/autoRunProgrammeCommands';
import type {
	AchievementCardCommandRequest,
	AchievementCardCommandResult,
} from '../../shared/achievementCardCommands';
import type {
	DiffReviewCommandRequest,
	DiffReviewCommandResult,
} from '../../shared/diffReviewCommands';
import type { WindowCommandRequest, WindowCommandResult } from '../../shared/windowCommands';
import type {
	ThroughputGaugeCommandRequest,
	ThroughputGaugeCommandResult,
} from '../../shared/throughputGaugeCommands';
import type { NavigateRequest, NavigateResult } from '../../shared/interfaceNavigation';
import type {
	DesignPickCommandRequest,
	DesignPickCommandResult,
} from '../../shared/designPickCommands';
import type { BrowserPickTarget } from '../../shared/coworkingBrowser';
import type { BrowserViewportPreset } from '../../shared/browserViewport';
import type { AdditionalDirectory, TaskSelectionMode, UsageStats } from '../../shared/types';
import type { CodexTransport } from '../../shared/codexTransport';
import type { HarnessControlMode } from '../../shared/maestro-lib/providers/native-control';
import type { RemoteGroupChatMessage, RemoteGroupChatState } from '../../shared/groupChatRemote';
import type { ToastClickAction } from '../../shared/toastClickAction';
import type { CueTurnSettings } from '../../shared/cue/turn-settings';
import type { CueFailureStreak, CueSubscriptionHealth } from '../../shared/cue/failure-streak';
import type { GroupAppearance, GroupUpdateRequest } from '../../shared/groupAppearance';
import type {
	GroupSettingsUpdateRequest,
	GroupSettingsUpdateResult,
} from '../../shared/groupSettingsUpdate';
import type { WebSocket } from 'ws';
import type { Theme } from '../../shared/theme-types';
import type { Shortcut } from '../../shared/shortcut-types';
import type { CadenzaPayload } from '../../shared/cadenza-types';
import type { MovementPayload, MovementStateSnapshot } from '../../shared/movement-types';
import type { AgentDelegationNotice } from '../../shared/agentDelegation';
import type { ConsultChain } from '../../shared/consultBudget';
import type { MentionRouting } from '../../shared/crossAgentContext';
import type { WebActingUser } from '../../shared/webLogin';
import type {
	ConcertoDesignerAction,
	ConcertoDesignerActionResult,
	MovementDesignerInspection,
} from '../../shared/concerto-html';
import type { MediaOpenMode } from '../../shared/mediaTypes';
import type { CreateGistResult } from '../../shared/gitUtils';
import type {
	CueGateOnUnavailable,
	CueGateSetting,
	CueGateWriteResult,
} from '../../shared/cue/gate';
import type {
	CueBatteryWaitingSubscription,
	CueBatteryStatus,
	CueOnBattery,
	CueOnBatteryWriteResult,
} from '../../shared/cue/battery-hold';
import type {
	CueInjectionScreenSetting,
	CueInjectionScreenWriteResult,
} from '../../shared/cue/injection-screen';
import type { SynopsisResult } from '../../shared/directorNotesTypes';
import type { DebugPackageDependencies } from '../debug-package';

// Re-export Theme for convenience
export type { Theme } from '../../shared/theme-types';

// =============================================================================
// Core Types
// =============================================================================

/**
 * Usage stats type for session cost/token tracking.
 */
export interface SessionUsageStats {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheCreationInputTokens?: number;
	totalCostUsd?: number;
	contextWindow?: number;
}

/**
 * Last response type for mobile preview (truncated to save bandwidth).
 */
export interface LastResponsePreview {
	/** First 3 lines or ~500 chars of the last AI response */
	text: string;
	timestamp: number;
	source: 'stdout' | 'stderr' | 'system';
	/** Total length of the original response */
	fullLength: number;
}

/**
 * AI Tab type for multi-tab support within a Maestro session.
 */
export interface AITabData {
	id: string;
	agentSessionId: string | null;
	name: string | null;
	starred: boolean;
	inputValue: string;
	usageStats?: UsageStats | null;
	createdAt: number;
	state: 'idle' | 'busy';
	thinkingStartTime?: number | null;
	/** This desktop's own Agent Resilience holds the tab's failed turn for a resend (R56). */
	retryPending?: boolean;
	/** Entry ids a delete removed from the tab, so a Federation client drops them too. */
	deletedEntryIds?: string[];
	hasUnread?: boolean;
	/**
	 * The tab has no chip in the strip (an unopened consult). Sent on every tab, so a client that
	 * drew a consult hidden shows it once this desktop reveals it. Older desktops omit it.
	 */
	hidden?: boolean;
}

/**
 * Live session info for tracking live-enabled sessions.
 */
export interface LiveSessionInfo {
	sessionId: string;
	agentSessionId?: string;
	enabledAt: number;
}

/**
 * Custom AI command definition.
 */
export interface CustomAICommand {
	id: string;
	command: string;
	description: string;
	prompt: string;
}

/**
 * Rate limiting configuration for web server endpoints.
 */
export interface RateLimitConfig {
	/** Maximum requests per time window */
	max: number;
	/** Time window in milliseconds */
	timeWindow: number;
	/** Maximum requests for POST endpoints (typically lower) */
	maxPost: number;
	/** Enable/disable rate limiting */
	enabled: boolean;
}

// =============================================================================
// Session Types
// =============================================================================

/**
 * Session data returned by getSessions callback.
 */
export interface SessionData {
	id: string;
	name: string;
	toolType: string;
	state: string;
	inputMode: string;
	cwd: string;
	groupId: string | null;
	groupName: string | null;
	groupEmoji: string | null;
	usageStats?: SessionUsageStats | null;
	lastResponse?: LastResponsePreview | null;
	agentSessionId?: string | null;
	/** Timestamp when AI started thinking (for elapsed time display) */
	thinkingStartTime?: number | null;
	aiTabs?: AITabData[];
	activeTabId?: string;
	/** Whether session is bookmarked (shows in Bookmarks group) */
	bookmarked?: boolean;
	/** Worktree subagent support */
	parentSessionId?: string | null;
	worktreeBranch?: string | null;
	/** Whether the session's cwd is a git repo (controls Run-in-Worktree visibility on mobile). */
	isGitRepo?: boolean;
	/** Base path where worktrees are stored, when configured on the parent session. */
	worktreeBasePath?: string | null;
}

/**
 * Session detail type for single session endpoint.
 */
export interface SessionDetail extends TabProviderInspection {
	id: string;
	name: string;
	toolType: string;
	state: string;
	inputMode: string;
	cwd: string;
	aiLogs?: Array<{ timestamp: number; content: string; type?: string }>;
	shellLogs?: Array<{ timestamp: number; content: string; type?: string }>;
	usageStats?: {
		inputTokens?: number;
		outputTokens?: number;
		totalCost?: number;
	};
	agentSessionId?: string;
	isGitRepo?: boolean;
	activeTabId?: string;
}

/**
 * Session data for broadcast messages.
 */
export interface SessionBroadcastData {
	id: string;
	name: string;
	toolType: string;
	state: string;
	inputMode: string;
	cwd: string;
	groupId?: string | null;
	groupName?: string | null;
	groupEmoji?: string | null;
	/** Worktree subagent support */
	parentSessionId?: string | null;
	worktreeBranch?: string | null;
	/** Whether the session's cwd is a git repo (controls Run-in-Worktree visibility on mobile). */
	isGitRepo?: boolean;
	/** Base path where worktrees are stored, when configured on the parent session. */
	worktreeBasePath?: string | null;
	/** The session's configured Auto Run folder; null when not set yet. */
	autoRunFolderPath?: string | null;
}

// =============================================================================
// AutoRun Types
// =============================================================================

/**
 * Auto Run state for broadcast messages.
 *
 * Alias of the shared cross-boundary shape. The renderer's IPC signature, the
 * main-process handler, and this file all name the same type so a new field
 * cannot be added at one end and silently dropped at another.
 */
export type AutoRunState = AutoRunBroadcastState;

/**
 * CLI activity data for session state broadcasts.
 */
export interface CliActivity {
	playbookId: string;
	playbookName: string;
	startedAt: number;
}

// =============================================================================
// WebSocket Client Types
// =============================================================================

/** A paired device acts as the user with this prefix and its device ID. */
export const PAIRED_DEVICE_USER_PREFIX = 'paired-device:';

/**
 * Web client connection info.
 */
export interface WebClient {
	socket: WebSocket;
	id: string;
	connectedAt: number;
	subscribedSessionId?: string;
	/** Set only from the verified per-boot CLI secret on WebSocket upgrade. */
	cliAuthenticated?: boolean;
	/** True when the upgrade presented a host-approved Federation pairing credential and requested `?federationPeer=1`. */
	federationPeer?: boolean;
	/**
	 * True when the client negotiated the web-desktop/Lite bridge protocol (`?bridgeChunks=1`).
	 * Bridge clients consume `bridge.event`, `tabs_changed`, and `autorun_state` frames; legacy
	 * pre-bridge broadcast types are skipped so they neither burn bandwidth nor evict bridge replay.
	 */
	bridgeClient?: boolean;
	/**
	 * True when a bridge client explicitly opted into sparse `sessions:lifecycleSync` delta pairs
	 * (`?sparseLifecycle=1`). Federation peers, CLI clients, and older Lite/web-desktop clients
	 * omit this flag and continue receiving full projected session records.
	 */
	sparseLifecycle?: boolean;
	/**
	 * The upgrade said this client reads queue changes (`QUEUE_CHANGES_QUERY_PARAM`, M28): its
	 * `queue_changed` frames carry the change only. Read only for a client the CLI secret admitted.
	 */
	readsQueueChanges?: boolean;
	/** Revalidate the upgrade session/current login policy before commands and delivery. */
	isAuthorized?: (context?: import('./auth/web-login-policy').WebLoginPolicyContext) => boolean;
	/**
	 * The Web Login account behind this socket, resolved once at the upgrade
	 * from the session cookie. Undefined when the gate is off and for
	 * `maestro-cli` (admitted by its secret, not signed in), both of which mean
	 * "the desktop" to `getActingUser()`. Every bridge dispatch from this client
	 * runs in this user's acting context.
	 */
	user?: WebActingUser;
	/**
	 * The session the account was resolved from. Revocation is keyed on THIS,
	 * not on the account: a password reset or a logout removes the session
	 * while the account stays, and the socket must still go.
	 */
	sessionId?: string;
	/**
	 * True when the upgrade presented this boot's CLI secret (`maestro-cli`).
	 * A browser cannot set custom headers on a WebSocket upgrade, so this is
	 * how a handler tells the CLI from a web client. Handlers for data a
	 * browser must never touch (Computer History) refuse sockets without it.
	 */
	cli?: boolean;
	/**
	 * Direct TCP peer address from the WebSocket upgrade, omitted when the
	 * connection arrived through a proxy or tunnel over loopback so pairing
	 * approvals do not display a misleading `127.0.0.1`.
	 */
	remoteAddress?: string;
	/** The live dev sites of the server this client is connected to. Absent for the CLI and for peers. */
	liveSites?: import('../live-site').LiveSites;
	/** It connected to this server's own HTTPS listener. A tunnel or a proxy connects over HTTP. */
	overHttps?: boolean;
}

/**
 * Web client message interface.
 */
export interface WebClientMessage {
	type: string;
	sessionId?: string;
	tabId?: string;
	command?: string;
	mode?: 'ai' | 'terminal';
	inputMode?: 'ai' | 'terminal';
	newName?: string;
	/**
	 * `dispatch --notify-on-complete <agent>`: agent to wake with a real turn
	 * when THIS dispatch finishes. Accepted on send_command,
	 * new_ai_tab_with_prompt and enqueue_command.
	 */
	notifyOnComplete?: string;
	/** Specific caller tab to wake. Defaults to the caller's active AI tab. */
	callbackTab?: string;
	/** Overrides the default callback prompt body. */
	callbackPrompt?: string;
	/** Give-up window for the callback, in seconds. */
	callbackTimeout?: number;
	/** Placement for a view-moving verb. See shared/focusPlacement.ts. */
	background?: boolean;
	/** new_ai_tab_with_prompt only: create the tab with no chip in the strip. */
	hidden?: boolean;
	/**
	 * `dispatch --routing`: how the prompt's `@mentions` run, as if the composer's
	 * routing strip had been set. Accepted on send_command, new_ai_tab_with_prompt
	 * and enqueue_command; untrusted until `parseMentionRoutingField` reads it.
	 */
	mentionRouting?: unknown;
	/** open_file_tab only: the older, weaker `--no-switch` ask. */
	switchToAgent?: boolean;
	/** open_file_tab only: `'queue'` adds audio/video to the player paused. */
	mediaMode?: MediaOpenMode;
	/** open_file_tab only: the markdown heading to land on, as text or slug. */
	heading?: string;
	/** open_file_tab only: open the preview's Document Chat panel too. */
	documentChat?: boolean;
	[key: string]: unknown;
}

// =============================================================================
// Callback Types
// =============================================================================

/**
 * Callback type for fetching sessions data.
 */
export type GetSessionsCallback = (hostRoster?: boolean | 'owned') => SessionData[];

/**
 * Callback type for fetching single session details.
 * Optional tabId allows fetching logs for a specific tab (avoids race conditions).
 */
export type GetSessionDetailCallback = (sessionId: string, tabId?: string) => SessionDetail | null;

/**
 * Callback type for sending commands to a session.
 * Returns true if successful, false if session not found or write failed.
 */
export type WriteToSessionCallback = (sessionId: string, data: string) => boolean;

/** The renderer's delivery receipt for one command. */
export type ExecuteCommandResult = {
	accepted: boolean;
	/** Why it was refused, as `code` or `code:detail`. Only the code is safe to log. */
	reason?: string;
	/**
	 * Accepted, but it did not start: a hosted agent's Federation host put it in its execution
	 * queue behind the running turn (a host has no `--force`). `send_command` answers it as `queued`.
	 */
	queued?: { itemId: string; queuePosition: number };
};

/**
 * Callback type for executing a command through the desktop's existing logic.
 * This forwards the command to the renderer which handles spawn, state, and broadcasts.
 * Resolves with the renderer's delivery receipt: accepted, or refused with a reason code.
 * inputMode is optional - if provided, the renderer will use it instead of querying session state.
 * tabId is optional - if provided, the renderer targets that specific tab instead of the active tab.
 * force is optional - if true, bypasses the renderer's own busy-state guard so
 *   `dispatch --force` lands on a busy tab. The server-side guard is a separate
 *   check that is gated by the `allowConcurrentSend` setting.
 */
export type ExecuteCommandCallback = (
	sessionId: string,
	command: string,
	inputMode?: 'ai' | 'terminal',
	tabId?: string,
	force?: boolean,
	images?: string[],
	/**
	 * Deliver without selecting the target agent. Absent means today's behaviour
	 * (the renderer selects it "for visual feedback"), so the web/mobile client and
	 * every in-app caller keep focusing exactly as they do now.
	 */
	background?: boolean,
	/**
	 * The place in a consult chain the turn this command starts takes, when a
	 * `maestro-cli dispatch` admitted it (see shared/consultBudget.ts). The
	 * renderer hands it to the spawn. Absent for every other sender.
	 */
	consultChain?: ConsultChain,
	/** `dispatch --routing`: the `@mention` routing the composer strip would set. */
	mentionRouting?: MentionRouting,
	/** Throw on a missing/malformed receipt instead of reporting a rejection. */
	requireDeliveryReceipt?: boolean,
	pianolaDispatchId?: string,
	/** Refuse unless this is still the tab's last message (`dispatch --if-last-message`). */
	ifLastMessageId?: string
) => Promise<ExecuteCommandResult>;

/**
 * Stop a running turn through the renderer's `interruptTurn()`: the whole agent,
 * or one tab when `tabId` is given. Resolves with what the stop did.
 */
export type InterruptSessionCallback = (
	sessionId: string,
	tabId?: string
) => Promise<InterruptTurnResult>;

/**
 * Callback type for switching session input mode through the desktop's existing logic.
 * This forwards to the renderer which handles state updates and broadcasts.
 */
export type SwitchModeCallback = (
	sessionId: string,
	mode: 'ai' | 'terminal',
	background?: boolean
) => Promise<boolean>;

/**
 * Callback type for selecting/switching to a session in the desktop app.
 * This forwards to the renderer which handles state updates and broadcasts.
 * Optional tabId to also switch to a specific tab within the session.
 */
export type SelectSessionCallback = (
	sessionId: string,
	tabId?: string,
	focus?: boolean
) => Promise<boolean>;

/**
 * Tab operation callbacks for multi-tab support.
 */
export type SelectTabCallback = (sessionId: string, tabId: string) => Promise<boolean>;
export type NewTabCallback = (
	sessionId: string,
	background?: boolean,
	/** The id the tab takes when no tab of the agent has it (a Federation client's, R15). */
	tabId?: string
) => Promise<{ tabId: string } | null>;
export type ReopenTabCallback = (
	sessionId: string,
	tabId: string
) => Promise<{ tabId: string } | null>;
export type CloseTabCallback = (sessionId: string, tabId: string) => Promise<boolean>;
export interface RenameTabResult {
	success: boolean;
	error?: string;
	unconfirmed?: boolean;
}

export function normalizeRenameTabResult(result: unknown): RenameTabResult {
	if (typeof result === 'boolean') return { success: result };
	if (result && typeof result === 'object' && 'success' in result) {
		const candidate = result as { success?: unknown; error?: unknown; unconfirmed?: unknown };
		return {
			success: candidate.success === true,
			...(typeof candidate.error === 'string' ? { error: candidate.error } : {}),
			...(candidate.unconfirmed === true ? { unconfirmed: true } : {}),
		};
	}
	return { success: false, error: 'Invalid rename tab response' };
}

export type RenameTabCallback = (
	sessionId: string,
	tabId: string,
	newName: string
) => Promise<boolean | RenameTabResult>;
export type StarTabCallback = (
	sessionId: string,
	tabId: string,
	starred: boolean
) => Promise<StarTabResult>;
/**
 * One snooze verb, forwarded to the renderer - which owns the authoritative
 * snooze state - and answered with whatever it did. Resolves rather than
 * rejects on a miss: the caller is a CLI process reporting to a human, and a
 * thrown error there reads as a broken command instead of "no such snooze".
 */
export type SnoozeCommandCallback = (request: SnoozeCommandRequest) => Promise<SnoozeCommandResult>;
/**
 * One draft verb (`maestro-cli drafts`), forwarded to the renderer that owns
 * the drafts. Resolves rather than rejects on a miss, for the same reason
 * `SnoozeCommandCallback` does.
 */
export type DraftCommandCallback = (request: DraftCommandRequest) => Promise<DraftCommandResult>;
/** `maestro-cli account` - list an agent's provider accounts, or switch it to one. Resolves on a miss. */
export type AccountCommandCallback = (
	request: AccountCommandRequest
) => Promise<AccountCommandResult>;
/** `maestro-cli dispatch --shell` / `shell` - command mode in an AI chat. Resolves on a miss. */
export type ChatShellCommandCallback = (
	request: ChatShellCommandRequest
) => Promise<ChatShellCommandResult>;
/**
 * One closed-tab verb (`maestro-cli tab closed` / `tab reopen`), forwarded to
 * the renderer that owns the agent - it holds the live closed-tab stack - and
 * answered with what it found or restored. Resolves rather than rejects on a
 * miss, for the same reason `SnoozeCommandCallback` does.
 */
export type ClosedTabCommandCallback = (
	request: ClosedTabCommandRequest
) => Promise<ClosedTabCommandResult>;
/**
 * One Recall verb (`maestro-cli recall search` / `recall open`), forwarded to
 * the renderer, which holds the corpus: the main window for a search, the
 * owning window for an open. Resolves rather than rejects on a miss, for the
 * same reason `SnoozeCommandCallback` does.
 */
export type RecallCommandCallback = (request: RecallCommandRequest) => Promise<RecallCommandResult>;
/**
 * One message-pin verb (`maestro-cli tab pins ...`), forwarded to the renderer
 * that owns the agent - pins live on its tab - and answered with the tab's
 * pins after the verb ran. Resolves rather than rejects on a miss.
 */
export type MessagePinCommandCallback = (
	request: MessagePinCommandRequest
) => Promise<MessagePinCommandResult>;
/**
 * One declined-step verb (`maestro-cli tab refusals ...`), forwarded to the
 * renderer that owns the agent and answered with the tab's declined steps after
 * it ran. Resolves rather than rejects on a miss.
 */
export type DeclinedStepCommandCallback = (
	request: DeclinedStepCommandRequest
) => Promise<DeclinedStepCommandResult>;
/**
 * `maestro-cli auto-drive filter`, forwarded to the renderer that owns the
 * agent. Resolves rather than rejects on a miss.
 */
export type AutoDriveFilterCommandCallback = (
	request: AutoDriveFilterCommandRequest
) => Promise<AutoDriveFilterCommandResult>;
/**
 * A message's Delete (`delete_message`), forwarded to the renderer that owns the agent, which runs
 * the same delete as the message's Delete button. Resolves rather than rejects on a miss.
 */
export type MessageDeleteCallback = (request: MessageDeleteRequest) => Promise<MessageDeleteResult>;
/**
 * Refresh Session from Disk (`refresh_session`), forwarded to the renderer that owns the agent.
 * Resolves rather than rejects on a miss.
 */
export type SessionRefreshCallback = (
	request: SessionRefreshRequest
) => Promise<SessionRefreshResult>;
/**
 * Clear an agent's errors (`clear_agent_errors`), forwarded to the renderer that owns the agent.
 * Resolves rather than rejects on a miss.
 */
export type AgentErrorClearCallback = (
	request: AgentErrorClearRequest
) => Promise<AgentErrorClearResult>;
/**
 * One Auto Run steering verb, forwarded to the renderer - which holds the notes
 * its run loop reads - and answered with whatever it did. Resolves rather than
 * rejects on a miss, for the same reason `SnoozeCommandCallback` does.
 */
export type AutoRunSteeringCommandCallback = (
	request: SteeringCommandRequest
) => Promise<SteeringCommandResult>;

/**
 * Draw an Auto Run programme as a PNG (`maestro-cli autorun programme --output`),
 * forwarded to the renderer that owns the agent: only a renderer has a canvas.
 * Resolves rather than rejects on a miss.
 */
export type AutoRunProgrammeCommandCallback = (
	request: ProgrammeCommandRequest
) => Promise<ProgrammeCommandResult>;

/**
 * Draw the achievement share card (`maestro-cli achievement-card`), and copy it
 * when asked, forwarded to the main window's renderer: only a renderer has a
 * canvas. Resolves rather than rejects on a miss.
 */
export type AchievementCardCommandCallback = (
	request: AchievementCardCommandRequest
) => Promise<AchievementCardCommandResult>;

/**
 * One Git Diff review verb, forwarded to the renderer - which holds the pending
 * comments the viewer draws - and answered with whatever it did. Resolves
 * rather than rejects on a miss, for the same reason `SnoozeCommandCallback` does.
 */
export type DiffReviewCommandCallback = (
	request: DiffReviewCommandRequest
) => Promise<DiffReviewCommandResult>;
/**
 * `maestro-cli window` - list windows, or move an agent or a whole group
 * between them. Answered by the primary window through the same WindowContext
 * methods the Left Bar menus call. Resolves rather than rejects on a miss.
 */
export type WindowCommandCallback = (request: WindowCommandRequest) => Promise<WindowCommandResult>;
/**
 * `maestro-cli throughput-gauge` - show, hide, configure, or read the gauge.
 * Answered by the primary window, which owns the live rates. Resolves rather
 * than rejects on a miss, for the same reason `SnoozeCommandCallback` does.
 */
export type ThroughputGaugeCommandCallback = (
	request: ThroughputGaugeCommandRequest
) => Promise<ThroughputGaugeCommandResult>;
/**
 * `maestro-cli nav` - Next / Previous Unread, Agent, and Tab, the unread
 * filters, and where the window is. Answered by the primary window with the
 * same functions the keyboard calls; resolves rather than rejects on a miss.
 */
export type NavigateCommandCallback = (request: NavigateRequest) => Promise<NavigateResult>;
export type ReorderTabCallback = (
	sessionId: string,
	tabId: string,
	toIndex: number
) => Promise<ReorderTabResult>;
export type ToggleBookmarkCallback = (sessionId: string) => Promise<boolean>;
/**
 * Placement for `open_file_tab`. `switchToAgent: false` (`--no-switch`) stays on
 * the current agent but still activates the new tab inside the target.
 * `background: true` changes nothing currently rendered anywhere, and wins when
 * both are given. `mediaMode: 'queue'` (`--queue`) adds audio/video to the
 * player's queue without starting playback. `heading` (`--heading`) lands the
 * preview on that heading of a markdown file. `documentChat` (`--chat`) opens the
 * preview's Document Chat panel.
 */
export interface OpenFileTabOptions {
	background: boolean;
	switchToAgent: boolean;
	mediaMode: MediaOpenMode;
	heading?: string;
	documentChat?: boolean;
}
export type OpenFileTabCallback = (
	sessionId: string,
	filePath: string,
	options: OpenFileTabOptions
) => Promise<boolean>;
export type RefreshFileTreeCallback = (sessionId: string) => Promise<boolean>;
/**
 * Scope for a Document Graph opened from outside the renderer.
 *
 * Paths are ABSOLUTE. The renderer roots the graph at the agent's
 * `projectRoot || cwd`, which is not always the `cwd` a CLI caller resolved
 * against (worktrees differ), so it relativizes them itself.
 *
 * Exactly one of `files` / `directory` carries the scope. A directory is kept
 * as a directory rather than expanded here so the app scans it at render time
 * and picks up documents written since the command was issued.
 */
export type OpenDocumentGraphParams = {
	sessionId: string;
	files?: string[];
	directory?: string;
	focusPath?: string;
};
export type OpenDocumentGraphCallback = (params: OpenDocumentGraphParams) => Promise<boolean>;
/**
 * Open one of the app's modals/dashboards (see `shared/uiSurfaces.ts` for the
 * registry). `surface` is a `UiSurface.id`; `tab` and `subTab` are optional ids
 * within it, already validated against that surface. `group` is an agent group
 * id, sent only for a surface that opens on one.
 */
export type OpenModalParams = OpenUiSurfaceRequest;
export type OpenModalCallback = (params: OpenModalParams) => Promise<OpenSurfaceResult>;
/**
 * Callback type for atomically creating a new AI tab and dispatching a prompt into it.
 * Returns the new tab id alongside success so callers (e.g. `maestro-cli dispatch
 * --new-tab`) can address the same tab on later calls without owning a persistent
 * channel.
 */
/**
 * Consult another agent and return its answer (`maestro-cli ask`).
 *
 * Rides the same cross-agent consult path a typed `@mention` does - a hidden
 * tab on the target, no focus, no unread - but resolves with the answer instead
 * of streaming it into a chat bubble, because the caller here is an agent
 * waiting on a tool result rather than a human reading a transcript.
 */
export type ConsultAgentParams = RemoteAskerContext & {
	targetSessionId: string;
	question: string;
	/** The calling agent, when it named itself. Attribution + continuity. */
	fromSessionId?: string;
	/** The calling agent's AI tab, when its spawn stamped one. Places the consult pill. */
	fromTabId?: string;
	/** Forward the caller's transcript as context (off by default). */
	withContext?: boolean;
	/**
	 * Ask a `/btw` side question instead of consulting: the answer comes from a
	 * throwaway fork of one of the target's tabs, which is never written to.
	 */
	sideQuestion?: boolean;
	/** The target's tab a side question forks. Defaults to its active tab. */
	targetTabId?: string;
	/** How long the caller is willing to wait, already clamped by the CLI. */
	timeoutMs: number;
	/**
	 * The consulted agent's place in a consult chain, when `maestro-cli ask`
	 * admitted the consult (see shared/consultBudget.ts). The CLI has already
	 * spent for it; it only has to reach the consult's environment.
	 */
	consultChain?: ConsultChain;
};
export type ConsultAgentResult = {
	success: boolean;
	answer?: string;
	error?: string;
	canceled?: boolean;
	targetAgentName?: string;
	targetTabId?: string;
	targetToolType?: string;
};
export type ConsultAgentCallback = (params: ConsultAgentParams) => Promise<ConsultAgentResult>;
/**
 * Mark a delivered CLI dispatch in the transcript of the agent that ran it
 * (`maestro-cli dispatch` from an agent's shell). Fire-and-forget: the dispatch
 * already succeeded, and the pill is a record of it, not part of it.
 */
export type NoteAgentDelegationCallback = (notice: AgentDelegationNotice) => void;
/**
 * Result of `dispatch --new-tab`. The tab is created either way; `queued` says
 * whether its prompt started immediately or joined the agent's execution queue
 * because the agent was mid-turn. `error` carries the renderer's own reason for
 * a refusal, so the CLI can report what actually happened instead of inferring
 * one from a missing tab id.
 */
export type {
	NewAITabWithPromptResult,
	NewAITabWithPromptCallback,
} from '../../shared/pianola/pianola-dispatch';
/**
 * Result of enqueuing (or immediately dispatching) a CLI prompt into the
 * renderer's authoritative execution queue. When the target session is busy the
 * prompt joins `session.executionQueue` (FIFO by timestamp); when idle it is
 * dispatched immediately through the same path as a plain `dispatch`. Surfaced
 * so `maestro-cli dispatch --queue` can report the queue position to callers.
 */
export type EnqueueCommandFailureReason = 'session-not-found' | 'tab-not-found' | 'no-ai-tabs';
export type EnqueueCommandResult = {
	success: boolean;
	tabId?: string;
	/** True when the prompt was queued (session busy); false when dispatched now. */
	queued?: boolean;
	/** 1-based position in the queue when queued (1 = next to run). */
	queuePosition?: number;
	/** Total number of items in the queue after enqueuing. */
	queueLength?: number;
	/** Id of the queued item, for later tracking or removal. */
	itemId?: string;
	/**
	 * True when the text was one of Maestro's own commands (`/history`, `/skills`) and the renderer
	 * ran it for the tab, as the composer does, instead of starting a turn.
	 */
	ran?: boolean;
	/** The tab already ran this message (a resend of its id): no turn started. */
	answered?: boolean;
	error?: string;
	/** The window did not answer in time. It still has the request, so it may take it later. */
	unknown?: boolean;
	/**
	 * Machine-readable cause of a failure, so callers can react to a specific
	 * one without parsing `error`. Dispatch callbacks use `tab-not-found` to
	 * fall back to agent-level delivery when a `--callback-tab` has since been
	 * closed (see `deliverCallback` in `dispatch-callbacks/`).
	 */
	reason?: EnqueueCommandFailureReason;
};
export type EnqueueCommandCallback = (
	sessionId: string,
	command: string,
	inputMode?: 'ai' | 'terminal',
	tabId?: string,
	images?: string[],
	background?: boolean,
	/** Queue Held: always queue, paused, even on an idle agent. */
	held?: boolean,
	/** The queued turn's place in a consult chain (see ExecuteCommandCallback). */
	consultChain?: ConsultChain,
	/** `dispatch --routing`: the `@mention` routing the composer strip would set. */
	mentionRouting?: MentionRouting,
	/**
	 * The prompt is a `dispatch --notify-on-complete` wake, sent by main. The
	 * queued item is marked so it can never be steered into a running turn.
	 */
	dispatchCallback?: boolean,
	control?: PianolaQueueControl,
	/**
	 * The sender's own tab chips for this one message (`TurnInput.overrides`, Federation): the
	 * queued item runs under them. Never written to the tab.
	 */
	turnOverrides?: TurnOverrides,
	/** A Federation client's agent-only text for this turn (`TurnInput.agentContext`, `agentNotes`). */
	agentText?: TurnAgentText,
	/** The id a Federation client named for the message's entry (`TurnInput.entryId`). */
	entryId?: string,
	/** The computer the person sent it from (`TurnInput.originHost`). */
	originHost?: string,
	/**
	 * A message with an `originHost` that no person typed (`TurnInput.automated`). Without an
	 * `originHost` the renderer already takes the message for a dispatch.
	 */
	automated?: boolean,
	/** Sent over the client protocol: a hosted agent's turn (`MAESTRO_HOSTED_TURN`). */
	hostedTurn?: boolean
) => Promise<EnqueueCommandResult>;
/** A single queued item, mirrored from the renderer's executionQueue (`src/shared/queueSnapshot.ts`). */
export type { QueuedItemSnapshot };
/**
 * Per-session queue snapshot returned by the list_queue round-trip. Carries the
 * session state alongside the queued items so `maestro-cli queue list` can show
 * whether the agent is currently busy.
 */
export interface QueueSessionSnapshot {
	sessionId: string;
	name: string;
	state: string;
	items: QueuedItemSnapshot[];
}
export type ListQueueResult = {
	success: boolean;
	queues: QueueSessionSnapshot[];
	error?: string;
};
export type ListQueueCallback = (sessionId?: string) => Promise<ListQueueResult>;
export type RemoveQueueItemResult = { success: boolean; removed: boolean; error?: string };
export type RemoveQueueItemCallback = (
	sessionId: string,
	itemId: string
) => Promise<RemoveQueueItemResult>;
/** `maestro-cli queue hold|resume`: whether the item was found, and its paused state after. */
export type SetQueueItemPausedResult = {
	success: boolean;
	found: boolean;
	paused?: boolean;
	error?: string;
};
export type SetQueueItemPausedCallback = (
	sessionId: string,
	itemId: string,
	paused: boolean
) => Promise<SetQueueItemPausedResult>;
/** `maestro-cli queue merge`: whether the item was merged, and the item it was folded into. */
export type MergeQueueItemResult = {
	success: boolean;
	merged: boolean;
	mergedIntoId?: string;
	error?: string;
};
export type MergeQueueItemCallback = (
	sessionId: string,
	itemId: string
) => Promise<MergeQueueItemResult>;
/** `maestro-cli queue edit`: whether a waiting item had that id to rewrite. */
export type EditQueueItemResult = { success: boolean; found: boolean; error?: string };
export type EditQueueItemCallback = (
	sessionId: string,
	itemId: string,
	edit: QueuedTurnEdit
) => Promise<EditQueueItemResult>;
/** `maestro-cli queue move`: whether a waiting item had that id and the place was in range. */
export type MoveQueueItemResult = { success: boolean; moved: boolean; error?: string };
export type MoveQueueItemCallback = (
	sessionId: string,
	itemId: string,
	toIndex: number,
	tabId?: string
) => Promise<MoveQueueItemResult>;
/** `maestro-cli queue send-now`: whether the waiting item was dispatched out of turn. */
export type SendQueueItemNowResult = { success: boolean; sent: boolean; error?: string };
export type SendQueueItemNowCallback = (
	sessionId: string,
	itemId: string
) => Promise<SendQueueItemNowResult>;
/** `maestro-cli queue steer`: the renderer's own steer outcome, plus transport failure. */
export type SteerQueueItemResult = { success: boolean; result?: QueueSteerResult; error?: string };
export type SteerQueueItemCallback = (
	sessionId: string,
	itemId: string
) => Promise<SteerQueueItemResult>;
/**
 * Opens a URL as a browser tab in the desktop app.
 *
 * `background: true` creates the tab without stealing the user's place: the
 * active agent is left alone and the new tab does not become the visible one.
 * Agents doing research should always use it - a foreground tab yanks the
 * window out from under whatever the user is doing.
 *
 * Returns the created tab's id so the caller can close it again when done
 * (see `CloseBrowserTabCallback`).
 */
export interface OpenBrowserTabOptions {
	background?: boolean;
}
export type OpenBrowserTabResult = { success: boolean; tabId?: string };
export type OpenBrowserTabCallback = (
	sessionId: string,
	url: string,
	options?: OpenBrowserTabOptions
) => Promise<OpenBrowserTabResult>;

/**
 * Closes a browser tab by id. The owning agent is resolved in the renderer, so
 * callers only need the tab id returned by `OpenBrowserTabCallback`.
 */
export type CloseBrowserTabCallback = (tabId: string) => Promise<boolean>;

/**
 * Design Mode by selector or by region (`maestro-cli browser-pick`). Names an
 * element (`selector`) or a region in guest CSS px (`rect`), exactly one.
 * `tab` is either the tab id `open-browser` returned or the tab's Coworking id
 * (`browser:N`), resolved against `sessionId`. The pick runs through the
 * Coworking browser resolver, so it reaches the same renderer code a click or a
 * drag in Design Mode does.
 */
export type PickBrowserElementRequest = BrowserPickTarget & {
	sessionId: string;
	tab: string;
	note?: string;
	background?: boolean;
	/** True queues the pick as its own message instead of staging a chip. */
	queue?: boolean;
	/** The AI tab the pick goes to; left out, the agent's composer target. */
	aiTabId?: string;
};
export interface PickBrowserElementResult {
	success: boolean;
	error?: string;
	/** Renderer browser tab id the element was picked from. */
	tabId?: string;
	/** Coworking id of that tab, when Coworking knows it and the tab is visible to agents. */
	browserId?: string;
	/** The block the chip (or the queued message) carries, note included. */
	text?: string;
	/** Whether the pick carries a cropped screenshot. */
	screenshot: boolean;
	/** The AI tab whose composer holds the chip, or whose queue holds the message. */
	aiTabId?: string;
	/** The staged chip's id, for `browser-picks --remove`. Not set when queued. */
	pickId?: string;
	/** The queued message's id, for `queue remove`. Only set when queued. */
	queueItemId?: string;
}
export type PickBrowserElementCallback = (
	request: PickBrowserElementRequest
) => Promise<PickBrowserElementResult>;
/**
 * Set or read a browser tab's viewport preset (`maestro-cli browser-viewport`).
 * `tab` is either the tab id `open-browser` returned or the tab's Coworking id
 * (`browser:N`), resolved against `sessionId`, as `PickBrowserElementRequest`'s
 * is. With `preset` the tab is set to it; without, it is only read. Runs through
 * the Coworking browser resolver as the host-only `viewport` op, so it reaches
 * the same store write the toolbar's viewport control ends in.
 */
export interface BrowserViewportRequest {
	sessionId: string;
	tab: string;
	preset?: BrowserViewportPreset;
}
export interface BrowserViewportResult {
	success: boolean;
	error?: string;
	/** Renderer browser tab id. */
	tabId?: string;
	/** Coworking id of that tab, when Coworking knows it and the tab is visible to agents. */
	browserId?: string;
	/** The preset the tab shows after the call. */
	preset?: BrowserViewportPreset;
	/** The preset it showed before the call (the same, when nothing changed). */
	previous?: BrowserViewportPreset;
}
export type BrowserViewportCallback = (
	request: BrowserViewportRequest
) => Promise<BrowserViewportResult>;
/**
 * One Design Mode chip verb (`maestro-cli browser-picks`), forwarded to the
 * renderer that holds the chips staged in the agent's composer and answered
 * with what it found or removed. Resolves rather than rejects on a miss, for
 * the same reason `SnoozeCommandCallback` does.
 */
export type DesignPickCommandCallback = (
	request: DesignPickCommandRequest
) => Promise<DesignPickCommandResult>;
export interface OpenTerminalTabConfig {
	/** Explicit signal that the agent is waiting for a person at this terminal. */
	inputRequired?: boolean;
	cwd?: string;
	shell?: string;
	name?: string | null;
	/**
	 * Command to run in the new terminal. Stored as the tab's startup command, so
	 * it also re-runs if the tab is restarted or the app is reopened - which is
	 * the behavior a long-running `npm run dev` wants.
	 */
	command?: string;
}
export interface OpenTerminalTabResult {
	success: boolean;
	tabId?: string;
	/** Why no tab was opened, when the desktop knows. */
	error?: string;
}
export type OpenTerminalTabCallback = (
	sessionId: string,
	config: OpenTerminalTabConfig,
	options?: { background?: boolean }
) => Promise<OpenTerminalTabResult>;

/**
 * Writes raw data into an already-open desktop terminal tab. `tabRef` is a tab
 * id or display name; omitted means the agent's active terminal tab.
 */
export interface WriteTerminalTabPayload {
	tabRef?: string;
	data: string;
}
export interface WriteTerminalTabResult {
	success: boolean;
	error?: string;
	/** The tab that actually received the write, echoed back for reporting. */
	tabId?: string;
	tabName?: string;
}
export type WriteTerminalTabCallback = (
	sessionId: string,
	payload: WriteTerminalTabPayload
) => Promise<WriteTerminalTabResult>;

/**
 * A desktop terminal tab. Terminal tabs live only in renderer state, so this is
 * assembled there and passed back through the remote bridge.
 */
export interface TerminalTabInfo {
	tabId: string;
	agentId: string;
	agentName: string;
	name: string;
	cwd: string;
	pid: number;
	state: string;
	active: boolean;
	startupCommand: string | null;
	/** The computer its shell is on, by name; null until the shell has started once. */
	computer: string | null;
}
export type ListTerminalTabsCallback = (sessionId?: string) => Promise<TerminalTabInfo[]>;

/**
 * Read a terminal tab's scrollback. The counterpart to WriteTerminalTabPayload:
 * `send-terminal` types into a shell, this reads back what it printed.
 */
export interface ReadTerminalTabPayload {
	/** Tab id or display name. Omitted means the agent's active terminal. */
	tabRef?: string;
	/**
	 * Tail-truncate to the last N lines. Applied in the renderer, before the
	 * buffer crosses IPC - a `tail -f` tab can hold megabytes of scrollback and
	 * shipping all of it just to drop it here would be wasted copying.
	 */
	tail?: number;
}

export interface ReadTerminalTabResult {
	success: boolean;
	error?: string;
	/** The tab that was actually read, echoed back for reporting. */
	tabId?: string;
	tabName?: string;
	cwd?: string;
	/** PTY lifecycle state: 'idle' | 'busy' | 'exited'. Tells the caller whether
	 *  the output is final or the command is still running. */
	state?: string;
	content?: string;
	/** Total lines in the buffer before tail-truncation, so a caller can tell
	 *  "that's everything" from "that's the last 200 of 4000". */
	totalLines?: number;
}

export type ReadTerminalTabCallback = (
	sessionId: string,
	payload: ReadTerminalTabPayload
) => Promise<ReadTerminalTabResult>;

/**
 * Re-read an agent's Auto Run documents.
 *
 * `background` suppresses the agent switch the renderer otherwise performs to
 * get the target refreshed; the refresh itself happens either way.
 */
export type RefreshAutoRunDocsCallback = (
	sessionId: string,
	background?: boolean
) => Promise<boolean>;

/**
 * Updates the Auto Run folder for an existing session. Mirrors what the desktop
 * app does when the user picks a different folder via `dialog.selectFolder` -
 * the renderer reloads the document list from the new path and persists the
 * choice to session storage. Used by the web UI's `FolderPickerSheet`.
 */
export type SetSessionAutoRunFolderCallback = (
	sessionId: string,
	folderPath: string
) => Promise<{ success: boolean; error?: string }>;

/**
 * Notification kinds supported by the desktop app.
 * Toast = persistent dismissable notification (queued).
 * CenterFlash = momentary single-slot center-screen confirmation.
 */

/**
 * Five canonical colors shared by Toast and Center Flash (one design language).
 * `theme` adapts to the active theme.
 *
 *   green  - succeeded
 *   yellow - heads-up / soft warning
 *   orange - more emphatic warning
 *   red    - failed / blocked
 *   theme  - default; matches the active theme's accent color (no semantic)
 */
export type NotifyCenterFlashColor = 'green' | 'yellow' | 'orange' | 'red' | 'theme';
export type NotifyToastColor = NotifyCenterFlashColor;

/**
 * @deprecated Legacy semantic alias. Prefer `NotifyToastColor`.
 *   success → green, info → theme, warning → yellow, error → red
 */
export type NotifyToastKind = 'success' | 'info' | 'warning' | 'error';

/**
 * @deprecated Legacy semantic alias. Prefer `NotifyCenterFlashColor`.
 *   success → green, info → theme, warning → yellow, error → red
 */
export type NotifyCenterFlashVariant = 'success' | 'info' | 'warning' | 'error';

/**
 * Data-driven click intent for an externally-fired toast. Alias of the
 * canonical `ToastClickAction` (`shared/toastClickAction.ts`) - the only
 * subset that survives serialization across the IPC bridge.
 */
export type NotifyToastClickAction = ToastClickAction;

export interface NotifyToastParams {
	title: string;
	message: string;
	/** One of the 5 canonical colors. Default: `'theme'`. */
	color: NotifyToastColor;
	/** Normalized auto-dismiss milliseconds; the raw WebSocket duration remains seconds. */
	duration?: number;
	/**
	 * Sticky toast - no auto-dismiss, requires the user to click the close
	 * button to dismiss. Use for critical messages the user must acknowledge.
	 */
	dismissible?: boolean;
	/** Optional agent/session ID - clicking the toast jumps to it. */
	sessionId?: string;
	/**
	 * Optional explicit source-agent label rendered in the toast header strip.
	 * Unlike the name resolved from `sessionId` (which requires the agent to be
	 * loaded in the desktop store), this is store-independent - so cron- and
	 * watchdog-fired toasts always show who produced them. When set, it wins over
	 * the resolved session name for display; `sessionId` still drives click-jump.
	 */
	sourceAgent?: string;
	/** Optional AI tab ID within the agent - paired with `sessionId` for jump-to-tab. */
	tabId?: string;
	/** Optional inline action link rendered beneath the message body (opens in browser). */
	actionUrl?: string;
	/** Optional label for `actionUrl` (defaults to the URL itself). */
	actionLabel?: string;
	/**
	 * Optional click action describing what happens when the toast body is
	 * clicked. Takes precedence over `sessionId`/`tabId`-driven jump behavior.
	 */
	clickAction?: NotifyToastClickAction;
}

export interface NotifyCenterFlashParams {
	message: string;
	detail?: string;
	/** One of the 5 canonical colors. Default: `'theme'`. */
	color: NotifyCenterFlashColor;
	/** Auto-dismiss ms; 0 = never. Omitted = renderer default (1500ms). */
	duration?: number;
}

export type NotifyToastCallback = (params: NotifyToastParams) => Promise<boolean>;
/** Open/update/close an agent-driven cadenza view. Resolves true on success. */
export type CadenzaViewCallback = (params: CadenzaPayload) => Promise<boolean>;

/** Add/update/move/remove/clear an item on the agent-driven movement. */
export type MovementViewCallback = (params: MovementPayload) => Promise<boolean>;

/** Read the current movement snapshot (items + size) for agent awareness. */
export type GetMovementStateCallback = () => Promise<MovementStateSnapshot | null>;
/** Capture the live HTML Movement viewport plus its runtime diagnostics. */
export type GetMovementDesignerInspectionCallback = (
	id: string
) => Promise<MovementDesignerInspection | null>;
/** Perform one selector-scoped action inside a sandboxed HTML Movement. */
export type InteractMovementDesignerCallback = (
	id: string,
	action: ConcertoDesignerAction
) => Promise<ConcertoDesignerActionResult>;
export type NotifyCenterFlashCallback = (params: NotifyCenterFlashParams) => Promise<boolean>;
/**
 * Everything a support package collects from (agent detector, process manager,
 * stores). `maestro-cli support-package` and `feedback submit --support-package`
 * need it to build the same zip the desktop's Create Debug Package does.
 */
export type GetDebugPackageDepsCallback = () => DebugPackageDependencies;
/** A `configure_auto_run` launch, with the per-run settings the Auto Run panel also offers. */
export type RemoteAutoRunConfig = ConfigureAutoRunConfig & {
	/** `document` works a whole document per turn (`--per-document`). */
	taskSelectionMode?: TaskSelectionMode;
	/** Auto-resume after an error, this run only (`AutoResumeConfigFields`). */
	autoResumeOnError?: boolean;
	autoResumeAfterMin?: number;
	maxAutoResumes?: number;
	/** Skip the notices a worktree launch raises while it sets up (`--background`). */
	background?: boolean;
};

export type ConfigureAutoRunCallback = (
	sessionId: string,
	config: RemoteAutoRunConfig
) => Promise<{ success: boolean; playbookId?: string; error?: string }>;

/**
 * Launch a Goal-Driven Auto Run that the DESKTOP owns, from the CLI
 * (`goal-run --visible`). Distinct from `ConfigureAutoRunCallback`, which is
 * document/playbook-driven: goal mode has no documents, so it carries a
 * `GoalRunConfig` instead and routes to the same `startBatchRun({ goalConfig })`
 * entry point the Auto Run modal's Go button uses.
 *
 * Resolves only once the renderer has confirmed the run actually reached a
 * running state (or failed to start). Reporting "launched" before that would
 * hand the CLI a success for a run that silently bailed on a missing prompt
 * template or the Auto Run kill switch.
 */
export type LaunchGoalRunCallback = (
	sessionId: string,
	config: GoalRunLaunchInput
) => Promise<{
	success: boolean;
	/** Id of the AI tab the run surfaces on, for the `maestro://` deep link. */
	tabId?: string;
	/** Stable machine-readable failure code (AGENT_BUSY, SESSION_NOT_FOUND, ...). */
	code?: string;
	error?: string;
}>;

/**
 * Callback type for fetching current theme.
 */
export type GetThemeCallback = () => Theme | null;

/**
 * Callback type for fetching the current global Bionify reading-mode setting.
 */
export type GetBionifyReadingModeCallback = () => boolean;

/**
 * Callback type for fetching custom AI commands.
 */
export type GetCustomCommandsCallback = () => CustomAICommand[];

// =============================================================================
// External Session Inspection (maestro-cli session list / session show)
// =============================================================================

/**
 * Single open AI tab surfaced by `maestro-cli session list`.
 *
 * `tabId` is the addressable identifier consumers (Maestro-Discord, Cue) pass
 * back to `dispatch --session <id>` and `session show <id>`. `sessionId` is
 * an alias kept for symmetry with `dispatch`'s response shape - the duplicate
 * field lets polling consumers use whichever name they prefer.
 *
 * The shape itself lives in `shared/desktopTabs.ts` so the CLI reads the same
 * declaration this end writes; this alias is the main-process name for it.
 */
export type DesktopSessionEntry = DesktopTabEntry;

export type { SessionHistoryMessage, GetSessionHistoryOptions };

export interface SessionHistoryResult extends TabProviderInspection {
	currentTurn?: import('../../shared/currentTurn').CurrentTurnRead;
	tabId: string;
	sessionId: string;
	agentId: string;
	agentSessionId: string | null;
	/** Agent working directory, when known. Used for project-scoped automation. */
	projectPath?: string;
	messages: SessionHistoryMessage[];
}

/** A read of the stored record, which can also ask for the native current turn. */
export interface GetStoredSessionHistoryOptions extends GetSessionHistoryOptions {
	/** Explicit full native current-turn observation; legacy filters do not apply. */
	currentTurn?: boolean;
	/** Internal reads do not establish generic capture interest. Grants no send authority. */
	currentTurnInterest?: 'pianola';
	/** Host-only socket identity; never populated from a payload. */
	observationClient?: { once(event: 'close', listener: () => void): unknown };
	expectedCursor?: import('../../shared/currentTurn').CurrentTurnCursor;
	deltaBase?: import('../../shared/currentTurn').CurrentTurnCursor;
}

/** Options of one listing read. */
export interface ListDesktopSessionsOptions {
	/**
	 * The caller only waits for this AI tab to reach the listing. While no stored
	 * agent holds it, the answer is an empty, incomplete snapshot: a full listing
	 * is megabytes on a large install, and the caller polls.
	 */
	awaitTabId?: string;
}

/** Callback to enumerate all open AI tabs across all desktop agents. */
export type ListDesktopSessionsCallback = (
	options?: ListDesktopSessionsOptions
) => DesktopSessionEntry[] | DesktopSessionsSnapshot;

/** Callback to fetch a tab's full conversation history by tabId. */
export type GetSessionHistoryCallback = (
	tabId: string,
	options?: GetSessionHistoryOptions
) => Promise<SessionHistoryResult | null>;

/**
 * The same tab read from the store alone, without a round trip to the renderer. Pianola needs
 * it: its cursors count stored rows, and its authority checks may not yield between the read
 * and the answer.
 */
export type GetStoredSessionHistoryCallback = (
	tabId: string,
	options?: GetStoredSessionHistoryOptions
) => SessionHistoryResult | null;

/**
 * Callback to fetch a hosted agent's tab history from its host (`session show` on a hosted tab).
 * Returns null, at once, when the tab is not a hosted agent's (the local read answers); the
 * promise rejects when the host cannot be read.
 */
export type GetHostedSessionHistoryCallback = (
	tabId: string,
	options?: GetSessionHistoryOptions
) => Promise<SessionHistoryResult> | null;

/**
 * Callback type for fetching history entries.
 * Uses HistoryEntry from shared/types.ts as the canonical type.
 */
export type GetHistoryCallback = (
	projectPath?: string,
	sessionId?: string
) =>
	| import('../../shared/types').HistoryEntry[]
	| Promise<import('../../shared/types').HistoryEntry[]>;

/**
 * Callback to get all connected web clients.
 */
export type GetWebClientsCallback = () => Map<string, WebClient>;

// =============================================================================
// Web UX Parity Types
// =============================================================================

/**
 * Union type for setting values exposed to web.
 */
export type SettingValue = string | number | boolean | null;

/**
 * Curated subset of settings exposed to the web interface.
 */
export interface WebSettings {
	relayArchiveHours: number;
	theme: string;
	fontSize: number;
	enterToSendAI: boolean;
	defaultSaveToHistory: boolean;
	defaultShowThinking: string;
	autoScroll: boolean;
	notificationsEnabled: boolean;
	audioFeedbackEnabled: boolean;
	colorBlindMode: string;
	conductorProfile: string;
	/** Max agent output lines per message before truncation. `null` = All (Infinity serialized). */
	maxOutputLines: number | null;
	/** User-customized keyboard shortcuts (partial overrides of DEFAULT_SHORTCUTS). */
	shortcuts: Record<string, Shortcut>;
}

/**
 * Group info for web.
 */
export interface GroupData {
	id: string;
	name: string;
	emoji: string | null;
	parentGroupId?: string;
	sessionIds: string[];
}

/**
 * Auto Run document metadata.
 */
export interface AutoRunDocument {
	filename: string;
	path: string;
	taskCount: number;
	completedCount: number;
	/** Subfolder (relative path without filename), empty string for root */
	folder?: string;
}

/**
 * Playbook document entry surfaced to web/CLI clients.
 * Matches PlaybookDocumentEntry in shared/types.ts but kept local to the
 * web-server module to avoid pulling shared types into the web bundle.
 */
export interface WebPlaybookDocument {
	filename: string;
	resetOnCompletion: boolean;
}

/**
 * Saved Playbook configuration (subset surfaced to web/mobile clients).
 * Worktree settings are intentionally omitted - they're desktop-only.
 */
export interface WebPlaybook {
	id: string;
	name: string;
	createdAt: number;
	updatedAt: number;
	documents: WebPlaybookDocument[];
	loopEnabled: boolean;
	maxLoops?: number | null;
	prompt: string;
}

/**
 * File tree entry.
 */
export interface FileTreeNode {
	name: string;
	path: string;
	isDirectory: boolean;
	children?: FileTreeNode[];
	size?: number;
}

/**
 * File content response.
 */
export interface FileContentResult {
	content: string;
	language: string;
	size: number;
	truncated: boolean;
}

/**
 * Git status entry.
 */
export interface GitStatusFile {
	path: string;
	status: string;
	staged: boolean;
}

/**
 * Git status response.
 */
export interface GitStatusResult {
	branch: string;
	files: GitStatusFile[];
	ahead: number;
	behind: number;
}

/**
 * Git diff response.
 */
export interface GitDiffResult {
	diff: string;
	files: string[];
}

/**
 * Notification broadcast payload.
 */
export interface NotificationEvent {
	eventType:
		| 'agent_complete'
		| 'agent_error'
		| 'autorun_complete'
		| 'autorun_task_complete'
		| 'context_warning';
	sessionId: string;
	sessionName: string;
	message: string;
	severity: 'info' | 'warning' | 'error';
}

// =============================================================================
// Web UX Parity Callback Types
// =============================================================================

export type GetSettingsCallback = () => WebSettings;
export type SetSettingCallback = (key: string, value: SettingValue) => Promise<boolean>;
export type GetGroupsCallback = () => GroupData[];
export type CreateGroupCallback = (
	name: string,
	emoji?: string,
	parentGroupId?: string,
	appearance?: GroupAppearance
) => Promise<{ id: string } | null>;
export type RenameGroupCallback = (groupId: string, name: string) => Promise<boolean>;
/**
 * Apply a validated group update. Resolves `false` when the group is gone or
 * the requested reparent would break the one-level nesting rule - the renderer
 * is the only place that can answer either question.
 */
export type UpdateGroupCallback = (groupId: string, update: GroupUpdateRequest) => Promise<boolean>;
/**
 * Write a group's Group Settings profile and pill label (`update-group-settings`).
 * The reply carries what was stored and, for a publish, what it reached, so it
 * is a result object rather than the bare boolean `update_group` answers with.
 */
export type UpdateGroupSettingsCallback = (
	groupId: string,
	request: GroupSettingsUpdateRequest
) => Promise<GroupSettingsUpdateResult>;
export type DeleteGroupCallback = (groupId: string) => Promise<boolean>;
export type MoveSessionToGroupCallback = (
	sessionId: string,
	groupId: string | null
) => Promise<boolean>;
/**
 * Optional configuration fields for session creation via CLI/web.
 * These map 1:1 to the optional params of createNewSession in useSessionCrud.ts.
 */
export interface CreateSessionConfig {
	nudgeMessage?: string;
	/** Unvalidated; the renderer reads it with `parseAutoDriveEdit`. */
	autoDrive?: unknown;
	newSessionMessage?: string;
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	customModel?: string;
	customEffort?: string;
	/** Codex Cyber access program (Daybreak). Validated by the renderer. */
	cyberAccessProgram?: string;
	customContextWindow?: number;
	/**
	 * Provenance of {@link customContextWindow} (finding AD1). `'user-edited'`
	 * only when a human deliberately chose the number - typing
	 * `--context-window` on the CLI qualifies. The desktop New Agent modal does
	 * NOT set it: its control is seeded from the agent-level config, so that
	 * write is a materialization of the default rather than a choice.
	 */
	contextWindowSource?: 'user-edited';
	customProviderPath?: string;
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	autoRunFolderPath?: string;
	/** Local Models gateway URL. The CLI validated it; the renderer checks it again. */
	gatewayUrl?: string;
	/**
	 * model source, as data off the wire. The CLI checked it; the renderer
	 * checks it again with `parseRunOnEdit` before it is stored.
	 */
	runOn?: unknown;
	/**
	 * `false` creates the agent bare, without the group's defaults
	 * (`create-agent --no-group-defaults`). Absent or `true` seeds from the
	 * group named by `groupId`, when it holds defaults.
	 */
	seedFromGroup?: boolean;
	/** Extra directories granted beyond the working directory. */
	additionalDirectories?: AdditionalDirectory[];
	/** Adaptive Mode (Claude token source). Absent means the agent's default. */
	enableMaestroP?: boolean;
	/** Only meaningful with {@link enableMaestroP} on. */
	maestroPMode?: 'interactive' | 'dynamic';
	/** Only meaningful with {@link enableMaestroP} on. */
	maestroPPath?: string;
	/** Agent Resilience toggles; absent means ON. */
	retryOnAvailabilityErrors?: boolean;
	retryOnTokenExhaustion?: boolean;
	/** Codex only: spend a reset credit on quota exhaustion. Absent means off. */
	codexAutoResetOnExhaustion?: boolean;
	codexKeepAlive?: boolean;
	/** Codex only: chat-turn transport. Absent means `exec`. */
	codexTransport?: CodexTransport;
	/** Optional native protocol mode. Absent means current. */
	harnessControlMode?: HarnessControlMode;
	/** Studio Left Bar kind: omitted or `'agent'` = long-lasting agent; `'conversation'` = lightweight thread. */
	sessionKind?: 'agent' | 'conversation';
}

export type CreateSessionCallback = (
	name: string,
	toolType: string,
	cwd: string,
	groupId?: string,
	config?: CreateSessionConfig,
	background?: boolean
) => Promise<({ sessionId: string } & Partial<GroupSeededCreateReport>) | null>;
/**
 * Create a new agent in a git worktree branched off an existing parent agent,
 * without an Auto Run playbook. The desktop creates the worktree on disk, builds
 * a child session linked to the parent, and returns the new agent's session id.
 */
export type CreateWorktreeSessionCallback = (
	parentSessionId: string,
	config: {
		branchName: string;
		baseBranch?: string;
	},
	background?: boolean
) => Promise<{ success: boolean; sessionId?: string; error?: string }>;
export interface DeleteSessionResult {
	success: boolean;
	error?: string;
}

export type DeleteSessionCallback = (sessionId: string) => Promise<DeleteSessionResult>;
export type RenameSessionCallback = (sessionId: string, newName: string) => Promise<boolean>;
export type UpdateSessionCwdCallback = (
	sessionId: string,
	newCwd: string
) => Promise<{ success: boolean; error?: string }>;
/**
 * Update an agent's SSH execution config. `sshPatch` is a partial bag of
 * `sessionSshRemoteConfig` fields (`enabled`, `remoteId`, `workingDirOverride`,
 * `syncHistory`, `shareHistoryToProjectDir`); only the provided keys are merged
 * onto the existing config, so a caller can flip one field without re-sending
 * the whole block. Typed as a plain record because the payload crosses the IPC
 * bridge to the renderer.
 */
export type UpdateSessionSshCallback = (
	sessionId: string,
	sshPatch: Record<string, unknown>
) => Promise<{ success: boolean; error?: string }>;
/**
 * Update an agent's editable per-session config from the CLI/web. `configPatch`
 * is a partial bag of the fields the Edit Agent modal exposes (nudge / new
 * session message, custom binary path / args / env vars, model, effort, context
 * window, the Codex transport `codexTransport`, and the Claude token-source
 * tri-state `enableMaestroP` / `maestroPMode` / `maestroPPath`). Only the provided keys are applied; a key
 * present with value `null` clears that field to undefined. Typed as a plain
 * record because the payload crosses the IPC bridge to the renderer.
 */
export type UpdateSessionConfigCallback = (
	sessionId: string,
	configPatch: Record<string, unknown>
) => Promise<TabConfigResult>;
export type GetAutoRunDocsCallback = (sessionId: string) => Promise<AutoRunDocument[]>;
export type GetAutoRunDocContentCallback = (sessionId: string, filename: string) => Promise<string>;
export type SaveAutoRunDocCallback = (
	sessionId: string,
	filename: string,
	content: string
) => Promise<boolean>;
export type StopAutoRunCallback = (sessionId: string) => Promise<boolean>;
export type ResetAutoRunDocTasksCallback = (
	sessionId: string,
	filename: string
) => Promise<boolean>;
export type ResumeAutoRunErrorCallback = (sessionId: string) => Promise<boolean>;
export type SkipAutoRunDocumentCallback = (sessionId: string) => Promise<boolean>;
export type AbortAutoRunErrorCallback = (sessionId: string) => Promise<boolean>;
export type ListPlaybooksCallback = (sessionId: string) => Promise<WebPlaybook[]>;
export type CreatePlaybookCallback = (
	sessionId: string,
	playbook: {
		name: string;
		documents: WebPlaybookDocument[];
		loopEnabled: boolean;
		maxLoops?: number | null;
		prompt: string;
	}
) => Promise<WebPlaybook | null>;
export type UpdatePlaybookCallback = (
	sessionId: string,
	playbookId: string,
	updates: Partial<{
		name: string;
		documents: WebPlaybookDocument[];
		loopEnabled: boolean;
		maxLoops?: number | null;
		prompt: string;
	}>
) => Promise<WebPlaybook | null>;
export type DeletePlaybookCallback = (sessionId: string, playbookId: string) => Promise<boolean>;
export type GetGitStatusCallback = (sessionId: string) => Promise<GitStatusResult>;
export type GetGitDiffCallback = (sessionId: string, filePath?: string) => Promise<GitDiffResult>;

/**
 * Result for the `get_git_branches` WebSocket message - used by mobile Run-in-Worktree
 * picker to populate the base-branch dropdown.
 */
export interface GitBranchesResult {
	branches: string[];
	/** Currently checked-out branch (used to default the selection in the picker). */
	currentBranch?: string;
}

export type GetGitBranchesForSessionCallback = (sessionId: string) => Promise<GitBranchesResult>;

/**
 * One entry returned by the `list_worktrees` WebSocket message.
 */
export interface WorktreeEntry {
	path: string;
	branch: string | null;
	isBare: boolean;
}

export interface ListWorktreesResult {
	worktrees: WorktreeEntry[];
}

export type ListWorktreesForSessionCallback = (sessionId: string) => Promise<ListWorktreesResult>;

// =============================================================================
// Group Chat Types
// =============================================================================

/**
 * Group chat message and state as the web interface and maestro-cli see them.
 * The shapes live in shared/groupChatRemote so the renderer that answers these
 * requests and the bridge that relays them cannot drift.
 */
export type GroupChatMessage = RemoteGroupChatMessage;
export type GroupChatState = RemoteGroupChatState;

// =============================================================================
// Group Chat Callback Types
// =============================================================================

/**
 * Optional knobs for starting a group chat remotely. `topic` names the chat; the
 * opening `message` (defaulting to the topic) is what the moderator receives,
 * with every participant @mentioned so the router adds them with their full
 * agent config (SSH, custom args, env).
 */
export interface StartGroupChatOptions {
	/** Agent type that moderates (e.g. 'claude-code'). Defaults to the first participant's type. */
	moderatorAgentId?: string;
	/** SSH remote the moderator runs on. Omitted = this machine. */
	moderatorSshRemoteId?: string;
	/** Opening message for the moderator. Defaults to the topic. */
	message?: string;
}

/** `chatId` on success; `error` names why nothing (or only the empty chat) was created. */
export interface StartGroupChatResult {
	chatId?: string;
	error?: string;
}

export type StartGroupChatCallback = (
	topic: string,
	participantIds: string[],
	options?: StartGroupChatOptions
) => Promise<StartGroupChatResult | null>;
export type GetGroupChatStateCallback = (chatId: string) => Promise<GroupChatState | null>;
export type StopGroupChatCallback = (chatId: string) => Promise<boolean>;
export type ArchiveGroupChatCallback = (chatId: string, archived: boolean) => Promise<boolean>;
export type SetGroupChatUnreadCallback = (chatId: string, unread: boolean) => Promise<boolean>;
export interface AddGroupChatParticipantResult {
	success: boolean;
	/** The participant's name in the chat. */
	participantName?: string;
	/** True when the agent was already a participant; nothing changed. */
	alreadyMember?: boolean;
	error?: string;
}
/** Add the agent with this exact GUID to a group chat. */
export type AddGroupChatParticipantCallback = (
	chatId: string,
	agentId: string
) => Promise<AddGroupChatParticipantResult>;
export type SendGroupChatMessageCallback = (chatId: string, message: string) => Promise<boolean>;
/** What to steer into a chat's running round: a queued message by id, or new text. */
export interface SteerGroupChatRequest {
	itemId?: string;
	message?: string;
	readOnly?: boolean;
}
export type SteerGroupChatCallback = (
	chatId: string,
	request: SteerGroupChatRequest
) => Promise<GroupChatSteerResult>;
/** Edit the text of one queued message (`edit_group_chat_queued_item`). */
export type EditGroupChatQueuedItemCallback = (
	chatId: string,
	itemId: string,
	text: string
) => Promise<{ outcome: GroupChatQueueEditOutcome }>;
export type GetGroupChatsCallback = () => Promise<GroupChatState[]>;
/** Read, approve, cancel, dismiss, or edit a stage of a chat's staged workflow run (`group_chat_workflow`). */
export type GroupChatWorkflowCallback = (
	chatId: string,
	action: GroupChatWorkflowAction,
	edit?: unknown
) => Promise<GroupChatWorkflowActionResult>;

// =============================================================================
// Context Management Callback Types
// =============================================================================

/**
 * One overlay-menu context operation (Compact, Merge Into, Send to Agent),
 * answered by the renderer that owns the source agent.
 */
export type TabContextOpCallback = (request: TabContextOpRequest) => Promise<TabContextOpResult>;
export type CreateGistCallback = (
	sessionId: string,
	description: string,
	isPublic: boolean,
	/**
	 * Provider session id to publish instead of the agent's open AI tabs.
	 * Headless callers (Relay, playbooks, Cue, CI) hold a provider session id
	 * rather than a desktop tab, and publishing the agent's tabs for them
	 * leaks an unrelated conversation.
	 */
	agentSessionId?: string,
	/**
	 * Publish even when the secret screen found something. Set only by
	 * `maestro-cli gist create --allow-secrets`.
	 */
	allowSecrets?: boolean
) => Promise<CreateGistResult>;

// =============================================================================
// Cue Automation Types
// =============================================================================

/** Web-specific Cue subscription metadata (simplified from engine types) */
export interface CueSubscriptionInfo {
	id: string;
	name: string;
	eventType: string;
	pattern?: string;
	schedule?: string;
	sessionId: string;
	sessionName: string;
	enabled: boolean;
	/** The subscription's gate condition, when it has one. See
	 *  `CueSubscription.gate`. Set with `set_cue_subscription_gate`. */
	gate?: string;
	/** What the gate does when its model cannot answer. Present only beside a
	 *  `gate`, and only when the subscription spells it out (absent = run). */
	gateOnUnavailable?: CueGateOnUnavailable;
	/** `screen_injection` as written: `true` or `false`. Absent is the default
	 *  (shell commands that use untrusted text are screened). Set with
	 *  `set_cue_subscription_injection_screen`. */
	screenInjection?: boolean;
	/** `injection_threshold` as written. Absent means 0.8. */
	injectionThreshold?: number;
	/** `on_battery` as written: `run` or `hold`. Absent follows the Save battery
	 *  setting. Set with `set_cue_subscription_on_battery`. */
	onBattery?: CueOnBattery;
	/** Present while this subscription has work waiting for power. */
	batteryWaiting?: Pick<
		CueBatteryWaitingSubscription,
		'waitingSince' | 'fires' | 'runs' | 'reason'
	>;
	lastTriggered?: number;
	triggerCount: number;
	/** The run's model choice, when the subscription sets one. */
	tier?: CueTurnSettings['tier'];
	model?: string;
	effort?: CueTurnSettings['effort'];
	/** `failing` once the subscription failed `failure_alert_threshold` runs in
	 *  a row on this agent; back to `ok` when a run succeeds. */
	health: CueSubscriptionHealth;
	/** The current run of consecutive failures, present from the first failure
	 *  (so a streak still below the threshold is visible too). */
	failureStreak?: CueSubscriptionFailureStreakInfo;
}

/** `cue list` view of a {@link CueFailureStreak}. */
export type CueSubscriptionFailureStreakInfo = Pick<
	CueFailureStreak,
	| 'consecutiveFailures'
	| 'firstFailedAt'
	| 'lastFailedAt'
	| 'lastStatus'
	| 'lastError'
	| 'alertThreshold'
>;

/** Web-specific Cue activity log entry (simplified from engine types) */
export interface CueActivityEntry {
	id: string;
	subscriptionId: string;
	subscriptionName: string;
	eventType: string;
	sessionId: string;
	timestamp: number;
	/** `gated`: the subscription's gate skipped the event and nothing ran;
	 *  `result` then carries the gate's reason. `blocked`: the prompt-injection
	 *  screen refused the run; `result` names the variable and the score. */
	status: 'triggered' | 'running' | 'completed' | 'failed' | 'gated' | 'blocked';
	result?: string;
	duration?: number;
}

// =============================================================================
// Cue Automation Callback Types
// =============================================================================

export interface CueEngineStatusInfo {
	enabled: boolean;
	leaseBlockedReason: string | null;
	/** Whether Cue holds work for power. Null when no engine is running. */
	battery: CueBatteryStatus | null;
}

export type GetCueStatusCallback = () => Promise<CueEngineStatusInfo>;
export type GetCueSubscriptionsCallback = (sessionId?: string) => Promise<CueSubscriptionInfo[]>;
export type ToggleCueSubscriptionCallback = (
	subscriptionId: string,
	enabled: boolean
) => Promise<boolean>;
/** Set (`gate` present) or remove (`null`) a subscription's gate. */
export type SetCueSubscriptionGateCallback = (
	subscriptionId: string,
	gate: CueGateSetting | null
) => Promise<CueGateWriteResult>;
/** Set a subscription's prompt-injection screen (mode and threshold). */
export type SetCueSubscriptionInjectionScreenCallback = (
	subscriptionId: string,
	setting: CueInjectionScreenSetting
) => Promise<CueInjectionScreenWriteResult>;
/** Set or remove (`null`) a subscription's `on_battery`. */
export type SetCueSubscriptionOnBatteryCallback = (
	subscriptionId: string,
	onBattery: CueOnBattery | null
) => Promise<CueOnBatteryWriteResult>;
export type GetCueFleetCallback = (request: CueFleetRequest) => Promise<CueFleetResponse | null>;
export type GetCueActivityCallback = (
	sessionId?: string,
	limit?: number
) => Promise<CueActivityEntry[]>;
export type TriggerCueSubscriptionCallback = (
	subscriptionName: string,
	prompt?: string,
	sourceAgentId?: string,
	/** Set when a Cue run fired the trigger, not a person. */
	origin?: CueTriggerOrigin
) => Promise<CueTriggerOutcome>;
/** What every Cue subscription does on battery. Null when the engine is not running. */
export type GetCueBatteryCallback = () => Promise<CueBatteryList | null>;
export type CueParityActionCallback = (
	action: string,
	payload: Record<string, unknown>,
	actor: { cli: boolean; clientId?: string }
) => Promise<unknown>;

// =============================================================================
// Usage Dashboard Types
// =============================================================================

/** Achievement data for web interface */
export interface AchievementData {
	id: string;
	name: string;
	description: string;
	unlocked: boolean;
	unlockedAt?: number;
	progress?: number;
	maxProgress?: number;
}

// =============================================================================
// Usage Dashboard Callback Types
// =============================================================================

export type GetAchievementsCallback = () => Promise<AchievementData[]>;

// =============================================================================
// Director's Notes Callback Types
// =============================================================================

export type DirectorNotesSynopsisResult = SynopsisResult;

export type GenerateDirectorNotesSynopsisCallback = (
	lookbackDays: number,
	provider: string,
	/** The caller is a browser or another machine, so nothing it may not read goes in. */
	remoteCaller: boolean
) => Promise<DirectorNotesSynopsisResult>;

// =============================================================================
// Marketplace (Playbook Exchange) Types
// =============================================================================

import type { MarketplaceManifest, MarketplacePlaybook } from '../../shared/marketplace-types';

/** Re-export for convenience so handlers don't pull from two places. */
export type { MarketplaceManifest, MarketplacePlaybook };

/** Result from the marketplace get-manifest callback. */
export interface MarketplaceManifestResult {
	manifest: MarketplaceManifest;
	fromCache: boolean;
	cacheAge?: number;
}

/** Result from the marketplace import callback. */
export interface MarketplaceImportResult {
	success: boolean;
	error?: string;
	playbook?: {
		id: string;
		name: string;
		createdAt: number;
		updatedAt: number;
		documents: Array<{ filename: string; resetOnCompletion: boolean }>;
		loopEnabled: boolean;
		maxLoops?: number | null;
		prompt: string;
	};
	importedDocs?: string[];
	importedAssets?: string[];
}

export type GetMarketplaceManifestCallback = (options?: {
	refresh?: boolean;
}) => Promise<MarketplaceManifestResult>;

export type GetMarketplaceDocumentCallback = (
	playbookPath: string,
	filename: string
) => Promise<{ content: string }>;

export type GetMarketplaceReadmeCallback = (
	playbookPath: string
) => Promise<{ content: string | null }>;

export type ImportMarketplacePlaybookCallback = (
	sessionId: string,
	playbookId: string,
	targetFolderName: string
) => Promise<MarketplaceImportResult>;
