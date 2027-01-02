/**
 * One line of fleet numbers across the top of the Dashboard tab.
 *
 * "Runs, last 24h" and not a lifetime total: run history is pruned (14 days by
 * default), so a lifetime count would be the size of the retention window
 * dressed up as all-time.
 */

import { BatteryCharging } from 'lucide-react';
import type { Theme } from '../../../types';
import { formatCount, formatNumber } from '../../../../shared/formatters';

/** GitHub-stars style magnitude for a count that is only read roughly: 16.2k. */
function formatCompactCount(n: number): string {
	return formatNumber(n).replace('K', 'k');
}

export interface FleetStatStripProps {
	theme: Theme;
	pipelineCount: number;
	agentCount: number | null;
	runs24h: number | null;
	heartbeatRuns24h: number | null;
	/** Run history could not be read: say so where the run count would be. */
	historyUnavailable?: boolean;
	running: number;
	queued: number;
	failing: number | null;
	/**
	 * Subscriptions whose newest run failed but whose streak is still under its
	 * alert threshold. Shown only when there are some.
	 */
	lastRunFailed?: number;
	/** Subscriptions that wait for power now. 0 on power, or with Save battery off. */
	waitingOnBattery?: number;
	onOpenBattery?: () => void;
}

export function FleetStatStrip({
	theme,
	pipelineCount,
	agentCount,
	runs24h,
	heartbeatRuns24h,
	historyUnavailable = false,
	running,
	queued,
	failing,
	lastRunFailed = 0,
	waitingOnBattery = 0,
	onOpenBattery,
}: FleetStatStripProps) {
	const plural = (n: number, one: string, many = `${one}s`) =>
		`${formatCount(n)} ${n === 1 ? one : many}`;
	const item = 'whitespace-nowrap';
	return (
		<div
			className="flex items-center gap-x-8 gap-y-1 flex-wrap px-4 py-2.5 rounded-lg text-sm"
			style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textMain }}
			data-testid="cue-fleet-strip"
		>
			<span className={item}>{plural(pipelineCount, 'pipeline')}</span>
			{agentCount !== null && <span className={item}>{plural(agentCount, 'agent')}</span>}
			{historyUnavailable && (
				<span
					className={item}
					style={{ color: theme.colors.warning }}
					title="The Cue database could not be read, so past runs are not counted."
					data-testid="cue-fleet-strip-history-unavailable"
				>
					run history unavailable
				</span>
			)}
			{runs24h !== null && (
				<span
					className={item}
					title={
						heartbeatRuns24h !== null
							? `${formatCount(heartbeatRuns24h)} heartbeat runs, ${formatCount(
									runs24h - heartbeatRuns24h
								)} other runs. Counted over the last 24 local hours.`
							: undefined
					}
				>
					{formatCompactCount(runs24h)} {runs24h === 1 ? 'run' : 'runs'}, last 24h
				</span>
			)}
			<span
				className={item}
				style={{ color: running > 0 ? theme.colors.accent : theme.colors.textDim }}
			>
				{running > 0 ? '● ' : ''}
				{formatCount(running)} running now
			</span>
			<span
				className={item}
				style={{ color: queued > 0 ? theme.colors.textMain : theme.colors.textDim }}
			>
				{formatCount(queued)} queued
			</span>
			{waitingOnBattery > 0 && (
				<button
					type="button"
					onClick={onOpenBattery}
					className={`${item} flex items-center gap-1.5 rounded hover:underline`}
					style={{ color: theme.colors.warning }}
					title="They start when power returns. Click to see which ones."
					data-testid="cue-fleet-strip-battery"
				>
					<BatteryCharging className="w-3.5 h-3.5" aria-hidden />
					{formatCount(waitingOnBattery)} waiting: on battery
				</button>
			)}
			<span className="flex-1" />
			{lastRunFailed > 0 && (
				<span
					className={item}
					style={{ color: theme.colors.warning }}
					title="Their newest run failed, but not yet as many times in a row as the alert threshold."
					data-testid="cue-fleet-strip-last-run-failed"
				>
					{formatCount(lastRunFailed)} failed last run
				</span>
			)}
			{failing !== null && (
				<span
					className={`${item} font-semibold`}
					style={{ color: failing > 0 ? theme.colors.error : theme.colors.textDim }}
				>
					{formatCount(failing)} failing
				</span>
			)}
		</div>
	);
}
