/**
 * CueDashboard - Dashboard tab body: the fleet questions no other tab answers.
 *
 *   - a one-line stat strip,
 *   - When it runs (runs per hour, the next fires) beside Needs attention
 *     (failing, late, never fired, unowned, off, spent): both answer "is
 *     anything wrong right now", so they share the first screen,
 *   - Flows, full width: every pipeline from its trigger down,
 *   - Active Runs under a static header, with Stop.
 *
 * Per-agent rows and their actions (Edit YAML, Remove cue.yaml, Run Now, queue
 * depth, the ownership warning) live on the Pipeline List tab's By agent
 * headers. Pure presentational: CueModal owns the data and the callbacks.
 */

import { useMemo } from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Theme } from '../../types';
import type { CuePipeline } from '../../../shared/cue-pipeline-types';
import type { CueRunResult } from '../../../shared/cue/contracts';
import type { CueFleetSummary } from '../../../shared/cue/fleet-summary';
import { isCueStartFailureReason, isUnreadableLeaseReason } from '../../../shared/cue/lease-reason';
import { ActiveRunsList } from './ActiveRunsList';
import { CueErrorBanner } from './CueErrorBanner';
import { FleetStatStrip } from './fleet/FleetStatStrip';
import { WhenItRunsPanel } from './fleet/WhenItRunsPanel';
import { FlowsPanel } from './fleet/FlowsPanel';
import { AttentionPanel } from './fleet/AttentionPanel';

export interface CueDashboardProps {
	theme: Theme;
	loading: boolean;
	error: string | null;
	graphError: string | null;
	/** Set while another Maestro process holds the engine lease. */
	leaseBlockedReason: string | null;
	onRetry: () => void;
	activeRuns: CueRunResult[];
	queueStatus: Record<string, number>;
	dashboardPipelines: CuePipeline[];
	subscriptionPipelineMap: Map<string, { name: string; color: string }>;
	/** Null until the first fleet summary arrives. */
	fleet: CueFleetSummary | null;
	fleetError: string | null;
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
	activeRuns,
	queueStatus,
	dashboardPipelines,
	subscriptionPipelineMap,
	fleet,
	fleetError,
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
			{bannerError && <CueErrorBanner theme={theme} message={bannerError} onRetry={onRetry} />}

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
				lastRunFailed={
					fleet?.attention.find((g) => g.kind === 'failed-last-run')?.items.length ?? 0
				}
			/>

			{fleet ? (
				<>
					<div className="flex flex-wrap gap-4 items-start">
						<div className="min-w-0" style={{ flex: '3 1 520px' }}>
							<WhenItRunsPanel
								theme={theme}
								summary={fleet}
								pipelineColors={pipelineColors}
								onOpenPipeline={onOpenPipeline}
							/>
						</div>
						<AttentionPanel
							theme={theme}
							groups={fleet.attention}
							onOpenPipeline={onOpenPipeline}
							onOpenAgent={onOpenAgent}
							historyUnavailable={fleet.historyAvailable === false}
						/>
					</div>
					<FlowsPanel
						theme={theme}
						flows={fleet.flows}
						nowMs={fleet.generatedAtMs}
						historyAvailable={fleet.historyAvailable !== false}
						onOpenPipeline={onOpenPipeline}
					/>
				</>
			) : (
				!fleetError && (
					<div className="text-center py-8 text-sm" style={{ color: theme.colors.textDim }}>
						Loading the fleet summary...
					</div>
				)
			)}

			<ActiveRunsList
				runs={activeRuns}
				theme={theme}
				onStopRun={onStopRun}
				onStopAll={onStopAll}
				subscriptionPipelineMap={subscriptionPipelineMap}
			/>
		</>
	);
}
