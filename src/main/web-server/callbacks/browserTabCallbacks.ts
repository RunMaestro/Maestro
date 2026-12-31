import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import type {
	TerminalTabInfo,
	ReadTerminalTabResult,
	PickBrowserElementRequest,
	PickBrowserElementResult,
	BrowserViewportRequest,
	BrowserViewportResult,
} from '../types';
import type { MentionRouting } from '../../../shared/crossAgentContext';
import { coworkingRegistry, type CoworkingRegistry } from '../../coworking/coworking-registry';
import { runHostBrowserOp } from '../../coworking/coworking-tools';
import { requestNewAITabWithPrompt } from '../../utils/new-ai-tab-request';
import { createRendererBridge } from './remoteRequest';
import {
	readBrowserPickTarget,
	type BrowserOp,
	type BrowserOpResult,
} from '../../../shared/coworkingBrowser';
import { parseBrowserViewportPreset } from '../../../shared/browserViewport';
import {
	normalizeDesignPickCommandResult,
	type DesignPickCommandRequest,
	type DesignPickCommandResult,
} from '../../../shared/designPickCommands';

/** A Coworking public id (`browser:3`), as opposed to a renderer tab id. */
const COWORKING_BROWSER_ID = /^browser:\d+$/;

/**
 * The renderer tab id a host verb's `tab` argument names: either the tab id
 * `open-browser` returned, which the renderer checks against `sessionId`, or a
 * Coworking id, which only resolves while Coworking is on and the tab is visible
 * to agents (the same rule the agent tools obey).
 */
function resolveBrowserTabRef(
	registry: CoworkingRegistry,
	sessionId: string,
	tab: string
): { ok: true; tabId: string } | { ok: false; error: string } {
	const tabId = tab.trim();
	if (!COWORKING_BROWSER_ID.test(tabId)) return { ok: true, tabId };
	const uuid = registry.resolveBrowserTabUuidForSession(sessionId, tabId);
	if (uuid) return { ok: true, tabId: uuid };
	return {
		ok: false,
		error: `No browser tab ${tabId} in this agent. Coworking ids need Coworking on and the tab visible to agents; pass the tab id from open-browser instead.`,
	};
}

/**
 * Design Mode by selector or by region (`maestro-cli browser-pick`). Resolves
 * the tab the caller named, then runs the host-only `pick` op through the
 * Coworking browser resolver, so the CLI reaches the same renderer code (handle
 * resolution, mounting a kept-alive tab, the composer delivery) as a click or a
 * drag.
 *
 * `tab` is named as `resolveBrowserTabRef()` reads it.
 */
export async function pickBrowserElement(
	request: PickBrowserElementRequest,
	deps: {
		registry?: CoworkingRegistry;
		run?: (sessionId: string, tabUuid: string, op: BrowserOp) => Promise<BrowserOpResult>;
	} = {}
): Promise<PickBrowserElementResult> {
	const registry = deps.registry ?? coworkingRegistry;
	const run = deps.run ?? runHostBrowserOp;
	const target = readBrowserPickTarget(request);
	if (!target.ok) return { success: false, error: target.error, screenshot: false };

	const resolved = resolveBrowserTabRef(registry, request.sessionId, request.tab);
	if (!resolved.ok) return { success: false, error: resolved.error, screenshot: false };
	const tabId = resolved.tabId;

	const op: BrowserOp = {
		kind: 'pick',
		...target.target,
		...(request.note ? { note: request.note } : {}),
		background: request.background === true,
		...(request.queue === true ? { queue: true } : {}),
		...(request.aiTabId ? { aiTabId: request.aiTabId } : {}),
	};
	// The resolver rejects with the renderer's message when the op fails (tab
	// not live, no element matches the selector, no part of the region is on
	// screen, no AI tab to take it).
	let result: BrowserOpResult;
	try {
		result = await run(request.sessionId, tabId, op);
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : String(error),
			tabId,
			screenshot: false,
		};
	}
	const browserId = registry.getBrowserIdForTab(request.sessionId, tabId) ?? undefined;
	return {
		success: result.ok,
		...(result.ok ? {} : { error: result.content || 'Browser pick failed' }),
		tabId,
		...(browserId ? { browserId } : {}),
		...(result.ok && result.content ? { text: result.content } : {}),
		screenshot: !!result.dataUrl,
		...(result.aiTabId ? { aiTabId: result.aiTabId } : {}),
		...(result.ok && result.pickId ? { pickId: result.pickId } : {}),
		...(result.ok && result.queueItemId ? { queueItemId: result.queueItemId } : {}),
	};
}

/**
 * Set or read a browser tab's viewport preset (`maestro-cli browser-viewport`).
 * Resolves the tab the caller named, then runs the host-only `viewport` op
 * through the Coworking browser resolver, so the CLI reaches the same store
 * write the toolbar's viewport control ends in. The renderer needs no live
 * webview for it, so it works for a tab that is not on screen.
 *
 * The result always names the preset the tab shows after the call and the one it
 * showed before, so a write is its own read, and the previous value is the undo.
 */
export async function browserViewport(
	request: BrowserViewportRequest,
	deps: {
		registry?: CoworkingRegistry;
		run?: (sessionId: string, tabUuid: string, op: BrowserOp) => Promise<BrowserOpResult>;
	} = {}
): Promise<BrowserViewportResult> {
	const registry = deps.registry ?? coworkingRegistry;
	const run = deps.run ?? runHostBrowserOp;

	const resolved = resolveBrowserTabRef(registry, request.sessionId, request.tab);
	if (!resolved.ok) return { success: false, error: resolved.error };
	const tabId = resolved.tabId;

	const op: BrowserOp = { kind: 'viewport', ...(request.preset ? { preset: request.preset } : {}) };
	// The resolver rejects with the renderer's message when the op fails (the tab
	// is not in this agent, or was closed or hidden from agents meanwhile).
	let result: BrowserOpResult;
	try {
		result = await run(request.sessionId, tabId, op);
	} catch (error) {
		return { success: false, error: error instanceof Error ? error.message : String(error), tabId };
	}
	const preset = parseBrowserViewportPreset(result.viewportPreset);
	const previous = parseBrowserViewportPreset(result.previousViewportPreset);
	if (!result.ok || !preset || !previous) {
		return {
			success: false,
			error: result.ok
				? "Maestro did not report the tab's viewport"
				: result.content || 'Browser viewport failed',
			tabId,
		};
	}
	const browserId = registry.getBrowserIdForTab(request.sessionId, tabId) ?? undefined;
	return { success: true, tabId, ...(browserId ? { browserId } : {}), preset, previous };
}

/** Renderer acks with `{ success, tabId? }`; older bare booleans stay supported. */
function parseOpenTabReply(result: unknown): { success: boolean; tabId?: string; error?: string } {
	if (typeof result === 'object' && result !== null) {
		const r = result as { success?: unknown; tabId?: unknown; error?: unknown };
		return {
			success: r.success === true,
			tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
			...(typeof r.error === 'string' && { error: r.error }),
		};
	}
	return { success: result === true };
}

export function registerBrowserTabCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'getWindowForSession'>
): void {
	const { getMainWindow, getWindowForSession } = deps;
	const mainBridge = createRendererBridge(getMainWindow);

	server.registerCallbacks({
		openBrowserTab: (sessionId: string, url: string, options?: { background?: boolean }) =>
			mainBridge.request<{ success: boolean; tabId?: string }>(
				'openBrowserTab',
				'remote:openBrowserTab',
				{
					fallback: { success: false },
					parse: parseOpenTabReply,
					timeoutMs: 5000,
					timeoutLogDetail: `for session ${sessionId}`,
					send: (win, responseChannel) =>
						win.webContents.send('remote:openBrowserTab', sessionId, url, responseChannel, {
							background: options?.background === true,
						}),
				}
			),

		closeBrowserTab: (tabId: string) =>
			mainBridge.request<boolean>('closeBrowserTab', 'remote:closeBrowserTab', {
				args: [tabId],
				fallback: false,
				parse: (r) => r === true,
				timeoutMs: 5000,
				timeoutLogDetail: `for tab ${tabId}`,
			}),

		pickBrowserElement: (request) => pickBrowserElement(request),

		browserViewport: (request) => browserViewport(request),

		// Design Mode chip verbs go to the window that owns the agent, whose composer draws them.
		designPickCommand: (request: DesignPickCommandRequest) =>
			createRendererBridge(
				() => getWindowForSession?.(request.sessionId) ?? getMainWindow()
			).request<DesignPickCommandResult>('designPickCommand', 'remote:designPickCommand', {
				args: [request],
				fallback: { success: false, error: 'Maestro did not answer the Design Mode chip request' },
				unavailableFallback: { success: false, error: 'Maestro window is not available' },
				parse: normalizeDesignPickCommandResult,
				timeoutMs: 3000,
			}),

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
		) =>
			mainBridge.request<{ success: boolean; tabId?: string; error?: string }>(
				'openTerminalTab',
				'remote:openTerminalTab',
				{
					fallback: { success: false },
					parse: parseOpenTabReply,
					timeoutMs: 5000,
					timeoutLogDetail: `for session ${sessionId}`,
					send: (win, responseChannel) =>
						win.webContents.send('remote:openTerminalTab', sessionId, config, responseChannel, {
							background: options?.background === true,
						}),
				}
			),

		writeTerminalTab: (sessionId: string, payload: { tabRef?: string; data: string }) =>
			mainBridge.request<{
				success: boolean;
				error?: string;
				tabId?: string;
				tabName?: string;
			}>('writeTerminalTab', 'remote:writeTerminalTab', {
				args: [sessionId, payload],
				fallback: { success: false },
				unavailableFallback: { success: false, error: 'Desktop window not available' },
				timeoutFallback: { success: false, error: 'Timed out waiting for the desktop app' },
				// Longer than the other remote channels: the renderer may spend up
				// to 4s waiting for a lazily-spawned PTY before it can write.
				timeoutMs: 8000,
				timeoutLogDetail: `for session ${sessionId}`,
				parse: (result) => {
					if (typeof result === 'object' && result !== null) {
						const r = result as {
							success?: unknown;
							error?: unknown;
							tabId?: unknown;
							tabName?: unknown;
						};
						return {
							success: r.success === true,
							error: typeof r.error === 'string' ? r.error : undefined,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
							tabName: typeof r.tabName === 'string' ? r.tabName : undefined,
						};
					}
					return { success: result === true };
				},
			}),

		readTerminalTab: (sessionId: string, payload: { tabRef?: string; tail?: number }) =>
			mainBridge.request<ReadTerminalTabResult>('readTerminalTab', 'remote:readTerminalTab', {
				args: [sessionId, payload],
				fallback: { success: false, error: 'Malformed response from the desktop app' },
				unavailableFallback: { success: false, error: 'Desktop window not available' },
				timeoutFallback: { success: false, error: 'Timed out waiting for the desktop app' },
				timeoutMs: 5000,
				timeoutLogDetail: `for session ${sessionId}`,
				parse: (result) => {
					if (typeof result === 'object' && result !== null) {
						const r = result as Record<string, unknown>;
						return {
							success: r.success === true,
							error: typeof r.error === 'string' ? r.error : undefined,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
							tabName: typeof r.tabName === 'string' ? r.tabName : undefined,
							cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
							state: typeof r.state === 'string' ? r.state : undefined,
							content: typeof r.content === 'string' ? r.content : undefined,
							totalLines: typeof r.totalLines === 'number' ? r.totalLines : undefined,
						};
					}
					return { success: false, error: 'Malformed response from the desktop app' };
				},
			}),

		listTerminalTabs: (sessionId?: string) =>
			mainBridge.request<TerminalTabInfo[]>('listTerminalTabs', 'remote:listTerminalTabs', {
				args: [sessionId],
				fallback: [],
				parse: (result) => (Array.isArray(result) ? (result as TerminalTabInfo[]) : []),
				timeoutMs: 5000,
			}),

		// One implementation, shared with a fired Prompt Link: see
		// utils/new-ai-tab-request.ts.
		newAITabWithPrompt: async (
			sessionId: string,
			prompt: string,
			background?: boolean,
			hidden?: boolean,
			mentionRouting?: MentionRouting,
			control?: import('../../../shared/pianola/pianola-dispatch').PianolaNewTabControl,
			quietCompletion?: boolean,
			fromSessionId?: string
		) =>
			requestNewAITabWithPrompt(getMainWindow, sessionId, prompt, background, {
				hidden,
				mentionRouting,
				control,
				quietCompletion,
				fromSessionId,
			}),
	});
}
