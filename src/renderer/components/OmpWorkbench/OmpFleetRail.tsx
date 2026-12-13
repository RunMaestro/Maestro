import { memo, useCallback, useEffect, useState } from 'react';
import { Activity, Bot, ChevronDown, ChevronRight, Square, Terminal } from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatElapsedTimeColon } from '../../../shared/formatters';

interface OmpFleetRailProps {
	theme: Theme;
	session: Session;
	activeTab?: AITab;
}

/**
 * Slim, zero-clutter inline fleet rail rendered directly inside MainPanel below
 * OmpPowerStatusBar ONLY while delegated OMP subagents or background jobs are
 * actively running. Collapses to 0px when idle.
 */
export const OmpFleetRail = memo(function OmpFleetRail({
	theme,
	session,
	activeTab,
}: OmpFleetRailProps) {
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const runtime = useOmpWorkbenchStore(
		useCallback(
			(s) => selectOmpRuntimeForTab(s.sessions, session.id, activeTab?.id),
			[session.id, activeTab?.id]
		)
	);
	const setBgJobsOpen = useOmpWorkbenchStore((s) => s.setBgJobsOpen);
	const cancelJob = useOmpWorkbenchStore((s) => s.cancelJob);
	const cancelSubagent = useOmpWorkbenchStore((s) => s.cancelSubagent);
	const [collapsed, setCollapsed] = useState(false);
	const [isHidden, setIsHidden] = useState(
		() => typeof document !== 'undefined' && document.hidden
	);
	const [now, setNow] = useState(() => Date.now());

	const runningSubagents = runtime?.subagents.filter((s) => s.status === 'running') ?? [];
	const runningJobs = runtime?.jobs.filter((j) => j.status === 'running') ?? [];
	const activeCount = runningSubagents.length + runningJobs.length;

	useEffect(() => {
		if (typeof document === 'undefined' || !ompWorkbenchEnabled || activeCount === 0) return;
		const onVisibilityChange = () => {
			setIsHidden(document.hidden);
		};
		setIsHidden(document.hidden);
		document.addEventListener('visibilitychange', onVisibilityChange);
		return () => document.removeEventListener('visibilitychange', onVisibilityChange);
	}, [ompWorkbenchEnabled, activeCount]);

	useEffect(() => {
		if (!ompWorkbenchEnabled || activeCount === 0 || collapsed || isHidden) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [ompWorkbenchEnabled, activeCount, collapsed, isHidden]);

	if (!ompWorkbenchEnabled || activeCount === 0) return null;

	return (
		<div
			data-testid="omp-fleet-rail"
			className="border-b px-3 py-1.5 select-none shrink-0"
			style={{ backgroundColor: theme.colors.bgSidebar, borderColor: theme.colors.border }}
		>
			<div className="flex items-center justify-between gap-2">
				<button
					type="button"
					onClick={() => setCollapsed((v) => !v)}
					className="flex items-center gap-1.5 text-xs font-medium cursor-pointer"
					style={{ color: theme.colors.textMain }}
				>
					{collapsed ? <ChevronRight className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
					<Activity className="w-3 h-3 animate-pulse" />
					<span>
						{runningSubagents.length > 0 && runningJobs.length > 0
							? `Fleet active: ${runningSubagents.length} worker${runningSubagents.length === 1 ? '' : 's'} · ${runningJobs.length} job${runningJobs.length === 1 ? '' : 's'}`
							: runningSubagents.length > 0
								? `Fleet active: ${runningSubagents.length} worker${runningSubagents.length === 1 ? '' : 's'}`
								: `Active: ${runningJobs.length} job${runningJobs.length === 1 ? '' : 's'}`}
					</span>
				</button>

				<button
					type="button"
					onClick={() => setBgJobsOpen(true, runningSubagents.length > 0 ? 'subagents' : 'jobs')}
					className="text-xs px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors cursor-pointer"
					style={{ color: theme.colors.textDim }}
				>
					Inspect all
				</button>
			</div>

			{!collapsed && (
				<div className="flex flex-wrap items-center gap-1.5 mt-1.5">
					{runningSubagents.map((sub) => (
						<div
							key={`sub:${sub.id}`}
							className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs max-w-[300px]"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								border: `1px solid ${theme.colors.border}`,
								color: theme.colors.textMain,
							}}
						>
							<Bot className="w-3 h-3 shrink-0" style={{ color: theme.colors.accent }} />
							<button
								type="button"
								onClick={() => setBgJobsOpen(true, 'subagents')}
								className="font-medium truncate hover:underline cursor-pointer"
							>
								{sub.label}
							</button>
							{sub.model && (
								<span
									className="text-2xs px-1 rounded truncate max-w-[90px]"
									style={{
										backgroundColor: `${theme.colors.border}55`,
										color: theme.colors.textDim,
									}}
								>
									{sub.model}
								</span>
							)}
							{sub.latestActivity && (
								<span
									className="truncate max-w-[110px]"
									style={{ color: theme.colors.textDim }}
									title={sub.latestActivity}
								>
									{sub.latestActivity}
								</span>
							)}
							<span
								className="text-2xs tabular-nums shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								{formatElapsedTimeColon(Math.floor(Math.max(0, now - sub.startedAt) / 1000))}
							</span>
							<button
								type="button"
								onClick={() => void cancelSubagent(sub.sessionId, sub.id)}
								className="p-0.5 rounded hover:bg-white/10 shrink-0 cursor-pointer"
								style={{ color: theme.colors.error }}
								title={`Cancel subagent ${sub.label}`}
							>
								<Square className="w-2.5 h-2.5" />
							</button>
						</div>
					))}

					{runningJobs.map((job) => (
						<div
							key={`job:${job.id}`}
							className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs max-w-[300px]"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								border: `1px solid ${theme.colors.border}`,
								color: theme.colors.textMain,
							}}
						>
							<Terminal className="w-3 h-3 shrink-0" style={{ color: theme.colors.warning }} />
							<button
								type="button"
								onClick={() => setBgJobsOpen(true, 'jobs')}
								className="truncate hover:underline cursor-pointer"
								title={job.command || job.label}
							>
								{job.label}
							</button>
							<span
								className="text-2xs tabular-nums shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								{formatElapsedTimeColon(Math.floor(Math.max(0, now - job.startedAt) / 1000))}
							</span>
							<button
								type="button"
								onClick={() => void cancelJob(job.sessionId, job.id)}
								className="p-0.5 rounded hover:bg-white/10 shrink-0 cursor-pointer"
								style={{ color: theme.colors.error }}
								title={`Cancel running ${job.type} job`}
							>
								<Square className="w-2.5 h-2.5" />
							</button>
						</div>
					))}
				</div>
			)}
		</div>
	);
});
