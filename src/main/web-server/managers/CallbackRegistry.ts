/**
 * CallbackRegistry - Manages callback functions for the WebServer
 *
 * Centralizes all callback storage, safe default fallbacks, and typed dispatch.
 * This separates callback management from the core WebServer logic.
 */

import type {
	NotificationInboxRequest,
	NotificationInboxResult,
} from '../../../shared/notificationInbox';
import { interruptTurnFailure, type InterruptTurnResult } from '../../../shared/turnInterrupt';
import type { MessageHandlerCallbacks } from '../handlers/messageHandlers/types';
import type {
	GetSessionsCallback,
	GetSessionDetailCallback,
	WriteToSessionCallback,
	ExecuteCommandCallback,
	ExecuteCommandResult,
	InterruptSessionCallback,
	SwitchModeCallback,
	SelectSessionCallback,
	SelectTabCallback,
	NewTabCallback,
	CloseTabCallback,
	ReopenTabCallback,
	RenameTabCallback,
	StarTabCallback,
	SnoozeCommandCallback,
	ClosedTabCommandCallback,
	RecallCommandCallback,
	MessagePinCommandCallback,
	DeclinedStepCommandCallback,
	AutoDriveFilterCommandCallback,
	MessageDeleteCallback,
	SessionRefreshCallback,
	AgentErrorClearCallback,
	DraftCommandCallback,
	AccountCommandCallback,
	ChatShellCommandCallback,
	AutoRunSteeringCommandCallback,
	AutoRunProgrammeCommandCallback,
	AchievementCardCommandCallback,
	DiffReviewCommandCallback,
	WindowCommandCallback,
	ThroughputGaugeCommandCallback,
	NavigateCommandCallback,
	ReorderTabCallback,
	ToggleBookmarkCallback,
	OpenFileTabCallback,
	OpenDocumentGraphCallback,
	OpenModalCallback,
	RefreshFileTreeCallback,
	OpenBrowserTabCallback,
	CloseBrowserTabCallback,
	PickBrowserElementCallback,
	BrowserViewportCallback,
	DesignPickCommandCallback,
	OpenTerminalTabCallback,
	WriteTerminalTabCallback,
	ListTerminalTabsCallback,
	ReadTerminalTabCallback,
	NewAITabWithPromptCallback,
	ConsultAgentCallback,
	NoteAgentDelegationCallback,
	EnqueueCommandCallback,
	EnqueueCommandResult,
	ListQueueCallback,
	RemoveQueueItemCallback,
	SteerQueueItemCallback,
	SetQueueItemPausedCallback,
	MergeQueueItemCallback,
	EditQueueItemCallback,
	MoveQueueItemCallback,
	SendQueueItemNowCallback,
	RefreshAutoRunDocsCallback,
	ConfigureAutoRunCallback,
	LaunchGoalRunCallback,
	SetSessionAutoRunFolderCallback,
	GetThemeCallback,
	GetBionifyReadingModeCallback,
	GetCustomCommandsCallback,
	GetHistoryCallback,
	GetAutoRunDocsCallback,
	GetAutoRunDocContentCallback,
	SaveAutoRunDocCallback,
	StopAutoRunCallback,
	ResetAutoRunDocTasksCallback,
	ResumeAutoRunErrorCallback,
	SkipAutoRunDocumentCallback,
	AbortAutoRunErrorCallback,
	ListPlaybooksCallback,
	CreatePlaybookCallback,
	UpdatePlaybookCallback,
	DeletePlaybookCallback,
	GetSettingsCallback,
	SetSettingCallback,
	GetGroupsCallback,
	CreateGroupCallback,
	RenameGroupCallback,
	UpdateGroupCallback,
	UpdateGroupSettingsCallback,
	DeleteGroupCallback,
	MoveSessionToGroupCallback,
	CreateSessionCallback,
	CreateWorktreeSessionCallback,
	DeleteSessionCallback,
	RenameSessionCallback,
	UpdateSessionCwdCallback,
	UpdateSessionSshCallback,
	UpdateSessionConfigCallback,
	WebSettings,
	GetGitStatusCallback,
	GetGitDiffCallback,
	GetGitBranchesForSessionCallback,
	ListWorktreesForSessionCallback,
	GetGroupChatsCallback,
	StartGroupChatCallback,
	GetGroupChatStateCallback,
	StopGroupChatCallback,
	ArchiveGroupChatCallback,
	SetGroupChatUnreadCallback,
	AddGroupChatParticipantCallback,
	SendGroupChatMessageCallback,
	SteerGroupChatCallback,
	EditGroupChatQueuedItemCallback,
	GroupChatWorkflowCallback,
	TabContextOpCallback,
	CreateGistCallback,
	GetCueStatusCallback,
	GetCueSubscriptionsCallback,
	ToggleCueSubscriptionCallback,
	SetCueSubscriptionGateCallback,
	SetCueSubscriptionInjectionScreenCallback,
	SetCueSubscriptionOnBatteryCallback,
	GetCueActivityCallback,
	GetCueBatteryCallback,
	GetCueFleetCallback,
	TriggerCueSubscriptionCallback,
	CueParityActionCallback,
	GetAchievementsCallback,
	GenerateDirectorNotesSynopsisCallback,
	NotifyToastCallback,
	CadenzaViewCallback,
	MovementViewCallback,
	GetMovementStateCallback,
	GetMovementDesignerInspectionCallback,
	InteractMovementDesignerCallback,
	NotifyCenterFlashCallback,
	GetDebugPackageDepsCallback,
	GetMarketplaceManifestCallback,
	GetMarketplaceDocumentCallback,
	GetMarketplaceReadmeCallback,
	ImportMarketplacePlaybookCallback,
	ListDesktopSessionsCallback,
	GetSessionHistoryCallback,
	GetStoredSessionHistoryCallback,
	GetHostedSessionHistoryCallback,
} from '../types';
import type { StartAutoRunCallback, ControlAutoRunCallback } from '../../../shared/autoRunRemote';
import type { ControlWizardCallback } from '../../../shared/wizardRemote';

const DEFAULT_WEB_SETTINGS: Omit<WebSettings, 'shortcuts'> = {
	theme: 'dracula',
	fontSize: 14,
	enterToSendAI: false,
	relayArchiveHours: 24,
	defaultSaveToHistory: true,
	defaultShowThinking: 'off',
	autoScroll: true,
	notificationsEnabled: true,
	audioFeedbackEnabled: false,
	colorBlindMode: 'none',
	conductorProfile: '',
	maxOutputLines: null,
};

const notConfigured = (error: string) => ({ success: false as const, error });

/**
 * All callback types supported by the WebServer
 */
export interface WebServerCallbacks {
	getSessions: GetSessionsCallback | null;
	getSessionDetail: GetSessionDetailCallback | null;
	getTheme: GetThemeCallback | null;
	getBionifyReadingMode: GetBionifyReadingModeCallback | null;
	getCustomCommands: GetCustomCommandsCallback | null;
	writeToSession: WriteToSessionCallback | null;
	writeToTerminal: ((sessionId: string, data: string) => boolean) | null;
	resizeTerminal: ((sessionId: string, cols: number, rows: number) => boolean) | null;
	spawnTerminalForWeb:
		| ((
				sessionId: string,
				config: { cwd: string; cols?: number; rows?: number }
		  ) => Promise<{ success: boolean; pid: number }>)
		| null;
	killTerminalForWeb: ((sessionId: string) => boolean) | null;
	executeCommand: ExecuteCommandCallback | null;
	interruptSession: InterruptSessionCallback | null;
	switchMode: SwitchModeCallback | null;
	selectSession: SelectSessionCallback | null;
	selectTab: SelectTabCallback | null;
	newTab: NewTabCallback | null;
	closeTab: CloseTabCallback | null;
	reopenTab: ReopenTabCallback | null;
	renameTab: RenameTabCallback | null;
	starTab: StarTabCallback | null;
	snoozeCommand: SnoozeCommandCallback | null;
	closedTabCommand: ClosedTabCommandCallback | null;
	recallCommand: RecallCommandCallback | null;
	messagePinCommand: MessagePinCommandCallback | null;
	declinedStepCommand: DeclinedStepCommandCallback | null;
	autoDriveFilterCommand: AutoDriveFilterCommandCallback | null;
	deleteMessage: MessageDeleteCallback | null;
	refreshSession: SessionRefreshCallback | null;
	clearAgentErrors: AgentErrorClearCallback | null;
	draftCommand: DraftCommandCallback | null;
	accountCommand: AccountCommandCallback | null;
	chatShellCommand: ChatShellCommandCallback | null;
	autoRunSteeringCommand: AutoRunSteeringCommandCallback | null;
	autoRunProgrammeCommand: AutoRunProgrammeCommandCallback | null;
	achievementCardCommand: AchievementCardCommandCallback | null;
	diffReviewCommand: DiffReviewCommandCallback | null;
	windowCommand: WindowCommandCallback | null;
	throughputGaugeCommand: ThroughputGaugeCommandCallback | null;
	navigateCommand: NavigateCommandCallback | null;
	reorderTab: ReorderTabCallback | null;
	toggleBookmark: ToggleBookmarkCallback | null;
	openFileTab: OpenFileTabCallback | null;
	openDocumentGraph: OpenDocumentGraphCallback | null;
	openModal: OpenModalCallback | null;
	notificationInbox:
		| ((request: NotificationInboxRequest) => Promise<NotificationInboxResult>)
		| null;
	refreshFileTree: RefreshFileTreeCallback | null;
	openBrowserTab: OpenBrowserTabCallback | null;
	closeBrowserTab: CloseBrowserTabCallback | null;
	pickBrowserElement: PickBrowserElementCallback | null;
	browserViewport: BrowserViewportCallback | null;
	designPickCommand: DesignPickCommandCallback | null;
	openTerminalTab: OpenTerminalTabCallback | null;
	writeTerminalTab: WriteTerminalTabCallback | null;
	listTerminalTabs: ListTerminalTabsCallback | null;
	readTerminalTab: ReadTerminalTabCallback | null;
	newAITabWithPrompt: NewAITabWithPromptCallback | null;
	consultAgent: ConsultAgentCallback | null;
	noteAgentDelegation: NoteAgentDelegationCallback | null;
	enqueueCommand: EnqueueCommandCallback | null;
	listQueue: ListQueueCallback | null;
	removeQueueItem: RemoveQueueItemCallback | null;
	steerQueueItem: SteerQueueItemCallback | null;
	setQueueItemPaused: SetQueueItemPausedCallback | null;
	mergeQueueItem: MergeQueueItemCallback | null;
	editQueueItem: EditQueueItemCallback | null;
	moveQueueItem: MoveQueueItemCallback | null;
	sendQueueItemNow: SendQueueItemNowCallback | null;
	refreshAutoRunDocs: RefreshAutoRunDocsCallback | null;
	configureAutoRun: ConfigureAutoRunCallback | null;
	launchGoalRun: LaunchGoalRunCallback | null;
	setSessionAutoRunFolder: SetSessionAutoRunFolderCallback | null;
	getHistory: GetHistoryCallback | null;
	getAutoRunDocs: GetAutoRunDocsCallback | null;
	getAutoRunDocContent: GetAutoRunDocContentCallback | null;
	saveAutoRunDoc: SaveAutoRunDocCallback | null;
	stopAutoRun: StopAutoRunCallback | null;
	startAutoRun: StartAutoRunCallback | null;
	controlAutoRun: ControlAutoRunCallback | null;
	controlWizard: ControlWizardCallback | null;
	resetAutoRunDocTasks: ResetAutoRunDocTasksCallback | null;
	resumeAutoRunError: ResumeAutoRunErrorCallback | null;
	skipAutoRunDocument: SkipAutoRunDocumentCallback | null;
	abortAutoRunError: AbortAutoRunErrorCallback | null;
	listPlaybooks: ListPlaybooksCallback | null;
	createPlaybook: CreatePlaybookCallback | null;
	updatePlaybook: UpdatePlaybookCallback | null;
	deletePlaybook: DeletePlaybookCallback | null;
	getSettings: GetSettingsCallback | null;
	setSetting: SetSettingCallback | null;
	getGroups: GetGroupsCallback | null;
	createGroup: CreateGroupCallback | null;
	renameGroup: RenameGroupCallback | null;
	updateGroup: UpdateGroupCallback | null;
	updateGroupSettings: UpdateGroupSettingsCallback | null;
	deleteGroup: DeleteGroupCallback | null;
	moveSessionToGroup: MoveSessionToGroupCallback | null;
	createSession: CreateSessionCallback | null;
	createWorktreeSession: CreateWorktreeSessionCallback | null;
	deleteSession: DeleteSessionCallback | null;
	renameSession: RenameSessionCallback | null;
	updateSessionCwd: UpdateSessionCwdCallback | null;
	updateSessionSsh: UpdateSessionSshCallback | null;
	updateSessionConfig: UpdateSessionConfigCallback | null;
	getGitStatus: GetGitStatusCallback | null;
	getGitDiff: GetGitDiffCallback | null;
	getGitBranchesForSession: GetGitBranchesForSessionCallback | null;
	listWorktreesForSession: ListWorktreesForSessionCallback | null;
	getGroupChats: GetGroupChatsCallback | null;
	startGroupChat: StartGroupChatCallback | null;
	getGroupChatState: GetGroupChatStateCallback | null;
	stopGroupChat: StopGroupChatCallback | null;
	archiveGroupChat: ArchiveGroupChatCallback | null;
	setGroupChatUnread: SetGroupChatUnreadCallback | null;
	addGroupChatParticipant: AddGroupChatParticipantCallback | null;
	sendGroupChatMessage: SendGroupChatMessageCallback | null;
	steerGroupChat: SteerGroupChatCallback | null;
	editGroupChatQueuedItem: EditGroupChatQueuedItemCallback | null;
	groupChatWorkflow: GroupChatWorkflowCallback | null;
	tabContextOp: TabContextOpCallback | null;
	createGist: CreateGistCallback | null;
	getCueStatus: GetCueStatusCallback | null;
	getCueSubscriptions: GetCueSubscriptionsCallback | null;
	toggleCueSubscription: ToggleCueSubscriptionCallback | null;
	setCueSubscriptionGate: SetCueSubscriptionGateCallback | null;
	setCueSubscriptionInjectionScreen: SetCueSubscriptionInjectionScreenCallback | null;
	setCueSubscriptionOnBattery: SetCueSubscriptionOnBatteryCallback | null;
	getCueActivity: GetCueActivityCallback | null;
	getCueFleet: GetCueFleetCallback | null;
	getCueBattery: GetCueBatteryCallback | null;
	triggerCueSubscription: TriggerCueSubscriptionCallback | null;
	cueParityAction: CueParityActionCallback | null;
	getAchievements: GetAchievementsCallback | null;
	generateDirectorNotesSynopsis: GenerateDirectorNotesSynopsisCallback | null;
	notifyToast: NotifyToastCallback | null;
	cadenzaView: CadenzaViewCallback | null;
	movementView: MovementViewCallback | null;
	getMovementState: GetMovementStateCallback | null;
	getMovementDesignerInspection: GetMovementDesignerInspectionCallback | null;
	interactMovementDesigner: InteractMovementDesignerCallback | null;
	notifyCenterFlash: NotifyCenterFlashCallback | null;
	getDebugPackageDeps: GetDebugPackageDepsCallback | null;
	getMarketplaceManifest: GetMarketplaceManifestCallback | null;
	getMarketplaceDocument: GetMarketplaceDocumentCallback | null;
	getMarketplaceReadme: GetMarketplaceReadmeCallback | null;
	importMarketplacePlaybook: ImportMarketplacePlaybookCallback | null;
	listDesktopSessions: ListDesktopSessionsCallback | null;
	getSessionHistory: GetSessionHistoryCallback | null;
	getStoredSessionHistory: GetStoredSessionHistoryCallback | null;
	getHostedSessionHistory: GetHostedSessionHistoryCallback | null;
}

/** Message handler callbacks supplied directly by WebServer rather than CallbackRegistry. */
type WebServerLocalCallbackKey =
	| 'getFederationDevices'
	| 'getFederationDevice'
	| 'setFederationDeviceNetworkAccess'
	| 'getAutoRunState'
	| 'getLiveSessionInfo'
	| 'isSessionLive'
	| 'confirmQueueItem'
	| 'releaseQueueItem'
	| 'listCuePipelines'
	| 'getCuePipeline'
	| 'setCuePipeline'
	| 'removeCuePipeline'
	| 'exportCueBundle'
	| 'importCueBundle'
	| 'cuePolicyAction';

/** Subset of MessageHandlerCallbacks backed directly by CallbackRegistry. */
export type RegistryMessageHandlerCallbacks = Omit<
	MessageHandlerCallbacks,
	WebServerLocalCallbackKey
>;

/** Callbacks on WebServerCallbacks that are NOT forwarded into MessageHandlerCallbacks. */
type NonMessageHandlerCallbackKey = Exclude<
	keyof WebServerCallbacks,
	keyof RegistryMessageHandlerCallbacks
>;

const NON_MESSAGE_HANDLER_KEYS: Record<NonMessageHandlerCallbackKey, true> = {
	getTheme: true,
	getBionifyReadingMode: true,
	getCustomCommands: true,
	writeToSession: true,
	reopenTab: true,
	getHistory: true,
	startAutoRun: true,
	controlAutoRun: true,
	controlWizard: true,
};

/** Callbacks with custom argument handling, dynamic fallbacks, or throw-on-missing semantics. */
type CustomCallbackKey =
	| 'executeCommand'
	| 'interruptSession'
	| 'newTab'
	| 'enqueueCommand'
	| 'getSettings'
	| 'editGroupChatQueuedItem'
	| 'cueParityAction'
	| 'interactMovementDesigner';

type SyncCallbackKey =
	| 'getSessions'
	| 'getSessionDetail'
	| 'getTheme'
	| 'getBionifyReadingMode'
	| 'getCustomCommands'
	| 'writeToSession'
	| 'writeToTerminal'
	| 'resizeTerminal'
	| 'killTerminalForWeb'
	| 'noteAgentDelegation'
	| 'getHistory'
	| 'getGroups'
	| 'getDebugPackageDeps'
	| 'listDesktopSessions'
	| 'getStoredSessionHistory'
	| 'getHostedSessionHistory';

type AsyncFallbackCallbackKey = Exclude<
	keyof WebServerCallbacks,
	CustomCallbackKey | SyncCallbackKey
>;

type NullableFallbackKey =
	| 'getDebugPackageDeps'
	| 'getMarketplaceManifest'
	| 'getMarketplaceDocument'
	| 'getMarketplaceReadme'
	| 'listDesktopSessions'
	| 'getSessionHistory'
	| 'getStoredSessionHistory'
	| 'getHostedSessionHistory';

export type RegistryCallbackReturn<K extends keyof WebServerCallbacks> =
	K extends NullableFallbackKey
		? ReturnType<NonNullable<WebServerCallbacks[K]>> extends Promise<infer U>
			? Promise<U | null>
			: ReturnType<NonNullable<WebServerCallbacks[K]>> | null
		: ReturnType<NonNullable<WebServerCallbacks[K]>>;

const SYNC_CALLBACK_FALLBACKS: {
	[K in SyncCallbackKey]: () => RegistryCallbackReturn<K>;
} = {
	getSessions: () => [],
	getSessionDetail: () => null,
	getTheme: () => null,
	getBionifyReadingMode: () => false,
	getCustomCommands: () => [],
	writeToSession: () => false,
	writeToTerminal: () => false,
	resizeTerminal: () => false,
	killTerminalForWeb: () => false,
	noteAgentDelegation: () => undefined,
	getHistory: () => [],
	getGroups: () => [],
	getDebugPackageDeps: () => null,
	listDesktopSessions: () => null,
	getStoredSessionHistory: () => null,
	getHostedSessionHistory: () => null,
};

const ASYNC_CALLBACK_FALLBACKS: {
	[K in AsyncFallbackCallbackKey]: () => Awaited<RegistryCallbackReturn<K>>;
} = {
	spawnTerminalForWeb: () => ({ success: false, pid: 0 }),
	switchMode: () => false,
	selectSession: () => false,
	selectTab: () => false,
	closeTab: () => false,
	reopenTab: () => null,
	renameTab: () => false,
	starTab: () => notConfigured('Tab starring not configured'),
	accountCommand: () => notConfigured('Account switching is not configured'),
	snoozeCommand: () => notConfigured('Snooze is not configured'),
	closedTabCommand: () => notConfigured('Reopening closed tabs is not configured'),
	recallCommand: () => notConfigured('Recall is not configured'),
	messagePinCommand: () => notConfigured('Message pins are not configured'),
	declinedStepCommand: () => notConfigured('Declined steps are not configured'),
	autoDriveFilterCommand: () => notConfigured('Auto Drive filters are not configured'),
	draftCommand: () => notConfigured('Drafts are not configured'),
	chatShellCommand: () => notConfigured('Chat shell commands are not configured'),
	deleteMessage: () => notConfigured('Deleting messages is not configured'),
	refreshSession: () => notConfigured('Refreshing sessions is not configured'),
	clearAgentErrors: () => notConfigured('Clearing agent errors is not configured'),
	autoRunSteeringCommand: () => notConfigured('Auto Run steering is not configured'),
	autoRunProgrammeCommand: () => notConfigured('Auto Run programmes are not configured'),
	achievementCardCommand: () => notConfigured('The achievement card is not configured'),
	diffReviewCommand: () => notConfigured('Diff review is not configured'),
	windowCommand: () => notConfigured('Window commands are not configured'),
	throughputGaugeCommand: () => notConfigured('Throughput Gauge commands are not configured'),
	navigateCommand: () => notConfigured('Navigation is not configured'),
	reorderTab: () => notConfigured('Tab reordering is not configured'),
	toggleBookmark: () => false,
	openFileTab: () => false,
	openDocumentGraph: () => false,
	notificationInbox: () => notConfigured('Notification inbox unavailable'),
	openModal: () => notConfigured('Opening modals is not configured'),
	refreshFileTree: () => false,
	openBrowserTab: () => ({ success: false }),
	closeBrowserTab: () => false,
	pickBrowserElement: () => ({
		success: false,
		error: 'Browser Design Mode not configured',
		screenshot: false,
	}),
	browserViewport: () => notConfigured('Browser viewport not configured'),
	designPickCommand: () => notConfigured('Browser Design Mode not configured'),
	openTerminalTab: () => ({ success: false }),
	writeTerminalTab: () => notConfigured('Terminal writes not configured'),
	listTerminalTabs: () => [],
	readTerminalTab: () => notConfigured('Terminal reads not configured'),
	newAITabWithPrompt: () => ({ success: false }),
	consultAgent: () => notConfigured('Cross-agent consults are not configured'),
	listQueue: () => ({ success: false, queues: [], error: 'not configured' }),
	removeQueueItem: () => ({ success: false, removed: false, error: 'not configured' }),
	steerQueueItem: () => notConfigured('not configured'),
	setQueueItemPaused: () => ({ success: false, found: false, error: 'not configured' }),
	mergeQueueItem: () => ({ success: false, merged: false, error: 'not configured' }),
	editQueueItem: () => ({ success: false, found: false, error: 'not configured' }),
	moveQueueItem: () => ({ success: false, moved: false, error: 'not configured' }),
	sendQueueItemNow: () => ({ success: false, sent: false, error: 'not configured' }),
	refreshAutoRunDocs: () => false,
	configureAutoRun: () => notConfigured('Not configured'),
	launchGoalRun: () => ({ success: false, code: 'NOT_CONFIGURED', error: 'Not configured' }),
	setSessionAutoRunFolder: () => notConfigured('Not configured'),
	getAutoRunDocs: () => [],
	getAutoRunDocContent: () => '',
	saveAutoRunDoc: () => false,
	stopAutoRun: () => false,
	startAutoRun: () => notConfigured('Host Auto Run is unavailable'),
	controlAutoRun: () => notConfigured('Host Auto Run is unavailable'),
	controlWizard: () => notConfigured('The desktop wizard is unavailable'),
	resetAutoRunDocTasks: () => false,
	resumeAutoRunError: () => false,
	skipAutoRunDocument: () => false,
	abortAutoRunError: () => false,
	listPlaybooks: () => [],
	createPlaybook: () => null,
	updatePlaybook: () => null,
	deletePlaybook: () => false,
	setSetting: () => false,
	createGroup: () => null,
	renameGroup: () => false,
	updateGroup: () => false,
	updateGroupSettings: () => ({
		success: false,
		error: 'Group settings updates not configured',
	}),
	deleteGroup: () => false,
	moveSessionToGroup: () => false,
	createSession: () => null,
	createWorktreeSession: () => notConfigured('Not configured'),
	deleteSession: () => notConfigured('Session deletion not configured'),
	renameSession: () => false,
	updateSessionCwd: () => notConfigured('Session cwd updates not configured'),
	updateSessionSsh: () => notConfigured('Session SSH updates not configured'),
	updateSessionConfig: () => notConfigured('Session config updates not configured'),
	getGitStatus: () => ({ branch: '', files: [], ahead: 0, behind: 0 }),
	getGitDiff: () => ({ diff: '', files: [] }),
	getGitBranchesForSession: () => ({ branches: [] }),
	listWorktreesForSession: () => ({ worktrees: [] }),
	getGroupChats: () => [],
	startGroupChat: () => null,
	getGroupChatState: () => null,
	stopGroupChat: () => false,
	archiveGroupChat: () => false,
	setGroupChatUnread: () => false,
	addGroupChatParticipant: () => notConfigured('Group chat not configured'),
	sendGroupChatMessage: () => false,
	steerGroupChat: () => ({
		outcome: 'unavailable',
		detail: 'group chat steering is not configured',
	}),
	groupChatWorkflow: () => ({
		ok: false,
		error: 'Group chat workflows are not configured',
		run: null,
	}),
	tabContextOp: () => notConfigured('Context operations not configured'),
	createGist: () => notConfigured('Gist creation not configured'),
	getCueStatus: () => ({ enabled: false, leaseBlockedReason: null, battery: null }),
	getCueSubscriptions: () => [],
	toggleCueSubscription: () => false,
	setCueSubscriptionGate: () => ({ ok: false, error: 'Cue gate editing is not available.' }),
	setCueSubscriptionInjectionScreen: () => ({
		ok: false,
		error: 'Cue injection screen editing is not available.',
	}),
	setCueSubscriptionOnBattery: () => ({
		ok: false,
		error: 'Cue battery editing is not available.',
	}),
	getCueActivity: () => [],
	getCueFleet: () => null,
	getCueBattery: () => null,
	triggerCueSubscription: () => ({ success: false }),
	getAchievements: () => [],
	generateDirectorNotesSynopsis: () => ({
		success: false,
		synopsis: '',
		error: "Director's Notes synopsis not available",
	}),
	notifyToast: () => false,
	cadenzaView: () => false,
	movementView: () => false,
	getMovementState: () => null,
	getMovementDesignerInspection: () => null,
	notifyCenterFlash: () => false,
	getSessionHistory: () => null,
	getMarketplaceManifest: () => null,
	getMarketplaceDocument: () => null,
	getMarketplaceReadme: () => null,
	importMarketplacePlaybook: () => notConfigured('Marketplace import not configured'),
};

const CUSTOM_CALLBACK_KEYS: readonly CustomCallbackKey[] = [
	'executeCommand',
	'interruptSession',
	'newTab',
	'enqueueCommand',
	'getSettings',
	'editGroupChatQueuedItem',
	'cueParityAction',
	'interactMovementDesigner',
];

const ALL_CALLBACK_KEYS: readonly (keyof WebServerCallbacks)[] = [
	...CUSTOM_CALLBACK_KEYS,
	...(Object.keys(SYNC_CALLBACK_FALLBACKS) as SyncCallbackKey[]),
	...(Object.keys(ASYNC_CALLBACK_FALLBACKS) as AsyncFallbackCallbackKey[]),
];

const MESSAGE_HANDLER_CALLBACK_KEYS = ALL_CALLBACK_KEYS.filter(
	(key): key is keyof RegistryMessageHandlerCallbacks => !(key in NON_MESSAGE_HANDLER_KEYS)
);

export class CallbackRegistry {
	private callbacks: Partial<WebServerCallbacks> = {};

	/** Bulk-register any subset of WebServer callbacks. */
	registerCallbacks(partial: Partial<WebServerCallbacks>): void {
		Object.assign(this.callbacks, partial);
	}

	/** Check whether a callback has been registered. */
	hasCallback(name: keyof WebServerCallbacks): boolean {
		return this.callbacks[name] != null;
	}

	/**
	 * Invoke any registered callback by key, falling back to its safe default
	 * (or custom behavior) when not configured.
	 */
	call<K extends keyof WebServerCallbacks>(
		key: K,
		...args: Parameters<NonNullable<WebServerCallbacks[K]>>
	): RegistryCallbackReturn<K> {
		if (key in SYNC_CALLBACK_FALLBACKS) {
			const fn = this.callbacks[key] as ((...a: unknown[]) => unknown) | null | undefined;
			const fallback = SYNC_CALLBACK_FALLBACKS[key as SyncCallbackKey];
			return (fn ? fn(...args) : fallback()) as RegistryCallbackReturn<K>;
		}
		if (key in ASYNC_CALLBACK_FALLBACKS) {
			const fn = this.callbacks[key] as ((...a: unknown[]) => unknown) | null | undefined;
			const fallback = ASYNC_CALLBACK_FALLBACKS[key as AsyncFallbackCallbackKey];
			return (async () => (fn ? fn(...args) : fallback()))() as RegistryCallbackReturn<K>;
		}
		return (this[key as CustomCallbackKey] as (...a: unknown[]) => unknown)(
			...args
		) as RegistryCallbackReturn<K>;
	}

	/** Build the MessageHandlerCallbacks view backed by this registry. */
	toMessageHandlerCallbacks(): RegistryMessageHandlerCallbacks {
		const view: Record<string, unknown> = {};
		for (const key of MESSAGE_HANDLER_CALLBACK_KEYS) {
			view[key] = (...args: unknown[]) =>
				(this.call as (k: string, ...a: unknown[]) => unknown)(key, ...args);
		}
		return view as unknown as RegistryMessageHandlerCallbacks;
	}

	// ============ Custom Dispatch Methods ============

	async executeCommand(
		sessionId: string,
		command: string,
		inputMode?: 'ai' | 'terminal',
		tabId?: string,
		force?: boolean,
		images?: string[],
		background?: boolean,
		consultChain?: Parameters<ExecuteCommandCallback>[7],
		mentionRouting?: Parameters<ExecuteCommandCallback>[8],
		requireDeliveryReceipt?: boolean,
		pianolaDispatchId?: string,
		ifLastMessageId?: string
	): Promise<ExecuteCommandResult> {
		if (!this.callbacks.executeCommand) return { accepted: false, reason: 'not-configured' };
		return this.callbacks.executeCommand(
			sessionId,
			command,
			inputMode,
			tabId,
			force,
			images,
			background,
			consultChain,
			mentionRouting,
			...((ifLastMessageId !== undefined
				? [requireDeliveryReceipt, pianolaDispatchId, ifLastMessageId]
				: pianolaDispatchId
					? [requireDeliveryReceipt, pianolaDispatchId]
					: requireDeliveryReceipt
						? [true]
						: []) as [boolean?, string?, string?])
		);
	}

	async interruptSession(sessionId: string, tabId?: string): Promise<InterruptTurnResult> {
		if (!this.callbacks.interruptSession) {
			return interruptTurnFailure(
				sessionId,
				tabId ?? null,
				'RENDERER_UNAVAILABLE',
				'Session interrupt service not configured'
			);
		}
		return this.callbacks.interruptSession(sessionId, tabId);
	}

	async newTab(
		sessionId: string,
		background?: boolean,
		tabId?: string
	): Promise<{ tabId: string } | null> {
		if (!this.callbacks.newTab) return null;
		return tabId
			? this.callbacks.newTab(sessionId, background, tabId)
			: this.callbacks.newTab(sessionId, background);
	}

	async enqueueCommand(
		sessionId: string,
		command: string,
		inputMode?: 'ai' | 'terminal',
		tabId?: string,
		images?: string[],
		background?: boolean,
		held?: boolean,
		consultChain?: Parameters<EnqueueCommandCallback>[7],
		mentionRouting?: Parameters<EnqueueCommandCallback>[8],
		dispatchCallback?: boolean,
		control?: Parameters<EnqueueCommandCallback>[10],
		turnOverrides?: Parameters<EnqueueCommandCallback>[11],
		agentText?: Parameters<EnqueueCommandCallback>[12],
		entryId?: string,
		originHost?: string,
		automated?: boolean,
		hostedTurn?: boolean
	): Promise<EnqueueCommandResult> {
		if (!this.callbacks.enqueueCommand) return notConfigured('not configured');
		const args: Parameters<EnqueueCommandCallback> = [
			sessionId,
			command,
			inputMode,
			tabId,
			images,
			background,
			held,
			consultChain,
			mentionRouting,
			dispatchCallback,
			control,
		];
		if (turnOverrides || agentText || entryId || originHost || hostedTurn) args.push(turnOverrides);
		if (agentText || entryId || originHost || hostedTurn) args.push(agentText);
		if (entryId || originHost || hostedTurn) args.push(entryId);
		if (originHost || hostedTurn) args.push(originHost);
		if ((originHost && automated) || hostedTurn) {
			args.push(originHost && automated ? true : undefined);
		}
		if (hostedTurn) args.push(true);
		return this.callbacks.enqueueCommand(...args);
	}

	getSettings(): WebSettings {
		return this.callbacks.getSettings
			? this.callbacks.getSettings()
			: { ...DEFAULT_WEB_SETTINGS, shortcuts: {} };
	}

	async editGroupChatQueuedItem(
		...args: Parameters<EditGroupChatQueuedItemCallback>
	): ReturnType<EditGroupChatQueuedItemCallback> {
		if (!this.callbacks.editGroupChatQueuedItem) {
			throw new Error('Group chat queue editing is not configured');
		}
		return this.callbacks.editGroupChatQueuedItem(...args);
	}

	async cueParityAction(
		...args: Parameters<CueParityActionCallback>
	): ReturnType<CueParityActionCallback> {
		if (!this.callbacks.cueParityAction) {
			throw new Error('Cue parity actions are not available');
		}
		return this.callbacks.cueParityAction(...args);
	}

	async interactMovementDesigner(
		id: string,
		action: Parameters<InteractMovementDesignerCallback>[1]
	): ReturnType<InteractMovementDesignerCallback> {
		if (!this.callbacks.interactMovementDesigner) {
			return {
				ok: false,
				action: action.kind,
				selector: action.selector,
				message: 'Movement designer interaction is not configured',
			};
		}
		return this.callbacks.interactMovementDesigner(id, action);
	}
}
