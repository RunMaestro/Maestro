import { planMentions } from '../../../../shared/maestro-lib/mentions/roster';
import { readRequestedTabId } from '../../../../shared/maestro-lib/client/types';
/**
 * Tabs domain WebSocket message handlers.
 *
 * Extracted from WebSocketMessageHandler.ts. Handles: select_tab, new_tab,
 * close_tab, rename_tab, star_tab, reorder_tab, toggle_bookmark,
 * open_file_tab, open_browser_tab, pick_browser_element, browser_viewport,
 * design_pick_command, open_terminal_tab, new_ai_tab_with_prompt,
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
import { pianolaScopeSnapshotFromDesktop } from '../../../../shared/pianola/pianola-scope-cycle';
import { createHash } from 'crypto';
import { canonicalJson } from '../../../../shared/canonicalJson';
import { captureException } from '../../../utils/sentry';
import { resolveEncoreFeatures } from '../../../../shared/encoreFeatureDefaults';

import { readBackgroundField, readSwitchToAgentField } from '../../../../shared/focusPlacement';
import { isRemoteMediaUrl, type MediaOpenMode } from '../../../../shared/mediaTypes';
import { parseConsultChain } from '../../../../shared/consultBudget';
import { parseMentionRoutingField } from '../../../../shared/crossAgentContext';
import fs from 'fs/promises';
import { logger } from '../../../utils/logger';
import { validateCallbackRequest, armDispatchCallback } from './dispatchCallbacks';
import { noteDispatchDelegation } from './agentDelegation';
import { LOG_CONTEXT } from './shared';
import type { WebClient, WebClientMessage, MessageHandlerContext } from './types';
import {
	UI_SURFACES,
	resolveUiSurface,
	resolveUiSurfaceTarget,
	uiSurfaceRefusal,
} from '../../../../shared/uiSurfaces';
import { parseDesignPickCommandRequest } from '../../../../shared/designPickCommands';
import { readBrowserPickTarget } from '../../../../shared/coworkingBrowser';
import {
	BROWSER_VIEWPORT_PRESETS,
	parseBrowserViewportPreset,
} from '../../../../shared/browserViewport';
import { normalizeRenameTabResult, type BrowserViewportResult } from '../../types';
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
				return createHash('sha256').update(canonicalJson(result.rules)).digest('hex');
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

	if (!ctx.callbacks.selectTab) {
		ctx.sendError(client, 'Tab selection not configured');
		return;
	}

	ctx.callbacks
		.selectTab(sessionId, tabId)
		.then((success) => {
			ctx.send(client, {
				type: 'select_tab_result',
				success,
				sessionId,
				tabId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to select tab: ${error.message}`);
		});
}

/**
 * Handle new_tab message - create a new tab within a session
 */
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

	if (!ctx.callbacks.newTab) {
		ctx.sendError(client, 'Tab creation not configured');
		return;
	}

	// A Federation client's id for the tab it already drew (R15), when it sent one.
	const requestedTabId = readRequestedTabId(message.tabId);
	(requestedTabId
		? ctx.callbacks.newTab(sessionId, background, requestedTabId)
		: ctx.callbacks.newTab(sessionId, background)
	)
		.then((result) => {
			ctx.send(client, {
				type: 'new_tab_result',
				success: !!result,
				sessionId,
				tabId: result?.tabId,
				background,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to create tab: ${error.message}`);
		});
}

/**
 * Handle close_tab message - close a tab within a session
 */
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

	if (!ctx.callbacks.closeTab) {
		ctx.sendError(client, 'Tab closing not configured');
		return;
	}

	ctx.callbacks
		.closeTab(sessionId, tabId)
		.then((success) => {
			ctx.send(client, {
				type: 'close_tab_result',
				success,
				sessionId,
				tabId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to close tab: ${error.message}`);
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

	if (!ctx.callbacks.starTab) {
		ctx.sendError(client, 'Tab starring not configured');
		return;
	}

	ctx.callbacks
		.starTab(sessionId, tabId, !!starred)
		.then((success) => {
			ctx.send(client, {
				type: 'star_tab_result',
				success,
				sessionId,
				tabId,
				starred,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to star tab: ${error.message}`);
		});
}

/**
 * Handle reorder_tab message - move a tab to a new position within a session
 */
export function handleReorderTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = message.sessionId as string;
	const fromIndex = message.fromIndex as number;
	const toIndex = message.toIndex as number;
	logger.info(
		`[Web] Received reorder_tab message: session=${sessionId}, from=${fromIndex}, to=${toIndex}`,
		LOG_CONTEXT
	);

	if (!sessionId || fromIndex == null || toIndex == null) {
		ctx.sendError(client, 'Missing sessionId, fromIndex, or toIndex');
		return;
	}

	if (!ctx.callbacks.reorderTab) {
		ctx.sendError(client, 'Tab reordering not configured');
		return;
	}

	ctx.callbacks
		.reorderTab(sessionId, fromIndex, toIndex)
		.then((success) => {
			ctx.send(client, {
				type: 'reorder_tab_result',
				success,
				sessionId,
				fromIndex,
				toIndex,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to reorder tab: ${error.message}`);
		});
}

/**
 * Handle toggle_bookmark message - toggle bookmark state on a session
 */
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

	if (!ctx.callbacks.toggleBookmark) {
		ctx.sendError(client, 'Bookmark toggling not configured');
		return;
	}

	ctx.callbacks
		.toggleBookmark(sessionId)
		.then((success) => {
			ctx.send(client, {
				type: 'toggle_bookmark_result',
				success,
				sessionId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			ctx.sendError(client, `Failed to toggle bookmark: ${error.message}`);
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

	if (!ctx.callbacks.openFileTab) {
		sendErrorResult('File tab opening not configured');
		return;
	}

	ctx.callbacks
		.openFileTab(sessionId, resolved, { background, switchToAgent, mediaMode })
		.then((success) => {
			ctx.send(client, {
				type: 'open_file_tab_result',
				success,
				sessionId,
				filePath,
				background,
				switchToAgent,
				mediaMode,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			sendErrorResult(`Failed to open file tab: ${error.message}`);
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

	// Only http(s) URLs are allowed in browser tabs; everything else is rejected
	// (mailto:, file:, javascript:, etc. would be unsafe or nonsensical here).
	// Normalize bare host:port inputs (e.g. `localhost:3000`) to http:// so
	// WHATWG URL parsing doesn't mistake the host for a protocol.
	const trimmedUrl = url.trim();
	const hasExplicitScheme = trimmedUrl.includes('://');
	const candidate = hasExplicitScheme ? trimmedUrl : `http://${trimmedUrl}`;
	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		sendErrorResult('Invalid URL');
		return;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		sendErrorResult(`Unsupported URL protocol: ${parsed.protocol}`);
		return;
	}
	// A bare input that parses with userinfo is almost certainly malformed
	// (e.g. `foo:bar@baz` accidentally looking like `user:pass@host`).
	if (!hasExplicitScheme && (parsed.username || parsed.password)) {
		sendErrorResult('Invalid URL');
		return;
	}

	if (!ctx.callbacks.openBrowserTab) {
		sendErrorResult('Browser tab opening not configured');
		return;
	}

	// Background tabs are created without moving the user: the active agent
	// is left alone and the new tab does not become the visible one.
	const background = message.background === true;

	ctx.callbacks
		.openBrowserTab(sessionId, parsed.toString(), { background })
		.then((result) => {
			ctx.send(client, {
				type: 'open_browser_tab_result',
				success: result.success,
				tabId: result.tabId,
				background,
				sessionId,
				url: parsed.toString(),
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			sendErrorResult(`Failed to open browser tab: ${error.message}`);
		});
}

/**
 * Handle close_browser_tab message - close a browser tab by id. The owning
 * agent is resolved in the renderer, so callers only need the tab id handed
 * back by open_browser_tab.
 */
export function handleCloseBrowserTab(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const tabId = typeof message.tabId === 'string' ? message.tabId : '';
	logger.info(`[Web] Received close_browser_tab message: tab=${tabId}`, LOG_CONTEXT);

	const sendErrorResult = (error: string) => {
		ctx.send(client, {
			type: 'close_browser_tab_result',
			success: false,
			error,
			tabId,
			requestId: message.requestId,
		});
	};

	if (!tabId) {
		sendErrorResult('Missing tabId');
		return;
	}

	if (!ctx.callbacks.closeBrowserTab) {
		sendErrorResult('Browser tab closing not configured');
		return;
	}

	ctx.callbacks
		.closeBrowserTab(tabId)
		.then((success) => {
			ctx.send(client, {
				type: 'close_browser_tab_result',
				success,
				error: success ? undefined : `Browser tab not found: ${tabId}`,
				tabId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			sendErrorResult(`Failed to close browser tab: ${error.message}`);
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
	if (!ctx.callbacks.pickBrowserElement) {
		reply({ success: false, error: 'Browser Design Mode not configured' });
		return;
	}

	ctx.callbacks
		.pickBrowserElement({
			sessionId,
			tab,
			...target.target,
			note,
			background,
			...(queue ? { queue } : {}),
			...(aiTabId ? { aiTabId } : {}),
		})
		.then((result) => reply(result))
		.catch((error) => {
			reply({
				success: false,
				error: `Failed to pick element: ${error instanceof Error ? error.message : String(error)}`,
			});
		});
}

/**
 * Handle browser_viewport message - set or read a browser tab's viewport preset
 * (`maestro-cli browser-viewport`). `tab` is the tab id `open-browser` returned
 * or the tab's Coworking id (`browser:N`). A `preset` (one of
 * BROWSER_VIEWPORT_PRESETS) sets it; leaving it out only reads. Either way the
 * reply names the preset the tab shows now and the one it showed before.
 */
export function handleBrowserViewport(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
	const tab = typeof message.tab === 'string' ? message.tab.trim() : '';
	// A preset that is present but not one of the five is refused, never read as
	// "no preset": a script that typos `phone` must not get a quiet read back.
	const presetSent = message.preset !== undefined && message.preset !== null;
	const preset = presetSent ? parseBrowserViewportPreset(message.preset) : null;
	logger.info(
		`[Web] Received browser_viewport message: session=${sessionId}, tab=${tab}, set=${presetSent}`,
		LOG_CONTEXT
	);

	const reply = (result: BrowserViewportResult) => {
		ctx.send(client, {
			type: 'browser_viewport_result',
			...result,
			sessionId,
			requestId: message.requestId,
		});
	};

	if (!sessionId || !tab) {
		reply({ success: false, error: 'Missing sessionId or tab' });
		return;
	}
	if (presetSent && !preset) {
		reply({
			success: false,
			error: `Unknown viewport preset. Use one of: ${BROWSER_VIEWPORT_PRESETS.join(', ')}`,
		});
		return;
	}
	if (!ctx.callbacks.browserViewport) {
		reply({ success: false, error: 'Browser viewport not configured' });
		return;
	}

	ctx.callbacks
		.browserViewport({ sessionId, tab, ...(preset ? { preset } : {}) })
		.then((result) => reply(result))
		.catch((error) => {
			reply({
				success: false,
				error: `Failed to ${preset ? 'set' : 'read'} the viewport: ${
					error instanceof Error ? error.message : String(error)
				}`,
			});
		});
}

/**
 * Handle design_pick_command message - the Design Mode chips staged in an
 * agent's composer (`maestro-cli browser-picks`): list them, edit one's note, or
 * remove one by id. Nothing is decided here: the chips live in the renderer's
 * session store, so this validates the request and forwards it. Every outcome
 * is answered with the request id, because the CLI blocks on it.
 */
export function handleDesignPickCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const sendResult = (payload: Record<string, unknown>) => {
		ctx.send(client, {
			type: 'design_pick_command_result',
			...payload,
			requestId: message.requestId,
		});
	};

	const parsed = parseDesignPickCommandRequest(message as Record<string, unknown>);
	if (!parsed.ok) {
		sendResult({ success: false, error: parsed.error });
		return;
	}
	const request = parsed.request;
	logger.info(
		`[Web] Received design_pick_command: action=${request.action}, session=${request.sessionId}`,
		LOG_CONTEXT
	);

	if (!ctx.callbacks.getSessionDetail?.(request.sessionId)) {
		sendResult({ success: false, error: `Session not found: ${request.sessionId}` });
		return;
	}
	if (!ctx.callbacks.designPickCommand) {
		sendResult({ success: false, error: 'Browser Design Mode not configured' });
		return;
	}

	ctx.callbacks
		.designPickCommand(request)
		.then((result) => sendResult({ ...result }))
		.catch((error) => {
			const detail = error instanceof Error ? error.message : String(error);
			sendResult({ success: false, error: `Design Mode chip ${request.action} failed: ${detail}` });
		});
}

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

	if (!ctx.callbacks.openTerminalTab) {
		sendErrorResult('Terminal tab opening not configured');
		return;
	}

	ctx.callbacks
		.openTerminalTab(
			sessionId,
			{
				cwd: resolvedCwd,
				shell,
				name,
				command,
				...(rawInputRequired === true && { inputRequired: true }),
			},
			{ background }
		)
		.then((result) => {
			ctx.send(client, {
				type: 'open_terminal_tab_result',
				success: result.success,
				tabId: result.tabId,
				sessionId,
				background,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			sendErrorResult(`Failed to open terminal tab: ${error.message}`);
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
					...(callbackId ? { callbackId } : {}),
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
		.newAITabWithPrompt(sessionId, prompt, background, hidden, consultChain, routingField.routing)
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
				...(callbackId ? { callbackId } : {}),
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

	if (!ctx.callbacks.writeTerminalTab) {
		sendErrorResult('Terminal writes not configured');
		return;
	}

	try {
		const result = await ctx.callbacks.writeTerminalTab(sessionId, {
			tabRef: typeof rawTabRef === 'string' ? rawTabRef : undefined,
			data: rawData,
		});
		ctx.send(client, {
			type: 'write_terminal_tab_result',
			success: result.success,
			error: result.error,
			tabId: result.tabId,
			tabName: result.tabName,
			sessionId,
			requestId: message.requestId,
		});
	} catch (error) {
		sendErrorResult(
			`Failed to write to terminal tab: ${error instanceof Error ? error.message : String(error)}`
		);
	}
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

	if (!ctx.callbacks.readTerminalTab) {
		sendErrorResult('Terminal reads not configured');
		return;
	}

	try {
		const result = await ctx.callbacks.readTerminalTab(sessionId, {
			tabRef: typeof rawTabRef === 'string' ? rawTabRef : undefined,
			tail: typeof rawTail === 'number' ? Math.floor(rawTail) : undefined,
		});
		ctx.send(client, {
			type: 'read_terminal_tab_result',
			success: result.success,
			error: result.error,
			tabId: result.tabId,
			tabName: result.tabName,
			cwd: result.cwd,
			state: result.state,
			content: result.content,
			totalLines: result.totalLines,
			sessionId,
			requestId: message.requestId,
		});
	} catch (error) {
		sendErrorResult(
			`Failed to read terminal tab: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

/**
 * Handle list_terminal_tabs message - enumerate open desktop terminal tabs,
 * optionally scoped to one agent.
 */
export async function handleListTerminalTabs(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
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

	if (!ctx.callbacks.listTerminalTabs) {
		ctx.send(client, {
			type: 'list_terminal_tabs_result',
			success: false,
			error: 'Terminal tab listing not configured',
			requestId: message.requestId,
		});
		return;
	}

	try {
		const tabs = await ctx.callbacks.listTerminalTabs(sessionId);
		ctx.send(client, {
			type: 'list_terminal_tabs_result',
			success: true,
			tabs,
			requestId: message.requestId,
		});
	} catch (error) {
		ctx.send(client, {
			type: 'list_terminal_tabs_result',
			success: false,
			error: `Failed to list terminal tabs: ${
				error instanceof Error ? error.message : String(error)
			}`,
			requestId: message.requestId,
		});
	}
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

	if (!ctx.callbacks.openDocumentGraph) {
		sendErrorResult('Document graph opening not configured');
		return;
	}

	ctx.callbacks
		.openDocumentGraph({ sessionId, files, directory, focusPath })
		.then((success) => {
			ctx.send(client, {
				type: 'open_document_graph_result',
				success,
				sessionId,
				requestId: message.requestId,
			});
		})
		.catch((error) => {
			sendErrorResult(`Failed to open document graph: ${error.message}`);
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
			`Unknown surface "${surfaceName}". Valid surfaces: ${UI_SURFACES.map((s) => s.id).join(', ')}`
		);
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

	if (!ctx.callbacks.openModal) {
		sendResult(false, 'Opening modals is not configured');
		return;
	}

	ctx.callbacks
		.openModal({
			surface: surface.id,
			tab: tabId,
			subTab: subTabId,
			group: target.group,
			agent: target.agent,
		})
		.then((success) => sendResult(success, success ? undefined : 'Maestro window is not available'))
		.catch((error) => sendResult(false, `Failed to open ${surface.label}: ${error.message}`));
}
