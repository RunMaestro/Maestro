/**
 * Browser and tab-behavior settings slice for settingsStore (in-app browser
 * behavior, tab keep-alive, tab naming, and where new tabs of each type get
 * inserted).
 */

import type { StateCreator } from 'zustand';
import type { SettingsStore } from './settingsStore';
import { DEFAULT_BROWSER_TAB_URL } from '../utils/browserTabPersistence';
import {
	asBoolean,
	asEnum,
	createPersistedSettings,
	persistedSetting,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

const TAB_PLACEMENTS = ['end', 'after-current'] as const;
type TabPlacement = (typeof TAB_PLACEMENTS)[number];
const hydrateTabPlacement = asEnum(TAB_PLACEMENTS);

const browserTabsSettings = createPersistedSettings({
	showBrowserTabDomain: true,
	showTabCountBadge: true,
	tabBarWheelScroll: persistedSetting(true, { hydrate: asBoolean }),
	useSystemBrowser: false,
	// Blank by default: a new browser tab is opened to go SOMEWHERE, and the caret
	// lands in the address bar ready for it. Users who want a landing page set one in Settings.
	browserHomeUrl: DEFAULT_BROWSER_TAB_URL,
	htmlDoubleClickOpensInBrowser: false,
	browserTabKeepAlive: persistedSetting<'off' | 'recent' | 'all'>('off'),
	browserTabKeepAliveLimit: persistedSetting(10, {
		sanitize: (value) => Math.max(1, Math.floor(value) || 1),
	}),
	// On: Design Mode folds the Left Bar and Right Bar away while it is up so the
	// page does not trip its mobile breakpoint on a laptop screen.
	designModeCollapsePanels: persistedSetting(true, { hydrate: asBoolean }),
	automaticTabNamingEnabled: true,
	// Off: an auto-generated name is kept whole and the tab strip shows all of it.
	shortenLongTabNames: persistedSetting(false, { hydrate: asBoolean }),
	newTabPlacement: persistedSetting<TabPlacement>('end', { hydrate: hydrateTabPlacement }),
	newBrowserTabPlacement: persistedSetting<TabPlacement>('after-current', {
		hydrate: hydrateTabPlacement,
	}),
	newTerminalPlacement: persistedSetting<TabPlacement>('after-current', {
		hydrate: hydrateTabPlacement,
	}),
	openedFilePlacement: persistedSetting<TabPlacement>('after-current', {
		hydrate: hydrateTabPlacement,
	}),
	fileTabAutoRefreshEnabled: false,
});

export type BrowserTabsState = PersistedState<typeof browserTabsSettings.specs>;
export type BrowserTabsActions = PersistedActions<typeof browserTabsSettings.specs>;
export type BrowserTabsSlice = BrowserTabsState & BrowserTabsActions;

export const createBrowserTabsSlice: StateCreator<SettingsStore, [], [], BrowserTabsSlice> = (
	set
) => browserTabsSettings.buildSlice(set);

/** Mutates `patch` in place with any persisted Browser/Tabs fields found in `allSettings`. */
export function hydrateBrowserTabsSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<BrowserTabsState>
): void {
	browserTabsSettings.hydrate(allSettings, patch);
}
