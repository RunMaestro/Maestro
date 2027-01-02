/**
 * WebSocket Message Handler for Web Server
 *
 * Composes per-domain handler registries into a single dispatch table so
 * incoming WebSocket frames route without an 800-line switch statement.
 */

import type { ManagedQueueRoutingProgress } from '../../../../shared/crossAgentTypes';
import { HOST_CAPABILITIES } from '../../../../shared/maestro-lib/client/types';
import { TYPED_PROTOCOL_VERSION } from '../../../../shared/typedProtocol';
import { logger } from '../../../utils/logger';
import { captureException } from '../../../utils/sentry';
import { getAppDiagnostics } from '../../../utils/app-diagnostics';
import { getAppStartedAt } from '../../../utils/app-uptime';
import {
	handleBridgeInvoke as dispatchBridgeInvoke,
	handleBridgeSend as dispatchBridgeSend,
} from '../bridgeHandlers';
import { bridgeGuardViolation } from '../bridgePathGuard';
import { pushFramesFor } from '../../services/broadcastService';
import { sendBounded } from '../../services/socket-send';
import { LOG_CONTEXT, type MessageHandlerFn } from './shared';
import type {
	WebClientMessage,
	WebClient,
	MessageHandlerCallbacks,
	MessageHandlerContext,
} from './types';

import { ACAPPELLA_SIGNAL_MESSAGE, handleACappellaSignal } from './acappellaSignal';
import { DEVICE_SPEECH_MESSAGE, handleDeviceSpeech } from './deviceSpeech';
import { handleAppStats } from './appStats';
import { AGENT_MODAL_HANDLERS } from './agentModals';
import { AUTO_RUN_HANDLERS } from './autoRun';
import { handleCadenza } from './cadenza';
import { CLAUDE_CANARY_HANDLERS } from './claudeCanary';
import { handleCodexVisualizationOpen } from './codexVisualization';
import { COMMANDS_HANDLERS } from './commands';
import { handleComputerHistoryCommand } from './computerHistory';
import { CONTEXT_OPS_HANDLERS } from './contextOps';
import { CUE_HANDLERS } from './cue';
import { CURTAINS_HANDLERS } from './curtains';
import { handleDataviewCommand } from './dataview';
import { handleCrewCommand } from './crew';
import { CREW_MIRROR_REQUEST_TYPE, CREW_MIRROR_RESULT_TYPE } from '../../../../shared/crew/types';
import { isEncoreFeatureEnabled } from '../../../../shared/encoreFeatureDefaults';
import { getCrewMirrorSnapshot } from '../../../../shared/maestro-lib/host';
import { answerCrewMirrorMessage } from '../../../crew/federation-crew-mirror';
import { getSettingsStore } from '../../../stores';
import { DOMAIN_COMMAND_HANDLERS } from './domainCommands';
import { handleFederationCommand } from './federation';
import { FEEDBACK_HANDLERS } from './feedback';
import { FILE_TREE_HANDLERS } from './fileTree';
import { GIT_HANDLERS } from './git';
import { GROUP_CHAT_HANDLERS } from './groupChat';
import { GROUPS_HANDLERS } from './groups';
import { HARNESS_RULES_HANDLERS } from './harnessRules';
import { handleLiveCommand } from './live';
import { handleMaestroRunCommand } from './maestroRun';
import { MARKETPLACE_HANDLERS } from './marketplace';
import {
	handleLocalModelsCancel,
	handleLocalModelsDownload,
	handleLocalModelsEndpointModels,
	handleLocalModelsEndpointsDetect,
	handleLocalModelsEndpointTest,
	handleLocalModelsGitDraft,
	handleLocalModelsTranscribe,
	handleLocalModelsList,
	handleLocalModelsHfAdd,
	handleLocalModelsHfRemove,
	handleLocalModelsPause,
	handleLocalModelsRuntimeInstall,
	handleLocalModelsRuntimesList,
	handleLocalModelsRemove,
	handleLocalModelsRunOnTest,
	handleLocalModelsTierOptions,
	handleLocalModelsRunTask,
	handleLocalModelsRefusalCheck,
	handleLocalModelsScoreInjection,
	handleLocalModelsSemanticIndexBrowse,
	handleLocalModelsSemanticIndexClear,
	handleLocalModelsSemanticIndexStatus,
	handleLocalModelsSemanticIndexStorage,
	handleLocalModelsProxyStatus,
	handleLocalModelsProxyBlock,
	handleLocalModelsProxyCache,
	handleLocalModelsServerEnsure,
	handleLocalModelsServerKey,
	handleLocalModelsServerSet,
	handleLocalModelsServerStart,
	handleLocalModelsPoolSet,
	handleLocalModelsPoolStatus,
	handleLocalModelsServerStatus,
	handleLocalModelsServerStop,
	handleLocalModelsSearch,
	handleLocalModelsTabCleanup,
	handleSystemOneAccess,
	handleModelRouteTurn,
	handleModelRouteCorrect,
	handleSystemOneAgentRequest,
	handleSystemOneKeyClear,
	handleSystemOneKeySet,
	handleSystemOneLedger,
	handleSystemOneSet,
	handleSystemOneStatus,
	handleSystemOneTest,
	handleSystemOneUsage,
	handleLocalModelsTaskReadiness,
	handleLocalModelsVerify,
	handleNotifySpeak,
} from './localModels';
import { handleListAgentModels } from './models';
import { handleListProviders } from './providers';
import { MOVEMENT_HANDLERS } from './movement';
import { NOTIFICATIONS_HANDLERS } from './notifications';
import { PLAYBOOKS_HANDLERS } from './playbooks';
import { PLUGINS_HANDLERS } from './plugins';
import { POOL_HANDLERS } from './pool';
import { AGENT_LINK_HANDLERS } from './agentLinks';
import { PROFILING_HANDLERS } from './profiling';
import { handlePromptLinkCommand } from './promptLinks';
import { handleHostSignInCommand } from './hostSignIn';
import { QUEUE_HANDLERS } from './queue';
import { handleQuickChat } from './quickChat';
import { SESSIONS_HANDLERS } from './sessions';
import { SETTINGS_HANDLERS } from './settings';
import { handleSketchCommand } from './sketch';
import { SQLITE_HANDLERS } from './sqlite';
import { SSH_REACHABILITY_HANDLERS } from './sshReachability';
import { STATS_HANDLERS } from './stats';
import { SYSTEM_LOGS_HANDLERS } from './systemLogs';
import { newTabAdmission, TABS_HANDLERS } from './tabs';
import { TERMINAL_HANDLERS } from './terminal';
import { UPDATES_HANDLERS } from './updates';
import { USAGE_DASHBOARD_HANDLERS } from './usageDashboard';
import { VOICE_CONTROL_MESSAGE, handleVoiceControl } from './voiceControl';
import { VOICE_WAKE_ENROLLMENT_MESSAGE, handleVoiceWakeEnrollment } from './voiceWake';

const handleCrewMirrorRequest: MessageHandlerFn = async (ctx, client, message) => {
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'crew')) {
		ctx.send(client, {
			type: CREW_MIRROR_RESULT_TYPE,
			success: false,
			supported: false,
			error: 'Crew is disabled on this host.',
			requestId: message.requestId,
		});
		return;
	}

	const frame = await answerCrewMirrorMessage(
		message as unknown as Record<string, unknown>,
		getCrewMirrorSnapshot
	);
	if (frame) {
		ctx.send(client, {
			...frame,
			requestId: message.requestId,
		});
	}
};

const HANDLERS: Record<string, MessageHandlerFn> = {
	ping: (ctx, client) => {
		ctx.send(client, { type: 'pong' });
	},
	subscribe: (ctx, client, message) => {
		if (message.sessionId) {
			client.subscribedSessionId = message.sessionId as string;
		}
		ctx.send(client, {
			type: 'subscribed',
			sessionId: message.sessionId,
			requestId: message.requestId,
		});
	},
	get_app_info: (ctx, client, message) => {
		ctx.send(client, {
			type: 'app_info',
			requestId: message.requestId,
			...getAppDiagnostics(),
			// When this app started, for the uptime `maestro-cli version` / `status` report.
			startedAt: getAppStartedAt(),
		});
	},
	host_capabilities: (ctx, client, message) => {
		ctx.send(client, {
			type: 'host_capabilities_result',
			requestId: message.requestId,
			success: true,
			capabilities: [...HOST_CAPABILITIES],
			typedProtocolVersion: TYPED_PROTOCOL_VERSION,
			messages: Object.keys(HANDLERS).sort(),
			frames: pushFramesFor(client),
		});
	},
	'bridge.invoke': async (_ctx, client, message) => {
		await dispatchBridgeInvoke(
			client,
			message as unknown as Parameters<typeof dispatchBridgeInvoke>[1],
			(c, payload) => {
				sendBounded(c.socket, JSON.stringify(payload), undefined, true);
			}
		);
	},
	'bridge.send': async (_ctx, client, message) => {
		await dispatchBridgeSend(
			client,
			message as unknown as Parameters<typeof dispatchBridgeSend>[1]
		);
	},

	...COMMANDS_HANDLERS,
	...SESSIONS_HANDLERS,
	...FILE_TREE_HANDLERS,
	...NOTIFICATIONS_HANDLERS,
	...MOVEMENT_HANDLERS,
	...POOL_HANDLERS,
	...AGENT_LINK_HANDLERS,
	...PROFILING_HANDLERS,
	...SSH_REACHABILITY_HANDLERS,
	...SYSTEM_LOGS_HANDLERS,
	...CLAUDE_CANARY_HANDLERS,
	...HARNESS_RULES_HANDLERS,
	...FEEDBACK_HANDLERS,
	...MARKETPLACE_HANDLERS,
	...PLUGINS_HANDLERS,
	...UPDATES_HANDLERS,
	...AUTO_RUN_HANDLERS,
	...DOMAIN_COMMAND_HANDLERS,
	...SQLITE_HANDLERS,
	...TABS_HANDLERS,
	...SETTINGS_HANDLERS,
	...TERMINAL_HANDLERS,
	...GIT_HANDLERS,
	...GROUPS_HANDLERS,
	...GROUP_CHAT_HANDLERS,
	...CONTEXT_OPS_HANDLERS,
	...CUE_HANDLERS,
	...CURTAINS_HANDLERS,
	...AGENT_MODAL_HANDLERS,
	...QUEUE_HANDLERS,
	...PLAYBOOKS_HANDLERS,
	...STATS_HANDLERS,
	...USAGE_DASHBOARD_HANDLERS,

	cadenza: handleCadenza,
	quick_chat: handleQuickChat,
	codex_visualization_open: handleCodexVisualizationOpen,
	list_agent_models: handleListAgentModels,
	list_providers: handleListProviders,
	computer_history_command: handleComputerHistoryCommand,
	live_command: handleLiveCommand,
	federation_command: handleFederationCommand,
	maestro_run_command: handleMaestroRunCommand,
	dataview_command: handleDataviewCommand,
	crew_command: handleCrewCommand,
	[CREW_MIRROR_REQUEST_TYPE]: handleCrewMirrorRequest,
	prompt_link_command: handlePromptLinkCommand,
	host_sign_in_command: handleHostSignInCommand,
	sketch_command: handleSketchCommand,

	// A Cappella voice, Local Models, System One and the model router.
	app_stats: handleAppStats,
	local_models_list: handleLocalModelsList,
	local_models_download: handleLocalModelsDownload,
	local_models_runtimes_list: handleLocalModelsRuntimesList,
	local_models_runtime_install: handleLocalModelsRuntimeInstall,
	local_models_pause: handleLocalModelsPause,
	local_models_cancel: handleLocalModelsCancel,
	local_models_verify: handleLocalModelsVerify,
	local_models_remove: handleLocalModelsRemove,
	local_models_hf_add: handleLocalModelsHfAdd,
	local_models_hf_remove: handleLocalModelsHfRemove,
	local_models_endpoints_detect: handleLocalModelsEndpointsDetect,
	local_models_endpoint_models: handleLocalModelsEndpointModels,
	local_models_endpoint_test: handleLocalModelsEndpointTest,
	local_models_run_task: handleLocalModelsRunTask,
	local_models_refusal_check: handleLocalModelsRefusalCheck,
	local_models_score_injection: handleLocalModelsScoreInjection,
	local_models_task_readiness: handleLocalModelsTaskReadiness,
	local_models_git_draft: handleLocalModelsGitDraft,
	local_models_transcribe: handleLocalModelsTranscribe,
	notify_speak: handleNotifySpeak,
	local_models_semantic_index_status: handleLocalModelsSemanticIndexStatus,
	local_models_semantic_index_storage: handleLocalModelsSemanticIndexStorage,
	local_models_semantic_index_browse: handleLocalModelsSemanticIndexBrowse,
	local_models_semantic_index_clear: handleLocalModelsSemanticIndexClear,
	local_models_proxy_status: handleLocalModelsProxyStatus,
	local_models_proxy_block: handleLocalModelsProxyBlock,
	local_models_proxy_cache: handleLocalModelsProxyCache,
	local_models_pool_status: handleLocalModelsPoolStatus,
	local_models_pool_set: handleLocalModelsPoolSet,
	local_models_server_status: handleLocalModelsServerStatus,
	local_models_server_start: handleLocalModelsServerStart,
	local_models_server_stop: handleLocalModelsServerStop,
	local_models_server_set: handleLocalModelsServerSet,
	local_models_server_key: handleLocalModelsServerKey,
	local_models_server_ensure: handleLocalModelsServerEnsure,
	local_models_run_on_test: handleLocalModelsRunOnTest,
	local_models_tier_options: handleLocalModelsTierOptions,
	system_one_status: handleSystemOneStatus,
	system_one_set: handleSystemOneSet,
	system_one_key_set: handleSystemOneKeySet,
	system_one_key_clear: handleSystemOneKeyClear,
	system_one_test: handleSystemOneTest,
	system_one_ledger: handleSystemOneLedger,
	system_one_agent_request: handleSystemOneAgentRequest,
	system_one_usage: handleSystemOneUsage,
	system_one_access: handleSystemOneAccess,
	model_route_turn: handleModelRouteTurn,
	model_route_correct: handleModelRouteCorrect,
	local_models_search: handleLocalModelsSearch,
	local_models_tab_cleanup: handleLocalModelsTabCleanup,
	[VOICE_WAKE_ENROLLMENT_MESSAGE]: handleVoiceWakeEnrollment,
	[VOICE_CONTROL_MESSAGE]: handleVoiceControl,
	[ACAPPELLA_SIGNAL_MESSAGE]: handleACappellaSignal,
	[DEVICE_SPEECH_MESSAGE]: handleDeviceSpeech,
};

/**
 * Messages that open or write the host path they carry. A browser's are held to
 * the guard its `bridge.invoke` calls are, since each is another way to a file.
 * `open_file_tab` asks the guard itself, once it has resolved the path against
 * the agent's folder.
 */
const HOST_PATH_MESSAGE_TYPES: ReadonlySet<string> = new Set([
	...Object.keys(SQLITE_HANDLERS),
	'codex_visualization_open',
	'stats_export',
	'support_package_create',
	'profiling_stop',
]);

/** The fields those messages carry a path in. Checked alone, so no other content can crowd them out. */
const HOST_PATH_FIELDS = ['path', 'destPath', 'outputPath', 'outputDir'] as const;

/**
 * WebSocket Message Handler Class
 *
 * Handles all incoming WebSocket messages from web clients.
 * Uses dependency injection for callbacks to maintain separation from WebServer class.
 */
export class WebSocketMessageHandler {
	private callbacks: Partial<MessageHandlerCallbacks> = {};

	/** Set the callbacks for message handling */
	setCallbacks(callbacks: Partial<MessageHandlerCallbacks>): void {
		this.callbacks = { ...this.callbacks, ...callbacks };
	}

	/**
	 * Send a JSON message to a client with timestamp. `onSent` runs once the
	 * frame is handed to the socket (used when the next step closes the socket).
	 */
	private send(client: WebClient, data: Record<string, unknown>, onSent?: () => void): void {
		if (client.isAuthorized?.() === false) return;
		const frame = JSON.stringify({ ...data, timestamp: Date.now() });
		if (!onSent) {
			sendBounded(client.socket, frame, undefined, data.type === 'pong');
			return;
		}
		client.socket.send(frame, (error?: Error) => {
			if (error) {
				logger.warn(`[Web] Reply to ${client.id} failed: ${error.message}`, LOG_CONTEXT);
				return;
			}
			onSent();
		});
	}

	private sendError(client: WebClient, message: string, extra?: Record<string, unknown>): void {
		this.send(client, { type: 'error', message, ...extra });
	}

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

	startQueueHandoffFromMain(
		...args: Parameters<
			import('../../../pianola/pianola-new-tab-dispatch').PianolaNewTabDispatch['startQueueHandoff']
		>
	) {
		return newTabAdmission(this.contextFor()).startQueueHandoff(...args);
	}

	prepareQueueSpawnFromMain(
		agentId: string,
		tabId: string,
		itemId: string,
		assertOwner: () => void,
		routingConsumer?: { onSettled(progress: ManagedQueueRoutingProgress): void },
		stepId?: string
	) {
		return newTabAdmission(this.contextFor()).prepareQueueSpawn(
			agentId,
			tabId,
			itemId,
			assertOwner,
			routingConsumer,
			stepId
		);
	}

	/**
	 * Bundles callbacks and the response-sending helpers for the domain handlers.
	 *
	 * Built per message so every `error` reply carries the `requestId` of the
	 * message that caused it. Without the id a client cannot match the refusal
	 * to its request, and waits for its timeout instead. Work the main process
	 * starts itself has no request, so it passes none.
	 */
	private contextFor(requestId?: string): MessageHandlerContext {
		return {
			callbacks: this.callbacks,
			send: this.send.bind(this),
			sendError: (client, text, extra) => this.sendError(client, text, { requestId, ...extra }),
			reportHandlerError: (client, error, handler, extra, userMessagePrefix) =>
				this.reportHandlerError(client, error, handler, extra, userMessagePrefix, requestId),
		};
	}

	/** Handle incoming WebSocket message from a web client. */
	handleMessage(client: WebClient, message: WebClientMessage): void {
		logger.debug(
			`[Web] handleWebClientMessage: type=${message.type}, clientId=${client.id}`,
			LOG_CONTEXT
		);

		if (
			typeof message.type === 'string' &&
			Object.prototype.hasOwnProperty.call(HANDLERS, message.type)
		) {
			// maestro-cli runs as the local user, who already has the files.
			const refusal =
				client.cli !== true && HOST_PATH_MESSAGE_TYPES.has(message.type)
					? bridgeGuardViolation(
							message.type,
							HOST_PATH_FIELDS.map((field) => message[field])
						)
					: null;
			if (refusal) {
				logger.warn(`Refused "${message.type}" from ${client.id}: ${refusal}`, LOG_CONTEXT);
				this.sendError(client, refusal, { requestId: message.requestId });
				return;
			}
			void HANDLERS[message.type](this.contextFor(message.requestId), client, message);
			return;
		}

		logger.debug(`Unknown message type: ${message.type}`, LOG_CONTEXT);
		this.send(client, { type: 'echo', originalType: message.type, data: message });
	}
}
