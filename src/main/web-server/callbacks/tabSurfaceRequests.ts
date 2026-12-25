/**
 * The tab requests `maestro-cli` sends to a renderer (open-browser,
 * close-browser, open-terminal, send-terminal, tab close), as functions over a
 * bridge. Their own module, free of Electron and Coworking imports, so the
 * voice Operator sends exactly these requests without pulling in the web
 * server's callback modules.
 */

import type { RendererBridge } from './remoteRequest';

/** Renderer acks with `{ success, tabId?, error? }`; older bare booleans stay supported. */
function parseOpenTabReply(result: unknown): OpenTabReply {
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

/** What opening a tab answers: whether it opened, the new tab's id, or why it did not. */
export interface OpenTabReply {
	success: boolean;
	tabId?: string;
	error?: string;
}

/** Settings for a new terminal tab, as `maestro-cli open-terminal` takes them. */
export interface OpenTerminalTabConfig {
	cwd?: string;
	shell?: string;
	name?: string | null;
	command?: string;
	inputRequired?: boolean;
}

/** What writing to a terminal tab answers. */
export interface WriteTerminalTabReply {
	success: boolean;
	error?: string;
	tabId?: string;
	tabName?: string;
}

/**
 * The tab requests behind `maestro-cli open-browser`, `open-terminal`,
 * `send-terminal`, and `close-browser`, bound to one window. Exported so the
 * voice Operator sends exactly the requests the CLI does.
 */
export function createTabSurfaceRequests(bridge: RendererBridge) {
	return {
		openBrowserTab: (sessionId: string, url: string, options?: { background?: boolean }) =>
			bridge.request<OpenTabReply>('openBrowserTab', 'remote:openBrowserTab', {
				fallback: { success: false },
				parse: parseOpenTabReply,
				timeoutMs: 5000,
				timeoutLogDetail: `for session ${sessionId}`,
				send: (win, responseChannel) =>
					win.webContents.send('remote:openBrowserTab', sessionId, url, responseChannel, {
						background: options?.background === true,
					}),
			}),

		closeBrowserTab: (tabId: string) =>
			bridge.request<boolean>('closeBrowserTab', 'remote:closeBrowserTab', {
				args: [tabId],
				fallback: false,
				parse: (r) => r === true,
				timeoutMs: 5000,
				timeoutLogDetail: `for tab ${tabId}`,
			}),

		openTerminalTab: (
			sessionId: string,
			config: OpenTerminalTabConfig,
			options?: { background?: boolean }
		) =>
			bridge.request<OpenTabReply>('openTerminalTab', 'remote:openTerminalTab', {
				fallback: { success: false },
				parse: parseOpenTabReply,
				timeoutMs: 5000,
				timeoutLogDetail: `for session ${sessionId}`,
				send: (win, responseChannel) =>
					win.webContents.send('remote:openTerminalTab', sessionId, config, responseChannel, {
						background: options?.background === true,
					}),
			}),

		writeTerminalTab: (sessionId: string, payload: { tabRef?: string; data: string }) =>
			bridge.request<WriteTerminalTabReply>('writeTerminalTab', 'remote:writeTerminalTab', {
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
	};
}

/**
 * Close one AI tab the way its close button does (`maestro-cli tab close`).
 * Exported so the voice Operator's "close tab" sends the same request.
 */
export function requestCloseAiTab(
	bridge: RendererBridge,
	sessionId: string,
	tabId: string
): Promise<boolean> {
	return bridge.request<boolean>('closeTab', 'remote:closeTab', {
		args: [sessionId, tabId],
		fallback: false,
		parse: (raw) => raw === true,
		timeoutMs: 3000,
	});
}
