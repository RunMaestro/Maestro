/**
 * Left Panel display settings slice for settingsStore (which agent-row pills
 * and indicators show in the Left Bar, and how many collapse into a row).
 */

import type { StateCreator } from 'zustand';
import type { SettingsStore } from './settingsStore';
import {
	asNumberInRange,
	createPersistedSettings,
	persistedSetting,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

const leftPanelDisplaySettings = createPersistedSettings({
	showAgentName: true,
	showSessionIdPill: false,
	showSessionCostPill: true,
	showProviderModePill: false,
	showWorktreePill: false,
	showWorktreeBranchName: false,
	showWorktreeProvider: false,
	showStarredSessionsSection: true,
	showLeftPanelGroupMemberCount: false,
	showLeftPanelCollapsedInitials: true,
	leftPanelCollapsedPillsPerRow: persistedSetting(20, {
		sanitize: (value) => Math.max(5, Math.min(50, Math.round(value))),
		hydrate: asNumberInRange(5, 50),
	}),
	showLeftPanelLocationPills: true,
	showLeftPanelGitIndicator: true,
	showLeftPanelCueIndicator: true,
	showLeftPanelStartupCommandIndicator: true,
	showGroupLabelInBookmarks: true,
	showFullGroupLabelInBookmarks: false,
});

export type LeftPanelDisplayState = PersistedState<typeof leftPanelDisplaySettings.specs>;
export type LeftPanelDisplayActions = PersistedActions<typeof leftPanelDisplaySettings.specs>;
export type LeftPanelDisplaySlice = LeftPanelDisplayState & LeftPanelDisplayActions;

export const createLeftPanelDisplaySlice: StateCreator<
	SettingsStore,
	[],
	[],
	LeftPanelDisplaySlice
> = (set) => leftPanelDisplaySettings.buildSlice(set);

/** Mutates `patch` in place with any persisted Left Panel display fields found in `allSettings`. */
export function hydrateLeftPanelDisplaySettings(
	allSettings: Record<string, unknown>,
	patch: Partial<LeftPanelDisplayState>
): void {
	leftPanelDisplaySettings.hydrate(allSettings, patch);
}
