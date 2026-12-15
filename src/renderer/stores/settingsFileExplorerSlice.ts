/**
 * File Explorer settings slice for settingsStore (local file-tree indexing +
 * the SSH remote variants of the same settings).
 */

import type { StateCreator } from 'zustand';
import type { FileExplorerIconTheme } from '../utils/fileExplorerIcons/shared';
import { normalizeFileExplorerIconTheme } from '../utils/fileExplorerIcons/shared';
import type { SettingsStore } from './settingsStore';
import {
	asArray,
	asBoolean,
	asFiniteNumber,
	createPersistedSettings,
	persistedSetting,
	type PersistedActions,
	type PersistedState,
} from './persistedSettings';

// ============================================================================
// Default Constants
// ============================================================================

/** Default local ignore patterns for new installations (includes .git, node_modules, __pycache__) */
export const DEFAULT_LOCAL_IGNORE_PATTERNS = ['.git', 'node_modules', '__pycache__'];

/** Default maximum recursion depth when indexing the file tree. */
export const DEFAULT_FILE_EXPLORER_MAX_DEPTH = 10;
/** Minimum allowed maximum recursion depth. */
export const FILE_EXPLORER_MIN_DEPTH = 1;
/** Maximum allowed maximum recursion depth. */
export const FILE_EXPLORER_MAX_DEPTH_CAP = 20;

/** Default cap on number of file entries loaded into the file tree. */
export const DEFAULT_FILE_EXPLORER_MAX_ENTRIES = 100_000;
/** Minimum allowed file-entry cap. */
export const FILE_EXPLORER_MIN_ENTRIES = 1_000;
/** Maximum allowed file-entry cap (soft ceiling; "Load all" bypasses this). */
export const FILE_EXPLORER_MAX_ENTRIES_CAP = 1_000_000;

/**
 * Default fraction applied to {@link DEFAULT_FILE_EXPLORER_MAX_ENTRIES} when
 * "Reduce entry cap on SSH remotes" is enabled. 0.10 -> 10% of the local cap.
 */
export const DEFAULT_SSH_REDUCE_ENTRY_CAP_FRACTION = 0.1;
/** Minimum allowed SSH cap fraction (5%). */
export const SSH_REDUCE_ENTRY_CAP_MIN_FRACTION = 0.05;
/** Maximum allowed SSH cap fraction (100%). */
export const SSH_REDUCE_ENTRY_CAP_MAX_FRACTION = 1.0;
/** Slider step for the SSH cap fraction. */
export const SSH_REDUCE_ENTRY_CAP_STEP = 0.05;

function clampFileExplorerMaxDepth(value: number): number {
	return Math.max(
		FILE_EXPLORER_MIN_DEPTH,
		Math.min(FILE_EXPLORER_MAX_DEPTH_CAP, Math.floor(value))
	);
}

function clampFileExplorerMaxEntries(value: number): number {
	return Math.max(
		FILE_EXPLORER_MIN_ENTRIES,
		Math.min(FILE_EXPLORER_MAX_ENTRIES_CAP, Math.floor(value))
	);
}

function snapAndClampSshCapFraction(value: number): number {
	// Snap to the slider step so persisted values stay on-grid even if the
	// caller passes a high-precision float (e.g. from a range input).
	const steps = Math.round(value / SSH_REDUCE_ENTRY_CAP_STEP);
	const snapped = steps * SSH_REDUCE_ENTRY_CAP_STEP;
	return Math.max(
		SSH_REDUCE_ENTRY_CAP_MIN_FRACTION,
		Math.min(SSH_REDUCE_ENTRY_CAP_MAX_FRACTION, snapped)
	);
}

const fileExplorerSettings = createPersistedSettings({
	showHiddenFiles: true,
	fileExplorerIconTheme: persistedSetting<FileExplorerIconTheme>('rich', {
		hydrate: (raw) => normalizeFileExplorerIconTheme(raw) ?? 'rich',
	}),
	localIgnorePatterns: persistedSetting<string[]>([...DEFAULT_LOCAL_IGNORE_PATTERNS], {
		hydrate: asArray<string>,
	}),
	localHonorGitignore: true,
	fileExplorerMaxDepth: persistedSetting(DEFAULT_FILE_EXPLORER_MAX_DEPTH, {
		sanitize: clampFileExplorerMaxDepth,
		hydrate: asFiniteNumber(clampFileExplorerMaxDepth),
	}),
	fileExplorerMaxEntries: persistedSetting(DEFAULT_FILE_EXPLORER_MAX_ENTRIES, {
		sanitize: clampFileExplorerMaxEntries,
		hydrate: asFiniteNumber(clampFileExplorerMaxEntries),
	}),
	sshReduceEntryCapEnabled: persistedSetting(false, { hydrate: asBoolean }),
	sshReduceEntryCapFraction: persistedSetting(DEFAULT_SSH_REDUCE_ENTRY_CAP_FRACTION, {
		sanitize: snapAndClampSshCapFraction,
		hydrate: asFiniteNumber(snapAndClampSshCapFraction),
	}),
	sshRemoteIgnorePatterns: persistedSetting<string[]>(['.git', '*cache*'], {
		hydrate: asArray<string>,
	}),
	sshRemoteHonorGitignore: true,
	/** Federation: move SSH agents onto their remote's host automatically. */
	federationAutoMove: persistedSetting(false, { hydrate: asBoolean }),
});

export interface FileExplorerState extends PersistedState<typeof fileExplorerSettings.specs> {
	/** Federation: run hosted agents on their host. Off: each works as its SSH agent from here. */
	federationHostedAgents: boolean;
}

export interface FileExplorerActions extends PersistedActions<typeof fileExplorerSettings.specs> {
	/** Resolves once main has stored it, so a caller can rely on main running hosting next. */
	setFederationHostedAgents: (value: boolean) => Promise<void>;
}

export type FileExplorerSlice = FileExplorerState & FileExplorerActions;

export const createFileExplorerSlice: StateCreator<SettingsStore, [], [], FileExplorerSlice> = (
	set
) => ({
	...fileExplorerSettings.buildSlice(set),
	federationHostedAgents: false,

	setFederationHostedAgents: async (value) => {
		set({ federationHostedAgents: value });
		await window.maestro.settings.set('federationHostedAgents', value);
	},
});

/** Mutates `patch` in place with any persisted File Explorer fields found in `allSettings`. */
export function hydrateFileExplorerSettings(
	allSettings: Record<string, unknown>,
	patch: Partial<FileExplorerState>
): void {
	fileExplorerSettings.hydrate(allSettings, patch);
	if (typeof allSettings['federationHostedAgents'] === 'boolean') {
		patch.federationHostedAgents = allSettings['federationHostedAgents'];
	}
}
