import React, { useEffect, useState } from 'react';
import { GitPullRequest, RefreshCw, Zap } from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import type { OmpBranchPrInfo } from '../../../shared/ompWorkbench';
import {
	selectOmpRuntimeForTab,
	selectRunningWorkCount,
	useOmpWorkbenchStore,
} from '../../stores/ompWorkbenchStore';
import { useExternalSessionSync } from '../../hooks/omp/useExternalSessionSync';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useLiveTabUsage } from '../../hooks/mainPanel/useLiveTabUsage';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { formatCost, formatTokensCompact } from '../../../shared/formatters';

interface OmpStudioHeaderIndicatorsProps {
	theme: Theme;
	session: Session;
	activeTab: AITab | null;
	gitBranch?: string | null;
}

/**
 * Quiet, Studio-native indicators placed inline inside Studio's single header
 * row (right beside the context readout and `...` menu). Follows Studio's
 * restrained neutral grammar: zero second bar, zero duplicate context %,
 * zero `COLD` noise, and zero bright borders.
 */
export const OmpStudioHeaderIndicators = React.memo(function OmpStudioHeaderIndicators({
	theme,
	session,
	activeTab,
	gitBranch,
}: OmpStudioHeaderIndicatorsProps) {
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const powerStatusBar = useSettingsStore((s) => s.ompWorkbenchSettings.powerStatusBar);
	const composerVimMode = useSettingsStore((s) => s.ompWorkbenchSettings.composerVimMode);
	const bgJobsShortcut = useSettingsStore((s) => s.shortcuts.ompBackgroundJobs);
	const runtime = useOmpWorkbenchStore((s) =>
		selectOmpRuntimeForTab(s.sessions, session.id, activeTab?.id)
	);
	const composerVimState = useOmpWorkbenchStore((s) => s.composerVimState);
	const setBgJobsOpen = useOmpWorkbenchStore((s) => s.setBgJobsOpen);
	const [branchPr, setBranchPr] = useState<OmpBranchPrInfo | null>(null);
	const isPhone = usePhoneLayout();
	const externalSync = useExternalSessionSync(ompWorkbenchEnabled, session, activeTab);
	const showJobs = powerStatusBar && !isPhone;
	const runningCount = useOmpWorkbenchStore((s) => (showJobs ? selectRunningWorkCount(s) : 0));
	const liveUsage = useLiveTabUsage(
		session.id,
		activeTab?.id,
		ompWorkbenchEnabled && powerStatusBar
	);

	useEffect(() => {
		if (isPhone || !ompWorkbenchEnabled || !powerStatusBar || !session.cwd || !gitBranch) {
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
	}, [isPhone, ompWorkbenchEnabled, powerStatusBar, session.cwd, gitBranch]);

	if (!ompWorkbenchEnabled) return null;
	if (!powerStatusBar && !externalSync.outOfSync && !externalSync.refreshing) return null;

	const liveState = runtime?.liveState;

	const usage = liveUsage
		? (liveUsage.tabUsageStats ?? liveUsage.sessionUsageStats)
		: (activeTab?.usageStats ?? session.usageStats);
	const inputTokens = usage?.inputTokens ?? 0;
	const outputTokens = usage?.outputTokens ?? 0;
	const cacheRead = usage?.cacheReadInputTokens ?? 0;
	const costUsd = usage?.totalCostUsd ?? 0;

	const telemetryParts: string[] = [];
	if (inputTokens > 0 || outputTokens > 0) {
		telemetryParts.push(
			`Tokens: ${inputTokens.toLocaleString()} in / ${outputTokens.toLocaleString()} out`
		);
	}
	if (cacheRead > 0) {
		telemetryParts.push(`Cache read: ${formatTokensCompact(cacheRead)}`);
	}
	if (typeof liveState?.tokensPerSecond === 'number' && liveState.tokensPerSecond > 0) {
		telemetryParts.push(`${Math.round(liveState.tokensPerSecond)} tok/s`);
	}

	const bgJobsHint = bgJobsShortcut?.keys?.length
		? ` (${formatShortcutKeys(bgJobsShortcut.keys)})`
		: '';

	const hasAnyIndicator =
		externalSync.outOfSync ||
		externalSync.refreshing ||
		(powerStatusBar &&
			(composerVimMode ||
				Boolean(runtime?.warm) ||
				Boolean(liveState?.fastModeActive) ||
				Boolean(liveState?.currentModeId && liveState.currentModeId !== 'default') ||
				Boolean(branchPr) ||
				showJobs ||
				costUsd > 0));

	if (!hasAnyIndicator) return null;

	return (
		<div
			data-testid="omp-studio-header-indicators"
			className="flex items-center gap-2 text-xs select-none shrink-0"
			style={{ color: theme.colors.textDim }}
		>
			{(externalSync.outOfSync || externalSync.refreshing) && (
				<button
					type="button"
					onClick={() => void externalSync.refresh()}
					disabled={externalSync.refreshing}
					data-testid="omp-external-sync-refresh"
					className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-xs font-medium transition-colors cursor-pointer hover:bg-[var(--bg-hover-wash)] disabled:opacity-60"
					style={{
						borderColor: `${theme.colors.warning}66`,
						backgroundColor: `${theme.colors.warning}16`,
						color: theme.colors.warning,
					}}
					title="This session was updated outside Maestro (for example in your terminal CLI). Click to reload the latest messages and reset any warm session."
				>
					<RefreshCw className={`w-3 h-3 ${externalSync.refreshing ? 'animate-spin' : ''}`} />
					<span>
						{externalSync.refreshing
							? 'Refreshing...'
							: isPhone
								? 'Sync'
								: 'Updated externally · Refresh'}
					</span>
				</button>
			)}

			{!isPhone && powerStatusBar && composerVimMode && (
				<span
					className="px-1.5 py-0.5 rounded text-2xs font-medium uppercase tracking-wide"
					style={{
						backgroundColor: `${theme.colors.border}55`,
						color: theme.colors.textMain,
					}}
					title="Composer Vim mode (Esc for NORMAL, i/a for INSERT)"
				>
					{composerVimState === 'normal' ? 'Normal' : 'Insert'}
				</span>
			)}

			{runtime?.warm && (
				<span
					className="inline-flex items-center gap-1.5 text-xs"
					style={{ color: theme.colors.textDim }}
					title={`Warm persistent ${session.toolType} session is resident for this tab`}
				>
					<span
						className="w-1.5 h-1.5 rounded-full shrink-0"
						style={{ backgroundColor: theme.colors.success }}
					/>
					<span className="hidden xl:inline">Warm</span>
				</span>
			)}

			{liveState?.currentModeId && liveState.currentModeId !== 'default' && (
				<span
					className="px-1.5 py-0.5 rounded text-2xs font-medium capitalize"
					style={{
						backgroundColor: `${theme.colors.border}55`,
						color: theme.colors.textMain,
					}}
					title={`Active ${session.toolType} mode`}
				>
					{liveState.currentModeId.replace(/-/g, ' ')}
				</span>
			)}

			{!isPhone && liveState?.fastModeActive && (
				<span
					className="inline-flex items-center gap-0.5 text-xs"
					style={{ color: theme.colors.textDim }}
					title="OMP Fast Mode active"
				>
					<Zap className="w-3 h-3" />
					<span className="hidden xl:inline">Fast</span>
				</span>
			)}

			{!isPhone && branchPr && (
				<button
					data-studio-branch-pr
					type="button"
					onClick={() => void window.maestro?.shell?.openExternal(branchPr.url)}
					className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--bg-hover-wash)] transition-colors cursor-pointer"
					style={{ color: theme.colors.textDim }}
					title={`Open Pull Request #${branchPr.number} (${branchPr.isDraft ? 'Draft' : branchPr.state})`}
				>
					<GitPullRequest className="w-3.5 h-3.5" />
					<span>#{branchPr.number}</span>
				</button>
			)}

			{showJobs && (
				<button
					type="button"
					data-studio-jobs
					onClick={() => setBgJobsOpen(true)}
					className="inline-flex items-center justify-center gap-1.5 rounded-md hover:bg-[var(--studio-hover)]"
					aria-label={`Background jobs and workers: ${runningCount} running`}
					title={`Background jobs and workers across all agents: ${runningCount} running${bgJobsHint}`}
				>
					Jobs
					<span data-studio-work-count={runningCount || undefined}>{runningCount}</span>
				</button>
			)}

			{!isPhone && costUsd > 0 && (
				<span
					className="header-cost-widget tabular-nums"
					style={{ color: theme.colors.textDim }}
					title={telemetryParts.length > 0 ? telemetryParts.join(' · ') : formatCost(costUsd)}
				>
					{formatCost(costUsd)}
				</span>
			)}
		</div>
	);
});
