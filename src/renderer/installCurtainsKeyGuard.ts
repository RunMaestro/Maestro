/**
 * Side-effect module: install the Curtains keyboard guard before anything else
 * in the app window can add a keydown listener. MainAppRoot imports it FIRST,
 * because capture listeners on `window` run in the order they were added and
 * the guard has to see a keystroke before the layer stack and the shortcuts
 * do. See `installCurtainsKeyGuard` in services/curtains.ts.
 */

import { installCurtainsKeyGuard } from './services/curtains';

declare global {
	interface Window {
		__maestroCurtainsKeyGuard?: () => void;
	}
}

// Once per document: a hot reload re-runs this module, and two guards would
// each raise the curtain on the same Enter.
if (typeof window !== 'undefined' && !window.__maestroCurtainsKeyGuard) {
	window.__maestroCurtainsKeyGuard = installCurtainsKeyGuard(window);
}
