/**
 * Wakatime settings slice for settingsStore.
 */

import type { StateCreator } from 'zustand';
import type { SettingsStore } from './settingsStore';
import {
	createPersistedSettings,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

const wakatimeSettings = createPersistedSettings({
	wakatimeApiKey: '',
	wakatimeEnabled: false,
	wakatimeDetailedTracking: false,
});

export type WakatimeState = PersistedState<typeof wakatimeSettings.specs>;
export type WakatimeActions = PersistedActions<typeof wakatimeSettings.specs>;
export type WakatimeSlice = WakatimeState & WakatimeActions;

export const createWakatimeSlice: StateCreator<SettingsStore, [], [], WakatimeSlice> = (set) =>
	wakatimeSettings.buildSlice(set);

/** Mutates `patch` in place with any persisted Wakatime fields found in `allSettings`. */
export function hydrateWakatimeSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<WakatimeState>
): void {
	wakatimeSettings.hydrate(allSettings, patch);
}
