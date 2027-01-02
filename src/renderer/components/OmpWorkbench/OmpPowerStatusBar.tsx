import { memo, useCallback, useEffect, useState } from 'react';
import {
	Activity,
	Bot,
	Flame,
	GitPullRequest,
	Minimize2,
	Network,
	RotateCcw,
	Terminal,
	Zap,
} from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import { isWorkbenchNativeHarness, type OmpBranchPrInfo } from '../../../shared/ompWorkbench';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';

interface OmpPowerStatusBarProps {
	theme: Theme;
	session: Session;
	activeTab?: AITab;
	gitBranch?: string | null;
}

/**
 * Status strip for what the Workbench's native runtime reports, in the classic
 * layout. It holds only what no other control shows: the header already has the
 * branch, cost and context, and the composer has the model and effort. Renders
 * nothing when the tab has no native runtime, so an agent on its stock CLI
 * (Claude Code, Codex, any SSH agent) never gets an empty strip.
 * left: Vim mode, warm badge, mode, fast mode, pull request, extension badges
 * right: jobs, subagents, session tree, compact, reset, output speed.
 */
export const OmpPowerStatusBar = memo(function OmpPowerStatusBar({
	theme,
	session,
	activeTab,
	gitBranch,
}: OmpPowerStatusBarProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const powerStatusBar = useSettingsStore((s) => s.ompWorkbenchSettings.powerStatusBar);
	const composerVimMode = useSettingsStore((s) => s.ompWorkbenchSettings.composerVimMode);
	const bgJobsShortcut = useSettingsStore((s) => s.shortcuts.ompBackgroundJobs);
	const treeShortcut = useSettingsStore((s) => s.shortcuts.ompSessionTree);
	const runtime = useOmpWorkbenchStore(
		useCallback(
			(s) => selectOmpRuntimeForTab(s.sessions, session.id, activeTab?.id),
			[session.id, activeTab?.id]
		)
	);
	const composerVimState = useOmpWorkbenchStore((s) => s.composerVimState);
	const setBgJobsOpen = useOmpWorkbenchStore((s) => s.setBgJobsOpen);
	const setTreeModalOpen = useOmpWorkbenchStore((s) => s.setTreeModalOpen);
	const compactSession = useOmpWorkbenchStore((s) => s.compactSession);
	const resetWarmSession = useOmpWorkbenchStore((s) => s.resetWarmSession);
	const showPowerBar = !studio && ompWorkbenchEnabled && powerStatusBar;
	const nativeRuntime = isWorkbenchNativeHarness(session.toolType) ? runtime : undefined;
	const runningJobs = nativeRuntime?.jobs.filter((j) => j.status === 'running').length ?? 0;
	const totalJobs = nativeRuntime?.jobs.length ?? 0;
	const runningSubagents =
		nativeRuntime?.subagents.filter((s) => s.status === 'running').length ?? 0;
	const liveState = nativeRuntime?.liveState;
	const tokensPerSecond = liveState?.tokensPerSecond ?? 0;
	const warmOmp = session.toolType === 'omp' && !!nativeRuntime?.warm;
	const hasRuntimeStatus =
		warmOmp ||
		!!nativeRuntime?.mode ||
		!!liveState?.fastModeActive ||
		!!nativeRuntime?.badges.length ||
		totalJobs > 0 ||
		runningSubagents > 0 ||
		tokensPerSecond > 0;
	const showPr = showPowerBar && hasRuntimeStatus;
	const [branchPr, setBranchPr] = useState<OmpBranchPrInfo | null>(null);

	useEffect(() => {
		if (!showPr || !session.cwd || !gitBranch) {
			setBranchPr(null);
			return;
		}
		let cancelled = false;
		void window.maestro?.ompWorkbench
			?.getBranchPr({ cwd: session.cwd, branch: gitBranch })
			.then((pr) => {
				if (!cancelled) setBranchPr(pr);
			})
			.catch(() => {
				if (!cancelled) setBranchPr(null);
			});
		return () => {
			cancelled = true;
		};
	}, [showPr, session.cwd, gitBranch]);

	// In Studio UX, OMP Workbench integrates directly into Studio's native header
	// (`OmpStudioHeaderIndicators` + `...` menu) and composer toolbar
	// (`OmpStudioComposerChips`) rather than stacking a second bar under the header.
	if (!showPowerBar || (!hasRuntimeStatus && !composerVimMode)) return null;

	const processKey = activeTab ? `${session.id}-ai-${activeTab.id}` : `${session.id}-ai`;
	const bgJobsKeyHint = bgJobsShortcut?.keys?.length
		? ` (${formatShortcutKeys(bgJobsShortcut.keys)})`
		: '';
	const treeKeyHint = treeShortcut?.keys?.length
		? ` · ${formatShortcutKeys(treeShortcut.keys)}`
		: '';

	return (
		<div
			data-testid="omp-power-status-bar"
			className="flex items-center justify-between gap-2.5 px-3 py-1.5 border-b text-xs-plus font-mono select-none overflow-x-auto no-scrollbar shrink-0"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
				color: theme.colors.textDim,
			}}
		>
			{/* Left segments: vim, warm badge, mode, fast mode, pr, extension badges */}
			<div className="flex items-center gap-2 min-w-0">
				{composerVimMode && (
					<span
						className="px-1.5 py-0.5 rounded font-bold uppercase shrink-0"
						style={{
							backgroundColor:
								composerVimState === 'normal'
									? `${theme.colors.accent}28`
									: `${theme.colors.success}22`,
							color: composerVimState === 'normal' ? theme.colors.accent : theme.colors.success,
						}}
						title="Composer Vim mode (Esc for NORMAL, i/a for INSERT)"
					>
						{composerVimState === 'normal' ? 'NORMAL' : 'INSERT'}
					</span>
				)}

				{warmOmp && (
					<span
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-medium shrink-0"
						style={{
							backgroundColor: `${theme.colors.success}18`,
							color: theme.colors.success,
						}}
						title="Warm persistent OMP RPC process is resident for this tab"
					>
						<Flame className="w-3 h-3" />
						Warm
					</span>
				)}

				{nativeRuntime?.mode && (
					<span
						className="px-1.5 py-0.5 rounded uppercase font-semibold shrink-0"
						style={{
							backgroundColor: `${theme.colors.accent}22`,
							color: theme.colors.accent,
						}}
					>
						{nativeRuntime.mode}
					</span>
				)}

				{liveState?.fastModeActive && (
					<span
						className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded font-semibold shrink-0"
						style={{
							backgroundColor: `${theme.colors.warning}22`,
							color: theme.colors.warning,
						}}
						title="OMP Fast Mode active"
					>
						<Zap className="w-3 h-3" />
						FAST
					</span>
				)}

				{branchPr && (
					<button
						type="button"
						onClick={() => void window.maestro?.shell?.openExternal(branchPr.url)}
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors shrink-0"
						style={{
							backgroundColor:
								branchPr.state === 'MERGED'
									? `${theme.colors.accent}22`
									: branchPr.isDraft
										? `${theme.colors.border}55`
										: `${theme.colors.success}20`,
							color:
								branchPr.state === 'MERGED'
									? theme.colors.accent
									: branchPr.isDraft
										? theme.colors.textDim
										: theme.colors.success,
						}}
						title={`Open Pull Request #${branchPr.number} (${branchPr.isDraft ? 'Draft' : branchPr.state})`}
					>
						<GitPullRequest className="w-3 h-3" />
						<span>#{branchPr.number}</span>
					</button>
				)}

				{nativeRuntime?.badges.map((badge) => (
					<span
						key={badge.key}
						className="px-1.5 py-0.5 rounded truncate max-w-[160px]"
						style={{
							backgroundColor: `${theme.colors.border}55`,
							color: theme.colors.textMain,
						}}
						title={`${badge.key}: ${badge.text}`}
					>
						{badge.text}
					</span>
				))}
			</div>

			{/* Right segments: jobs, subagents, tree, live compact/reset, tps */}
			<div className="flex items-center gap-2 shrink-0">
				{totalJobs > 0 && (
					<button
						type="button"
						onClick={() => setBgJobsOpen(true, 'jobs')}
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors cursor-pointer"
						style={{
							color: runningJobs > 0 ? theme.colors.warning : theme.colors.textDim,
						}}
						title={`Open Background Jobs & Workers${bgJobsKeyHint}`}
					>
						{runningJobs > 0 ? (
							<Activity className="w-3 h-3 animate-pulse" />
						) : (
							<Terminal className="w-3 h-3" />
						)}
						<span>
							jobs:{runningJobs}/{totalJobs}
						</span>
					</button>
				)}

				{runningSubagents > 0 && (
					<button
						type="button"
						onClick={() => setBgJobsOpen(true, 'subagents')}
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors cursor-pointer"
						style={{ color: theme.colors.accent }}
						title={`Inspect running subagents${bgJobsKeyHint}`}
					>
						<Bot className="w-3 h-3" />
						<span>sub:{runningSubagents}</span>
					</button>
				)}

				{warmOmp && (
					<>
						<button
							type="button"
							onClick={() => setTreeModalOpen(true)}
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors cursor-pointer"
							title={`Inspect, navigate, or fork the OMP session tree (/tree${treeKeyHint})`}
						>
							<Network className="w-3 h-3" />
							<span>tree</span>
						</button>
						<button
							type="button"
							onClick={() => void compactSession(processKey, activeTab?.id)}
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors"
							title="Trigger live /compact on the warm OMP session"
						>
							<Minimize2 className="w-3 h-3" />
							<span>compact</span>
						</button>
						<button
							type="button"
							onClick={() => void resetWarmSession(activeTab?.id, session.id)}
							className="inline-flex items-center gap-1 px-1 py-0.5 rounded hover:bg-white/5 transition-colors"
							title="Reset warm OMP child process (fresh eval kernel)"
						>
							<RotateCcw className="w-3 h-3" />
						</button>
					</>
				)}

				{tokensPerSecond > 0 && (
					<span title="Observed output throughput">{Math.round(tokensPerSecond)}t/s</span>
				)}
			</div>
		</div>
	);
});
