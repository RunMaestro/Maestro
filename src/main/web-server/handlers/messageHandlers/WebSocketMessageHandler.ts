/**
 * WebSocket Message Handlers for Web Server
 *
 * This module contains all WebSocket message handlers extracted from web-server.ts.
 * It handles incoming messages from web clients including commands, mode switching,
 * session/tab management, and health checks.
 *
 * Message Types Handled:
 * - ping: Health check, responds with pong
 * - subscribe: Subscribe to session updates
 * - send_command: Execute command in session (AI or terminal)
 * - switch_mode: Switch between AI and terminal mode
 * - select_session: Select/switch to a session in desktop
 * - get_sessions: Request updated sessions list
 * - select_tab: Select a tab within a session
 * - new_tab: Create a new tab within a session
 * - close_tab: Close a tab within a session
 * - rename_tab: Rename a tab within a session
 * - open_file_tab: Open a file in a preview tab
 * - open_document_graph: Render the Document Graph over a file set or directory
 * - refresh_file_tree: Refresh the file tree for a session
 * - get_file_tree: Read directory tree from filesystem for web file explorer
 * - get_settings: Fetch current web settings
 * - set_setting: Modify a single setting (allowlisted keys only)
 * - list_desktop_sessions: Enumerate open AI tabs across all agents (CLI: `session list`)
 * - get_session_history: Return tab conversation history with --since/--tail filters (CLI: `session show`)
 *
 * Auto Run message types (refresh_auto_run_docs, configure_auto_run, get_auto_run_docs,
 * get_auto_run_state, get_auto_run_document, save_auto_run_document, stop_auto_run, etc.)
 * are handled by ./autoRun.
 */

import { app } from 'electron';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { getCommitHash } from '../../../utils/build-info';
import { getAppStartedAt } from '../../../utils/app-uptime';
import { LOG_CONTEXT } from './shared';
import type {
	WebClientMessage,
	WebClient,
	MessageHandlerCallbacks,
	MessageHandlerContext,
} from './types';
import {
	handleSendCommand,
	handleSwitchMode,
	handleSelectSession,
	handleCrossAgentAsk,
} from './commands';
import {
	handleGetSessions,
	handleCreateSession,
	handleCreateWorktreeSession,
	handleDeleteSession,
	handleRenameSession,
	handleUpdateSessionCwd,
	handleUpdateSessionSsh,
	handleUpdateSessionConfig,
	handleListDesktopSessions,
	handleGetSessionHistory,
} from './sessions';
import { handleRefreshFileTree, handleGetFileTree } from './fileTree';
import {
	handleNotifyToast,
	handleNotifyCenterFlash,
	handleNotificationInbox,
} from './notifications';
import { handleCadenza } from './cadenza';
import {
	handleMovement,
	handleGetMovementState,
	handleGetMovementDesignerInspection,
	handleInteractMovementDesigner,
} from './movement';
import { handleProfilingStart, handleProfilingStatus, handleProfilingStop } from './profiling';
import { handleSshReachabilityCheck, handleSshReachabilityStatus } from './sshReachability';
import {
	handleLiveStatus,
	handleLiveStart,
	handleLiveStop,
	handleLiveTunnelStart,
	handleLiveTunnelStop,
	handleLiveTunnelConfigGet,
	handleLiveTunnelConfigSet,
	handleLiveStableLinkGet,
	handleLiveStableLinkSet,
} from './liveMode';
import {
	handleDevServerList,
	handleDevServerDetect,
	handleDevServerStart,
	handleDevServerExpose,
	handleDevServerStop,
	handleDevServerLogs,
} from './devServer';
import {
	handleSupportPackageCreate,
	handleFeedbackCheckAuth,
	handleFeedbackGhLoginCommand,
	handleFeedbackAccounts,
	handleFeedbackDiagnose,
	handleFeedbackSearch,
	handleFeedbackSubmit,
	handleFeedbackSubscribe,
} from './feedback';
import { handleCodexVisualizationOpen } from './codexVisualization';
import {
	handleMarketplaceGetManifest,
	handleMarketplaceGetDocument,
	handleMarketplaceGetReadme,
	handleMarketplaceImportPlaybook,
} from './marketplace';
import { handlePluginsListTools, handlePluginsCallTool } from './plugins';
import { handleListAgentModels } from './models';
import { handleListRollbackTargets, handleRollbackUpdate } from './updates';
import {
	handleRefreshAutoRunDocs,
	handleConfigureAutoRun,
	handleAutoRunQueue,
	handleLaunchGoalRun,
	handleSetAutoRunFolder,
	handleGetAutoRunDocs,
	handleGetAutoRunState,
	handleGetAutoRunDocument,
	handleSaveAutoRunDocument,
	handleStopAutoRun,
	handleResetAutoRunDocTasks,
	handleResumeAutoRunError,
	handleSkipAutoRunDocument,
	handleAbortAutoRunError,
} from './autoRun';
import { handleSnoozeCommand } from './snooze';
import { handleDraftCommand } from './drafts';
import { handleAccountCommand } from './accountCommand';
import { handleChatShellCommand } from './chatShellCommand';
import { handleAutoRunSteeringCommand } from './autoRunSteering';
import { handleDiffReviewCommand } from './diffReview';
import { handlePromptLinkCommand } from './promptLinks';
import { handleWindowCommand } from './windows';
import {
	handleSelectTab,
	handleNewTab,
	handleCloseTab,
	handleRenameTab,
	handleStarTab,
	handleReopenClosedTab,
	handleReorderTab,
	handleToggleBookmark,
	handleOpenFileTab,
	handleOpenDocumentGraph,
	handleOpenBrowserTab,
	handleOpenModal,
	handleWriteTerminalTab,
	handleReadTerminalTab,
	handleListTerminalTabs,
	handleCloseBrowserTab,
	handlePickBrowserElement,
	handleBrowserViewport,
	handleDesignPickCommand,
	handleOpenTerminalTab,
	handleNewAITabWithPrompt,
} from './tabs';
import { handleGetSettings, handleSetSetting } from './settings';
import { handleTerminalWrite, handleTerminalResize } from './terminal';
import {
	handleGetGitStatus,
	handleGetGitDiff,
	handleGetGitBranches,
	handleListWorktrees,
} from './git';
import {
	handleGetGroups,
	handleCreateGroup,
	handleRenameGroup,
	handleUpdateGroup,
	handleDeleteGroup,
	handleMoveSessionToGroup,
} from './groups';
import {
	handleGetGroupChats,
	handleStartGroupChat,
	handleGetGroupChatState,
	handleSendGroupChatMessage,
	handleStopGroupChat,
	handleArchiveGroupChat,
	handleSetGroupChatUnread,
	handleAddGroupChatParticipant,
} from './groupChat';
import {
	handleMergeContext,
	handleTransferContext,
	handleSummarizeContext,
	handleCreateGist,
} from './contextOps';
import {
	handleGetCueStatus,
	handleGetCueSubscriptions,
	handleToggleCueSubscription,
	handleGetCueActivity,
	handleGetCueFleet,
	handleTriggerCueSubscription,
	handleCuePipelineList,
	handleCuePipelineGet,
	handleCuePipelineSet,
	handleCuePipelineRemove,
} from './cue';
import { handleEnqueueCommand, handleListQueue, handleRemoveQueueItem } from './queue';
import {
	handleListPlaybooks,
	handleCreatePlaybook,
	handleUpdatePlaybook,
	handleDeletePlaybook,
} from './playbooks';
import {
	handleGetStatsAggregation,
	handleGetTokenUsage,
	handleGetStatsIndexing,
	handleStatsQuery,
	handleGetAchievements,
	handleGenerateDirectorNotesSynopsis,
} from './stats';
import {
	handleGetDelegationStats,
	handleGetCueStats,
	handleGetPlanUsage,
	handleGetAgentCountStats,
	handleGetActivityStats,
	handleStatsExport,
} from './usageDashboard';

/**
 * WebSocket Message Handler Class
 *
 * Handles all incoming WebSocket messages from web clients.
 * Uses dependency injection for callbacks to maintain separation from WebServer class.
 */
export class WebSocketMessageHandler {
	private callbacks: Partial<MessageHandlerCallbacks> = {};

	/**
	 * Set the callbacks for message handling
	 */
	setCallbacks(callbacks: Partial<MessageHandlerCallbacks>): void {
		this.callbacks = { ...this.callbacks, ...callbacks };
	}

	/**
	 * Helper to send a JSON message to a client with timestamp
	 */
	private send(client: WebClient, data: Record<string, unknown>): void {
		client.socket.send(JSON.stringify({ ...data, timestamp: Date.now() }));
	}

	/**
	 * Helper to send an error message to a client
	 */
	private sendError(client: WebClient, message: string, extra?: Record<string, unknown>): void {
		this.send(client, { type: 'error', message, ...extra });
	}

	/**
	 * Report a handler exception to Sentry and send an error response. Use in
	 * `.catch(...)` blocks where we'd otherwise silently swallow the cause -
	 * lets us keep the user-facing message tight while preserving production
	 * diagnostics.
	 */
	private reportHandlerError(
		client: WebClient,
		error: unknown,
		handler: string,
		extra: Record<string, unknown>,
		userMessagePrefix: string,
		requestId?: string
	): void {
		const err = error instanceof Error ? error : new Error(String(error));
		captureException(err, { extra: { area: 'web-server', handler, ...extra } });
		this.sendError(client, `${userMessagePrefix}: ${err.message}`, { requestId });
	}

	/**
	 * Bundles callbacks and the response-sending helpers for domain handler
	 * modules extracted out of this class (e.g. `./autoRun`).
	 *
	 * Built per message so every `error` reply carries the `requestId` of the
	 * message that caused it. Without the id a client cannot match the refusal
	 * to its request, and waits for its timeout instead.
	 */
	private contextFor(message: WebClientMessage): MessageHandlerContext {
		const { requestId } = message;
		return {
			callbacks: this.callbacks,
			send: this.send.bind(this),
			sendError: (client, text, extra) => this.sendError(client, text, { requestId, ...extra }),
			reportHandlerError: (client, error, handler, extra, userMessagePrefix) =>
				this.reportHandlerError(client, error, handler, extra, userMessagePrefix, requestId),
		};
	}

	/**
	 * Handle incoming WebSocket message from a web client
	 *
	 * @param client - The web client connection info
	 * @param message - The parsed message from the client
	 */
	handleMessage(client: WebClient, message: WebClientMessage): void {
		// Log all incoming messages for debugging
		logger.info(
			`[Web] handleWebClientMessage: type=${message.type}, clientId=${client.id}`,
			LOG_CONTEXT
		);

		const ctx = this.contextFor(message);

		switch (message.type) {
			case 'ping':
				this.handlePing(client);
				break;

			case 'subscribe':
				this.handleSubscribe(client, message);
				break;

			case 'send_command':
			case 'send_command_if_last_message':
				handleSendCommand(ctx, client, message);
				break;

			case 'cross_agent_ask':
				handleCrossAgentAsk(ctx, client, message);
				break;

			case 'switch_mode':
				handleSwitchMode(ctx, client, message);
				break;

			case 'select_session':
				handleSelectSession(ctx, client, message);
				break;

			case 'get_sessions':
				handleGetSessions(ctx, client);
				break;

			case 'get_app_info':
				this.handleGetAppInfo(client, message);
				break;

			case 'select_tab':
				handleSelectTab(ctx, client, message);
				break;

			case 'new_tab':
				handleNewTab(ctx, client, message);
				break;

			case 'close_tab':
				handleCloseTab(ctx, client, message);
				break;

			case 'rename_tab':
				handleRenameTab(ctx, client, message);
				break;

			case 'star_tab':
				handleStarTab(ctx, client, message);
				break;

			case 'reopen_closed_tab':
				handleReopenClosedTab(ctx, client, message);
				break;

			case 'snooze_command':
				handleSnoozeCommand(ctx, client, message);
				break;

			case 'draft_command':
				handleDraftCommand(ctx, client, message);
				break;

			case 'account_command':
				handleAccountCommand(ctx, client, message);
				break;

			case 'chat_shell_command':
				handleChatShellCommand(ctx, client, message);
				break;

			case 'auto_run_steering_command':
				handleAutoRunSteeringCommand(ctx, client, message);
				break;

			case 'diff_review_command':
				handleDiffReviewCommand(ctx, client, message);
				break;

			case 'prompt_link_command':
				void handlePromptLinkCommand(ctx, client, message);
				break;

			case 'window_command':
				handleWindowCommand(ctx, client, message);
				break;

			case 'reorder_tab':
				handleReorderTab(ctx, client, message);
				break;

			case 'toggle_bookmark':
				handleToggleBookmark(ctx, client, message);
				break;

			case 'open_file_tab':
				handleOpenFileTab(ctx, client, message);
				break;

			case 'open_document_graph':
				handleOpenDocumentGraph(ctx, client, message);
				break;

			case 'write_terminal_tab':
				void handleWriteTerminalTab(ctx, client, message);
				break;

			case 'list_terminal_tabs':
				void handleListTerminalTabs(ctx, client, message);
				break;

			case 'read_terminal_tab':
				void handleReadTerminalTab(ctx, client, message);
				break;

			case 'open_modal':
				handleOpenModal(ctx, client, message);
				break;

			case 'open_browser_tab':
				handleOpenBrowserTab(ctx, client, message);
				break;

			case 'close_browser_tab':
				handleCloseBrowserTab(ctx, client, message);
				break;

			case 'pick_browser_element':
				handlePickBrowserElement(ctx, client, message);
				break;

			case 'browser_viewport':
				handleBrowserViewport(ctx, client, message);
				break;

			case 'design_pick_command':
				handleDesignPickCommand(ctx, client, message);
				break;

			case 'open_terminal_tab':
				handleOpenTerminalTab(ctx, client, message);
				break;

			case 'new_ai_tab_with_prompt':
				handleNewAITabWithPrompt(ctx, client, message);
				break;

			case 'enqueue_command':
				handleEnqueueCommand(ctx, client, message);
				break;

			case 'list_queue':
				handleListQueue(ctx, client, message);
				break;

			case 'remove_queue_item':
				handleRemoveQueueItem(ctx, client, message);
				break;

			case 'refresh_file_tree':
				handleRefreshFileTree(ctx, client, message);
				break;

			case 'get_file_tree':
				handleGetFileTree(ctx, client, message);
				break;

			case 'refresh_auto_run_docs':
				handleRefreshAutoRunDocs(ctx, client, message);
				break;

			case 'configure_auto_run':
				handleConfigureAutoRun(ctx, client, message);
				break;

			case 'auto_run_queue':
				handleAutoRunQueue(ctx, client, message);
				break;

			case 'launch_goal_run':
				handleLaunchGoalRun(ctx, client, message);
				break;

			case 'create_worktree_session':
				handleCreateWorktreeSession(ctx, client, message);
				break;

			case 'set_auto_run_folder':
				handleSetAutoRunFolder(ctx, client, message);
				break;

			case 'get_auto_run_docs':
				handleGetAutoRunDocs(ctx, client, message);
				break;

			case 'get_auto_run_state':
				handleGetAutoRunState(ctx, client, message);
				break;

			case 'get_auto_run_document':
				handleGetAutoRunDocument(ctx, client, message);
				break;

			case 'save_auto_run_document':
				handleSaveAutoRunDocument(ctx, client, message);
				break;

			case 'stop_auto_run':
				handleStopAutoRun(ctx, client, message);
				break;

			case 'reset_auto_run_doc_tasks':
				handleResetAutoRunDocTasks(ctx, client, message);
				break;

			case 'resume_auto_run_error':
				handleResumeAutoRunError(ctx, client, message);
				break;

			case 'skip_auto_run_document':
				handleSkipAutoRunDocument(ctx, client, message);
				break;

			case 'abort_auto_run_error':
				handleAbortAutoRunError(ctx, client, message);
				break;

			case 'list_playbooks':
				handleListPlaybooks(ctx, client, message);
				break;

			case 'create_playbook':
				handleCreatePlaybook(ctx, client, message);
				break;

			case 'update_playbook':
				handleUpdatePlaybook(ctx, client, message);
				break;

			case 'delete_playbook':
				handleDeletePlaybook(ctx, client, message);
				break;

			case 'get_settings':
				handleGetSettings(ctx, client, message);
				break;

			case 'set_setting':
				handleSetSetting(ctx, client, message);
				break;

			case 'create_session':
				handleCreateSession(ctx, client, message);
				break;

			case 'delete_session':
				handleDeleteSession(ctx, client, message);
				break;

			case 'rename_session':
				handleRenameSession(ctx, client, message);
				break;

			case 'update_session_cwd':
				handleUpdateSessionCwd(ctx, client, message);
				break;

			case 'update_session_ssh':
				handleUpdateSessionSsh(ctx, client, message);
				break;

			case 'update_session_config':
				handleUpdateSessionConfig(ctx, client, message);
				break;

			case 'get_groups':
				handleGetGroups(ctx, client, message);
				break;

			case 'create_group':
				handleCreateGroup(ctx, client, message);
				break;

			case 'rename_group':
				handleRenameGroup(ctx, client, message);
				break;

			case 'update_group':
				handleUpdateGroup(ctx, client, message);
				break;

			case 'delete_group':
				handleDeleteGroup(ctx, client, message);
				break;

			case 'move_session_to_group':
				handleMoveSessionToGroup(ctx, client, message);
				break;

			case 'get_git_status':
				handleGetGitStatus(ctx, client, message);
				break;

			case 'get_git_diff':
				handleGetGitDiff(ctx, client, message);
				break;

			case 'get_git_branches':
				handleGetGitBranches(ctx, client, message);
				break;

			case 'list_worktrees':
				handleListWorktrees(ctx, client, message);
				break;

			case 'get_group_chats':
				handleGetGroupChats(ctx, client, message);
				break;

			case 'start_group_chat':
				handleStartGroupChat(ctx, client, message);
				break;

			case 'get_group_chat_state':
				handleGetGroupChatState(ctx, client, message);
				break;

			case 'send_group_chat_message':
				handleSendGroupChatMessage(ctx, client, message);
				break;

			case 'stop_group_chat':
				handleStopGroupChat(ctx, client, message);
				break;

			case 'archive_group_chat':
				handleArchiveGroupChat(ctx, client, message);
				break;

			case 'set_group_chat_unread':
				handleSetGroupChatUnread(ctx, client, message);
				break;

			case 'add_group_chat_participant':
				handleAddGroupChatParticipant(ctx, client, message);
				break;

			case 'merge_context':
				handleMergeContext(ctx, client, message);
				break;

			case 'transfer_context':
				handleTransferContext(ctx, client, message);
				break;

			case 'summarize_context':
				handleSummarizeContext(ctx, client, message);
				break;

			case 'create_gist':
				handleCreateGist(ctx, client, message);
				break;

			case 'get_cue_status':
				handleGetCueStatus(ctx, client, message);
				break;

			case 'get_cue_subscriptions':
				handleGetCueSubscriptions(ctx, client, message);
				break;

			case 'toggle_cue_subscription':
				handleToggleCueSubscription(ctx, client, message);
				break;

			case 'get_cue_activity':
				handleGetCueActivity(ctx, client, message);
				break;

			case 'get_cue_fleet':
				handleGetCueFleet(ctx, client, message);
				break;

			case 'trigger_cue_subscription':
				handleTriggerCueSubscription(ctx, client, message);
				break;

			case 'cue_pipeline_list':
				handleCuePipelineList(ctx, client, message);
				break;

			case 'cue_pipeline_get':
				handleCuePipelineGet(ctx, client, message);
				break;

			case 'cue_pipeline_set':
				handleCuePipelineSet(ctx, client, message);
				break;

			case 'cue_pipeline_remove':
				handleCuePipelineRemove(ctx, client, message);
				break;

			case 'get_achievements':
				handleGetAchievements(ctx, client, message);
				break;

			case 'get_stats_aggregation':
				handleGetStatsAggregation(ctx, client, message);
				break;

			case 'get_token_usage':
				handleGetTokenUsage(ctx, client, message);
				break;

			case 'get_stats_indexing':
				handleGetStatsIndexing(ctx, client, message);
				break;

			case 'stats_query':
				handleStatsQuery(ctx, client, message);
				break;

			case 'get_delegation_stats':
				handleGetDelegationStats(ctx, client, message);
				break;

			case 'get_cue_stats':
				handleGetCueStats(ctx, client, message);
				break;

			case 'get_plan_usage':
				handleGetPlanUsage(ctx, client, message);
				break;

			case 'get_agent_count_stats':
				handleGetAgentCountStats(ctx, client, message);
				break;

			case 'get_activity_stats':
				handleGetActivityStats(ctx, client, message);
				break;

			case 'stats_export':
				handleStatsExport(ctx, client, message);
				break;

			case 'generate_director_notes_synopsis':
				handleGenerateDirectorNotesSynopsis(ctx, client, message);
				break;

			case 'terminal_write':
				handleTerminalWrite(ctx, client, message);
				break;

			case 'terminal_resize':
				handleTerminalResize(ctx, client, message);
				break;

			case 'notification_inbox':
				void handleNotificationInbox(ctx, client, message);
				break;

			case 'notify_toast':
				handleNotifyToast(ctx, client, message);
				break;

			case 'movement':
				handleMovement(ctx, client, message);
				break;
			case 'get_movement_state':
				handleGetMovementState(ctx, client, message);
				break;
			case 'get_movement_designer_inspection':
				handleGetMovementDesignerInspection(ctx, client, message);
				break;
			case 'interact_movement_designer':
				handleInteractMovementDesigner(ctx, client, message);
				break;
			case 'cadenza':
				handleCadenza(ctx, client, message);
				break;

			case 'notify_center_flash':
				handleNotifyCenterFlash(ctx, client, message);
				break;

			case 'profiling_start':
				void handleProfilingStart(ctx, client, message);
				break;

			case 'profiling_stop':
				void handleProfilingStop(ctx, client, message);
				break;

			case 'profiling_status':
				handleProfilingStatus(ctx, client, message);
				break;

			case 'ssh_reachability_status':
				handleSshReachabilityStatus(ctx, client, message);
				break;

			case 'ssh_reachability_check':
				void handleSshReachabilityCheck(ctx, client, message);
				break;

			case 'live_status':
				void handleLiveStatus(ctx, client, message);
				break;

			case 'live_start':
				handleLiveStart(ctx, client, message);
				break;

			case 'live_stop':
				handleLiveStop(ctx, client, message);
				break;

			case 'live_tunnel_start':
				void handleLiveTunnelStart(ctx, client, message);
				break;

			case 'dev_server_list':
				handleDevServerList(ctx, client, message);
				break;

			case 'dev_server_detect':
				handleDevServerDetect(ctx, client, message);
				break;

			case 'dev_server_start':
				void handleDevServerStart(ctx, client, message);
				break;

			case 'dev_server_expose':
				void handleDevServerExpose(ctx, client, message);
				break;

			case 'dev_server_stop':
				void handleDevServerStop(ctx, client, message);
				break;

			case 'dev_server_logs':
				handleDevServerLogs(ctx, client, message);
				break;

			case 'live_tunnel_stop':
				void handleLiveTunnelStop(ctx, client, message);
				break;

			case 'live_tunnel_config_get':
				handleLiveTunnelConfigGet(ctx, client, message);
				break;

			case 'live_tunnel_config_set':
				void handleLiveTunnelConfigSet(ctx, client, message);
				break;

			case 'live_stable_link_get':
				handleLiveStableLinkGet(ctx, client, message);
				break;

			case 'live_stable_link_set':
				void handleLiveStableLinkSet(ctx, client, message);
				break;

			case 'support_package_create':
				void handleSupportPackageCreate(ctx, client, message);
				break;

			case 'codex_visualization_open':
				void handleCodexVisualizationOpen(ctx, client, message);
				break;

			case 'feedback_check_auth':
				void handleFeedbackCheckAuth(ctx, client, message);
				break;

			case 'feedback_search':
				void handleFeedbackSearch(ctx, client, message);
				break;

			case 'feedback_gh_login_command':
				void handleFeedbackGhLoginCommand(ctx, client, message);
				break;

			case 'feedback_submit':
				void handleFeedbackSubmit(ctx, client, message);
				break;

			case 'feedback_subscribe':
				void handleFeedbackSubscribe(ctx, client, message);
				break;

			case 'feedback_accounts':
				void handleFeedbackAccounts(ctx, client, message);
				break;

			case 'feedback_diagnose':
				void handleFeedbackDiagnose(ctx, client, message);
				break;

			case 'list_agent_models':
				void handleListAgentModels(ctx, client, message);
				break;

			case 'list_rollback_targets':
				void handleListRollbackTargets(ctx, client, message);
				break;

			case 'rollback_update':
				void handleRollbackUpdate(ctx, client, message);
				break;

			case 'marketplace_get_manifest':
				handleMarketplaceGetManifest(ctx, client, message);
				break;

			case 'marketplace_get_document':
				handleMarketplaceGetDocument(ctx, client, message);
				break;

			case 'marketplace_get_readme':
				handleMarketplaceGetReadme(ctx, client, message);
				break;

			case 'marketplace_import_playbook':
				handleMarketplaceImportPlaybook(ctx, client, message);
				break;

			case 'list_desktop_sessions':
				handleListDesktopSessions(ctx, client, message);
				break;

			case 'plugins_list_tools':
				handlePluginsListTools(ctx, client, message);
				break;

			case 'plugins_call_tool':
				void handlePluginsCallTool(ctx, client, message);
				break;

			case 'get_session_history':
				handleGetSessionHistory(ctx, client, message);
				break;

			case 'bridge.invoke':
				void this.handleBridgeInvoke(client, message);
				break;

			default:
				this.handleUnknown(client, message);
		}
	}

	/**
	 * Generic IPC bridge - dispatch a bridge.invoke message to the matching
	 * ipcMain handler and return the result/error as a bridge.response. This
	 * backs the web-desktop bundle, the default browser interface.
	 */
	private async handleBridgeInvoke(client: WebClient, message: WebClientMessage): Promise<void> {
		const { handleBridgeInvoke } = await import('../bridgeHandlers');
		await handleBridgeInvoke(
			client,
			message as unknown as Parameters<typeof handleBridgeInvoke>[1],
			(c, payload) => c.socket.send(JSON.stringify(payload))
		);
	}

	/**
	 * Handle ping message - respond with pong
	 */
	private handlePing(client: WebClient): void {
		this.send(client, { type: 'pong' });
	}

	/**
	 * Handle subscribe message - update client's session subscription
	 */
	private handleSubscribe(client: WebClient, message: WebClientMessage): void {
		if (message.sessionId) {
			client.subscribedSessionId = message.sessionId as string;
		}
		this.send(client, {
			type: 'subscribed',
			sessionId: message.sessionId,
			requestId: message.requestId,
		});
	}

	/**
	 * Handle get_sessions message - request updated sessions list
	 */
	/**
	 * Handle get_app_info message - report the running desktop app's version, the
	 * git commit hash it was built from, and when it started (for `maestro-cli
	 * version` / `status`). commitHash is '' when the build couldn't determine it
	 * (see utils/build-info.ts).
	 */
	private handleGetAppInfo(client: WebClient, message: WebClientMessage): void {
		this.send(client, {
			type: 'app_info',
			requestId: message.requestId,
			version: app.getVersion(),
			commitHash: getCommitHash(),
			platform: process.platform,
			startedAt: getAppStartedAt(),
		});
	}

	/**
	 * Handle unknown message types - echo back for debugging
	 */
	private handleUnknown(client: WebClient, message: WebClientMessage): void {
		logger.debug(`Unknown message type: ${message.type}`, LOG_CONTEXT);
		this.send(client, { type: 'echo', originalType: message.type, data: message });
	}
}
