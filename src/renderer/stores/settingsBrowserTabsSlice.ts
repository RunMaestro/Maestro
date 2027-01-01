/**
 * Browser and tab-behavior settings slice for settingsStore (in-app browser
 * behavior, tab keep-alive, tab naming, and where new tabs of each type get
 * inserted).
 */

import type { StateCreator } from 'zustand';
import type { SettingsStore } from './settingsStore';
import { DEFAULT_BROWSER_TAB_URL } from '../utils/browserTabPersistence';
import {
	DEFAULT_SELF_IMPROVE_MAX_REFINEMENTS,
	DEFAULT_SELF_IMPROVE_MODE,
	MAX_SELF_IMPROVE_REFINEMENTS,
	type SelfImproveMode,
} from '../../shared/selfImprove';
import { DEFAULT_WORKING_FOLDER } from '../../shared/quickAgentDefaults';
import {
	asBoolean,
	asEnum,
	createPersistedSettings,
	persistedSetting,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

const SELF_IMPROVE_MODES = ['off', 'learn', 'verify-and-learn', 'polish-until-great'] as const;
const hydrateSelfImproveMode = asEnum(SELF_IMPROVE_MODES);

const TAB_PLACEMENTS = ['end', 'after-current'] as const;
type TabPlacement = (typeof TAB_PLACEMENTS)[number];
const hydrateTabPlacement = asEnum(TAB_PLACEMENTS);

export const BROWSER_TAB_KEEP_ALIVE_MODES = ['idle', 'off', 'recent', 'all'] as const;
export type BrowserTabKeepAliveMode = (typeof BROWSER_TAB_KEEP_ALIVE_MODES)[number];
const hydrateBrowserTabKeepAlive = asEnum(BROWSER_TAB_KEEP_ALIVE_MODES);
export const DEFAULT_BROWSER_TAB_KEEP_ALIVE_IDLE_MINUTES = 15;

const browserTabsSettings = createPersistedSettings({
	showBrowserTabDomain: true,
	showTabCountBadge: true,
	tabBarWheelScroll: persistedSetting(true, { hydrate: asBoolean }),
	useSystemBrowser: false,
	shareBrowserSession: persistedSetting(true, { hydrate: asBoolean }),
	selfImproveMode: persistedSetting<SelfImproveMode>(DEFAULT_SELF_IMPROVE_MODE, {
		hydrate: hydrateSelfImproveMode,
	}),
	selfImproveMaxRefinements: persistedSetting(DEFAULT_SELF_IMPROVE_MAX_REFINEMENTS, {
		sanitize: (value) =>
			Math.max(0, Math.min(MAX_SELF_IMPROVE_REFINEMENTS, Math.round(Number(value) || 0))),
	}),
	defaultWorkingFolder: persistedSetting(DEFAULT_WORKING_FOLDER, {
		hydrate: (value) =>
			typeof value === 'string' && value.trim() ? value : DEFAULT_WORKING_FOLDER,
	}),
	lastUsedAgentId: persistedSetting<string | null>(null, {
		hydrate: (value) => (value === null || typeof value === 'string' ? value : null),
	}),
	// Blank by default: a new browser tab is opened to go SOMEWHERE, and the caret
	// lands in the address bar ready for it. Users who want a landing page set one in Settings.
	browserHomeUrl: DEFAULT_BROWSER_TAB_URL,
	htmlDoubleClickOpensInBrowser: false,
	browserTabKeepAlive: persistedSetting<BrowserTabKeepAliveMode>('idle', {
		hydrate: hydrateBrowserTabKeepAlive,
	}),
	browserTabKeepAliveLimit: persistedSetting(10, {
		sanitize: (value) => Math.max(1, Math.floor(value) || 1),
	}),
	browserTabKeepAliveIdleMinutes: persistedSetting(DEFAULT_BROWSER_TAB_KEEP_ALIVE_IDLE_MINUTES, {
		sanitize: (value) => Math.min(240, Math.max(1, Math.floor(value) || 1)),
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

export type BrowserTabsState = PersistedState<typeof browserTabsSettings.specs> & {
	lastUsedAgentModel: Record<string, string>;
};
export type BrowserTabsActions = PersistedActions<typeof browserTabsSettings.specs> & {
	setLastUsedAgentModel: (agentId: string, model: string) => void;
};
export type BrowserTabsSlice = BrowserTabsState & BrowserTabsActions;

export const createBrowserTabsSlice: StateCreator<SettingsStore, [], [], BrowserTabsSlice> = (
	set,
	get
) => ({
	...browserTabsSettings.buildSlice(set),
	lastUsedAgentModel: {},
	setLastUsedAgentModel: (agentId, model) => {
		const next = { ...get().lastUsedAgentModel };
		const trimmed = model.trim();
		if (trimmed) {
			next[agentId] = trimmed;
		} else {
			delete next[agentId];
		}
		set({ lastUsedAgentModel: next });
		window.maestro.settings.set('lastUsedAgentModel', next);
	},
});

/** Mutates `patch` in place with any persisted Browser/Tabs fields found in `allSettings`. */
export function hydrateBrowserTabsSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<BrowserTabsState>
): void {
	browserTabsSettings.hydrate(allSettings, patch);
	const rawModels = allSettings['lastUsedAgentModel'];
	if (rawModels && typeof rawModels === 'object' && !Array.isArray(rawModels)) {
		patch.lastUsedAgentModel = rawModels as Record<string, string>;
	}
}
