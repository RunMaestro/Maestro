/**
 * Annotator settings slice for settingsStore.
 */

import type { StateCreator } from 'zustand';
import type { SettingsStore } from './settingsStore';
import {
	createPersistedSettings,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

const annotatorSettings = createPersistedSettings({
	annotatorPenColor: '#9146FF',
	annotatorPenSize: 10,
	annotatorThinning: 0.5,
	annotatorSmoothing: 0.5,
	annotatorStreamline: 0.5,
	annotatorTaperStart: 0,
	annotatorTaperEnd: 0,
	annotatorTextColor: '#9146FF',
	annotatorTextSize: 24,
	annotatorTextFont: 'sans-serif',
	annotatorTextBgColor: '',
});

export type AnnotatorState = PersistedState<typeof annotatorSettings.specs>;
export type AnnotatorActions = PersistedActions<typeof annotatorSettings.specs>;
export type AnnotatorSlice = AnnotatorState & AnnotatorActions;

export const createAnnotatorSlice: StateCreator<SettingsStore, [], [], AnnotatorSlice> = (set) =>
	annotatorSettings.buildSlice(set);

/** Mutates `patch` in place with any persisted annotator fields found in `allSettings`. */
export function hydrateAnnotatorSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<AnnotatorState>
): void {
	annotatorSettings.hydrate(allSettings, patch);
}
