import type { BrowserWindow } from 'electron';
import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createRendererBridge } from './remoteRequest';
import {
	normalizeNavigateResult,
	type NavigateRequest,
	type NavigateResult,
} from '../../../shared/interfaceNavigation';

/** A walk or a filter is a store write in the renderer; 5s matches the tab channels. */
const NAVIGATE_TIMEOUT_MS = 5000;

/**
 * Send one `navigate_command` to a window and read where it landed. The one
 * requester behind `maestro-cli nav` (the primary window) and the voice
 * Operator (the window that owns the voice session), so both reach the
 * renderer the same way.
 */
export function createNavigateRequester(
	getWindow: () => BrowserWindow | null
): (request: NavigateRequest) => Promise<NavigateResult> {
	const bridge = createRendererBridge(getWindow);
	return (request) =>
		bridge.request<NavigateResult>('navigateCommand', 'remote:navigateCommand', {
			args: [request],
			timeoutMs: NAVIGATE_TIMEOUT_MS,
			unavailableFallback: { success: false, error: 'Maestro window is not available' },
			fallback: { success: false, error: 'Maestro did not answer the navigate request' },
			parse: normalizeNavigateResult,
		});
}

/** `maestro-cli nav` is a round trip to the PRIMARY window, which owns the Left Bar. */
export function registerNavigateCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow'>
): void {
	server.registerCallbacks({ navigateCommand: createNavigateRequester(deps.getMainWindow) });
}
