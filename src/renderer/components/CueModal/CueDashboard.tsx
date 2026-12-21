/**
 * CueDashboard - Dashboard tab body: the fleet questions no other tab answers.
 *
 *   - a one-line stat strip,
 *   - When it runs (runs per hour, the next fires),
 *   - What triggers what (chains, loops in red),
 *   - Needs attention (failing, late, never fired, unowned, off, spent),
 *   - Active Runs with Stop.
 *
 * Per-agent rows and their actions (Edit YAML, Remove cue.yaml, Run Now, queue
 * depth, the ownership warning) live on the Pipeline List tab's By agent
 * headers. Pure presentational: CueModal owns the data and the callbacks.
 */

import { useMemo } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Theme } from '../../types';
import type { CueSessionStatus } from '../../hooks/useCue';
import type { CuePipeline } from '../../../shared/cue-pipeline-types';
import type { CueRunResult } from '../../../shared/cue/contracts';
import type { CueFleetSummary } from '../../../shared/cue/fleet-summary';
import { CUE_COLOR } from '../../../shared/cue-pipeline-types';
import { isCueStartFailureReason, isUnreadableLeaseReason } from '../../../shared/cue/lease-reason';
import { ActiveRunsList } from './ActiveRunsList';
import { FleetStatStrip } from './fleet/FleetStatStrip';
import { WhenItRunsPanel } from './fleet/WhenItRunsPanel';
import { ChainsPanel } from './fleet/ChainsPanel';
import { AttentionPanel } from './fleet/AttentionPanel';

export interface CueDashboardProps {
	theme: Theme;
	loading: boolean;
	error: string | null;
	graphError: string | null;
	/** Set while another Maestro process holds the engine lease. */
	leaseBlockedReason: string | null;
	onRetry: () => void;
	sessions: CueSessionStatus[];
	activeRuns: CueRunResult[];
	queueStatus: Record<string, number>;
	dashboardPipelines: CuePipeline[];
	subscriptionPipelineMap: Map<string, { name: string; color: string }>;
	/** Null until the first fleet summary arrives. */
	fleet: CueFleetSummary | null;
	fleetError: string | null;
	activeRunsExpanded: boolean;
	setActiveRunsExpanded: (expanded: boolean) => void;
	/** Open a pipeline, by name, on the Pipeline Graph tab. */
	onOpenPipeline: (pipelineName: string) => void;
	/** Show one agent on the Pipeline List tab, grouped by agent. */
	onOpenAgent: (sessionId: string) => void;
	/** Fire-and-forget - matches ActiveRunsList's onClick invocation. Any returned
	 *  promise is discarded; errors should be surfaced via toasts in the caller. */
	onStopRun: (runId: string) => void;
	onStopAll: () => void;
}

export function CueDashboard({
	theme,
	loading,
	error,
	graphError,
	leaseBlockedReason,
	onRetry,
	sessions,
	activeRuns,
	queueStatus,
	dashboardPipelines,
	subscriptionPipelineMap,
	fleet,
	fleetError,
	activeRunsExpanded,
	setActiveRunsExpanded,
	onOpenPipeline,
	onOpenAgent,
	onStopRun,
	onStopAll,
}: CueDashboardProps) {
	const pipelineColors = useMemo(
		() => new Map(dashboardPipelines.map((p) => [p.name, p.color])),
		[dashboardPipelines]
	);
	const queued = useMemo(
		() => Object.values(queueStatus).reduce((sum, n) => sum + n, 0),
		[queueStatus]
	);
	const bannerError = error || graphError || fleetError;

	const isStartFailure = Boolean(leaseBlockedReason && isCueStartFailureReason(leaseBlockedReason));
	const leaseNoticeColor = isStartFailure ? theme.colors.error : theme.colors.warning;

	if (loading) {
		return (
			<div className="text-center py-12 text-sm" style={{ color: theme.colors.textDim }}>
				Loading Cue status...
			</div>
		);
	}

	return (
		<>
			{bannerError && (
				<div
					className="flex items-center gap-2 px-3 py-2 rounded-md text-xs"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						border: `1px solid ${theme.colors.error}40`,
						color: theme.colors.error,
					}}
				>
					<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
					<span className="flex-1">{bannerError}</span>
					<button
						onClick={onRetry}
						className="px-2 py-0.5 rounded text-xs hover:opacity-80"
						style={{ color: theme.colors.textMain }}
					>
						Retry
					</button>
				</div>
			)}

			{/* Cue is on, but the engine is idle. Without this the dashboard looks
			    identical to a healthy idle one: nothing running, no reason given.
			    Another process owning the engine is not an error - this app takes
			    over on its own once the other one quits - so it reads as a warning.
			    A database that would not open never clears by itself, so it reads
			    as an error and promises nothing. */}
			{leaseBlockedReason && (
				<div
					className="flex items-center gap-2 px-3 py-2 rounded-md text-xs select-text"
					style={{
						backgroundColor: `${leaseNoticeColor}15`,
						border: `1px solid ${leaseNoticeColor}40`,
						color: leaseNoticeColor,
					}}
					data-testid="cue-lease-blocked-notice"
				>
					<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" />
					<span className="flex-1">
						{isStartFailure
							? `${leaseBlockedReason}.`
							: isUnreadableLeaseReason(leaseBlockedReason)
								? leaseBlockedReason
								: `${leaseBlockedReason}. This window will take over automatically when that process stops.`}
					</span>
				</div>
			)}

			<FleetStatStrip
				theme={theme}
				pipelineCount={dashboardPipelines.length}
				agentCount={fleet?.agentCount ?? null}
				runs24h={
					fleet && fleet.historyAvailable !== false
						? fleet.totals.work.runs + fleet.totals.heartbeat.runs
						: null
				}
				heartbeatRuns24h={
					fleet && fleet.historyAvailable !== false ? fleet.totals.heartbeat.runs : null
				}
				historyUnavailable={fleet?.historyAvailable === false}
				running={activeRuns.length}
				queued={queued}
				failing={
					fleet ? (fleet.attention.find((g) => g.kind === 'failing')?.items.length ?? 0) : null
				}
			/>

			{fleet ? (
				<>
					<WhenItRunsPanel
						theme={theme}
						summary={fleet}
						pipelineColors={pipelineColors}
						onOpenPipeline={onOpenPipeline}
					/>
					<div className="flex flex-wrap gap-4 items-start">
						<ChainsPanel
							theme={theme}
							chains={fleet.chains}
							pipelineColors={pipelineColors}
							onOpenPipeline={onOpenPipeline}
						/>
						<AttentionPanel
							theme={theme}
							groups={fleet.attention}
							onOpenPipeline={onOpenPipeline}
							onOpenAgent={onOpenAgent}
							historyUnavailable={fleet.historyAvailable === false}
						/>
					</div>
				</>
			) : (
				!fleetError && (
					<div className="text-center py-8 text-sm" style={{ color: theme.colors.textDim }}>
						Loading the fleet summary...
					</div>
				)
			)}

			{/* Active Runs */}
			<div>
				<button
					onClick={() => setActiveRunsExpanded(!activeRunsExpanded)}
					className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider mb-3 hover:opacity-80 transition-opacity"
					style={{ color: theme.colors.textDim }}
				>
					Active Runs
					{activeRuns.length > 0 && (
						<span
							className="px-1.5 py-0.5 rounded-full text-2xs font-bold"
							style={{ backgroundColor: CUE_COLOR, color: '#fff' }}
						>
							{activeRuns.length}
						</span>
					)}
					{activeRuns.length > 0 && sessions.some((s) => s.activeRuns > 0) && (
						<span
							className="text-2xs font-normal normal-case tracking-normal"
							style={{ color: theme.colors.textDim }}
						>
							{sessions
								.filter((s) => s.activeRuns > 0)
								.map(
									(s) =>
										`${s.sessionName}: ${s.activeRuns} slot${s.activeRuns !== 1 ? 's' : ''} used`
								)
								.join(' · ')}
						</span>
					)}
				</button>
				{activeRunsExpanded && (
					<ActiveRunsList
						runs={activeRuns}
						theme={theme}
						onStopRun={onStopRun}
						onStopAll={onStopAll}
						subscriptionPipelineMap={subscriptionPipelineMap}
					/>
				)}
			</div>
		</>
	);
}
