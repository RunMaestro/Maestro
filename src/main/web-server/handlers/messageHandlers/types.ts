import type { OpenSurfaceResult } from '../../../../shared/uiSurfaces';
import type { CueBatteryList } from '../../../../shared/cue/battery-list';
import type { CueTriggerOrigin, CueTriggerOutcome } from '../../../../shared/cue/trigger-origin';
import type { PairedDevice } from '../../../lite/pairing/paired-devices';
import type {
	GroupChatWorkflowAction,
	GroupChatWorkflowActionResult,
} from '../../../../shared/group-chat-workflow-types';
import type { QueuedTurnEdit } from '../../../../shared/maestro-lib/client/types';
import type { TabConfigResult } from '../../../../shared/desktopTabs';
import type {
	NotificationInboxRequest,
	NotificationInboxResult,
} from '../../../../shared/notificationInbox';
import type { GoalRunLaunchInput } from '../../../../shared/maestro-lib/autorun/launch';

/**
 * Shared types for WebSocket message handlers.
 *
 * Extracted from messageHandlers.ts.
 */

import type { QueueSteerResult } from '../../../../shared/chatSteering';
import type { GroupChatSteerResult } from '../../../../shared/groupChatSteering';
import type { GroupChatQueueEditOutcome } from '../../../../shared/groupChatQueueModel';
import type {
	WebClient,
	AutoRunDocument,
	AutoRunState,
	WebSettings,
	SettingValue,
	GroupData,
	GitStatusResult,
	GitDiffResult,
	TerminalTabInfo,
	GitBranchesResult,
	ListWorktreesResult,
	GroupChatState,
	StartGroupChatOptions,
	StartGroupChatResult,
	SteerGroupChatRequest,
	AddGroupChatParticipantResult,
	CueSubscriptionInfo,
	CueActivityEntry,
	CueEngineStatusInfo,
	AchievementData,
	PickBrowserElementRequest,
	PickBrowserElementResult,
	BrowserViewportCallback,
	CreateSessionConfig,
	ExecuteCommandResult,
	DirectorNotesSynopsisResult,
	WebPlaybook,
	WebPlaybookDocument,
	NotifyToastParams,
	NotifyCenterFlashParams,
	MarketplaceManifestResult,
	MarketplaceImportResult,
	SessionHistoryResult,
	GetSessionHistoryOptions,
	GetStoredSessionHistoryOptions,
	EnqueueCommandResult,
	ReadTerminalTabPayload,
	ReadTerminalTabResult,
	ConsultAgentParams,
	ConsultAgentResult,
	RenameTabResult,
	SnoozeCommandCallback,
	ClosedTabCommandCallback,
	DeleteSessionCallback,
	RecallCommandCallback,
	MessagePinCommandCallback,
	DeclinedStepCommandCallback,
	AutoDriveFilterCommandCallback,
	MessageDeleteCallback,
	SessionRefreshCallback,
	AgentErrorClearCallback,
	TabContextOpCallback,
	DraftCommandCallback,
	AccountCommandCallback,
	ChatShellCommandCallback,
	StarTabCallback,
	ReorderTabCallback,
	RemoteAutoRunConfig,
	AutoRunSteeringCommandCallback,
	AutoRunProgrammeCommandCallback,
	AchievementCardCommandCallback,
	DiffReviewCommandCallback,
	DesignPickCommandCallback,
	WindowCommandCallback,
	ThroughputGaugeCommandCallback,
	NavigateCommandCallback,
	OpenFileTabOptions,
	InterruptSessionCallback,
} from '../../types';
import type { DebugPackageDependencies } from '../../../debug-package';
import type {
	CueBundleExportOutcome,
	CueBundleExportRequest,
	CueBundleImportOutcome,
	CueBundleImportRequest,
} from '../../../cue-bundle-service';
import type { CueFleetRequest, CueFleetResponse } from '../../../../shared/cue/fleet-summary';
import type { MediaOpenMode } from '../../../../shared/mediaTypes';
import type { GroupSeededCreateReport } from '../../../../shared/groupAgentDefaults';
import type { OpenUiSurfaceRequest } from '../../../../shared/uiSurfaces';
import type { CreateGistResult } from '../../../../shared/gitUtils';
import type { CueGateSetting, CueGateWriteResult } from '../../../../shared/cue/gate';
import type { CueOnBattery, CueOnBatteryWriteResult } from '../../../../shared/cue/battery-hold';
import type {
	CueInjectionScreenSetting,
	CueInjectionScreenWriteResult,
} from '../../../../shared/cue/injection-screen';
import type { AgentDelegationNotice } from '../../../../shared/agentDelegation';
import type { ConsultChain } from '../../../../shared/consultBudget';
import type { MentionRouting } from '../../../../shared/crossAgentContext';
import type { GroupAppearance, GroupUpdateRequest } from '../../../../shared/groupAppearance';
import type {
	GroupSettingsUpdateRequest,
	GroupSettingsUpdateResult,
} from '../../../../shared/groupSettingsUpdate';
import type { CadenzaPayload } from '../../../../shared/cadenza-types';
import type { MovementPayload, MovementStateSnapshot } from '../../../../shared/movement-types';
import type {
	ConcertoDesignerAction,
	ConcertoDesignerActionResult,
	MovementDesignerInspection,
} from '../../../../shared/concerto-html';

export interface WebClientMessage {
	type: string;
	requestId?: string;
	sessionId?: string;
	tabId?: string;
	command?: string;
	mode?: 'ai' | 'terminal';
	inputMode?: 'ai' | 'terminal';
	newName?: string;
	filePath?: string;
	focus?: boolean;
	force?: boolean;
	/** Placement for a view-moving verb. See shared/focusPlacement.ts. */
	background?: boolean;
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

export type { WebClient } from '../../types';

/**
 * Session detail for command validation
 */
export interface SessionDetailForHandler {
	state: string;
	inputMode: string;
	agentSessionId?: string;
	cwd?: string;
	/** Currently active AI tab id; surfaced in send_command responses so callers
	 *  (`maestro-cli dispatch`) can address the same tab on follow-up calls. */
	activeTabId?: string;
}

/**
 * Live session info for enriching sessions
 */
export interface LiveSessionInfo {
	sessionId: string;
	agentSessionId?: string;
	enabledAt: number;
}

/**
 * Callbacks required by the message handler
 */
export interface MessageHandlerCallbacks {
	getSessionDetail: (sessionId: string) => SessionDetailForHandler | null;
	/**
	 * The live Auto Run state the desktop last broadcast for an agent (what the
	 * Auto Run panel shows), or undefined when none is running. The session detail
	 * does not carry it.
	 */
	getAutoRunState?: (sessionId: string) => AutoRunState | undefined;
	/** The computers paired with this one for Federation (`federation devices`). */
	getFederationDevices?: () => Promise<PairedDevice[]>;
	/** One of them as it stands now, for a check on a live frame (`agentLinks.ts`). */
	getFederationDevice?: (id: string) => PairedDevice | undefined;
	/** Off at once. On only after a person at this computer said yes, and it rejects on a no. */
	setFederationDeviceNetworkAccess?: (id: string, allowed: boolean) => Promise<PairedDevice>;
	executeCommand: (
		sessionId: string,
		command: string,
		inputMode?: 'ai' | 'terminal',
		tabId?: string,
		force?: boolean,
		images?: string[],
		background?: boolean,
		consultChain?: ConsultChain,
		mentionRouting?: MentionRouting,
		requireDeliveryReceipt?: boolean,
		pianolaDispatchId?: string,
		ifLastMessageId?: string
	) => Promise<ExecuteCommandResult>;
	switchMode: (
		sessionId: string,
		mode: 'ai' | 'terminal',
		background?: boolean
	) => Promise<boolean>;
	selectSession: (sessionId: string, tabId?: string, focus?: boolean) => Promise<boolean>;
	selectTab: (sessionId: string, tabId: string) => Promise<boolean>;
	newTab: (
		sessionId: string,
		background?: boolean,
		tabId?: string
	) => Promise<{ tabId: string } | null>;
	closeTab: (sessionId: string, tabId: string) => Promise<boolean>;
	renameTab: (
		sessionId: string,
		tabId: string,
		newName: string
	) => Promise<boolean | RenameTabResult>;
	starTab: StarTabCallback;
	/** `maestro-cli snooze` - park, list, wake, dismiss, reschedule, history. */
	snoozeCommand: SnoozeCommandCallback;
	/** `maestro-cli tab closed` / `tab reopen` - read and reopen the closed-tab stack. */
	closedTabCommand: ClosedTabCommandCallback;
	/** `maestro-cli recall search` / `recall open` - search every agent's messages, jump to one. */
	recallCommand: RecallCommandCallback;
	/** `maestro-cli tab pins` - list, add, remove, rename, and show a tab's message pins. */
	messagePinCommand: MessagePinCommandCallback;
	/** `maestro-cli auto-drive filter` - read an agent's reply filter, or have it written again. */
	autoDriveFilterCommand: AutoDriveFilterCommandCallback;
	/** `maestro-cli tab refusals` - list, preview, ask for, and dismiss a tab's declined steps. */
	declinedStepCommand: DeclinedStepCommandCallback;
	/** A message's Delete: `maestro-cli tab delete-message`, and a Federation client's Delete. */
	deleteMessage: MessageDeleteCallback;
	/** `maestro-cli tab refresh` - reload a tab from its provider session on disk. */
	refreshSession: SessionRefreshCallback;
	/** `maestro-cli clear-error` - drop an agent's error state. */
	clearAgentErrors: AgentErrorClearCallback;
	/** `maestro-cli drafts` - list, edit, send, delete unsent composer drafts. */
	draftCommand: DraftCommandCallback;
	/** `maestro-cli account` - list provider accounts, switch the agent to one. */
	accountCommand: AccountCommandCallback;
	/** `maestro-cli dispatch --shell` / `shell` - run, read, or stop a chat shell command. */
	chatShellCommand: ChatShellCommandCallback;
	/** `maestro-cli steer-auto-run` - send a note, list notes and replies, cancel. */
	autoRunSteeringCommand: AutoRunSteeringCommandCallback;
	/** `maestro-cli autorun programme --output` - draw a run's programme as a PNG. */
	autoRunProgrammeCommand: AutoRunProgrammeCommandCallback;
	/** `maestro-cli achievement-card` - draw (and copy) the achievement share card. */
	achievementCardCommand: AchievementCardCommandCallback;
	/** `maestro-cli diff-review` - list, add, remove, clear, send Git Diff review comments. */
	diffReviewCommand: DiffReviewCommandCallback;
	/** `maestro-cli window` - list windows, move an agent or a group between them. */
	windowCommand: WindowCommandCallback;
	/** `maestro-cli throughput-gauge` - show, hide, toggle, set, reset-peak, status. */
	throughputGaugeCommand: ThroughputGaugeCommandCallback;
	/** `maestro-cli nav` - unread, agent, and tab walks, unread filters, where. */
	navigateCommand: NavigateCommandCallback;
	reorderTab: ReorderTabCallback;
	toggleBookmark: (sessionId: string) => Promise<boolean>;
	openFileTab: (
		sessionId: string,
		filePath: string,
		options: OpenFileTabOptions
	) => Promise<boolean>;
	refreshFileTree: (sessionId: string) => Promise<boolean>;
	openBrowserTab: (
		sessionId: string,
		url: string,
		options?: { background?: boolean }
	) => Promise<{ success: boolean; tabId?: string }>;
	closeBrowserTab: (tabId: string) => Promise<boolean>;
	/** Design Mode by selector or region (`browser-pick`). See `PickBrowserElementCallback`. */
	pickBrowserElement?: (request: PickBrowserElementRequest) => Promise<PickBrowserElementResult>;
	/** `maestro-cli browser-viewport` - set or read a browser tab's viewport preset. */
	browserViewport?: BrowserViewportCallback;
	/** `maestro-cli browser-picks` - list the Design Mode chips in a composer, or remove one. */
	designPickCommand?: DesignPickCommandCallback;
	notificationInbox?: (request: NotificationInboxRequest) => Promise<NotificationInboxResult>;
	/** Open a modal/dashboard by `UiSurface.id`, optionally on a validated tab and sub-tab id. */
	openModal: (params: OpenUiSurfaceRequest) => Promise<OpenSurfaceResult>;
	/** Render the Document Graph over an explicit file set or directory. */
	openDocumentGraph: (params: {
		sessionId: string;
		files?: string[];
		directory?: string;
		focusPath?: string;
	}) => Promise<boolean>;
	openTerminalTab: (
		sessionId: string,
		config: {
			cwd?: string;
			shell?: string;
			name?: string | null;
			command?: string;
			inputRequired?: boolean;
		},
		options?: { background?: boolean }
	) => Promise<{ success: boolean; tabId?: string; error?: string }>;
	writeTerminalTab: (
		sessionId: string,
		payload: { tabRef?: string; data: string }
	) => Promise<{ success: boolean; error?: string; tabId?: string; tabName?: string }>;
	listTerminalTabs: (sessionId?: string) => Promise<TerminalTabInfo[]>;
	readTerminalTab: (
		sessionId: string,
		payload: ReadTerminalTabPayload
	) => Promise<ReadTerminalTabResult>;
	newAITabWithPrompt: (
		sessionId: string,
		prompt: string,
		background?: boolean,
		hidden?: boolean,
		consultChain?: ConsultChain,
		mentionRouting?: MentionRouting,
		control?: import('../../../../shared/pianola/pianola-dispatch').PianolaNewTabControl,
		quietCompletion?: boolean,
		fromSessionId?: string
	) => Promise<import('../../types').NewAITabWithPromptResult>;
	/** Stop a running turn, the agent's or one tab's (`maestro-cli interrupt`). */
	interruptSession: InterruptSessionCallback;
	/** Consult another agent and return its answer (`maestro-cli ask`). */
	consultAgent: (params: ConsultAgentParams) => Promise<ConsultAgentResult>;
	/** Mark a delivered CLI dispatch in the calling agent's transcript. Fire-and-forget. */
	noteAgentDelegation: (notice: AgentDelegationNotice) => void;
	enqueueCommand: (
		sessionId: string,
		command: string,
		inputMode?: 'ai' | 'terminal',
		tabId?: string,
		images?: string[],
		background?: boolean,
		held?: boolean,
		consultChain?: ConsultChain,
		mentionRouting?: MentionRouting,
		dispatchCallback?: boolean,
		control?: import('../../../../shared/pianola/pianola-dispatch').PianolaQueueControl,
		turnOverrides?: import('../../../../shared/maestro-lib/client/types').TurnOverrides,
		agentText?: import('../../../../shared/maestro-lib/client/types').TurnAgentText,
		/** The id a Federation client named for the message's entry (`TurnInput.entryId`). */
		entryId?: string,
		/** The computer the person sent it from (`TurnInput.originHost`). */
		originHost?: string,
		/** No person typed it (`TurnInput.automated`). Said only beside `originHost`. */
		automated?: boolean,
		/** Sent over the client protocol: a hosted agent's turn (`MAESTRO_HOSTED_TURN`). */
		hostedTurn?: boolean
	) => Promise<EnqueueCommandResult>;
	confirmQueueItem?: import('../../../stores/queue-item-receipt').ConfirmQueueItem;
	releaseQueueItem?: import('../../../stores/queue-item-receipt').ReleaseQueueItem;
	listQueue: (sessionId?: string) => Promise<{
		success: boolean;
		queues: import('../../types').QueueSessionSnapshot[];
		error?: string;
	}>;
	removeQueueItem: (
		sessionId: string,
		itemId: string
	) => Promise<{ success: boolean; removed: boolean; error?: string }>;
	steerQueueItem: (
		sessionId: string,
		itemId: string
	) => Promise<{ success: boolean; result?: QueueSteerResult; error?: string }>;
	setQueueItemPaused: (
		sessionId: string,
		itemId: string,
		paused: boolean
	) => Promise<{ success: boolean; found: boolean; paused?: boolean; error?: string }>;
	mergeQueueItem: (
		sessionId: string,
		itemId: string
	) => Promise<{ success: boolean; merged: boolean; mergedIntoId?: string; error?: string }>;
	editQueueItem: (
		sessionId: string,
		itemId: string,
		edit: QueuedTurnEdit
	) => Promise<{ success: boolean; found: boolean; error?: string }>;
	moveQueueItem: (
		sessionId: string,
		itemId: string,
		toIndex: number,
		tabId?: string
	) => Promise<{ success: boolean; moved: boolean; error?: string }>;
	sendQueueItemNow: (
		sessionId: string,
		itemId: string
	) => Promise<{ success: boolean; sent: boolean; error?: string }>;
	refreshAutoRunDocs: (sessionId: string, background?: boolean) => Promise<boolean>;
	configureAutoRun: (
		sessionId: string,
		config: RemoteAutoRunConfig
	) => Promise<{ success: boolean; playbookId?: string; error?: string }>;
	/**
	 * Launch a desktop-owned Goal-Driven Auto Run (`goal-run --visible`). Goal
	 * mode is document-less, so this carries a free-text goal rather than a
	 * document list; the renderer routes it to the same `startBatchRun` entry
	 * point the Auto Run modal's Go button uses.
	 */
	launchGoalRun: (
		sessionId: string,
		config: GoalRunLaunchInput
	) => Promise<{ success: boolean; tabId?: string; code?: string; error?: string }>;
	setSessionAutoRunFolder: (
		sessionId: string,
		folderPath: string
	) => Promise<{ success: boolean; error?: string }>;
	getSessions: (hostRoster?: boolean) => Array<{
		id: string;
		name: string;
		toolType: string;
		state: string;
		inputMode: string;
		cwd: string;
		agentSessionId?: string | null;
	}>;
	getLiveSessionInfo: (sessionId: string) => LiveSessionInfo | undefined;
	isSessionLive: (sessionId: string) => boolean;
	getAutoRunDocs: (sessionId: string) => Promise<AutoRunDocument[]>;
	getAutoRunDocContent: (sessionId: string, filename: string) => Promise<string>;
	saveAutoRunDoc: (sessionId: string, filename: string, content: string) => Promise<boolean>;
	stopAutoRun: (sessionId: string) => Promise<boolean>;
	resetAutoRunDocTasks: (sessionId: string, filename: string) => Promise<boolean>;
	resumeAutoRunError: (sessionId: string) => Promise<boolean>;
	skipAutoRunDocument: (sessionId: string) => Promise<boolean>;
	abortAutoRunError: (sessionId: string) => Promise<boolean>;
	listPlaybooks: (sessionId: string) => Promise<WebPlaybook[]>;
	createPlaybook: (
		sessionId: string,
		playbook: {
			name: string;
			documents: WebPlaybookDocument[];
			loopEnabled: boolean;
			maxLoops?: number | null;
			prompt: string;
		}
	) => Promise<WebPlaybook | null>;
	updatePlaybook: (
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
	deletePlaybook: (sessionId: string, playbookId: string) => Promise<boolean>;
	getSettings: () => WebSettings;
	setSetting: (key: string, value: SettingValue) => Promise<boolean>;
	getGroups: () => GroupData[];
	createGroup: (
		name: string,
		emoji?: string,
		parentGroupId?: string,
		appearance?: GroupAppearance
	) => Promise<{ id: string } | null>;
	renameGroup: (groupId: string, name: string) => Promise<boolean>;
	updateGroup: (groupId: string, update: GroupUpdateRequest) => Promise<boolean>;
	updateGroupSettings: (
		groupId: string,
		request: GroupSettingsUpdateRequest
	) => Promise<GroupSettingsUpdateResult>;
	deleteGroup: (groupId: string) => Promise<boolean>;
	moveSessionToGroup: (sessionId: string, groupId: string | null) => Promise<boolean>;
	createSession: (
		name: string,
		toolType: string,
		cwd: string,
		groupId?: string,
		config?: CreateSessionConfig,
		background?: boolean
	) => Promise<({ sessionId: string } & Partial<GroupSeededCreateReport>) | null>;
	createWorktreeSession: (
		parentSessionId: string,
		config: {
			branchName: string;
			baseBranch?: string;
		},
		background?: boolean
	) => Promise<{ success: boolean; sessionId?: string; error?: string }>;
	deleteSession: DeleteSessionCallback;
	renameSession: (sessionId: string, newName: string) => Promise<boolean>;
	updateSessionCwd: (
		sessionId: string,
		newCwd: string
	) => Promise<{ success: boolean; error?: string }>;
	updateSessionSsh: (
		sessionId: string,
		sshPatch: Record<string, unknown>
	) => Promise<{ success: boolean; error?: string }>;
	updateSessionConfig: (
		sessionId: string,
		configPatch: Record<string, unknown>
	) => Promise<TabConfigResult>;
	getGitStatus: (sessionId: string) => Promise<GitStatusResult>;
	getGitDiff: (sessionId: string, filePath?: string) => Promise<GitDiffResult>;
	getGitBranchesForSession: (sessionId: string) => Promise<GitBranchesResult>;
	listWorktreesForSession: (sessionId: string) => Promise<ListWorktreesResult>;
	getGroupChats: () => Promise<GroupChatState[]>;
	startGroupChat: (
		topic: string,
		participantIds: string[],
		options?: StartGroupChatOptions
	) => Promise<StartGroupChatResult | null>;
	getGroupChatState: (chatId: string) => Promise<GroupChatState | null>;
	stopGroupChat: (chatId: string) => Promise<boolean>;
	archiveGroupChat: (chatId: string, archived: boolean) => Promise<boolean>;
	setGroupChatUnread: (chatId: string, unread: boolean) => Promise<boolean>;
	addGroupChatParticipant: (
		chatId: string,
		agentId: string
	) => Promise<AddGroupChatParticipantResult>;
	sendGroupChatMessage: (chatId: string, message: string) => Promise<boolean>;
	steerGroupChat?: (
		chatId: string,
		request: SteerGroupChatRequest
	) => Promise<GroupChatSteerResult>;
	editGroupChatQueuedItem?: (
		chatId: string,
		itemId: string,
		text: string
	) => Promise<{ outcome: GroupChatQueueEditOutcome }>;
	groupChatWorkflow?: (
		chatId: string,
		action: GroupChatWorkflowAction,
		edit?: unknown
	) => Promise<GroupChatWorkflowActionResult>;
	tabContextOp: TabContextOpCallback;
	createGist: (
		sessionId: string,
		description: string,
		isPublic: boolean,
		agentSessionId?: string,
		allowSecrets?: boolean
	) => Promise<CreateGistResult>;
	getCueStatus?: () => Promise<CueEngineStatusInfo>;
	getCueSubscriptions: (sessionId?: string) => Promise<CueSubscriptionInfo[]>;
	toggleCueSubscription: (subscriptionId: string, enabled: boolean) => Promise<boolean>;
	setCueSubscriptionGate: (
		subscriptionId: string,
		gate: CueGateSetting | null
	) => Promise<CueGateWriteResult>;
	setCueSubscriptionInjectionScreen: (
		subscriptionId: string,
		setting: CueInjectionScreenSetting
	) => Promise<CueInjectionScreenWriteResult>;
	setCueSubscriptionOnBattery: (
		subscriptionId: string,
		onBattery: CueOnBattery | null
	) => Promise<CueOnBatteryWriteResult>;
	getCueActivity: (sessionId?: string, limit?: number) => Promise<CueActivityEntry[]>;
	getCueFleet?: (request: CueFleetRequest) => Promise<CueFleetResponse | null>;
	triggerCueSubscription: (
		subscriptionName: string,
		prompt?: string,
		sourceAgentId?: string,
		origin?: CueTriggerOrigin
	) => Promise<CueTriggerOutcome>;
	getCueBattery?: () => Promise<CueBatteryList | null>;
	listCuePipelines: () => Promise<{ pipelines: unknown[] }>;
	getCuePipeline: (identifier: string) => Promise<unknown | null>;
	setCuePipeline: (
		identifier: string,
		pipeline: unknown,
		policy: 'add' | 'replace'
	) => Promise<{ ok: true } | { ok: false; code: string; message: string }>;
	removeCuePipeline: (
		identifier: string
	) => Promise<{ ok: true } | { ok: false; code: string; message: string }>;
	/** Same function as the Export Agent and Import Agent modals. */
	exportCueBundle: (request: CueBundleExportRequest) => Promise<CueBundleExportOutcome>;
	/** Same function as the Export Agent and Import Agent modals; agents land in the running app. */
	importCueBundle: (request: CueBundleImportRequest) => Promise<CueBundleImportOutcome>;
	/** Unified Cue policy & SusFactor WS dispatcher for `maestro-cli cue policy` / `cue susfactor`. */
	cuePolicyAction?: (
		action: string,
		payload: Record<string, unknown>,
		actor: { cli: boolean; clientId?: string }
	) => Promise<unknown>;
	/** Unified Cue CLI parity WS dispatcher for settings, engine toggle, runs, backups, rename, config. */
	cueParityAction?: (
		action: string,
		payload: Record<string, unknown>,
		actor: { cli: boolean; clientId?: string }
	) => Promise<unknown>;
	getAchievements: () => Promise<AchievementData[]>;
	generateDirectorNotesSynopsis: (
		lookbackDays: number,
		provider: string,
		remoteCaller: boolean
	) => Promise<DirectorNotesSynopsisResult>;
	writeToTerminal: (sessionId: string, data: string) => boolean;
	resizeTerminal: (sessionId: string, cols: number, rows: number) => boolean;
	spawnTerminalForWeb: (
		sessionId: string,
		config: { cwd: string; cols?: number; rows?: number }
	) => Promise<{ success: boolean; pid: number }>;
	killTerminalForWeb: (sessionId: string) => boolean;
	notifyToast: (params: NotifyToastParams) => Promise<boolean>;
	cadenzaView: (params: CadenzaPayload) => Promise<boolean>;
	movementView: (params: MovementPayload) => Promise<boolean>;
	getMovementState: () => Promise<MovementStateSnapshot | null>;
	getMovementDesignerInspection: (id: string) => Promise<MovementDesignerInspection | null>;
	interactMovementDesigner: (
		id: string,
		action: ConcertoDesignerAction
	) => Promise<ConcertoDesignerActionResult>;
	notifyCenterFlash: (params: NotifyCenterFlashParams) => Promise<boolean>;
	/** Collectors for a support package; `null` until the factory wires them. */
	getDebugPackageDeps: () => DebugPackageDependencies | null;
	getMarketplaceManifest: (options?: {
		refresh?: boolean;
	}) => Promise<MarketplaceManifestResult | null>;
	getMarketplaceDocument: (
		playbookPath: string,
		filename: string
	) => Promise<{ content: string } | null>;
	getMarketplaceReadme: (playbookPath: string) => Promise<{ content: string | null } | null>;
	importMarketplacePlaybook: (
		sessionId: string,
		playbookId: string,
		targetFolderName: string
	) => Promise<MarketplaceImportResult>;
	/** External-pickup primitive used by `maestro-cli session list`. Surfaces every
	 *  open AI tab across all desktop agents so consumers (Maestro-Discord, Cue)
	 *  can address tabs by id without owning a persistent channel. */
	listDesktopSessions: (
		options?: import('../../types').ListDesktopSessionsOptions
	) => ReturnType<import('../../types').ListDesktopSessionsCallback> | null;
	/** Read-only conversation history fetch used by `maestro-cli session show
	 *  <tabId>`. Filters (`sinceMs`, `tail`) live alongside the read so we don't
	 *  ship the full transcript over the wire on every poll. */
	getSessionHistory: (
		tabId: string,
		options?: GetSessionHistoryOptions
	) => Promise<SessionHistoryResult | null>;
	/** The same read from the store alone, synchronous. Pianola's authority checks and native
	 *  current-turn observations use it. */
	getStoredSessionHistory: (
		tabId: string,
		options?: GetStoredSessionHistoryOptions
	) => SessionHistoryResult | null;
	/** `session show` on a hosted agent's tab: its transcript from its host. Null, at once,
	 *  when the tab is not a hosted agent's. */
	getHostedSessionHistory: (
		tabId: string,
		options?: GetSessionHistoryOptions
	) => Promise<SessionHistoryResult> | null;
}

/**
 * Bundles the callback registry plus the response-sending helpers that every
 * domain handler function needs. Constructed once per incoming message by
 * `WebSocketMessageHandler` and passed to the extracted domain handlers
 * (e.g. `./autoRun`) so they don't need `this` access into the class.
 */
export interface MessageHandlerContext {
	callbacks: Partial<MessageHandlerCallbacks>;
	/** `onSent` runs once the frame is on the socket (see `live_command`). */
	send: (client: WebClient, data: Record<string, unknown>, onSent?: () => void) => void;
	sendError: (client: WebClient, message: string, extra?: Record<string, unknown>) => void;
	reportHandlerError: (
		client: WebClient,
		error: unknown,
		handler: string,
		extra: Record<string, unknown>,
		userMessagePrefix: string
	) => void;
}
