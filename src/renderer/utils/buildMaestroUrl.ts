/**
 * Builds a runmaestro.ai URL with the user's current theme as a query parameter.
 * The website reads ?theme=<themeId> on mount and applies it immediately.
 */

import { useSettingsStore } from '../stores/settingsStore';
import { THEMES } from '../../shared/themes';

/**
 * The live privacy page. Every Privacy entry point (About modal, Settings ->
 * About, command palette) opens this URL rather than a bundled copy, so the
 * app always shows the current text.
 */
export const MAESTRO_PRIVACY_URL = 'https://runmaestro.ai/privacy/';

/** The project website, Discord invite, and documentation home. */
export const MAESTRO_WEBSITE_URL = 'https://runmaestro.ai/';
export const MAESTRO_DISCORD_URL = 'https://runmaestro.ai/discord';
export const MAESTRO_DOCS_URL = 'https://docs.runmaestro.ai/';

/** The swag shop, where every item is sold at cost. */
export const MAESTRO_SWAG_URL = 'https://runmaestro.ai/swag/';

export function buildMaestroUrl(base: string): string {
	const themeId = useSettingsStore.getState().activeThemeId;
	const url = new URL(base);
	if (themeId && themeId !== 'custom') {
		url.searchParams.set('theme', themeId);
	} else {
		const theme = THEMES[themeId];
		if (theme?.mode) {
			url.searchParams.set('theme', theme.mode === 'light' ? 'light' : 'dark');
		}
	}
	return url.toString();
}
