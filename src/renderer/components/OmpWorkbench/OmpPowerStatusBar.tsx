import { memo, useCallback, useEffect, useState } from 'react';
import {
	Activity,
	Bot,
	ChevronDown,
	Flame,
	GitBranch,
	GitPullRequest,
	Minimize2,
	Network,
	RotateCcw,
	Terminal,
	Zap,
} from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import type { OmpBranchPrInfo } from '../../../shared/ompWorkbench';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useLiveTabUsage } from '../../hooks/mainPanel/useLiveTabUsage';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { formatCost, formatTokensCompact, truncatePath } from '../../../shared/formatters';

interface OmpPowerStatusBarProps {
	theme: Theme;
	session: Session;
	activeTab?: AITab;
	gitBranch?: string | null;
}

/**
 * Compact, high-density power-user status strip rendered inside MainPanel when
 * OMP Workbench + `powerStatusBar` are enabled (works in both Classic and
 * Studio, never hidden by Studio CSS). Mirrors OMP's custom status line:
 * left: warm-RPC badge, mode, model, path, git branch, live extension badges
 * right: jobs (Alt+J), subagents, live /compact, tokens + cache, cost, context %.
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
	const stackShortcut = useSettingsStore((s) => s.shortcuts.ompStackSwitcher);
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
	const setStackPopoverOpen = useOmpWorkbenchStore((s) => s.setStackPopoverOpen);
	const compactSession = useOmpWorkbenchStore((s) => s.compactSession);
	const resetWarmSession = useOmpWorkbenchStore((s) => s.resetWarmSession);
	const showPowerBar = !studio && ompWorkbenchEnabled && powerStatusBar;
	const liveUsage = useLiveTabUsage(session.id, activeTab?.id, showPowerBar);
	const [branchPr, setBranchPr] = useState<OmpBranchPrInfo | null>(null);

	useEffect(() => {
		if (studio || !ompWorkbenchEnabled || !powerStatusBar || !session.cwd || !gitBranch) {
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
	}, [studio, ompWorkbenchEnabled, powerStatusBar, session.cwd, gitBranch]);

	// In Studio UX, OMP Workbench integrates directly into Studio's native header
	// (`OmpStudioHeaderIndicators` + `...` menu) and composer toolbar
	// (`OmpStudioComposerChips`) rather than stacking a second bar under the header.
	if (studio || !ompWorkbenchEnabled || !powerStatusBar) return null;

	const liveState = runtime?.liveState;
	const runningJobs = runtime?.jobs.filter((j) => j.status === 'running').length ?? 0;
	const totalJobs = runtime?.jobs.length ?? 0;
	const runningSubagents = runtime?.subagents.filter((s) => s.status === 'running').length ?? 0;

	const modelLabel =
		liveState?.modelId ||
		activeTab?.lastReportedModel ||
		activeTab?.customModel ||
		session.customModel ||
		session.toolType;
	const effortLabel = liveState?.thinkingLevel || activeTab?.customEffort || session.customEffort;
	const usage = liveUsage
		? (liveUsage.tabUsageStats ?? liveUsage.sessionUsageStats)
		: (activeTab?.usageStats ?? session.usageStats);
	const effectiveContextUsage = liveUsage ? liveUsage.sessionContextUsage : session.contextUsage;
	const inputTokens = usage?.inputTokens ?? 0;
	const outputTokens = usage?.outputTokens ?? 0;
	const cacheRead = usage?.cacheReadInputTokens ?? 0;
	const costUsd = usage?.totalCostUsd ?? 0;
	const contextPct =
		typeof usage?.contextWindow === 'number' && usage.contextWindow > 0
			? Math.min(100, Math.round(((inputTokens + cacheRead) / usage.contextWindow) * 100))
			: typeof effectiveContextUsage === 'number'
				? Math.round(effectiveContextUsage)
				: null;

	const processKey = activeTab ? `${session.id}-ai-${activeTab.id}` : `${session.id}-ai`;
	const stackKeyHint = stackShortcut?.keys?.length
		? ` (${formatShortcutKeys(stackShortcut.keys)})`
		: '';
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
			{/* Left segments: vim, warm badge, mode, model+effort, fast/slow, path, git, pr, extension badges.
			    It scrolls by itself, so a narrow pane never runs it under the right group. */}
			<div className="flex items-center gap-2 min-w-0 overflow-x-auto no-scrollbar">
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

				{session.toolType === 'omp' && runtime?.warm && (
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

				{runtime?.mode && (
					<span
						className="px-1.5 py-0.5 rounded uppercase font-semibold shrink-0"
						style={{
							backgroundColor: `${theme.colors.accent}22`,
							color: theme.colors.accent,
						}}
					>
						{runtime.mode}
					</span>
				)}

				<button
					type="button"
					onClick={() => setStackPopoverOpen(true)}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/10 transition-colors truncate max-w-[240px] cursor-pointer outline-none"
					style={{
						color: theme.colors.textMain,
					}}
					title={`${modelLabel}${effortLabel ? ` (${effortLabel})` : ''} - Click to switch OMP roles, effort, or specialist agents${stackKeyHint}`}
				>
					<span className="truncate">{modelLabel}</span>
					{effortLabel && <span className="opacity-70 shrink-0">:{effortLabel}</span>}
					<ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
				</button>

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

				<span className="opacity-40">·</span>

				<span className="truncate max-w-[200px]" title={session.cwd}>
					{truncatePath(session.cwd, 32)}
				</span>

				{gitBranch && (
					<span className="inline-flex items-center gap-1 shrink-0" title={gitBranch}>
						<GitBranch className="w-3 h-3 opacity-70" />
						<span className="max-w-[130px] truncate">{gitBranch}</span>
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

				{runtime?.badges.map((badge) => (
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

			{/* Right segments: jobs, subagents, tree, live compact/reset, tps, usage, cache, cost, context */}
			<div className="flex items-center gap-2 shrink-0">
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

				{session.toolType === 'omp' && (
					<button
						type="button"
						onClick={() => setTreeModalOpen(true)}
						className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-white/5 transition-colors cursor-pointer"
						title={`Inspect, navigate, or fork the OMP session tree (/tree${treeKeyHint})`}
					>
						<Network className="w-3 h-3" />
						<span>tree</span>
					</button>
				)}

				{session.toolType === 'omp' && runtime?.warm && (
					<>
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

				{typeof liveState?.tokensPerSecond === 'number' && liveState.tokensPerSecond > 0 && (
					<span title="Observed output throughput">{Math.round(liveState.tokensPerSecond)}t/s</span>
				)}

				{(inputTokens > 0 || outputTokens > 0) && (
					<span
						title={`Input ${inputTokens.toLocaleString()} / Output ${outputTokens.toLocaleString()}`}
					>
						{formatTokensCompact(inputTokens + outputTokens)}
					</span>
				)}

				{cacheRead > 0 && (
					<span
						style={{ color: theme.colors.success }}
						title={`Cache read tokens: ${cacheRead.toLocaleString()}`}
					>
						cache:{formatTokensCompact(cacheRead)}
					</span>
				)}

				{costUsd > 0 && (
					<span
						style={{ color: theme.colors.textMain }}
						title={`Session cost: ${formatCost(costUsd)}`}
					>
						{formatCost(costUsd)}
					</span>
				)}

				{contextPct !== null && (
					<span
						style={{
							color:
								contextPct >= 85
									? theme.colors.error
									: contextPct >= 65
										? theme.colors.warning
										: theme.colors.textDim,
						}}
						title="Context window usage"
					>
						ctx:{contextPct}%
					</span>
				)}
			</div>
		</div>
	);
});
