import React from 'react';
import { Activity, Layers, Network, Terminal } from 'lucide-react';
import type { Session, Theme } from '../../types';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { getHarnessWorkbenchCapabilities } from '../../../shared/ompWorkbench';

interface OmpStudioComposerChipsProps {
	theme: Theme;
	session: Session;
}

/**
 * Quiet, Studio-styled ghost controls rendered inline inside Studio's composer
 * toolbar beside `ModelEffortPills` for OMP sessions. Replaces the foreign
 * second top bar with native Studio composer affordances.
 */
export const OmpStudioComposerChips = React.memo(function OmpStudioComposerChips({
	theme,
	session,
}: OmpStudioComposerChipsProps) {
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const stackShortcut = useSettingsStore((s) => s.shortcuts.ompStackSwitcher);
	const treeShortcut = useSettingsStore((s) => s.shortcuts.ompSessionTree);
	const bgJobsShortcut = useSettingsStore((s) => s.shortcuts.ompBackgroundJobs);
	const runtime = useOmpWorkbenchStore((s) =>
		selectOmpRuntimeForTab(s.sessions, session.id, session.activeTabId)
	);
	const setStackPopoverOpen = useOmpWorkbenchStore((s) => s.setStackPopoverOpen);
	const setTreeModalOpen = useOmpWorkbenchStore((s) => s.setTreeModalOpen);
	const setBgJobsOpen = useOmpWorkbenchStore((s) => s.setBgJobsOpen);

	if (!ompWorkbenchEnabled) return null;

	const caps = getHarnessWorkbenchCapabilities(session.toolType);
	const runningJobs = runtime?.jobs.filter((j) => j.status === 'running').length ?? 0;
	const runningSubagents = runtime?.subagents.filter((s) => s.status === 'running').length ?? 0;
	const activeCount = runningJobs + runningSubagents;
	const totalJobs = (runtime?.jobs.length ?? 0) + (runtime?.subagents.length ?? 0);
	const showStackChip = caps.stackConfig || caps.liveModes || caps.liveConfigOptions;

	const hint = (keys?: string[]) => (keys?.length ? ` (${formatShortcutKeys(keys)})` : '');

	return (
		<div
			data-testid="omp-studio-composer-chips"
			className="flex items-center gap-0.5 text-xs select-none overflow-x-auto max-w-full flex-nowrap scrollbar-none"
		>
			{showStackChip && (
				<button
					type="button"
					onClick={() => setStackPopoverOpen(true)}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md hover:bg-[var(--bg-hover-wash)] transition-colors cursor-pointer shrink-0"
					style={{ color: theme.colors.textDim }}
					title={`Roles, Modes & Specialist Agents${hint(stackShortcut?.keys)}`}
				>
					<Layers className="w-3.5 h-3.5 shrink-0" />
					<span>Roles</span>
				</button>
			)}

			{caps.sessionTree && (
				<button
					type="button"
					onClick={() => setTreeModalOpen(true)}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md hover:bg-[var(--bg-hover-wash)] transition-colors cursor-pointer shrink-0"
					style={{ color: theme.colors.textDim }}
					title={`Session Tree (/tree)${hint(treeShortcut?.keys)}`}
				>
					<Network className="w-3.5 h-3.5 shrink-0" />
					<span>Tree</span>
				</button>
			)}

			{(activeCount > 0 || totalJobs > 0) && (
				<button
					type="button"
					onClick={() =>
						setBgJobsOpen(true, runningSubagents > 0 && runningJobs === 0 ? 'subagents' : 'jobs')
					}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md hover:bg-[var(--bg-hover-wash)] transition-colors cursor-pointer shrink-0"
					style={{
						color: activeCount > 0 ? theme.colors.warning : theme.colors.textDim,
					}}
					title={`Background Jobs & Workers (/bgjobs)${hint(bgJobsShortcut?.keys)}`}
				>
					{activeCount > 0 ? (
						<Activity className="w-3.5 h-3.5 shrink-0 animate-pulse" />
					) : (
						<Terminal className="w-3.5 h-3.5 shrink-0" />
					)}
					<span>{activeCount > 0 ? `Jobs (${activeCount})` : `Jobs (${totalJobs})`}</span>
				</button>
			)}
		</div>
	);
});
