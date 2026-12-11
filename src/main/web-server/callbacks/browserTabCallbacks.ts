import { randomUUID } from 'crypto';
import { ipcMain } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import type { ConsultChain } from '../../../shared/consultBudget';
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
import { requestFromRenderer } from './remoteRequest';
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

export function registerBrowserTabCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'getWindowForSession'>
): void {
	const { getMainWindow, getWindowForSession } = deps;

	server.setOpenBrowserTabCallback(
		async (sessionId: string, url: string, options?: { background?: boolean }) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for openBrowserTab', 'WebServer');
				return { success: false };
			}

			// Request-response: wait for the renderer to confirm the tab was
			// actually created before telling the CLI the call succeeded.
			return new Promise<{ success: boolean; tabId?: string }>((resolve) => {
				const responseChannel = `remote:openBrowserTab:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					// Renderer acks with `{ success, tabId? }`; older renderers that
					// still send a bare boolean stay supported.
					if (typeof result === 'object' && result !== null) {
						const r = result as { success?: unknown; tabId?: unknown };
						resolve({
							success: r.success === true,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
						});
						return;
					}
					resolve({ success: result === true });
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for openBrowserTab', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false });
					return;
				}
				mainWindow.webContents.send('remote:openBrowserTab', sessionId, url, responseChannel, {
					background: options?.background === true,
				});

				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(`openBrowserTab callback timed out for session ${sessionId}`, 'WebServer');
					resolve({ success: false });
				}, 5000);
			});
		}
	);

	server.setCloseBrowserTabCallback(async (tabId: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for closeBrowserTab', 'WebServer');
			return false;
		}

		return new Promise<boolean>((resolve) => {
			const responseChannel = `remote:closeBrowserTab:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(result === true);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for closeBrowserTab', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve(false);
				return;
			}
			mainWindow.webContents.send('remote:closeBrowserTab', tabId, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn(`closeBrowserTab callback timed out for tab ${tabId}`, 'WebServer');
				resolve(false);
			}, 5000);
		});
	});

	server.setPickBrowserElementCallback((request) => pickBrowserElement(request));

	server.setBrowserViewportCallback((request) => browserViewport(request));

	// Design Mode chip verbs are a ROUND TRIP: the caller is told which chips
	// wait in the composer, or which one it took off. The chips are renderer
	// state, so the request goes to the window that owns the agent, the one
	// whose composer draws them.
	server.setDesignPickCommandCallback(async (request: DesignPickCommandRequest) => {
		const targetWindow = getWindowForSession?.(request.sessionId) ?? getMainWindow();
		if (!targetWindow || !isWebContentsAvailable(targetWindow)) {
			logger.warn('No window is available for designPickCommand', 'WebServer');
			return { success: false, error: 'Maestro window is not available' };
		}
		return requestFromRenderer<DesignPickCommandResult>(targetWindow, 'remote:designPickCommand', {
			fallback: { success: false, error: 'Maestro did not answer the Design Mode chip request' },
			parse: normalizeDesignPickCommandResult,
			args: [request],
		});
	});

	server.setOpenTerminalTabCallback(
		async (
			sessionId: string,
			config: {
				cwd?: string;
				shell?: string;
				name?: string | null;
				command?: string;
				inputRequired?: boolean;
			},
			options?: { background?: boolean }
		) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for openTerminalTab', 'WebServer');
				return { success: false };
			}

			return new Promise<{ success: boolean; tabId?: string }>((resolve) => {
				const responseChannel = `remote:openTerminalTab:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					// Renderer acks with `{ success, tabId? }`; older renderers that
					// still send a bare boolean stay supported.
					if (typeof result === 'object' && result !== null) {
						const r = result as { success?: unknown; tabId?: unknown };
						resolve({
							success: r.success === true,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
						});
						return;
					}
					resolve({ success: result === true });
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for openTerminalTab', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false });
					return;
				}
				mainWindow.webContents.send('remote:openTerminalTab', sessionId, config, responseChannel, {
					background: options?.background === true,
				});

				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(`openTerminalTab callback timed out for session ${sessionId}`, 'WebServer');
					resolve({ success: false });
				}, 5000);
			});
		}
	);

	server.setWriteTerminalTabCallback(
		async (sessionId: string, payload: { tabRef?: string; data: string }) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for writeTerminalTab', 'WebServer');
				return { success: false, error: 'Desktop window not available' };
			}

			return new Promise<{
				success: boolean;
				error?: string;
				tabId?: string;
				tabName?: string;
			}>((resolve) => {
				const responseChannel = `remote:writeTerminalTab:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					if (typeof result === 'object' && result !== null) {
						const r = result as {
							success?: unknown;
							error?: unknown;
							tabId?: unknown;
							tabName?: unknown;
						};
						resolve({
							success: r.success === true,
							error: typeof r.error === 'string' ? r.error : undefined,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
							tabName: typeof r.tabName === 'string' ? r.tabName : undefined,
						});
						return;
					}
					resolve({ success: result === true });
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for writeTerminalTab', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Desktop window not available' });
					return;
				}
				mainWindow.webContents.send('remote:writeTerminalTab', sessionId, payload, responseChannel);

				// Longer than the other remote channels: the renderer may spend up
				// to 4s waiting for a lazily-spawned PTY before it can write.
				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(`writeTerminalTab callback timed out for session ${sessionId}`, 'WebServer');
					resolve({ success: false, error: 'Timed out waiting for the desktop app' });
				}, 8000);
			});
		}
	);

	server.setReadTerminalTabCallback(
		async (sessionId: string, payload: { tabRef?: string; tail?: number }) => {
			const mainWindow = getMainWindow();
			if (!mainWindow) {
				logger.warn('mainWindow is null for readTerminalTab', 'WebServer');
				return { success: false, error: 'Desktop window not available' };
			}

			return new Promise<ReadTerminalTabResult>((resolve) => {
				const responseChannel = `remote:readTerminalTab:response:${randomUUID()}`;
				let resolved = false;

				const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
					if (resolved) return;
					resolved = true;
					clearTimeout(timeoutId);
					if (typeof result === 'object' && result !== null) {
						const r = result as Record<string, unknown>;
						resolve({
							success: r.success === true,
							error: typeof r.error === 'string' ? r.error : undefined,
							tabId: typeof r.tabId === 'string' ? r.tabId : undefined,
							tabName: typeof r.tabName === 'string' ? r.tabName : undefined,
							cwd: typeof r.cwd === 'string' ? r.cwd : undefined,
							state: typeof r.state === 'string' ? r.state : undefined,
							content: typeof r.content === 'string' ? r.content : undefined,
							totalLines: typeof r.totalLines === 'number' ? r.totalLines : undefined,
						});
						return;
					}
					resolve({ success: false, error: 'Malformed response from the desktop app' });
				};

				ipcMain.once(responseChannel, handleResponse);
				if (!isWebContentsAvailable(mainWindow)) {
					logger.warn('webContents is not available for readTerminalTab', 'WebServer');
					ipcMain.removeListener(responseChannel, handleResponse);
					resolve({ success: false, error: 'Desktop window not available' });
					return;
				}
				mainWindow.webContents.send('remote:readTerminalTab', sessionId, payload, responseChannel);

				const timeoutId = setTimeout(() => {
					if (resolved) return;
					resolved = true;
					ipcMain.removeListener(responseChannel, handleResponse);
					logger.warn(`readTerminalTab callback timed out for session ${sessionId}`, 'WebServer');
					resolve({ success: false, error: 'Timed out waiting for the desktop app' });
				}, 5000);
			});
		}
	);

	server.setListTerminalTabsCallback(async (sessionId?: string) => {
		const mainWindow = getMainWindow();
		if (!mainWindow) {
			logger.warn('mainWindow is null for listTerminalTabs', 'WebServer');
			return [];
		}

		return new Promise<TerminalTabInfo[]>((resolve) => {
			const responseChannel = `remote:listTerminalTabs:response:${randomUUID()}`;
			let resolved = false;

			const handleResponse = (_event: Electron.IpcMainEvent, result: unknown) => {
				if (resolved) return;
				resolved = true;
				clearTimeout(timeoutId);
				resolve(Array.isArray(result) ? (result as TerminalTabInfo[]) : []);
			};

			ipcMain.once(responseChannel, handleResponse);
			if (!isWebContentsAvailable(mainWindow)) {
				logger.warn('webContents is not available for listTerminalTabs', 'WebServer');
				ipcMain.removeListener(responseChannel, handleResponse);
				resolve([]);
				return;
			}
			mainWindow.webContents.send('remote:listTerminalTabs', sessionId, responseChannel);

			const timeoutId = setTimeout(() => {
				if (resolved) return;
				resolved = true;
				ipcMain.removeListener(responseChannel, handleResponse);
				logger.warn('listTerminalTabs callback timed out', 'WebServer');
				resolve([]);
			}, 5000);
		});
	});

	// One implementation, shared with a fired Prompt Link: see
	// utils/new-ai-tab-request.ts.
	server.setNewAITabWithPromptCallback(
		async (
			sessionId: string,
			prompt: string,
			background?: boolean,
			hidden?: boolean,
			consultChain?: ConsultChain,
			mentionRouting?: MentionRouting,
			control?: import('../../../shared/pianola/pianola-dispatch').PianolaNewTabControl
		) =>
			requestNewAITabWithPrompt(getMainWindow, sessionId, prompt, background, {
				hidden,
				consultChain,
				mentionRouting,
				control,
			})
	);
}
