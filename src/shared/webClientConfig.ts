/**
 * The config object the web server injects into every served page.
 *
 * `staticRoutes.ts` writes `window.__MAESTRO_CONFIG__` as one literal, and the
 * web-desktop shim (`src/web-desktop/electron-shim.ts`) reads it back to reach
 * the bridge. The global is declared here once so readers cannot drift apart on
 * its shape. Keep this in step with the literal in `staticRoutes.ts` - that is
 * the producer, and this is only its type.
 */

import type { WebActingUser } from './webLogin';

export interface MaestroWebClientConfig {
	/** Security token (UUID) - required in every API and WS URL. */
	securityToken: string;
	/** Session ID when the page targets one agent, else null. */
	sessionId: string | null;
	/** Tab ID when the page targets one tab, else null. */
	tabId: string | null;
	/** Base path for API requests, e.g. `/$TOKEN/api`. */
	apiBase: string;
	/** WebSocket path, e.g. `/$TOKEN/ws`. */
	wsUrl: string;
	/**
	 * Read-only token for the Concerto HTML document route. Optional so a page
	 * served by an older build still satisfies this type.
	 */
	concertoToken?: string;
	/**
	 * The Web Login account this page was served to, or `null` for the desktop
	 * and for every client when the gate is off. What the
	 * renderer draws as "signed in as". Optional so a page served by an older
	 * build still satisfies this type.
	 */
	webLoginUser?: WebActingUser | null;
	/**
	 * Whether the `webLogin` Encore flag was on when the page was served. The
	 * renderer needs this alongside `webLoginUser` because they answer different
	 * questions: no user with the gate ON cannot happen for a served page (the
	 * index redirects to the form), and no user with it OFF is the feature
	 * simply not in use.
	 */
	webLoginRequired?: boolean;
}

/** Reconcile browser-held work with the main process after bridge recovery. */
export const WEB_BRIDGE_RECONCILE_EVENT = 'maestro:webBridgeReconcile';

declare global {
	interface Window {
		__MAESTRO_CONFIG__?: MaestroWebClientConfig;
	}
}
