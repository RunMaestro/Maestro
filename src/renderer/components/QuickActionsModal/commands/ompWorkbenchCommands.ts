import type { Shortcut } from '../../../types';
import type { QuickAction } from '../types';

export interface OmpWorkbenchCommandInputs {
	enabled: boolean;
	openBgJobs: () => void;
	openStackSwitcher: () => void;
	openSessionTree: () => void;
	createScratchpad: () => void;
	openImportSessions: () => void;
	/** Absent when the active tab has no provider session to reload. */
	refreshActiveSession?: () => void;
	compactActiveWarmSession?: () => void;
	resetActiveWarmSession?: () => void;
	setQuickActionOpen: (open: boolean) => void;
	shortcuts: {
		ompBackgroundJobs?: Shortcut;
		ompStackSwitcher?: Shortcut;
		ompSessionTree?: Shortcut;
		newScratchpadThread?: Shortcut;
	};
}

export function buildOmpWorkbenchCommands({
	enabled,
	openBgJobs,
	openStackSwitcher,
	openSessionTree,
	createScratchpad,
	openImportSessions,
	refreshActiveSession,
	compactActiveWarmSession,
	resetActiveWarmSession,
	setQuickActionOpen,
	shortcuts,
}: OmpWorkbenchCommandInputs): QuickAction[] {
	if (!enabled) return [];
	const actions: QuickAction[] = [
		{
			id: 'omp-workbench-bgjobs',
			label: 'Background Jobs & Workers',
			subtext: 'Inspect running/recent background jobs and delegated subagents',
			shortcut: shortcuts.ompBackgroundJobs,
			action: () => {
				setQuickActionOpen(false);
				openBgJobs();
			},
		},
		{
			id: 'omp-workbench-stack',
			label: 'Roles, Modes & Agents',
			subtext:
				'Switch configured model roles, thinking effort, Fast/Slow mode, or specialist agents',
			shortcut: shortcuts.ompStackSwitcher,
			action: () => {
				setQuickActionOpen(false);
				openStackSwitcher();
			},
		},
		{
			id: 'omp-workbench-tree',
			label: 'Session Tree',
			subtext: 'Inspect branches, switch to an earlier node, or fork in place (/tree)',
			shortcut: shortcuts.ompSessionTree,
			action: () => {
				setQuickActionOpen(false);
				openSessionTree();
			},
		},
		{
			id: 'omp-workbench-scratchpad',
			label: 'New Scratchpad Thread',
			subtext: 'Pick a folder without typing a path to launch an isolated scratchpad thread',
			shortcut: shortcuts.newScratchpadThread,
			action: () => {
				setQuickActionOpen(false);
				createScratchpad();
			},
		},
		{
			id: 'omp-workbench-import-sessions',
			label: 'Import Recent Sessions as Threads',
			subtext:
				'Discover recent CLI sessions across installed CLIs (configurable lookback) and import selected ones',
			action: () => {
				setQuickActionOpen(false);
				openImportSessions();
			},
		},
	];
	if (refreshActiveSession) {
		actions.push({
			id: 'omp-workbench-refresh-session',
			label: 'Refresh Session from Disk',
			subtext: 'Reload this tab from its provider session after turns that ran outside Maestro',
			action: () => {
				setQuickActionOpen(false);
				refreshActiveSession();
			},
		});
	}
	if (compactActiveWarmSession) {
		actions.push({
			id: 'omp-workbench-compact',
			label: 'OMP: Compact Warm Session Context',
			subtext: 'Run live /compact on the resident warm OMP RPC process',
			action: () => {
				setQuickActionOpen(false);
				compactActiveWarmSession();
			},
		});
	}
	if (resetActiveWarmSession) {
		actions.push({
			id: 'omp-workbench-reset-warm',
			label: 'OMP: Reset Warm RPC Kernel',
			subtext: 'Close the warm OMP child for this tab so the next turn boots a fresh kernel',
			action: () => {
				setQuickActionOpen(false);
				resetActiveWarmSession();
			},
		});
	}
	return actions;
}
