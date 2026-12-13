/**
 * Reactive UI store for Studio's project-based single conversations:
 * - Default CLI for zero-config new threads
 * - Saved/recent project folder list shown in the quick picker and Left Bar
 * - Collapsed state per project folder in the Left Bar
 *
 * Persisted to safeStorage (machine-local paths and default CLI preference).
 */

import { create } from 'zustand';
import type { ToolType } from '../types';
import {
	addStudioProjectFolder,
	readCollapsedStudioProjects,
	readStudioDefaultCli,
	readStudioProjectFolders,
	removeStudioProjectFolder,
	writeCollapsedStudioProjects,
	writeStudioDefaultCli,
} from '../utils/studioThreads';

interface StudioThreadsState {
	defaultCli: ToolType | null;
	projectFolders: string[];
	collapsedProjects: Record<string, boolean>;
	setDefaultCli: (provider: ToolType) => void;
	addProjectFolder: (folderPath: string) => void;
	removeProjectFolder: (folderPath: string) => void;
	toggleProjectCollapsed: (projectKey: string) => void;
	setProjectCollapsed: (projectKey: string, collapsed: boolean) => void;
}

function initialCollapsedRecord(): Record<string, boolean> {
	const out: Record<string, boolean> = {};
	for (const key of readCollapsedStudioProjects()) out[key] = true;
	return out;
}

export const useStudioThreadsStore = create<StudioThreadsState>((set) => ({
	defaultCli: readStudioDefaultCli(),
	projectFolders: readStudioProjectFolders(),
	collapsedProjects: initialCollapsedRecord(),

	setDefaultCli: (provider) => {
		if (!provider || provider === 'terminal') return;
		writeStudioDefaultCli(provider);
		set({ defaultCli: provider });
	},

	addProjectFolder: (folderPath) => {
		if (!folderPath.trim()) return;
		const next = addStudioProjectFolder(folderPath);
		set({ projectFolders: next });
	},

	removeProjectFolder: (folderPath) => {
		const next = removeStudioProjectFolder(folderPath);
		set({ projectFolders: next });
	},

	toggleProjectCollapsed: (projectKey) => {
		set((state) => {
			const next = { ...state.collapsedProjects };
			if (next[projectKey]) delete next[projectKey];
			else next[projectKey] = true;
			writeCollapsedStudioProjects(new Set(Object.keys(next)));
			return { collapsedProjects: next };
		});
	},

	setProjectCollapsed: (projectKey, collapsed) => {
		set((state) => {
			const next = { ...state.collapsedProjects };
			if (collapsed) next[projectKey] = true;
			else delete next[projectKey];
			writeCollapsedStudioProjects(new Set(Object.keys(next)));
			return { collapsedProjects: next };
		});
	},
}));
