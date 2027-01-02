import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { createRendererBridge } from './remoteRequest';
import {
	TAB_CONTEXT_OP_REPLY_MS,
	normalizeTabContextOpResult,
	type TabContextOp,
	type TabContextOpRequest,
	type TabContextOpResult,
} from '../../../shared/tabContextOps';

/** The renderer channel each operation is forwarded on. */
const RENDERER_CHANNELS: Record<TabContextOp, string> = {
	compact: 'remote:summarizeContext',
	merge: 'remote:mergeContext',
	transfer: 'remote:transferContext',
	continuity: 'remote:continuityPreview',
};

/**
 * Forward the AI tab overlay menu's context operations (Compact, Merge Into,
 * Send to Agent) and the read-only continuity preview to the renderer that
 * owns the source agent, which runs the menu's own handlers and answers with a
 * structured result.
 */
export function registerContextOpsCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'getMainWindow' | 'getWindowForSession'>
): void {
	const { getMainWindow, getWindowForSession } = deps;

	server.registerCallbacks({
		tabContextOp: (request: TabContextOpRequest) => {
			const bridge = createRendererBridge(
				() => getWindowForSession?.(request.sessionId) ?? getMainWindow()
			);
			const budgetMs = TAB_CONTEXT_OP_REPLY_MS[request.op];
			// A miss RESOLVES, flagged `timedOut`, rather than reading as a failure:
			// the renderer may still be summarizing, and the caller must be able to
			// tell "still running" from "refused".
			return bridge.request<TabContextOpResult>(
				`context ${request.op}`,
				RENDERER_CHANNELS[request.op],
				{
					unavailableFallback: { success: false, error: 'Maestro window is not available' },
					fallback: {
						success: false,
						timedOut: true,
						error: `Maestro did not finish the context ${request.op} within ${Math.round(budgetMs / 1000)}s; it may still be running`,
					},
					parse: normalizeTabContextOpResult,
					timeoutMs: budgetMs,
					args: [request],
				}
			);
		},
	});
}
