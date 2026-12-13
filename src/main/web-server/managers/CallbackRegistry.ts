/**
 * CallbackRegistry - Manages callback functions for the WebServer
 *
 * Centralizes all callback storage and provides typed getter/setter methods.
 * This separates callback management from the core WebServer logic.
 */

import type {
	NotificationInboxRequest,
	NotificationInboxResult,
} from '../../../shared/notificationInbox';
import { logger } from '../../utils/logger';
import { interruptTurnFailure, type InterruptTurnResult } from '../../../shared/turnInterrupt';
import type { MessageHandlerCallbacks } from '../handlers/messageHandlers/types';
import type {
	GetSessionsCallback,
	GetSessionDetailCallback,
	WriteToSessionCallback,
	ExecuteCommandCallback,
	ExecuteCommandOutcome,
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
	AccountCommandCallback,
	AutoRunSteeringCommandCallback,
	DiffReviewCommandCallback,
	WindowCommandCallback,
	ThroughputGaugeCommandCallback,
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
	GetCueActivityCallback,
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
} from '../types';
import type { StartAutoRunCallback, ControlAutoRunCallback } from '../../../shared/autoRunRemote';

const LOG_CONTEXT = 'CallbackRegistry';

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
	accountCommand: AccountCommandCallback | null;
	autoRunSteeringCommand: AutoRunSteeringCommandCallback | null;
	diffReviewCommand: DiffReviewCommandCallback | null;
	windowCommand: WindowCommandCallback | null;
	throughputGaugeCommand: ThroughputGaugeCommandCallback | null;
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
	getCueActivity: GetCueActivityCallback | null;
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
}

/** Message handler callbacks supplied directly by WebServer rather than CallbackRegistry. */
type WebServerLocalCallbackKey =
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
	| 'cuePolicyAction'
	| 'writeToTerminal'
	| 'resizeTerminal'
	| 'spawnTerminalForWeb'
	| 'killTerminalForWeb';

/** Subset of MessageHandlerCallbacks backed directly by CallbackRegistry methods. */
export type RegistryMessageHandlerCallbacks = Omit<
	MessageHandlerCallbacks,
	WebServerLocalCallbackKey
>;

/** Exhaustive key map verified against RegistryMessageHandlerCallbacks at compile time. */
const MESSAGE_HANDLER_CALLBACK_MAP: Record<keyof RegistryMessageHandlerCallbacks, true> = {
	getSessionDetail: true,
	executeCommand: true,
	switchMode: true,
	selectSession: true,
	selectTab: true,
	newTab: true,
	closeTab: true,
	renameTab: true,
	starTab: true,
	snoozeCommand: true,
	closedTabCommand: true,
	recallCommand: true,
	messagePinCommand: true,
	accountCommand: true,
	autoRunSteeringCommand: true,
	diffReviewCommand: true,
	windowCommand: true,
	throughputGaugeCommand: true,
	reorderTab: true,
	toggleBookmark: true,
	openFileTab: true,
	refreshFileTree: true,
	openBrowserTab: true,
	closeBrowserTab: true,
	pickBrowserElement: true,
	browserViewport: true,
	designPickCommand: true,
	notificationInbox: true,
	openModal: true,
	openDocumentGraph: true,
	openTerminalTab: true,
	writeTerminalTab: true,
	listTerminalTabs: true,
	readTerminalTab: true,
	newAITabWithPrompt: true,
	interruptSession: true,
	consultAgent: true,
	noteAgentDelegation: true,
	enqueueCommand: true,
	listQueue: true,
	removeQueueItem: true,
	steerQueueItem: true,
	setQueueItemPaused: true,
	mergeQueueItem: true,
	editQueueItem: true,
	moveQueueItem: true,
	sendQueueItemNow: true,
	refreshAutoRunDocs: true,
	configureAutoRun: true,
	launchGoalRun: true,
	setSessionAutoRunFolder: true,
	getSessions: true,
	getAutoRunDocs: true,
	getAutoRunDocContent: true,
	saveAutoRunDoc: true,
	stopAutoRun: true,
	resetAutoRunDocTasks: true,
	resumeAutoRunError: true,
	skipAutoRunDocument: true,
	abortAutoRunError: true,
	listPlaybooks: true,
	createPlaybook: true,
	updatePlaybook: true,
	deletePlaybook: true,
	getSettings: true,
	setSetting: true,
	getGroups: true,
	createGroup: true,
	renameGroup: true,
	updateGroup: true,
	deleteGroup: true,
	moveSessionToGroup: true,
	createSession: true,
	createWorktreeSession: true,
	deleteSession: true,
	renameSession: true,
	updateSessionCwd: true,
	updateSessionSsh: true,
	updateSessionConfig: true,
	getGitStatus: true,
	getGitDiff: true,
	getGitBranchesForSession: true,
	listWorktreesForSession: true,
	getGroupChats: true,
	startGroupChat: true,
	getGroupChatState: true,
	stopGroupChat: true,
	archiveGroupChat: true,
	setGroupChatUnread: true,
	addGroupChatParticipant: true,
	sendGroupChatMessage: true,
	steerGroupChat: true,
	editGroupChatQueuedItem: true,
	groupChatWorkflow: true,
	tabContextOp: true,
	createGist: true,
	getCueStatus: true,
	getCueSubscriptions: true,
	toggleCueSubscription: true,
	getCueActivity: true,
	triggerCueSubscription: true,
	cueParityAction: true,
	getAchievements: true,
	generateDirectorNotesSynopsis: true,
	notifyToast: true,
	cadenzaView: true,
	movementView: true,
	getMovementState: true,
	getMovementDesignerInspection: true,
	interactMovementDesigner: true,
	notifyCenterFlash: true,
	getDebugPackageDeps: true,
	getMarketplaceManifest: true,
	getMarketplaceDocument: true,
	getMarketplaceReadme: true,
	importMarketplacePlaybook: true,
	listDesktopSessions: true,
	getSessionHistory: true,
};

const MESSAGE_HANDLER_CALLBACK_KEYS = Object.keys(MESSAGE_HANDLER_CALLBACK_MAP) as Array<
	keyof RegistryMessageHandlerCallbacks
>;

export class CallbackRegistry {
	private callbacks: Partial<WebServerCallbacks> = {};

	/** Bulk-register any subset of WebServer callbacks. */
	registerCallbacks(partial: Partial<WebServerCallbacks>): void {
		Object.assign(this.callbacks, partial);
	}

	/** Build the MessageHandlerCallbacks view backed by this registry. */
	toMessageHandlerCallbacks(): RegistryMessageHandlerCallbacks {
		const view: Record<string, unknown> = {};
		for (const key of MESSAGE_HANDLER_CALLBACK_KEYS) {
			view[key] = (...args: unknown[]) => (this[key] as (...a: unknown[]) => unknown)(...args);
		}
		return view as unknown as RegistryMessageHandlerCallbacks;
	}

	private invoke<K extends keyof WebServerCallbacks, R>(
		key: K,
		fallback: R,
		...args: Parameters<NonNullable<WebServerCallbacks[K]>>
	): R {
		const fn = this.callbacks[key] as ((...a: unknown[]) => R) | null | undefined;
		return fn ? fn(...args) : fallback;
	}

	private async invokeAsync<K extends keyof WebServerCallbacks, R>(
		key: K,
		fallback: R,
		...args: Parameters<NonNullable<WebServerCallbacks[K]>>
	): Promise<R> {
		const fn = this.callbacks[key] as ((...a: unknown[]) => Promise<R>) | null | undefined;
		return fn ? fn(...args) : fallback;
	}

	// ============ Getter / Dispatch Methods ============

	getSessions(hostRoster?: boolean): ReturnType<GetSessionsCallback> | [] {
		return this.invoke('getSessions', [], hostRoster);
	}

	getSessionDetail(sessionId: string, tabId?: string): ReturnType<GetSessionDetailCallback> | null {
		return this.invoke('getSessionDetail', null, sessionId, tabId);
	}

	getTheme(): ReturnType<GetThemeCallback> | null {
		return this.invoke('getTheme', null);
	}

	getBionifyReadingMode(): ReturnType<GetBionifyReadingModeCallback> {
		return this.invoke('getBionifyReadingMode', false);
	}

	getCustomCommands(): ReturnType<GetCustomCommandsCallback> | [] {
		return this.invoke('getCustomCommands', []);
	}

	writeToSession(sessionId: string, data: string): boolean {
		return this.invoke('writeToSession', false, sessionId, data);
	}

	async executeCommand(
		sessionId: string,
		command: string,
		inputMode?: 'ai' | 'terminal',
		tabId?: string,
		force?: boolean,
		images?: string[],
		background?: boolean,
		mentionRouting?: Parameters<ExecuteCommandCallback>[7],
		requireDeliveryReceipt?: boolean,
		pianolaDispatchId?: string
	): Promise<ExecuteCommandOutcome> {
		if (!this.callbacks.executeCommand) return false;
		return this.callbacks.executeCommand(
			sessionId,
			command,
			inputMode,
			tabId,
			force,
			images,
			background,
			mentionRouting,
			...((pianolaDispatchId
				? [requireDeliveryReceipt, pianolaDispatchId]
				: requireDeliveryReceipt
					? [true]
					: []) as [boolean?, string?])
		);
	}

	interruptSession(sessionId: string, tabId?: string): Promise<InterruptTurnResult> {
		return this.invokeAsync(
			'interruptSession',
			interruptTurnFailure(
				sessionId,
				tabId ?? null,
				'RENDERER_UNAVAILABLE',
				'Session interrupt service not configured'
			),
			sessionId,
			tabId
		);
	}

	switchMode(sessionId: string, mode: 'ai' | 'terminal', background?: boolean): Promise<boolean> {
		return this.invokeAsync('switchMode', false, sessionId, mode, background);
	}

	selectSession(sessionId: string, tabId?: string, focus?: boolean): Promise<boolean> {
		return this.invokeAsync('selectSession', false, sessionId, tabId, focus);
	}

	selectTab(...args: Parameters<SelectTabCallback>): ReturnType<SelectTabCallback> {
		return this.invokeAsync('selectTab', false, ...args);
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

	closeTab(...args: Parameters<CloseTabCallback>): ReturnType<CloseTabCallback> {
		return this.invokeAsync('closeTab', false, ...args);
	}

	/** Restore the requested conversation from the owning renderer's close history. */
	reopenTab(...args: Parameters<ReopenTabCallback>): ReturnType<ReopenTabCallback> {
		return this.invokeAsync('reopenTab', null, ...args);
	}

	renameTab(...args: Parameters<RenameTabCallback>): ReturnType<RenameTabCallback> {
		return this.invokeAsync('renameTab', false, ...args);
	}

	starTab(...args: Parameters<StarTabCallback>): ReturnType<StarTabCallback> {
		return this.invokeAsync('starTab', false, ...args);
	}

	accountCommand(...args: Parameters<AccountCommandCallback>): ReturnType<AccountCommandCallback> {
		return this.invokeAsync(
			'accountCommand',
			notConfigured('Account switching is not configured'),
			...args
		);
	}

	snoozeCommand(...args: Parameters<SnoozeCommandCallback>): ReturnType<SnoozeCommandCallback> {
		return this.invokeAsync('snoozeCommand', notConfigured('Snooze is not configured'), ...args);
	}

	closedTabCommand(
		...args: Parameters<ClosedTabCommandCallback>
	): ReturnType<ClosedTabCommandCallback> {
		return this.invokeAsync(
			'closedTabCommand',
			notConfigured('Reopening closed tabs is not configured'),
			...args
		);
	}

	recallCommand(...args: Parameters<RecallCommandCallback>): ReturnType<RecallCommandCallback> {
		return this.invokeAsync('recallCommand', notConfigured('Recall is not configured'), ...args);
	}

	messagePinCommand(
		...args: Parameters<MessagePinCommandCallback>
	): ReturnType<MessagePinCommandCallback> {
		return this.invokeAsync(
			'messagePinCommand',
			notConfigured('Message pins are not configured'),
			...args
		);
	}

	autoRunSteeringCommand(
		...args: Parameters<AutoRunSteeringCommandCallback>
	): ReturnType<AutoRunSteeringCommandCallback> {
		return this.invokeAsync(
			'autoRunSteeringCommand',
			notConfigured('Auto Run steering is not configured'),
			...args
		);
	}

	diffReviewCommand(
		...args: Parameters<DiffReviewCommandCallback>
	): ReturnType<DiffReviewCommandCallback> {
		return this.invokeAsync(
			'diffReviewCommand',
			notConfigured('Diff review is not configured'),
			...args
		);
	}

	windowCommand(...args: Parameters<WindowCommandCallback>): ReturnType<WindowCommandCallback> {
		return this.invokeAsync(
			'windowCommand',
			notConfigured('Window commands are not configured'),
			...args
		);
	}

	throughputGaugeCommand(
		...args: Parameters<ThroughputGaugeCommandCallback>
	): ReturnType<ThroughputGaugeCommandCallback> {
		return this.invokeAsync(
			'throughputGaugeCommand',
			notConfigured('Throughput Gauge commands are not configured'),
			...args
		);
	}

	reorderTab(...args: Parameters<ReorderTabCallback>): ReturnType<ReorderTabCallback> {
		return this.invokeAsync('reorderTab', false, ...args);
	}

	toggleBookmark(...args: Parameters<ToggleBookmarkCallback>): ReturnType<ToggleBookmarkCallback> {
		return this.invokeAsync('toggleBookmark', false, ...args);
	}

	openFileTab(...args: Parameters<OpenFileTabCallback>): ReturnType<OpenFileTabCallback> {
		return this.invokeAsync('openFileTab', false, ...args);
	}

	openDocumentGraph(
		...args: Parameters<OpenDocumentGraphCallback>
	): ReturnType<OpenDocumentGraphCallback> {
		return this.invokeAsync('openDocumentGraph', false, ...args);
	}

	/** Execute a history operation in the desktop renderer. */
	notificationInbox(request: NotificationInboxRequest): Promise<NotificationInboxResult> {
		return this.invokeAsync(
			'notificationInbox',
			notConfigured('Notification inbox unavailable'),
			request
		);
	}

	setNotificationInboxCallback(
		callback: (request: NotificationInboxRequest) => Promise<NotificationInboxResult>
	): void {
		this.callbacks.notificationInbox = callback;
	}

	openModal(...args: Parameters<OpenModalCallback>): ReturnType<OpenModalCallback> {
		return this.invokeAsync('openModal', false, ...args);
	}

	refreshFileTree(
		...args: Parameters<RefreshFileTreeCallback>
	): ReturnType<RefreshFileTreeCallback> {
		return this.invokeAsync('refreshFileTree', false, ...args);
	}

	openBrowserTab(
		sessionId: string,
		url: string,
		options?: Parameters<OpenBrowserTabCallback>[2]
	): ReturnType<OpenBrowserTabCallback> {
		return this.invokeAsync('openBrowserTab', { success: false }, sessionId, url, options);
	}

	closeBrowserTab(
		...args: Parameters<CloseBrowserTabCallback>
	): ReturnType<CloseBrowserTabCallback> {
		return this.invokeAsync('closeBrowserTab', false, ...args);
	}

	pickBrowserElement(
		...args: Parameters<PickBrowserElementCallback>
	): ReturnType<PickBrowserElementCallback> {
		return this.invokeAsync(
			'pickBrowserElement',
			{ success: false, error: 'Browser Design Mode not configured', screenshot: false },
			...args
		);
	}

	browserViewport(
		...args: Parameters<BrowserViewportCallback>
	): ReturnType<BrowserViewportCallback> {
		return this.invokeAsync(
			'browserViewport',
			notConfigured('Browser viewport not configured'),
			...args
		);
	}

	designPickCommand(
		...args: Parameters<DesignPickCommandCallback>
	): ReturnType<DesignPickCommandCallback> {
		return this.invokeAsync(
			'designPickCommand',
			notConfigured('Browser Design Mode not configured'),
			...args
		);
	}

	openTerminalTab(
		sessionId: string,
		config: Parameters<OpenTerminalTabCallback>[1],
		options?: Parameters<OpenTerminalTabCallback>[2]
	): ReturnType<OpenTerminalTabCallback> {
		return this.invokeAsync('openTerminalTab', { success: false }, sessionId, config, options);
	}

	writeTerminalTab(
		...args: Parameters<WriteTerminalTabCallback>
	): ReturnType<WriteTerminalTabCallback> {
		return this.invokeAsync(
			'writeTerminalTab',
			notConfigured('Terminal writes not configured'),
			...args
		);
	}

	listTerminalTabs(sessionId?: string): ReturnType<ListTerminalTabsCallback> {
		return this.invokeAsync('listTerminalTabs', [], sessionId);
	}

	readTerminalTab(
		...args: Parameters<ReadTerminalTabCallback>
	): ReturnType<ReadTerminalTabCallback> {
		return this.invokeAsync(
			'readTerminalTab',
			notConfigured('Terminal reads not configured'),
			...args
		);
	}

	newAITabWithPrompt(
		sessionId: string,
		prompt: string,
		background?: boolean,
		hidden?: boolean,
		mentionRouting?: Parameters<NewAITabWithPromptCallback>[4],
		control?: Parameters<NewAITabWithPromptCallback>[5],
		quietCompletion?: boolean
	): ReturnType<NewAITabWithPromptCallback> {
		return this.invokeAsync(
			'newAITabWithPrompt',
			{ success: false },
			sessionId,
			prompt,
			background,
			hidden,
			mentionRouting,
			control,
			quietCompletion
		);
	}

	consultAgent(...args: Parameters<ConsultAgentCallback>): ReturnType<ConsultAgentCallback> {
		return this.invokeAsync(
			'consultAgent',
			notConfigured('Cross-agent consults are not configured'),
			...args
		);
	}

	noteAgentDelegation(notice: Parameters<NoteAgentDelegationCallback>[0]): void {
		this.callbacks.noteAgentDelegation?.(notice);
	}

	async enqueueCommand(
		sessionId: string,
		command: string,
		inputMode?: 'ai' | 'terminal',
		tabId?: string,
		images?: string[],
		background?: boolean,
		held?: boolean,
		mentionRouting?: Parameters<EnqueueCommandCallback>[7],
		dispatchCallback?: boolean,
		control?: Parameters<EnqueueCommandCallback>[9],
		turnOverrides?: Parameters<EnqueueCommandCallback>[10],
		agentText?: Parameters<EnqueueCommandCallback>[11],
		entryId?: string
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
			mentionRouting,
			dispatchCallback,
			control,
		];
		if (turnOverrides || agentText || entryId) args.push(turnOverrides);
		if (agentText || entryId) args.push(agentText);
		if (entryId) args.push(entryId);
		return this.callbacks.enqueueCommand(...args);
	}

	listQueue(sessionId?: string): ReturnType<ListQueueCallback> {
		return this.invokeAsync(
			'listQueue',
			{ success: false, queues: [], error: 'not configured' },
			sessionId
		);
	}

	removeQueueItem(
		...args: Parameters<RemoveQueueItemCallback>
	): ReturnType<RemoveQueueItemCallback> {
		return this.invokeAsync(
			'removeQueueItem',
			{ success: false, removed: false, error: 'not configured' },
			...args
		);
	}

	steerQueueItem(...args: Parameters<SteerQueueItemCallback>): ReturnType<SteerQueueItemCallback> {
		return this.invokeAsync('steerQueueItem', notConfigured('not configured'), ...args);
	}

	setQueueItemPaused(
		...args: Parameters<SetQueueItemPausedCallback>
	): ReturnType<SetQueueItemPausedCallback> {
		return this.invokeAsync(
			'setQueueItemPaused',
			{ success: false, found: false, error: 'not configured' },
			...args
		);
	}

	mergeQueueItem(...args: Parameters<MergeQueueItemCallback>): ReturnType<MergeQueueItemCallback> {
		return this.invokeAsync(
			'mergeQueueItem',
			{ success: false, merged: false, error: 'not configured' },
			...args
		);
	}

	editQueueItem(...args: Parameters<EditQueueItemCallback>): ReturnType<EditQueueItemCallback> {
		return this.invokeAsync(
			'editQueueItem',
			{ success: false, found: false, error: 'not configured' },
			...args
		);
	}

	moveQueueItem(
		sessionId: string,
		itemId: string,
		toIndex: number,
		tabId?: string
	): ReturnType<MoveQueueItemCallback> {
		return this.invokeAsync(
			'moveQueueItem',
			{ success: false, moved: false, error: 'not configured' },
			sessionId,
			itemId,
			toIndex,
			tabId
		);
	}

	sendQueueItemNow(
		...args: Parameters<SendQueueItemNowCallback>
	): ReturnType<SendQueueItemNowCallback> {
		return this.invokeAsync(
			'sendQueueItemNow',
			{ success: false, sent: false, error: 'not configured' },
			...args
		);
	}

	refreshAutoRunDocs(sessionId: string, background?: boolean): Promise<boolean> {
		return this.invokeAsync('refreshAutoRunDocs', false, sessionId, background);
	}

	configureAutoRun(
		...args: Parameters<ConfigureAutoRunCallback>
	): ReturnType<ConfigureAutoRunCallback> {
		return this.invokeAsync('configureAutoRun', notConfigured('Not configured'), ...args);
	}

	launchGoalRun(...args: Parameters<LaunchGoalRunCallback>): ReturnType<LaunchGoalRunCallback> {
		return this.invokeAsync(
			'launchGoalRun',
			{ success: false, code: 'NOT_CONFIGURED', error: 'Not configured' },
			...args
		);
	}

	setSessionAutoRunFolder(
		...args: Parameters<SetSessionAutoRunFolderCallback>
	): ReturnType<SetSessionAutoRunFolderCallback> {
		return this.invokeAsync('setSessionAutoRunFolder', notConfigured('Not configured'), ...args);
	}

	getHistory(projectPath?: string, sessionId?: string): ReturnType<GetHistoryCallback> | [] {
		return this.invoke('getHistory', [], projectPath, sessionId);
	}

	getAutoRunDocs(...args: Parameters<GetAutoRunDocsCallback>): ReturnType<GetAutoRunDocsCallback> {
		return this.invokeAsync('getAutoRunDocs', [], ...args);
	}

	getAutoRunDocContent(
		...args: Parameters<GetAutoRunDocContentCallback>
	): ReturnType<GetAutoRunDocContentCallback> {
		return this.invokeAsync('getAutoRunDocContent', '', ...args);
	}

	saveAutoRunDoc(...args: Parameters<SaveAutoRunDocCallback>): ReturnType<SaveAutoRunDocCallback> {
		return this.invokeAsync('saveAutoRunDoc', false, ...args);
	}

	stopAutoRun(...args: Parameters<StopAutoRunCallback>): ReturnType<StopAutoRunCallback> {
		return this.invokeAsync('stopAutoRun', false, ...args);
	}

	startAutoRun(...args: Parameters<StartAutoRunCallback>): ReturnType<StartAutoRunCallback> {
		return this.invokeAsync('startAutoRun', notConfigured('Host Auto Run is unavailable'), ...args);
	}

	controlAutoRun(...args: Parameters<ControlAutoRunCallback>): ReturnType<ControlAutoRunCallback> {
		return this.invokeAsync(
			'controlAutoRun',
			notConfigured('Host Auto Run is unavailable'),
			...args
		);
	}

	resetAutoRunDocTasks(
		...args: Parameters<ResetAutoRunDocTasksCallback>
	): ReturnType<ResetAutoRunDocTasksCallback> {
		return this.invokeAsync('resetAutoRunDocTasks', false, ...args);
	}

	resumeAutoRunError(
		...args: Parameters<ResumeAutoRunErrorCallback>
	): ReturnType<ResumeAutoRunErrorCallback> {
		return this.invokeAsync('resumeAutoRunError', false, ...args);
	}

	skipAutoRunDocument(
		...args: Parameters<SkipAutoRunDocumentCallback>
	): ReturnType<SkipAutoRunDocumentCallback> {
		return this.invokeAsync('skipAutoRunDocument', false, ...args);
	}

	abortAutoRunError(
		...args: Parameters<AbortAutoRunErrorCallback>
	): ReturnType<AbortAutoRunErrorCallback> {
		return this.invokeAsync('abortAutoRunError', false, ...args);
	}

	listPlaybooks(...args: Parameters<ListPlaybooksCallback>): ReturnType<ListPlaybooksCallback> {
		return this.invokeAsync('listPlaybooks', [], ...args);
	}

	createPlaybook(...args: Parameters<CreatePlaybookCallback>): ReturnType<CreatePlaybookCallback> {
		return this.invokeAsync('createPlaybook', null, ...args);
	}

	updatePlaybook(...args: Parameters<UpdatePlaybookCallback>): ReturnType<UpdatePlaybookCallback> {
		return this.invokeAsync('updatePlaybook', null, ...args);
	}

	deletePlaybook(...args: Parameters<DeletePlaybookCallback>): ReturnType<DeletePlaybookCallback> {
		return this.invokeAsync('deletePlaybook', false, ...args);
	}

	getSettings(): WebSettings {
		return this.callbacks.getSettings
			? this.callbacks.getSettings()
			: { ...DEFAULT_WEB_SETTINGS, shortcuts: {} };
	}

	setSetting(...args: Parameters<SetSettingCallback>): ReturnType<SetSettingCallback> {
		return this.invokeAsync('setSetting', false, ...args);
	}

	getGroups(): ReturnType<GetGroupsCallback> {
		return this.invoke('getGroups', []);
	}

	createGroup(
		name: string,
		emoji?: string,
		parentGroupId?: string,
		appearance?: Parameters<CreateGroupCallback>[3]
	): ReturnType<CreateGroupCallback> {
		return this.invokeAsync('createGroup', null, name, emoji, parentGroupId, appearance);
	}

	renameGroup(...args: Parameters<RenameGroupCallback>): ReturnType<RenameGroupCallback> {
		return this.invokeAsync('renameGroup', false, ...args);
	}

	updateGroup(...args: Parameters<UpdateGroupCallback>): ReturnType<UpdateGroupCallback> {
		return this.invokeAsync('updateGroup', false, ...args);
	}

	deleteGroup(...args: Parameters<DeleteGroupCallback>): ReturnType<DeleteGroupCallback> {
		return this.invokeAsync('deleteGroup', false, ...args);
	}

	moveSessionToGroup(
		...args: Parameters<MoveSessionToGroupCallback>
	): ReturnType<MoveSessionToGroupCallback> {
		return this.invokeAsync('moveSessionToGroup', false, ...args);
	}

	createSession(
		name: string,
		toolType: string,
		cwd: string,
		groupId?: string,
		config?: Parameters<CreateSessionCallback>[4],
		background?: boolean
	): ReturnType<CreateSessionCallback> {
		return this.invokeAsync(
			'createSession',
			null,
			name,
			toolType,
			cwd,
			groupId,
			config,
			background
		);
	}

	createWorktreeSession(
		parentSessionId: string,
		config: Parameters<CreateWorktreeSessionCallback>[1],
		background?: boolean
	): ReturnType<CreateWorktreeSessionCallback> {
		return this.invokeAsync(
			'createWorktreeSession',
			notConfigured('Not configured'),
			parentSessionId,
			config,
			background
		);
	}

	deleteSession(...args: Parameters<DeleteSessionCallback>): ReturnType<DeleteSessionCallback> {
		return this.invokeAsync(
			'deleteSession',
			notConfigured('Session deletion not configured'),
			...args
		);
	}

	renameSession(...args: Parameters<RenameSessionCallback>): ReturnType<RenameSessionCallback> {
		return this.invokeAsync('renameSession', false, ...args);
	}

	updateSessionCwd(
		...args: Parameters<UpdateSessionCwdCallback>
	): ReturnType<UpdateSessionCwdCallback> {
		return this.invokeAsync(
			'updateSessionCwd',
			notConfigured('Session cwd updates not configured'),
			...args
		);
	}

	updateSessionSsh(
		...args: Parameters<UpdateSessionSshCallback>
	): ReturnType<UpdateSessionSshCallback> {
		return this.invokeAsync(
			'updateSessionSsh',
			notConfigured('Session SSH updates not configured'),
			...args
		);
	}

	updateSessionConfig(
		...args: Parameters<UpdateSessionConfigCallback>
	): ReturnType<UpdateSessionConfigCallback> {
		return this.invokeAsync(
			'updateSessionConfig',
			notConfigured('Session config updates not configured'),
			...args
		);
	}

	getGitStatus(...args: Parameters<GetGitStatusCallback>): ReturnType<GetGitStatusCallback> {
		return this.invokeAsync(
			'getGitStatus',
			{ branch: '', files: [], ahead: 0, behind: 0 },
			...args
		);
	}

	getGitDiff(sessionId: string, filePath?: string): ReturnType<GetGitDiffCallback> {
		return this.invokeAsync('getGitDiff', { diff: '', files: [] }, sessionId, filePath);
	}

	getGitBranchesForSession(
		...args: Parameters<GetGitBranchesForSessionCallback>
	): ReturnType<GetGitBranchesForSessionCallback> {
		return this.invokeAsync('getGitBranchesForSession', { branches: [] }, ...args);
	}

	listWorktreesForSession(
		...args: Parameters<ListWorktreesForSessionCallback>
	): ReturnType<ListWorktreesForSessionCallback> {
		return this.invokeAsync('listWorktreesForSession', { worktrees: [] }, ...args);
	}

	getGroupChats(): ReturnType<GetGroupChatsCallback> {
		return this.invokeAsync('getGroupChats', []);
	}

	startGroupChat(
		topic: string,
		participantIds: string[],
		options?: Parameters<StartGroupChatCallback>[2]
	): ReturnType<StartGroupChatCallback> {
		return this.invokeAsync('startGroupChat', null, topic, participantIds, options);
	}

	getGroupChatState(
		...args: Parameters<GetGroupChatStateCallback>
	): ReturnType<GetGroupChatStateCallback> {
		return this.invokeAsync('getGroupChatState', null, ...args);
	}

	stopGroupChat(...args: Parameters<StopGroupChatCallback>): ReturnType<StopGroupChatCallback> {
		return this.invokeAsync('stopGroupChat', false, ...args);
	}

	archiveGroupChat(
		...args: Parameters<ArchiveGroupChatCallback>
	): ReturnType<ArchiveGroupChatCallback> {
		return this.invokeAsync('archiveGroupChat', false, ...args);
	}

	setGroupChatUnread(
		...args: Parameters<SetGroupChatUnreadCallback>
	): ReturnType<SetGroupChatUnreadCallback> {
		return this.invokeAsync('setGroupChatUnread', false, ...args);
	}

	addGroupChatParticipant(
		...args: Parameters<AddGroupChatParticipantCallback>
	): ReturnType<AddGroupChatParticipantCallback> {
		return this.invokeAsync(
			'addGroupChatParticipant',
			notConfigured('Group chat not configured'),
			...args
		);
	}

	sendGroupChatMessage(
		...args: Parameters<SendGroupChatMessageCallback>
	): ReturnType<SendGroupChatMessageCallback> {
		return this.invokeAsync('sendGroupChatMessage', false, ...args);
	}

	steerGroupChat(...args: Parameters<SteerGroupChatCallback>): ReturnType<SteerGroupChatCallback> {
		return this.invokeAsync(
			'steerGroupChat',
			{ outcome: 'unavailable', detail: 'group chat steering is not configured' },
			...args
		);
	}

	async editGroupChatQueuedItem(
		...args: Parameters<EditGroupChatQueuedItemCallback>
	): ReturnType<EditGroupChatQueuedItemCallback> {
		if (!this.callbacks.editGroupChatQueuedItem) {
			throw new Error('Group chat queue editing is not configured');
		}
		return this.callbacks.editGroupChatQueuedItem(...args);
	}

	groupChatWorkflow(
		...args: Parameters<GroupChatWorkflowCallback>
	): ReturnType<GroupChatWorkflowCallback> {
		return this.invokeAsync(
			'groupChatWorkflow',
			{ ok: false, error: 'Group chat workflows are not configured', run: null },
			...args
		);
	}

	tabContextOp(...args: Parameters<TabContextOpCallback>): ReturnType<TabContextOpCallback> {
		return this.invokeAsync(
			'tabContextOp',
			notConfigured('Context operations not configured'),
			...args
		);
	}

	createGist(
		sessionId: string,
		description: string,
		isPublic: boolean,
		agentSessionId?: string
	): ReturnType<CreateGistCallback> {
		return this.invokeAsync(
			'createGist',
			notConfigured('Gist creation not configured'),
			sessionId,
			description,
			isPublic,
			agentSessionId
		);
	}

	getCueStatus(): ReturnType<GetCueStatusCallback> {
		return this.invokeAsync('getCueStatus', { enabled: false, leaseBlockedReason: null });
	}

	getCueSubscriptions(sessionId?: string): ReturnType<GetCueSubscriptionsCallback> {
		return this.invokeAsync('getCueSubscriptions', [], sessionId);
	}

	toggleCueSubscription(
		...args: Parameters<ToggleCueSubscriptionCallback>
	): ReturnType<ToggleCueSubscriptionCallback> {
		return this.invokeAsync('toggleCueSubscription', false, ...args);
	}

	getCueActivity(sessionId?: string, limit?: number): ReturnType<GetCueActivityCallback> {
		return this.invokeAsync('getCueActivity', [], sessionId, limit);
	}

	triggerCueSubscription(
		subscriptionName: string,
		prompt?: string,
		sourceAgentId?: string
	): ReturnType<TriggerCueSubscriptionCallback> {
		return this.invokeAsync(
			'triggerCueSubscription',
			false,
			subscriptionName,
			prompt,
			sourceAgentId
		);
	}

	async cueParityAction(
		...args: Parameters<CueParityActionCallback>
	): ReturnType<CueParityActionCallback> {
		if (!this.callbacks.cueParityAction) {
			throw new Error('Cue parity actions are not available');
		}
		return this.callbacks.cueParityAction(...args);
	}

	getAchievements(): ReturnType<GetAchievementsCallback> {
		return this.invokeAsync('getAchievements', []);
	}

	generateDirectorNotesSynopsis(
		...args: Parameters<GenerateDirectorNotesSynopsisCallback>
	): ReturnType<GenerateDirectorNotesSynopsisCallback> {
		return this.invokeAsync(
			'generateDirectorNotesSynopsis',
			{ success: false, synopsis: '', error: "Director's Notes synopsis not available" },
			...args
		);
	}

	notifyToast(...args: Parameters<NotifyToastCallback>): ReturnType<NotifyToastCallback> {
		return this.invokeAsync('notifyToast', false, ...args);
	}

	cadenzaView(...args: Parameters<CadenzaViewCallback>): ReturnType<CadenzaViewCallback> {
		return this.invokeAsync('cadenzaView', false, ...args);
	}

	movementView(...args: Parameters<MovementViewCallback>): ReturnType<MovementViewCallback> {
		return this.invokeAsync('movementView', false, ...args);
	}

	getMovementState(): ReturnType<GetMovementStateCallback> {
		return this.invokeAsync('getMovementState', null);
	}

	getMovementDesignerInspection(
		...args: Parameters<GetMovementDesignerInspectionCallback>
	): ReturnType<GetMovementDesignerInspectionCallback> {
		return this.invokeAsync('getMovementDesignerInspection', null, ...args);
	}

	interactMovementDesigner(
		id: string,
		action: Parameters<InteractMovementDesignerCallback>[1]
	): ReturnType<InteractMovementDesignerCallback> {
		return this.invokeAsync(
			'interactMovementDesigner',
			{
				ok: false,
				action: action.kind,
				selector: action.selector,
				message: 'Movement designer interaction is not configured',
			},
			id,
			action
		);
	}

	notifyCenterFlash(
		...args: Parameters<NotifyCenterFlashCallback>
	): ReturnType<NotifyCenterFlashCallback> {
		return this.invokeAsync('notifyCenterFlash', false, ...args);
	}

	getDebugPackageDeps(): ReturnType<GetDebugPackageDepsCallback> | null {
		return this.invoke('getDebugPackageDeps', null);
	}

	getMarketplaceManifest(options?: {
		refresh?: boolean;
	}): Promise<Awaited<ReturnType<GetMarketplaceManifestCallback>> | null> {
		return this.invokeAsync('getMarketplaceManifest', null, options);
	}

	getMarketplaceDocument(
		...args: Parameters<GetMarketplaceDocumentCallback>
	): Promise<Awaited<ReturnType<GetMarketplaceDocumentCallback>> | null> {
		return this.invokeAsync('getMarketplaceDocument', null, ...args);
	}

	getMarketplaceReadme(
		...args: Parameters<GetMarketplaceReadmeCallback>
	): Promise<Awaited<ReturnType<GetMarketplaceReadmeCallback>> | null> {
		return this.invokeAsync('getMarketplaceReadme', null, ...args);
	}

	importMarketplacePlaybook(
		...args: Parameters<ImportMarketplacePlaybookCallback>
	): ReturnType<ImportMarketplacePlaybookCallback> {
		return this.invokeAsync(
			'importMarketplacePlaybook',
			notConfigured('Marketplace import not configured'),
			...args
		);
	}

	listDesktopSessions(): ReturnType<ListDesktopSessionsCallback> | null {
		return this.invoke('listDesktopSessions', null);
	}

	getSessionHistory(
		tabId: string,
		options?: Parameters<GetSessionHistoryCallback>[1]
	): ReturnType<GetSessionHistoryCallback> | null {
		return this.invoke('getSessionHistory', null, tabId, options);
	}

	// ============ Setter Methods ============

	setGetSessionsCallback(cb: GetSessionsCallback): void {
		this.callbacks.getSessions = cb;
	}
	setGetSessionDetailCallback(cb: GetSessionDetailCallback): void {
		this.callbacks.getSessionDetail = cb;
	}
	setGetThemeCallback(cb: GetThemeCallback): void {
		this.callbacks.getTheme = cb;
	}
	setGetBionifyReadingModeCallback(cb: GetBionifyReadingModeCallback): void {
		this.callbacks.getBionifyReadingMode = cb;
	}
	setGetCustomCommandsCallback(cb: GetCustomCommandsCallback): void {
		this.callbacks.getCustomCommands = cb;
	}
	setWriteToSessionCallback(cb: WriteToSessionCallback): void {
		this.callbacks.writeToSession = cb;
	}
	setExecuteCommandCallback(cb: ExecuteCommandCallback): void {
		this.callbacks.executeCommand = cb;
	}
	setInterruptSessionCallback(cb: InterruptSessionCallback): void {
		this.callbacks.interruptSession = cb;
	}

	setSwitchModeCallback(cb: SwitchModeCallback): void {
		logger.info('[CallbackRegistry] setSwitchModeCallback called', LOG_CONTEXT);
		this.callbacks.switchMode = cb;
	}

	setSelectSessionCallback(cb: SelectSessionCallback): void {
		logger.info('[CallbackRegistry] setSelectSessionCallback called', LOG_CONTEXT);
		this.callbacks.selectSession = cb;
	}

	setSelectTabCallback(cb: SelectTabCallback): void {
		logger.info('[CallbackRegistry] setSelectTabCallback called', LOG_CONTEXT);
		this.callbacks.selectTab = cb;
	}

	setNewTabCallback(cb: NewTabCallback): void {
		logger.info('[CallbackRegistry] setNewTabCallback called', LOG_CONTEXT);
		this.callbacks.newTab = cb;
	}

	setCloseTabCallback(cb: CloseTabCallback): void {
		logger.info('[CallbackRegistry] setCloseTabCallback called', LOG_CONTEXT);
		this.callbacks.closeTab = cb;
	}

	/** Register the owner-side conversation restore callback. */
	setReopenTabCallback(cb: ReopenTabCallback): void {
		this.callbacks.reopenTab = cb;
	}

	setRenameTabCallback(cb: RenameTabCallback): void {
		logger.info('[CallbackRegistry] setRenameTabCallback called', LOG_CONTEXT);
		this.callbacks.renameTab = cb;
	}

	setStarTabCallback(cb: StarTabCallback): void {
		this.callbacks.starTab = cb;
	}
	setAccountCommandCallback(cb: AccountCommandCallback): void {
		this.callbacks.accountCommand = cb;
	}
	setSnoozeCommandCallback(cb: SnoozeCommandCallback): void {
		this.callbacks.snoozeCommand = cb;
	}
	setClosedTabCommandCallback(cb: ClosedTabCommandCallback): void {
		this.callbacks.closedTabCommand = cb;
	}
	setRecallCommandCallback(cb: RecallCommandCallback): void {
		this.callbacks.recallCommand = cb;
	}
	setMessagePinCommandCallback(cb: MessagePinCommandCallback): void {
		this.callbacks.messagePinCommand = cb;
	}
	setAutoRunSteeringCommandCallback(cb: AutoRunSteeringCommandCallback): void {
		this.callbacks.autoRunSteeringCommand = cb;
	}
	setDiffReviewCommandCallback(cb: DiffReviewCommandCallback): void {
		this.callbacks.diffReviewCommand = cb;
	}
	setWindowCommandCallback(cb: WindowCommandCallback): void {
		this.callbacks.windowCommand = cb;
	}
	setThroughputGaugeCommandCallback(cb: ThroughputGaugeCommandCallback): void {
		this.callbacks.throughputGaugeCommand = cb;
	}
	setReorderTabCallback(cb: ReorderTabCallback): void {
		this.callbacks.reorderTab = cb;
	}
	setToggleBookmarkCallback(cb: ToggleBookmarkCallback): void {
		this.callbacks.toggleBookmark = cb;
	}
	setOpenFileTabCallback(cb: OpenFileTabCallback): void {
		this.callbacks.openFileTab = cb;
	}
	setOpenDocumentGraphCallback(cb: OpenDocumentGraphCallback): void {
		this.callbacks.openDocumentGraph = cb;
	}
	setOpenModalCallback(cb: OpenModalCallback): void {
		this.callbacks.openModal = cb;
	}
	setRefreshFileTreeCallback(cb: RefreshFileTreeCallback): void {
		this.callbacks.refreshFileTree = cb;
	}
	setOpenBrowserTabCallback(cb: OpenBrowserTabCallback): void {
		this.callbacks.openBrowserTab = cb;
	}
	setCloseBrowserTabCallback(cb: CloseBrowserTabCallback): void {
		this.callbacks.closeBrowserTab = cb;
	}
	setPickBrowserElementCallback(cb: PickBrowserElementCallback): void {
		this.callbacks.pickBrowserElement = cb;
	}
	setBrowserViewportCallback(cb: BrowserViewportCallback): void {
		this.callbacks.browserViewport = cb;
	}
	setDesignPickCommandCallback(cb: DesignPickCommandCallback): void {
		this.callbacks.designPickCommand = cb;
	}
	setWriteTerminalTabCallback(cb: WriteTerminalTabCallback): void {
		this.callbacks.writeTerminalTab = cb;
	}
	setListTerminalTabsCallback(cb: ListTerminalTabsCallback): void {
		this.callbacks.listTerminalTabs = cb;
	}
	setReadTerminalTabCallback(cb: ReadTerminalTabCallback): void {
		this.callbacks.readTerminalTab = cb;
	}
	setOpenTerminalTabCallback(cb: OpenTerminalTabCallback): void {
		this.callbacks.openTerminalTab = cb;
	}
	setNewAITabWithPromptCallback(cb: NewAITabWithPromptCallback): void {
		this.callbacks.newAITabWithPrompt = cb;
	}
	setConsultAgentCallback(cb: ConsultAgentCallback): void {
		this.callbacks.consultAgent = cb;
	}
	setNoteAgentDelegationCallback(cb: NoteAgentDelegationCallback): void {
		this.callbacks.noteAgentDelegation = cb;
	}
	setEnqueueCommandCallback(cb: EnqueueCommandCallback): void {
		this.callbacks.enqueueCommand = cb;
	}
	setListQueueCallback(cb: ListQueueCallback): void {
		this.callbacks.listQueue = cb;
	}
	setRemoveQueueItemCallback(cb: RemoveQueueItemCallback): void {
		this.callbacks.removeQueueItem = cb;
	}
	setSteerQueueItemCallback(cb: SteerQueueItemCallback): void {
		this.callbacks.steerQueueItem = cb;
	}
	setSetQueueItemPausedCallback(cb: SetQueueItemPausedCallback): void {
		this.callbacks.setQueueItemPaused = cb;
	}
	setMergeQueueItemCallback(cb: MergeQueueItemCallback): void {
		this.callbacks.mergeQueueItem = cb;
	}
	setEditQueueItemCallback(cb: EditQueueItemCallback): void {
		this.callbacks.editQueueItem = cb;
	}
	setMoveQueueItemCallback(cb: MoveQueueItemCallback): void {
		this.callbacks.moveQueueItem = cb;
	}
	setSendQueueItemNowCallback(cb: SendQueueItemNowCallback): void {
		this.callbacks.sendQueueItemNow = cb;
	}
	setRefreshAutoRunDocsCallback(cb: RefreshAutoRunDocsCallback): void {
		this.callbacks.refreshAutoRunDocs = cb;
	}
	setConfigureAutoRunCallback(cb: ConfigureAutoRunCallback): void {
		this.callbacks.configureAutoRun = cb;
	}
	setLaunchGoalRunCallback(cb: LaunchGoalRunCallback): void {
		this.callbacks.launchGoalRun = cb;
	}
	setSessionAutoRunFolderCallback(cb: SetSessionAutoRunFolderCallback): void {
		this.callbacks.setSessionAutoRunFolder = cb;
	}
	setGetHistoryCallback(cb: GetHistoryCallback): void {
		this.callbacks.getHistory = cb;
	}
	setGetAutoRunDocsCallback(cb: GetAutoRunDocsCallback): void {
		this.callbacks.getAutoRunDocs = cb;
	}
	setGetAutoRunDocContentCallback(cb: GetAutoRunDocContentCallback): void {
		this.callbacks.getAutoRunDocContent = cb;
	}
	setSaveAutoRunDocCallback(cb: SaveAutoRunDocCallback): void {
		this.callbacks.saveAutoRunDoc = cb;
	}
	setStopAutoRunCallback(cb: StopAutoRunCallback): void {
		this.callbacks.stopAutoRun = cb;
	}
	setStartAutoRunCallback(cb: StartAutoRunCallback): void {
		this.callbacks.startAutoRun = cb;
	}
	setControlAutoRunCallback(cb: ControlAutoRunCallback): void {
		this.callbacks.controlAutoRun = cb;
	}
	setResetAutoRunDocTasksCallback(cb: ResetAutoRunDocTasksCallback): void {
		this.callbacks.resetAutoRunDocTasks = cb;
	}
	setResumeAutoRunErrorCallback(cb: ResumeAutoRunErrorCallback): void {
		this.callbacks.resumeAutoRunError = cb;
	}
	setSkipAutoRunDocumentCallback(cb: SkipAutoRunDocumentCallback): void {
		this.callbacks.skipAutoRunDocument = cb;
	}
	setAbortAutoRunErrorCallback(cb: AbortAutoRunErrorCallback): void {
		this.callbacks.abortAutoRunError = cb;
	}
	setListPlaybooksCallback(cb: ListPlaybooksCallback): void {
		this.callbacks.listPlaybooks = cb;
	}
	setCreatePlaybookCallback(cb: CreatePlaybookCallback): void {
		this.callbacks.createPlaybook = cb;
	}
	setUpdatePlaybookCallback(cb: UpdatePlaybookCallback): void {
		this.callbacks.updatePlaybook = cb;
	}
	setDeletePlaybookCallback(cb: DeletePlaybookCallback): void {
		this.callbacks.deletePlaybook = cb;
	}
	setGetSettingsCallback(cb: GetSettingsCallback): void {
		this.callbacks.getSettings = cb;
	}
	setSetSettingCallback(cb: SetSettingCallback): void {
		this.callbacks.setSetting = cb;
	}
	setGetGroupsCallback(cb: GetGroupsCallback): void {
		this.callbacks.getGroups = cb;
	}
	setCreateGroupCallback(cb: CreateGroupCallback): void {
		this.callbacks.createGroup = cb;
	}
	setRenameGroupCallback(cb: RenameGroupCallback): void {
		this.callbacks.renameGroup = cb;
	}
	setUpdateGroupCallback(cb: UpdateGroupCallback): void {
		this.callbacks.updateGroup = cb;
	}
	setDeleteGroupCallback(cb: DeleteGroupCallback): void {
		this.callbacks.deleteGroup = cb;
	}
	setMoveSessionToGroupCallback(cb: MoveSessionToGroupCallback): void {
		this.callbacks.moveSessionToGroup = cb;
	}
	setCreateSessionCallback(cb: CreateSessionCallback): void {
		this.callbacks.createSession = cb;
	}
	setCreateWorktreeSessionCallback(cb: CreateWorktreeSessionCallback): void {
		this.callbacks.createWorktreeSession = cb;
	}
	setDeleteSessionCallback(cb: DeleteSessionCallback): void {
		this.callbacks.deleteSession = cb;
	}
	setRenameSessionCallback(cb: RenameSessionCallback): void {
		this.callbacks.renameSession = cb;
	}
	setUpdateSessionCwdCallback(cb: UpdateSessionCwdCallback): void {
		this.callbacks.updateSessionCwd = cb;
	}
	setUpdateSessionSshCallback(cb: UpdateSessionSshCallback): void {
		this.callbacks.updateSessionSsh = cb;
	}
	setUpdateSessionConfigCallback(cb: UpdateSessionConfigCallback): void {
		this.callbacks.updateSessionConfig = cb;
	}
	setGetGitStatusCallback(cb: GetGitStatusCallback): void {
		this.callbacks.getGitStatus = cb;
	}
	setGetGitDiffCallback(cb: GetGitDiffCallback): void {
		this.callbacks.getGitDiff = cb;
	}
	setGetGitBranchesForSessionCallback(cb: GetGitBranchesForSessionCallback): void {
		this.callbacks.getGitBranchesForSession = cb;
	}
	setListWorktreesForSessionCallback(cb: ListWorktreesForSessionCallback): void {
		this.callbacks.listWorktreesForSession = cb;
	}
	setGetGroupChatsCallback(cb: GetGroupChatsCallback): void {
		this.callbacks.getGroupChats = cb;
	}
	setStartGroupChatCallback(cb: StartGroupChatCallback): void {
		this.callbacks.startGroupChat = cb;
	}
	setGetGroupChatStateCallback(cb: GetGroupChatStateCallback): void {
		this.callbacks.getGroupChatState = cb;
	}
	setStopGroupChatCallback(cb: StopGroupChatCallback): void {
		this.callbacks.stopGroupChat = cb;
	}
	setArchiveGroupChatCallback(cb: ArchiveGroupChatCallback): void {
		this.callbacks.archiveGroupChat = cb;
	}
	setSetGroupChatUnreadCallback(cb: SetGroupChatUnreadCallback): void {
		this.callbacks.setGroupChatUnread = cb;
	}
	setAddGroupChatParticipantCallback(cb: AddGroupChatParticipantCallback): void {
		this.callbacks.addGroupChatParticipant = cb;
	}
	setSendGroupChatMessageCallback(cb: SendGroupChatMessageCallback): void {
		this.callbacks.sendGroupChatMessage = cb;
	}
	setSteerGroupChatCallback(cb: SteerGroupChatCallback): void {
		this.callbacks.steerGroupChat = cb;
	}
	setEditGroupChatQueuedItemCallback(cb: EditGroupChatQueuedItemCallback): void {
		this.callbacks.editGroupChatQueuedItem = cb;
	}
	setGroupChatWorkflowCallback(cb: GroupChatWorkflowCallback): void {
		this.callbacks.groupChatWorkflow = cb;
	}
	setTabContextOpCallback(cb: TabContextOpCallback): void {
		this.callbacks.tabContextOp = cb;
	}
	setCreateGistCallback(cb: CreateGistCallback): void {
		this.callbacks.createGist = cb;
	}
	setGetCueStatusCallback(cb: GetCueStatusCallback): void {
		this.callbacks.getCueStatus = cb;
	}
	setGetCueSubscriptionsCallback(cb: GetCueSubscriptionsCallback): void {
		this.callbacks.getCueSubscriptions = cb;
	}
	setToggleCueSubscriptionCallback(cb: ToggleCueSubscriptionCallback): void {
		this.callbacks.toggleCueSubscription = cb;
	}
	setGetCueActivityCallback(cb: GetCueActivityCallback): void {
		this.callbacks.getCueActivity = cb;
	}
	setTriggerCueSubscriptionCallback(cb: TriggerCueSubscriptionCallback): void {
		this.callbacks.triggerCueSubscription = cb;
	}
	setCueParityActionCallback(cb: CueParityActionCallback): void {
		this.callbacks.cueParityAction = cb;
	}
	setGetAchievementsCallback(cb: GetAchievementsCallback): void {
		this.callbacks.getAchievements = cb;
	}
	setGenerateDirectorNotesSynopsisCallback(cb: GenerateDirectorNotesSynopsisCallback): void {
		this.callbacks.generateDirectorNotesSynopsis = cb;
	}
	setNotifyToastCallback(cb: NotifyToastCallback): void {
		this.callbacks.notifyToast = cb;
	}
	setCadenzaViewCallback(cb: CadenzaViewCallback): void {
		this.callbacks.cadenzaView = cb;
	}
	setMovementViewCallback(cb: MovementViewCallback): void {
		this.callbacks.movementView = cb;
	}
	setGetMovementStateCallback(cb: GetMovementStateCallback): void {
		this.callbacks.getMovementState = cb;
	}
	setGetMovementDesignerInspectionCallback(cb: GetMovementDesignerInspectionCallback): void {
		this.callbacks.getMovementDesignerInspection = cb;
	}
	setInteractMovementDesignerCallback(cb: InteractMovementDesignerCallback): void {
		this.callbacks.interactMovementDesigner = cb;
	}
	setNotifyCenterFlashCallback(cb: NotifyCenterFlashCallback): void {
		this.callbacks.notifyCenterFlash = cb;
	}
	setGetDebugPackageDepsCallback(cb: GetDebugPackageDepsCallback): void {
		this.callbacks.getDebugPackageDeps = cb;
	}
	setGetMarketplaceManifestCallback(cb: GetMarketplaceManifestCallback): void {
		this.callbacks.getMarketplaceManifest = cb;
	}
	setGetMarketplaceDocumentCallback(cb: GetMarketplaceDocumentCallback): void {
		this.callbacks.getMarketplaceDocument = cb;
	}
	setGetMarketplaceReadmeCallback(cb: GetMarketplaceReadmeCallback): void {
		this.callbacks.getMarketplaceReadme = cb;
	}
	setImportMarketplacePlaybookCallback(cb: ImportMarketplacePlaybookCallback): void {
		this.callbacks.importMarketplacePlaybook = cb;
	}
	setListDesktopSessionsCallback(cb: ListDesktopSessionsCallback): void {
		this.callbacks.listDesktopSessions = cb;
	}
	setGetSessionHistoryCallback(cb: GetSessionHistoryCallback): void {
		this.callbacks.getSessionHistory = cb;
	}

	// ============ Check Methods ============

	hasCallback(name: keyof WebServerCallbacks): boolean {
		return this.callbacks[name] != null;
	}
}
