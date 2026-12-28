/**
 * CueDashboard - Dashboard tab body: the fleet questions no other tab answers.
 *
 *   - what Cue holds for the user, only when there is something (`heldItems`),
 *   - a one-line stat strip,
 *   - When it runs (runs per hour, the next fires) beside Needs attention
 *     (failing, late, never fired, unowned, off, spent): both answer "is
 *     anything wrong right now", so they share a row and its height. An hour
 *     clicked in the chart lists its runs in a full-width card below them,
 *   - Active Runs under a static header, with Stop.
 *
 * Per-agent rows and their actions (Edit YAML, Remove cue.yaml, Run Now, queue
 * depth, the ownership warning) live on the Pipeline List tab's By agent
 * headers. Pure presentational: CueModal owns the data and the callbacks.
 */

import { useMemo, type ReactNode } from 'react';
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
import { AttentionPanel } from './fleet/AttentionPanel';
import { CueStatusBanner } from './shared';

export interface CueDashboardProps {
	theme: Theme;
	loading: boolean;
	error: string | null;
	graphError: string | null;
	/** Set while another Maestro process holds the engine lease. */
	leaseBlockedReason: string | null;
	/** Drawn above the fleet panels; renders nothing when Cue holds nothing. */
	heldItems?: ReactNode;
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
	/** Open the Battery tab on what waits. */
	onOpenBattery: () => void;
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
	heldItems,
	onRetry,
	activeRuns,
	queueStatus,
	dashboardPipelines,
	subscriptionPipelineMap,
	fleet,
	fleetError,
	onOpenPipeline,
	onOpenAgent,
	onOpenBattery,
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
				<CueStatusBanner
					theme={theme}
					tone={isStartFailure ? 'error' : 'warning'}
					icon={<AlertTriangle className="w-3.5 h-3.5" />}
					className="select-text"
					testId="cue-lease-blocked-notice"
				>
					{isStartFailure
						? `${leaseBlockedReason}.`
						: isUnreadableLeaseReason(leaseBlockedReason)
							? leaseBlockedReason
							: `${leaseBlockedReason}. This window will take over automatically when that process stops.`}
				</CueStatusBanner>
			)}

			{heldItems}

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
				waitingOnBattery={
					fleet?.battery.saveBattery && fleet.battery.onBattery ? fleet.battery.subscriptions : 0
				}
				onOpenBattery={onOpenBattery}
			/>

			{fleet ? (
				<div className="flex flex-wrap gap-4">
					<WhenItRunsPanel
						theme={theme}
						summary={fleet}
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
