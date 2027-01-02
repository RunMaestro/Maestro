import { planMentions } from '../../../../shared/maestro-lib/mentions/roster';
import { readRequestedTabId } from '../../../../shared/maestro-lib/client/types';
/**
 * Tabs domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: select_tab, new_tab,
 * close_tab, rename_tab, star_tab, reorder_tab, toggle_bookmark,
 * open_file_tab, open_browser_tab, pick_browser_element, browser_viewport,
 * browser_tunnel, design_pick_command, open_terminal_tab, new_ai_tab_with_prompt,
 * open_document_graph.
 */

import * as pianolaStore from '../../../pianola/pianola-store-main';
import {
	getSettingsStore,
	getSessionsStore,
	getGroupsStore,
	getLiveSessions,
} from '../../../stores/getters';
import { storeInlineImage } from '../../../storage/session-image-store';
import { captureQueuedTurnSettings } from '../../../../shared/queuedTurnSettings';
import type { AgentRecord } from '../../../../shared/maestro-lib/store/records';
import path from 'path';
import { generateUUID } from '../../../../shared/uuid';
import { dispatchSupervision } from './dispatchSupervision';
import { PianolaNewTabDispatch } from '../../../pianola/pianola-new-tab-dispatch';
import { pianolaRuleSetRevision } from '../../../pianola/rule-set-revision';
import { pianolaScopeSnapshotFromDesktop } from '../../../../shared/pianola/pianola-scope-cycle';
import { canonicalJson } from '../../../../shared/canonicalJson';
import { captureException } from '../../../utils/sentry';
import { resolveEncoreFeatures } from '../../../../shared/encoreFeatureDefaults';

import { readBackgroundField, readSwitchToAgentField } from '../../../../shared/focusPlacement';
import { isRemoteMediaUrl, type MediaOpenMode } from '../../../../shared/mediaTypes';
import { parseConsultChain } from '../../../../shared/consultBudget';
import { parseMentionRoutingField } from '../../../../shared/crossAgentContext';
import { readCallerMessageFields } from '../../../../shared/agentDelegation';
import fs from 'fs/promises';
import { logger } from '../../../utils/logger';
import { bridgeGuardViolation } from '../bridgePathGuard';
import { savedAgentRemoteId } from '../remoteSpawnEnv';
import {
	validateCallbackRequest,
	armDispatchCallback,
	dispatchCallbackAckFields,
} from './dispatchCallbacks';
import { noteDispatchDelegation } from './agentDelegation';
import {
	createDomainCommandHandler,
	invokeCallbackReply,
	LOG_CONTEXT,
	type MessageHandlerFn,
} from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import {
	UI_SURFACES,
	isSurfaceInSeason,
	resolveUiSurface,
	resolveUiSurfaceTarget,
	uiSurfaceRefusal,
} from '../../../../shared/uiSurfaces';
import { parseDesignPickCommandRequest } from '../../../../shared/designPickCommands';
import { readBrowserPickTarget } from '../../../../shared/coworkingBrowser';
import { parseOpenBrowserTabUrl } from '../../../../shared/browserTabUrl';
import {
	BROWSER_VIEWPORT_PRESETS,
	parseBrowserViewportPreset,
} from '../../../../shared/browserViewport';
import { getBrowserTabPartition } from '../../../../shared/browserTabPartition';
import {
	browserPartitionStatus,
	openBrowserPartition,
	retryBrowserTunnel,
} from '../../../browser-tunnel';
import { normalizeRenameTabResult } from '../../types';
import { currentEncoreFeatures } from '../bridgePathGuard';

/** Refuse retired quick-switch requests from older clients without changing session data. */
export async function handleTabProvider(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	ctx.send(client, {
		type: 'tab_provider_result',
		sessionId: message.sessionId,
		tabId: message.tabId,
		requestId: message.requestId,
		success: false,
		error: 'Per-tab provider switching has been removed. Change the provider in Edit Agent.',
	});
}

const newTabAdmissions = new WeakMap<MessageHandlerContext['callbacks'], PianolaNewTabDispatch>();
/**
 * Reuse one native admission adapter per callback set. Wire current desktop/store state and
 * main-process queue release; renderer transport responses alone do not establish a durable
 * admission or native start.
 */
export function newTabAdmission(ctx: MessageHandlerContext): PianolaNewTabDispatch {
	let adapter = newTabAdmissions.get(ctx.callbacks);
	if (!adapter) {
		const store = pianolaStore;
		adapter = new PianolaNewTabDispatch({
			store,
			featureEnabled: () => readEncoreFeatures().pianola,
			snapshot: () =>
				pianolaScopeSnapshotFromDesktop({
					...ctx.callbacks.listDesktopSessions?.(),
					success: true,
				}),
			ruleSetRevision: () => {
				const result = store.readRulesResult();
				if (result.malformed) throw new Error('PianolaRulesUnavailable');
				return pianolaRuleSetRevision(result.rules);
			},
			executeCommand: (...args) => ctx.callbacks.executeCommand!(...args),
			enqueueCommand: (...args) => ctx.callbacks.enqueueCommand!(...args),
			releaseQueueItem: (...args) => {
				if (!ctx.callbacks.releaseQueueItem)
					return Promise.reject(new Error('DispatchQueueDrainUnavailable'));
				return ctx.callbacks.releaseQueueItem(...args);
			},
			confirmQueueItem: (request) =>
				ctx.callbacks.confirmQueueItem?.(request) ??
				Promise.resolve({ durable: false, reason: 'store-unavailable' }),
			routingSnapshot: () => ({
				agents: getLiveSessions() as AgentRecord[],
				groups: getGroupsStore()
					.get('groups', [])
					.map((group) => ({ ...group })),
			}),
			queueItem: async (request) => {
				const sessions = getSessionsStore().get('sessions', []) as AgentRecord[];
				const session = sessions.find((s) => s.id === request.targetAgentId);
				const tab = session?.aiTabs?.find((t) => t.id === request.targetTabId);
				if (!session || !tab) throw new Error('DispatchTargetUnavailable');
				const mentionPlan = planMentions(
					request.prompt,
					sessions,
					getGroupsStore().get('groups', []),
					session.id
				);
				const routing = request.mentionRouting ?? mentionPlan?.routing;
				return JSON.parse(
					canonicalJson({
						id: request.dispatchId,
						timestamp: Date.now(),
						type: 'message',
						text: request.prompt,
						...(request.consultChain ? { consultChain: request.consultChain } : {}),
						tabId: tab.id,
						tabName: tab.name ?? undefined,
						readOnlyMode: tab.readOnlyMode === true || tab.permissionMode === 'readonly',
						turnSettings: captureQueuedTurnSettings(tab, session),
						...(mentionPlan
							? {
									crossAgentMention: true,
									crossAgentOnly: routing === 'only' || routing === 'consult-first',
									...(request.mentionRouting ? { mentionRouting: request.mentionRouting } : {}),
								}
							: {}),
						...(request.images?.length
							? { images: await Promise.all(request.images.map(storeInlineImage)) }
							: {}),
						...(request.held ? { paused: true } : {}),
						pendingAdmissionId: request.dispatchId,
					})
				);
			},
			newTab: (...args) => ctx.callbacks.newAITabWithPrompt!(...args),
			onReconcileError: (error) => {
				void captureException(error, { area: 'pianola', handler: 'new_tab_reconcile' });
			},
		});
		newTabAdmissions.set(ctx.callbacks, adapter);
	}
	return adapter;
}

/**
 * Handle select_tab message - select a tab within a session
 */
export function handleSelectTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const tabId = message.tabId as string;
	logger.info(`[Web] Received select_tab message: session=${sessionId}, tab=${tabId}`, LOG_CONTEXT);
	if (!sessionId || !tabId) {
		ctx.sendError(client, 'Missing sessionId or tabId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'selectTab',
		notConfigured: 'Tab selection not configured',
		replyType: 'select_tab_result',
		invoke: (cb) => cb(sessionId, tabId),
		formatReply: (success) => ({ success, sessionId, tabId }),
		errorPrefix: 'Failed to select tab',
	});
}

/**
 * Why a tab request the owning window turned down failed, for the caller to show (a hosted
 * agent's client, `maestro-cli tab`). The window answers no reason: the target may be gone, or the
 * window's renderer stopped responding (it then answers nothing at all), so name both.
 */
function windowDidNotAnswer(action: string, target: string): string {
	return `The Maestro window that holds this agent did not ${action} (${target} may be gone, or the window stopped responding).`;
}

export function handleNewTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const background = readBackgroundField(message);
	logger.info(
		`[Web] Received new_tab message: session=${sessionId}, background=${background}`,
		LOG_CONTEXT
	);
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	const requestedTabId = readRequestedTabId(message.tabId);
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'newTab',
		notConfigured: 'Tab creation not configured',
		replyType: 'new_tab_result',
		invoke: (cb) =>
			requestedTabId ? cb(sessionId, background, requestedTabId) : cb(sessionId, background),
		formatReply: (result) => ({
			success: !!result,
			sessionId,
			tabId: result?.tabId,
			background,
			...(result ? {} : { error: windowDidNotAnswer('open the tab', 'the agent') }),
		}),
		errorPrefix: 'Failed to create tab',
	});
}

export function handleCloseTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const tabId = message.tabId as string;
	logger.info(`[Web] Received close_tab message: session=${sessionId}, tab=${tabId}`, LOG_CONTEXT);
	if (!sessionId || !tabId) {
		ctx.sendError(client, 'Missing sessionId or tabId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'closeTab',
		notConfigured: 'Tab closing not configured',
		replyType: 'close_tab_result',
		invoke: (cb) => cb(sessionId, tabId),
		formatReply: (success) => ({
			success,
			sessionId,
			tabId,
			...(success ? {} : { error: windowDidNotAnswer('close the tab', 'the tab') }),
		}),
		errorPrefix: 'Failed to close tab',
	});
}

/**
 * Handle rename_tab message - rename a tab within a session
 */
export function handleRenameTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const tabId = message.tabId as string;
	const newName = message.newName as string;
	logger.info(
		`[Web] Received rename_tab message: session=${sessionId}, tab=${tabId}, newName=${newName}`,
		LOG_CONTEXT
	);

	if (!sessionId || !tabId) {
		ctx.sendError(client, 'Missing sessionId or tabId');
		return;
	}

	if (!ctx.callbacks.renameTab) {
		ctx.sendError(client, 'Tab renaming not configured');
		return;
	}

	// newName can be empty string to clear the name
	ctx.callbacks
		.renameTab(sessionId, tabId, newName || '')
		.then((result) => {
			const renameResult = normalizeRenameTabResult(result);
			if (renameResult.unconfirmed) return;
			ctx.send(client, {
				type: 'rename_tab_result',
				success: renameResult.success,
				sessionId,
				tabId,
				newName: newName || '',
				...(renameResult.error ? { error: renameResult.error } : {}),
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.send(client, {
				type: 'rename_tab_result',
				success: false,
				sessionId,
				tabId,
				newName: newName || '',
				error: `Failed to rename tab: ${error.message}`,
				requestId: message.requestId,
			});
		});
}

/**
 * Handle star_tab message - star/unstar a tab within a session
 */
export function handleStarTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const tabId = message.tabId as string;
	const starred = message.starred as boolean;
	logger.info(
		`[Web] Received star_tab message: session=${sessionId}, tab=${tabId}, starred=${starred}`,
		LOG_CONTEXT
	);
	if (!sessionId || !tabId) {
		ctx.sendError(client, 'Missing sessionId or tabId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'starTab',
		notConfigured: 'Tab starring not configured',
		replyType: 'star_tab_result',
		invoke: (cb) => cb(sessionId, tabId, !!starred),
		formatReply: (result) => ({
			success: result.success,
			sessionId,
			tabId,
			starred,
			...(result.error ? { error: result.error } : {}),
		}),
		errorMode: 'typed',
		typedFailureExtra: { sessionId, tabId, starred },
		errorPrefix: 'Failed to star tab',
	});
}

export function handleReorderTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const tabId = message.tabId as string;
	const toIndex = message.toIndex;
	logger.info(
		`[Web] Received reorder_tab message: session=${sessionId}, tab=${tabId}, to=${toIndex}`,
		LOG_CONTEXT
	);
	if (!sessionId || !tabId || typeof toIndex !== 'number' || !(toIndex >= 0)) {
		ctx.sendError(client, 'Missing sessionId, tabId, or toIndex');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'reorderTab',
		notConfigured: 'Tab reordering not configured',
		replyType: 'reorder_tab_result',
		invoke: (cb) => cb(sessionId, tabId, toIndex),
		formatReply: (result) => ({ ...result, sessionId, tabId }),
		errorPrefix: 'Failed to reorder tab',
	});
}

export function handleToggleBookmark(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	logger.info(`[Web] Received toggle_bookmark message: session=${sessionId}`, LOG_CONTEXT);
	if (!sessionId) {
		ctx.sendError(client, 'Missing sessionId');
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'toggleBookmark',
		notConfigured: 'Bookmark toggling not configured',
		replyType: 'toggle_bookmark_result',
		invoke: (cb) => cb(sessionId),
		formatReply: (success) => ({ success, sessionId }),
		errorPrefix: 'Failed to toggle bookmark',
	});
}

/**
 * Handle open_file_tab message - open a file in a preview tab
 */
export function handleOpenFileTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const filePath = message.filePath as string;
	// Two DIFFERENT asks, and folding one into the other would silently change
	// behaviour for callers already passing `--no-switch`:
	//   switchToAgent:false -> stay on the current agent, but still activate
	//                          the new tab inside the target agent.
	//   background:true     -> change nothing that is currently rendered,
	//                          anywhere. Strictly stronger, so it wins.
	const background = readBackgroundField(message);
	const switchToAgent = readSwitchToAgentField(message);
	// Opt-in like `background`: only a literal 'queue' counts, so an absent
	// field keeps today's open-and-play behaviour for every existing caller.
	const mediaMode: MediaOpenMode = message.mediaMode === 'queue' ? 'queue' : 'play';
	const heading = typeof message.heading === 'string' ? message.heading.trim() : '';
	const landingFields = {
		...(heading ? { heading } : {}),
		...(message.documentChat === true ? { documentChat: true } : {}),
	};
	logger.info(
		`[Web] Received open_file_tab message: session=${sessionId}, filePath=${filePath}, background=${background}, switchToAgent=${switchToAgent}, mediaMode=${mediaMode}`,
		LOG_CONTEXT
	);

	// Helper to send typed error responses with requestId (prevents client timeouts)
	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'open_file_tab_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId || !filePath) {
		sendErrorResult('Missing sessionId or filePath');
		return;
	}

	const sessions = ctx.callbacks.getSessions?.();
	const session = sessions?.find((s) => s.id === sessionId);
	if (!session?.cwd) {
		sendErrorResult('Session not found or has no working directory');
		return;
	}
	// Relative paths resolve against the agent's working directory; absolute
	// paths are honored as-is. Opening files outside the worktree is
	// intentionally allowed - a paired client already has shell-level access
	// (execute_command), so confining preview tabs to the worktree gated
	// nothing the connection token doesn't already gate.
	//
	// An http(s) URL is remote media for the floating player
	// (`maestro-cli open-file <url>`), so it passes through untouched - running it
	// through path.resolve would glue it onto the agent's cwd.
	const remoteMedia = isRemoteMediaUrl(filePath);
	const resolved = remoteMedia ? filePath : path.resolve(path.resolve(session.cwd), filePath);
	// The stores that hold credentials are the exception: the tab's content is
	// readable over the bridge, so a browser may not open one here either.
	const refusal =
		client.cli === true || remoteMedia
			? null
			: bridgeGuardViolation('open_file_tab', [resolved, filePath, savedAgentRemoteId(sessionId)]);
	if (refusal) {
		sendErrorResult(refusal);
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'openFileTab',
		notConfigured: 'File tab opening not configured',
		replyType: 'open_file_tab_result',
		invoke: (cb) =>
			cb(sessionId, resolved, { background, switchToAgent, mediaMode, ...landingFields }),
		formatReply: (success) => ({
			success,
			sessionId,
			filePath,
			background,
			switchToAgent,
			mediaMode,
			...landingFields,
		}),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: 'Failed to open file tab',
	});
}

/**
 * Handle open_browser_tab message - open a URL in a browser tab
 */
export function handleOpenBrowserTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const url = typeof message.url === 'string' ? message.url : '';
	// URLs can embed bearer tokens or session IDs - log length only.
	logger.info(
		`[Web] Received open_browser_tab message: session=${sessionId}, urlLength=${url.length}`,
		LOG_CONTEXT
	);

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'open_browser_tab_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId || !url) {
		sendErrorResult('Missing sessionId or url');
		return;
	}

	const session = ctx.callbacks.getSessions?.().find((s) => s.id === sessionId);
	if (!session) {
		sendErrorResult('Session not found');
		return;
	}

	// http(s) only, plus local file: URLs for the CLI socket. This handler also
	// serves remote web and phone clients, and none of them may point the
	// desktop's webview at a local file. mailto:, javascript: etc. never pass.
	// Bare host:port inputs (`localhost:3000`) are normalized to http://.
	const allowFile = client.cli === true;
	const parsedUrl = parseOpenBrowserTabUrl(url, { defaultScheme: 'http', allowFile });
	if (!parsedUrl.ok) {
		if (parsedUrl.reason === 'invalid') {
			sendErrorResult('Invalid URL');
		} else if (parsedUrl.reason === 'network-file') {
			sendErrorResult('Network file URLs are not supported');
		} else {
			sendErrorResult(
				parsedUrl.protocol === 'file:'
					? 'Unsupported URL protocol: file: (local files open only from maestro-cli)'
					: `Unsupported URL protocol: ${parsedUrl.protocol}`
			);
		}
		return;
	}
	const openUrl = parsedUrl.url;

	const background = message.background === true;
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'openBrowserTab',
		notConfigured: 'Browser tab opening not configured',
		replyType: 'open_browser_tab_result',
		invoke: (cb) => cb(sessionId, openUrl, { background }),
		formatReply: (result) => ({
			success: result.success,
			tabId: result.tabId,
			background,
			sessionId,
			url: openUrl,
		}),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: 'Failed to open browser tab',
	});
}

export function handleCloseBrowserTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const tabId = typeof message.tabId === 'string' ? message.tabId : '';
	logger.info(`[Web] Received close_browser_tab message: tab=${tabId}`, LOG_CONTEXT);
	if (!tabId) {
		ctx.send(client, {
			type: 'close_browser_tab_result',
			success: false,
			error: 'Missing tabId',
			tabId,
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'closeBrowserTab',
		notConfigured: 'Browser tab closing not configured',
		replyType: 'close_browser_tab_result',
		invoke: (cb) => cb(tabId),
		formatReply: (success) => ({
			success,
			error: success ? undefined : `Browser tab not found: ${tabId}`,
			tabId,
		}),
		errorMode: 'typed',
		typedFailureExtra: { tabId },
		errorPrefix: 'Failed to close browser tab',
	});
}

/**
 * Handle pick_browser_element message - Design Mode by selector or by region
 * (`maestro-cli browser-pick`). Describes the first element matching
 * `selector`, or lists the elements in `rect` (guest CSS px), in a browser tab
 * and stages it as a chip in the owning agent's composer, the same way a click
 * or a drag in Design Mode does; with `queue: true` it is queued as its own
 * message instead, as the pick card's Queue button does. `tab` is the tab id
 * `open-browser` returned or the tab's Coworking id (`browser:N`).
 */
export function handlePickBrowserElement(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const tab = typeof message.tab === 'string' ? message.tab.trim() : '';
	// Exactly one of a selector (an element) or a rect (a region).
	const target = readBrowserPickTarget({ selector: message.selector, rect: message.rect });
	const note = typeof message.note === 'string' && message.note.trim() ? message.note : undefined;
	const background = readBackgroundField(message);
	// Like `background`, only a literal `true` opts in: a pick that is not
	// clearly a queue request stages a chip, the form that never sends anything.
	const queue = message.queue === true;
	// The AI tab the pick goes to (`--ai-tab`); blank or absent means the
	// agent's composer target. The renderer checks it against the live tabs.
	const aiTabId = typeof message.aiTabId === 'string' ? message.aiTabId.trim() : '';
	// Selectors and notes can carry page or user text - log lengths only.
	const selectorLength = typeof message.selector === 'string' ? message.selector.trim().length : 0;
	logger.info(
		`[Web] Received pick_browser_element message: session=${sessionId}, tab=${tab}, selectorLength=${selectorLength}, rect=${message.rect != null}, queue=${queue}`,
		LOG_CONTEXT
	);

	const reply = (result: {
		success: boolean;
		error?: string;
		tabId?: string;
		browserId?: string;
		text?: string;
		screenshot?: boolean;
		aiTabId?: string;
		pickId?: string;
		queueItemId?: string;
	}) => {
		ctx.send(client, {
			type: 'pick_browser_element_result',
			...result,
			screenshot: result.screenshot === true,
			sessionId,
			background,
			requestId: message.requestId,
		});
	};

	if (!sessionId || !tab) {
		reply({ success: false, error: 'Missing sessionId or tab' });
		return;
	}
	if (!target.ok) {
		reply({ success: false, error: target.error });
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'pickBrowserElement',
		notConfigured: 'Browser Design Mode not configured',
		replyType: 'pick_browser_element_result',
		invoke: (cb) =>
			cb({
				sessionId,
				tab,
				...target.target,
				note,
				background,
				...(queue ? { queue } : {}),
				...(aiTabId ? { aiTabId } : {}),
			}),
		formatReply: (result) => ({
			...result,
			screenshot: result.screenshot === true,
			sessionId,
			background,
		}),
		errorMode: 'typed',
		typedFailureExtra: { screenshot: false, sessionId, background },
		errorPrefix: 'Failed to pick element',
	});
}

/**
 * The machine an agent's browser tabs load through, and whether it is reachable
 * (`maestro-cli browser-tunnel`). `retry` is the Retry button: dial now, then answer once the
 * tunnel is up or has failed.
 */
async function handleBrowserTunnel(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const reply = (fields: Record<string, unknown>) =>
		ctx.send(client, {
			type: 'browser_tunnel_result',
			sessionId,
			requestId: message.requestId,
			...fields,
		});
	if (!getLiveSessions().some((session) => session.id === sessionId)) {
		reply({ success: false, error: 'Agent not found' });
		return;
	}
	const partition = getBrowserTabPartition(sessionId);
	try {
		if (message.retry === true) await retryBrowserTunnel(partition);
		const status =
			message.retry === true
				? await openBrowserPartition(partition)
				: browserPartitionStatus(partition);
		reply({ success: true, status });
	} catch (error) {
		reply({ success: false, error: error instanceof Error ? error.message : String(error) });
	}
}

export function handleBrowserViewport(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const tab = typeof message.tab === 'string' ? message.tab.trim() : '';
	const presetSent = message.preset !== undefined && message.preset !== null;
	const preset = presetSent ? parseBrowserViewportPreset(message.preset) : null;
	logger.info(
		`[Web] Received browser_viewport message: session=${sessionId}, tab=${tab}, set=${presetSent}`,
		LOG_CONTEXT
	);
	if (!sessionId || !tab) {
		ctx.send(client, {
			type: 'browser_viewport_result',
			success: false,
			error: 'Missing sessionId or tab',
			sessionId,
			requestId: message.requestId,
		});
		return;
	}
	if (presetSent && !preset) {
		ctx.send(client, {
			type: 'browser_viewport_result',
			success: false,
			error: `Unknown viewport preset. Use one of: ${BROWSER_VIEWPORT_PRESETS.join(', ')}`,
			sessionId,
			requestId: message.requestId,
		});
		return;
	}
	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'browserViewport',
		notConfigured: 'Browser viewport not configured',
		replyType: 'browser_viewport_result',
		invoke: (cb) => cb({ sessionId, tab, ...(preset ? { preset } : {}) }),
		formatReply: (result) => ({ ...result, sessionId }),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: `Failed to ${preset ? 'set' : 'read'} the viewport`,
	});
}

export const handleDesignPickCommand = createDomainCommandHandler({
	resultType: 'design_pick_command_result',
	parse: parseDesignPickCommandRequest,
	callbackKey: 'designPickCommand',
	notConfiguredError: 'Browser Design Mode not configured',
	errorLabel: 'Design Mode chip',
	getSessionId: (request) => request.sessionId,
	logLine: (request) =>
		`[Web] Received design_pick_command: action=${request.action}, session=${request.sessionId}`,
});

/**
 * Handle open_terminal_tab message - open a new terminal tab
 */
export async function handleOpenTerminalTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const rawCwd = message.cwd;
	const rawShell = message.shell;
	const rawName = message.name;
	const rawCommand = message.command;
	const rawInputRequired = message.inputRequired;
	const background = readBackgroundField(message);
	// cwd/shell/name can leak local usernames or project names - log
	// presence flags only.
	logger.info(
		`[Web] Received open_terminal_tab message: session=${sessionId}, cwdProvided=${
			typeof rawCwd === 'string' && rawCwd.length > 0
		}, shellProvided=${
			typeof rawShell === 'string' && rawShell.length > 0
		}, nameProvided=${rawName !== undefined}`,
		LOG_CONTEXT
	);

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'open_terminal_tab_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId) {
		sendErrorResult('Missing sessionId');
		return;
	}

	// Reject malformed optional fields rather than silently defaulting them,
	// which could spawn a terminal in the wrong cwd or with the wrong shell.
	if (rawCwd !== undefined && typeof rawCwd !== 'string') {
		sendErrorResult('Invalid cwd: must be a string');
		return;
	}
	if (rawShell !== undefined && typeof rawShell !== 'string') {
		sendErrorResult('Invalid shell: must be a string');
		return;
	}
	if (rawName !== undefined && rawName !== null && typeof rawName !== 'string') {
		sendErrorResult('Invalid name: must be a string or null');
		return;
	}
	if (rawCommand !== undefined && typeof rawCommand !== 'string') {
		sendErrorResult('Invalid command: must be a string');
		return;
	}
	if (rawInputRequired !== undefined && typeof rawInputRequired !== 'boolean') {
		sendErrorResult('Invalid inputRequired: must be a boolean');
		return;
	}
	const cwd = typeof rawCwd === 'string' ? rawCwd : undefined;
	const shell = typeof rawShell === 'string' ? rawShell : undefined;
	const name = typeof rawName === 'string' ? rawName : rawName === null ? null : undefined;
	// An all-whitespace command would spawn a terminal that runs a bare
	// newline - treat it as "no command" rather than storing it.
	const command =
		typeof rawCommand === 'string' && rawCommand.trim() !== '' ? rawCommand.trim() : undefined;

	const session = ctx.callbacks.getSessions?.().find((s) => s.id === sessionId);
	if (!session) {
		sendErrorResult('Session not found');
		return;
	}

	// If a cwd is provided, confine it to the agent working directory
	// (same rule as open_file_tab - prevents spawning a shell outside scope).
	// Resolve symlinks via fs.realpath so a `link-to-outside` inside the
	// session root can't slip past the lexical prefix check.
	let resolvedCwd: string | undefined;
	if (cwd) {
		if (!session.cwd) {
			sendErrorResult('Session has no working directory');
			return;
		}
		let sessionRoot: string;
		let resolved: string;
		try {
			sessionRoot = await fs.realpath(path.resolve(session.cwd));
			resolved = await fs.realpath(path.resolve(sessionRoot, cwd));
		} catch {
			sendErrorResult('Invalid cwd');
			return;
		}
		if (!resolved.startsWith(sessionRoot + path.sep) && resolved !== sessionRoot) {
			sendErrorResult('Invalid cwd: path is outside the agent working directory');
			return;
		}
		resolvedCwd = resolved;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'openTerminalTab',
		notConfigured: 'Terminal tab opening not configured',
		replyType: 'open_terminal_tab_result',
		invoke: (cb) =>
			cb(
				sessionId,
				{
					cwd: resolvedCwd,
					shell,
					name,
					command,
					...(rawInputRequired === true && { inputRequired: true }),
				},
				{ background }
			),
		formatReply: (result) => ({
			success: result.success,
			tabId: result.tabId,
			...(result.error && { error: result.error }),
			sessionId,
			background,
		}),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: 'Failed to open terminal tab',
	});
}

/**
 * Handle new_ai_tab_with_prompt message - atomically create a new AI tab
 * and dispatch an initial prompt into it. Used by `send --live --new-tab`
 * to guarantee a fresh conversation rather than writing into whichever tab
 * happens to be active.
 */
export function handleNewAITabWithPrompt(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const prompt = typeof message.prompt === 'string' ? message.prompt : '';
	// background=true creates the tab without switching to/focusing it.
	// `maestro-cli dispatch --new-tab` sets this by default; `--focus` clears it.
	const background = message.background === true;
	// The new tab's turn's place in a consult chain, admitted and paid for by
	// `maestro-cli dispatch` (see handleSendCommand). Not a chain reads as none.
	const consultChain = parseConsultChain(message.consultChain);
	// hidden=true creates the tab with no chip in the strip: a hand-off another
	// agent (or Cue) dispatched runs out of sight until the user opens it from a
	// toast or the delegation pill. `dispatch --new-tab` sets it by default;
	// `--visible` and `--focus` clear it. Only meaningful in the background - a
	// focused tab the strip does not draw would strand the user on it.
	const hidden = background && message.hidden === true;
	// Prompts can contain user-authored content with secrets or PII -
	// log length only rather than a raw preview.
	logger.info(
		`[Web] Received new_ai_tab_with_prompt message: session=${sessionId}, promptLength=${prompt.length}`,
		LOG_CONTEXT
	);

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'new_ai_tab_with_prompt_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId || !prompt) {
		sendErrorResult('Missing sessionId or prompt');
		return;
	}

	const session = ctx.callbacks.getSessions?.().find((s) => s.id === sessionId);
	if (!session) {
		sendErrorResult('Session not found');
		return;
	}

	if (!ctx.callbacks.newAITabWithPrompt) {
		sendErrorResult('New AI tab with prompt not configured');
		return;
	}

	// `dispatch --new-tab --routing`: refuse a routing that is not one before
	// the tab exists, so a bad flag leaves no orphan tab behind.
	const routingField = parseMentionRoutingField(message.mentionRouting);
	if (!routingField.ok) {
		sendErrorResult(routingField.error);
		return;
	}

	// Reject impossible callback requests BEFORE the tab exists. Arming needs
	// the fresh tab id, but every tab-independent rejection (no registry,
	// unknown caller, self-target) would otherwise surface only after the tab
	// was created and its prompt was already running - leaving the caller a
	// `success: false` plus a live turn in an orphaned tab.
	const callbackPrecheck = validateCallbackRequest(ctx, message, { agentId: sessionId });
	if (callbackPrecheck.error) {
		sendErrorResult(callbackPrecheck.error);
		return;
	}

	// Only the host-bound run is authority. Callback recipients confer no management.
	const dispatchId = typeof message.dispatchId === 'string' ? message.dispatchId : generateUUID();
	const coverage = dispatchSupervision(ctx, client, sessionId, dispatchId);
	if (coverage.error) {
		ctx.send(client, {
			type: 'new_ai_tab_with_prompt_result',
			success: false,
			sessionId,
			dispatchId,
			admission: coverage.receipt,
			error: coverage.error,
			requestId: message.requestId,
		});
		return;
	}
	if (coverage.managed) {
		void newTabAdmission(ctx)
			.run(
				client,
				{
					dispatchId,
					targetAgentId: sessionId,
					prompt,
					background,
					hidden,
					consultChain,
					mentionRouting: routingField.routing,
				},
				(tabId) => {
					const armed = armDispatchCallback(ctx, message, {
						agentId: sessionId,
						tabId,
						prompt,
						isNewTab: true,
					});
					if (armed.error) throw new Error(armed.error);
					return armed.callbackId;
				}
			)
			.then(({ receipt, callbackId }) => {
				ctx.send(client, {
					type: 'new_ai_tab_with_prompt_result',
					success: receipt.outcome === 'accepted',
					sessionId,
					tabId: receipt.targetTabId,
					dispatchId,
					admission: receipt,
					...(receipt.outcome === 'unknown' ? { unknown: true } : {}),
					...dispatchCallbackAckFields(callbackId),
					requestId: message.requestId,
				});
				if (receipt.outcome === 'accepted')
					noteDispatchDelegation(ctx, message, {
						targetSessionId: sessionId,
						targetTabId: receipt.targetTabId,
						prompt,
						newTab: true,
					});
			})
			.catch((error) =>
				ctx.send(client, {
					type: 'new_ai_tab_with_prompt_result',
					success: false,
					sessionId,
					dispatchId,
					error: error instanceof Error ? error.message : 'PianolaAdmissionUnavailable',
					requestId: message.requestId,
				})
			);
		return;
	}

	ctx.callbacks
		.newAITabWithPrompt(
			sessionId,
			prompt,
			background,
			hidden,
			consultChain,
			routingField.routing,
			undefined,
			undefined,
			readCallerMessageFields(message)?.fromSessionId
		)
		.then((result) => {
			// Arm the callback only once the fresh tab id is known - that id is
			// the correlation key. `isNewTab` lets the registry adopt a spawn the
			// renderer may already have emitted while this ack was in flight.
			let callbackId: string | undefined;
			if (result.success && result.tabId) {
				const armed = armDispatchCallback(ctx, message, {
					agentId: sessionId,
					tabId: result.tabId,
					prompt,
					isNewTab: true,
				});
				if (armed.error) {
					sendErrorResult(armed.error);
					return;
				}
				callbackId = armed.callbackId;
			}
			ctx.send(client, {
				type: 'new_ai_tab_with_prompt_result',
				success: result.success,
				sessionId,
				...(coverage.receipt
					? {
							dispatchId,
							admission: {
								...coverage.receipt,
								targetTabId: result.tabId,
								outcome: result.unknown
									? 'unknown'
									: result.success
										? result.queued
											? 'queued'
											: 'accepted'
										: 'rejected',
							},
						}
					: {}),
				...(result.tabId ? { tabId: result.tabId } : {}),
				// `queued` distinguishes "the turn is running now" from "the agent
				// was mid-turn, so the prompt is waiting its place in the queue" -
				// both are successes, and an automated caller wants to know which.
				...(result.queued ? { queued: true } : {}),
				...(result.unknown ? { unknown: true } : {}),
				// Carry the renderer's own reason for a refusal. Without it the CLI
				// can only see a missing tab id and has to guess why.
				...(result.error ? { error: result.error } : {}),
				...dispatchCallbackAckFields(callbackId),
				requestId: message.requestId,
			});
			if (result.success && result.tabId) {
				noteDispatchDelegation(ctx, message, {
					targetSessionId: sessionId,
					targetTabId: result.tabId,
					prompt,
					newTab: true,
				});
			}
		})
		.catch((error) => {
			sendErrorResult(`Failed to create AI tab with prompt: ${error.message}`);
		});
}

/**
 * Handle write_terminal_tab message - write raw data into an already-open
 * desktop terminal tab. Unlike the web client's own PTY `write`, this targets
 * one of the desktop's per-tab terminals. The tab is resolved in the renderer,
 * since terminal tabs live only in renderer state.
 */
export async function handleWriteTerminalTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const rawTabRef = message.tabRef;
	const rawData = message.data;
	// Command text can carry secrets (tokens in flags, env assignments) -
	// log length only, never the payload.
	logger.info(
		`[Web] Received write_terminal_tab message: session=${sessionId}, tabRefProvided=${
			typeof rawTabRef === 'string' && rawTabRef.length > 0
		}, dataLength=${typeof rawData === 'string' ? rawData.length : 0}`,
		LOG_CONTEXT
	);

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'write_terminal_tab_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId) {
		sendErrorResult('Missing sessionId');
		return;
	}
	if (typeof rawData !== 'string' || rawData === '') {
		sendErrorResult('Invalid data: must be a non-empty string');
		return;
	}
	if (rawTabRef !== undefined && typeof rawTabRef !== 'string') {
		sendErrorResult('Invalid tabRef: must be a string');
		return;
	}

	const session = ctx.callbacks.getSessions?.().find((s) => s.id === sessionId);
	if (!session) {
		sendErrorResult('Session not found');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'writeTerminalTab',
		notConfigured: 'Terminal writes not configured',
		replyType: 'write_terminal_tab_result',
		invoke: (cb) =>
			cb(sessionId, {
				tabRef: typeof rawTabRef === 'string' ? rawTabRef : undefined,
				data: rawData,
			}),
		formatReply: (result) => ({
			success: result.success,
			error: result.error,
			tabId: result.tabId,
			tabName: result.tabName,
			sessionId,
		}),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: 'Failed to write to terminal tab',
	});
}

/**
 * Handle read_terminal_tab message - read a terminal tab's scrollback. The
 * counterpart to write_terminal_tab: that one types into a shell, this reads
 * back what it printed, so an agent can observe a command it started.
 *
 * Like the write path, the tab is resolved in the renderer, since terminal
 * tabs (and their xterm buffers) live only in renderer state.
 */
export async function handleReadTerminalTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const rawTabRef = message.tabRef;
	const rawTail = message.tail;

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'read_terminal_tab_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId) {
		sendErrorResult('Missing sessionId');
		return;
	}
	if (rawTabRef !== undefined && typeof rawTabRef !== 'string') {
		sendErrorResult('Invalid tabRef: must be a string');
		return;
	}
	if (
		rawTail !== undefined &&
		(typeof rawTail !== 'number' || !Number.isFinite(rawTail) || rawTail < 1)
	) {
		sendErrorResult('Invalid tail: must be a positive number');
		return;
	}

	const session = ctx.callbacks.getSessions?.().find((s) => s.id === sessionId);
	if (!session) {
		sendErrorResult('Session not found');
		return;
	}

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'readTerminalTab',
		notConfigured: 'Terminal reads not configured',
		replyType: 'read_terminal_tab_result',
		invoke: (cb) =>
			cb(sessionId, {
				tabRef: typeof rawTabRef === 'string' ? rawTabRef : undefined,
				tail: typeof rawTail === 'number' ? Math.floor(rawTail) : undefined,
			}),
		formatReply: (result) => ({
			success: result.success,
			error: result.error,
			tabId: result.tabId,
			tabName: result.tabName,
			cwd: result.cwd,
			state: result.state,
			content: result.content,
			totalLines: result.totalLines,
			sessionId,
		}),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: 'Failed to read terminal tab',
	});
}

export function handleListTerminalTabs(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const rawSessionId = message.sessionId;
	if (rawSessionId !== undefined && typeof rawSessionId !== 'string') {
		ctx.send(client, {
			type: 'list_terminal_tabs_result',
			success: false,
			error: 'Invalid sessionId: must be a string',
			requestId: message.requestId,
		});
		return;
	}
	const sessionId = typeof rawSessionId === 'string' && rawSessionId ? rawSessionId : undefined;

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'listTerminalTabs',
		notConfigured: 'Terminal tab listing not configured',
		replyType: 'list_terminal_tabs_result',
		invoke: (cb) => cb(sessionId),
		formatReply: (tabs) => ({ success: true, tabs }),
		errorMode: 'typed',
		errorPrefix: 'Failed to list terminal tabs',
	});
}

/**
 * Handle open_document_graph - render the Document Graph over a named set of
 * documents rather than the usual one-focus-file graph.
 *
 * Paths are resolved against the agent's cwd only so a relative path from a
 * script still works. They are deliberately NOT confined to the worktree,
 * matching `open_file_tab`: a paired client already has shell-level access, so
 * confining a read-only visualization gates nothing the connection token does
 * not already gate.
 */
export function handleOpenDocumentGraph(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const rawFiles = Array.isArray(message.files) ? (message.files as string[]) : [];
	const rawDirectory = typeof message.directory === 'string' ? message.directory : undefined;
	const rawFocus = typeof message.focusPath === 'string' ? message.focusPath : undefined;

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'open_document_graph_result',
			success: false,
			error,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId) {
		sendErrorResult('Missing sessionId');
		return;
	}
	if (rawFiles.length === 0 && rawDirectory === undefined) {
		sendErrorResult('Give either files or a directory to graph');
		return;
	}

	const sessions = ctx.callbacks.getSessions?.();
	const session = sessions?.find((s) => s.id === sessionId);
	if (!session?.cwd) {
		sendErrorResult('Session not found or has no working directory');
		return;
	}

	const sessionRoot = path.resolve(session.cwd);
	const files = rawFiles
		.filter((f) => typeof f === 'string' && f.length > 0)
		.map((f) => path.resolve(sessionRoot, f));
	const directory =
		rawDirectory !== undefined ? path.resolve(sessionRoot, rawDirectory) : undefined;
	const focusPath = rawFocus ? path.resolve(sessionRoot, rawFocus) : undefined;

	logger.info(
		`[Web] Received open_document_graph: session=${sessionId}, files=${files.length}, directory=${directory ?? 'none'}`,
		LOG_CONTEXT
	);

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'openDocumentGraph',
		notConfigured: 'Document graph opening not configured',
		replyType: 'open_document_graph_result',
		invoke: (cb) => cb({ sessionId, files, directory, focusPath }),
		formatReply: (success) => ({ success, sessionId }),
		errorMode: 'typed',
		typedFailureExtra: { sessionId },
		errorPrefix: 'Failed to open document graph',
	});
}

/**
 * The persisted Encore flags, resolved onto their defaults. Lazy so this module
 * loads in tests that never initialize the settings store; with no store the
 * defaults apply.
 */
function readEncoreFeatures(): ReturnType<typeof resolveEncoreFeatures> {
	let raw: unknown;
	try {
		raw = getSettingsStore().get('encoreFeatures');
	} catch {
		raw = undefined;
	}
	return resolveEncoreFeatures(raw);
}

/**
 * Handle open_modal message - open one of the app's modals / dashboards by
 * `UiSurface.id`, optionally on a specific tab, on one agent group, or on one
 * agent. The surface, the tab and whether the surface takes a group or an agent
 * are validated here so the renderer only ever receives a request it can act on.
 */
export function handleOpenModal(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const surfaceName = typeof message.surface === 'string' ? message.surface : '';
	const tabName =
		typeof message.tab === 'string' && message.tab.length > 0 ? message.tab : undefined;
	const subTabName =
		typeof message.subTab === 'string' && message.subTab.length > 0 ? message.subTab : undefined;
	const groupId =
		typeof message.group === 'string' && message.group.length > 0 ? message.group : undefined;
	const agentId =
		typeof message.agent === 'string' && message.agent.length > 0 ? message.agent : undefined;
	let modalParams: Record<string, string> | undefined;
	if (message.params && typeof message.params === 'object' && !Array.isArray(message.params)) {
		const entries: Array<[string, string]> = [];
		for (const [key, value] of Object.entries(message.params as Record<string, unknown>)) {
			if (typeof value === 'string' && value.trim().length > 0) {
				entries.push([key, value.trim()]);
			}
		}
		if (entries.length > 0) {
			modalParams = Object.fromEntries(entries);
		}
	}

	const sendResult = (success: boolean, error?: string) => {
		ctx.send(client, {
			type: 'open_modal_result',
			success,
			error,
			requestId: message.requestId,
		});
	};

	const surface = resolveUiSurface(surfaceName);
	if (!surface) {
		sendResult(
			false,
			`Unknown surface "${surfaceName}". Valid surfaces: ${UI_SURFACES.filter((s) =>
				isSurfaceInSeason(s)
			)
				.map((s) => s.id)
				.join(', ')}`
		);
		return;
	}

	// The renderer cannot tell who asked, so the check is made here.
	if (surface.cliOnly && !client.cli) {
		sendResult(false, `${surface.label} cannot be opened over the web interface`);
		return;
	}

	const target = resolveUiSurfaceTarget(surface, {
		tab: tabName,
		subTab: subTabName,
		group: groupId,
		agent: agentId,
	});
	if ('error' in target) {
		sendResult(false, target.error);
		return;
	}
	const tabId = target.tab?.id;
	const subTabId = target.subTab?.id;

	// A surface behind a switched-off Encore Feature does not open: the app
	// shows a toast and stays as it was. The caller is told so here, with the
	// same sentence, instead of hearing that it opened.
	const refusal = uiSurfaceRefusal(surface, target.subTab ?? target.tab, currentEncoreFeatures());
	if (refusal) {
		sendResult(false, refusal);
		return;
	}

	// An agent's surface has nothing to show for an agent that is gone, and the
	// renderer would open nothing without a word. A group is not checked the
	// same way: the one surface that takes an optional group falls back to
	// every agent.
	if (
		target.agent !== undefined &&
		ctx.callbacks.getSessions &&
		!ctx.callbacks.getSessions().some((session) => session.id === target.agent)
	) {
		sendResult(false, `Agent not found: ${target.agent}`);
		return;
	}

	// A surface behind a switched-off Encore Feature does not exist for the user.
	// Refuse here so the caller gets a clear error; the renderer refuses too, but
	// silently (no toast advertising the disabled feature), and its answer never
	// travels back over this one-way send.

	logger.info(
		`[Web] Received open_modal message: surface=${surface.id}, tab=${tabId ?? '-'}, subTab=${subTabId ?? '-'}, group=${target.group ?? '-'}, agent=${target.agent ?? '-'}`,
		LOG_CONTEXT
	);

	invokeCallbackReply({
		ctx,
		client,
		message,
		callbackKey: 'openModal',
		notConfigured: 'Opening modals is not configured',
		replyType: 'open_modal_result',
		invoke: (cb) =>
			cb({
				surface: surface.id,
				tab: tabId,
				subTab: subTabId,
				group: target.group,
				agent: target.agent,
				...(modalParams ? { params: modalParams } : {}),
			}),
		formatReply: (result) => ({ success: result.success, error: result.error }),
		errorMode: 'typed',
		errorPrefix: `Failed to open ${surface.label}`,
	});
}

export const TABS_HANDLERS: Record<string, MessageHandlerFn> = {
	select_tab: handleSelectTab,
	tab_provider: handleTabProvider,
	new_tab: handleNewTab,
	close_tab: handleCloseTab,
	rename_tab: handleRenameTab,
	star_tab: handleStarTab,
	reorder_tab: handleReorderTab,
	toggle_bookmark: handleToggleBookmark,
	open_file_tab: handleOpenFileTab,
	open_document_graph: handleOpenDocumentGraph,
	open_browser_tab: handleOpenBrowserTab,
	close_browser_tab: handleCloseBrowserTab,
	pick_browser_element: handlePickBrowserElement,
	browser_viewport: handleBrowserViewport,
	browser_tunnel: handleBrowserTunnel,
	design_pick_command: handleDesignPickCommand,
	open_terminal_tab: handleOpenTerminalTab,
	write_terminal_tab: handleWriteTerminalTab,
	read_terminal_tab: handleReadTerminalTab,
	list_terminal_tabs: handleListTerminalTabs,
	open_modal: handleOpenModal,
	new_ai_tab_with_prompt: handleNewAITabWithPrompt,
};
