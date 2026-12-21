/**
 * "When it runs": runs per local hour over the last day, then the next 8 hours
 * of projected fires as dashed bars. Runs or runtime; heartbeats hidden by
 * default. Clicking a bar lists what ran in that hour (or what is due in it).
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../../types';
import {
	HOUR_MS,
	type CueFleetRunGroup,
	type CueFleetSummary,
} from '../../../../shared/cue/fleet-summary';
import { formatCount } from '../../../../shared/formatters';
import { formatDurationCompact } from '../../../../shared/duration';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { ChartTooltip } from '../../widgets';
import { cueService } from '../../../services/cue';
import { PipelineDot } from '../StatusDot';
import {
	buildFleetChartBars,
	hourLabel,
	type FleetChartBar,
	type FleetChartMetric,
} from './fleetChartModel';

const CHART_HEIGHT = 120;

export interface WhenItRunsPanelProps {
	theme: Theme;
	summary: CueFleetSummary;
	/** Pipeline color by pipeline name, for the dots in the hour list. */
	pipelineColors: ReadonlyMap<string, string>;
	onOpenPipeline: (pipelineName: string) => void;
}

interface HourRow {
	key: string;
	pipelineName: string;
	subscriptionName: string;
	sessionName: string;
	count: number;
	failed: number;
	runtimeMs: number;
	heartbeat: boolean;
	/** A projected fire, not a recorded run: counts and runtime are estimates. */
	due: boolean;
}

function formatValue(value: number, metric: FleetChartMetric): string {
	return metric === 'runs' ? formatCount(Math.round(value)) : formatDurationCompact(value);
}

function rangeLabel(bar: Pick<FleetChartBar, 'startMs' | 'endMs'>): string {
	const from = new Date(bar.startMs);
	const to = new Date(bar.endMs);
	return `${hourLabel(from.getHours())}:00-${hourLabel(to.getHours())}:00`;
}

export function WhenItRunsPanel({
	theme,
	summary,
	pipelineColors,
	onOpenPipeline,
}: WhenItRunsPanelProps) {
	const [metric, setMetric] = useState<FleetChartMetric>('runs');
	const [hideHeartbeats, setHideHeartbeats] = useState(true);
	const [selectedStart, setSelectedStart] = useState<number | null>(null);
	const [hover, setHover] = useState<{ bar: FleetChartBar; x: number; y: number } | null>(null);
	const [pastRuns, setPastRuns] = useState<
		{ rows: CueFleetRunGroup[]; error?: undefined } | { rows?: undefined; error: string } | null
	>(null);

	const { bars, max } = useMemo(
		() => buildFleetChartBars(summary, metric, !hideHeartbeats),
		[summary, metric, hideHeartbeats]
	);
	const selected = bars.find((b) => b.startMs === selectedStart) ?? null;
	const pastBars = bars.filter((b) => b.kind === 'past');
	const futureBars = bars.filter((b) => b.kind === 'future');
	const heartbeatShare = summary.totals.heartbeat.runs;
	const historyUnavailable = summary.historyAvailable === false;
	// A bar's past part is unknown, not zero, without history. What is still due
	// in the current hour comes from the schedules and stays.
	const pastUnknown = (bar: Pick<FleetChartBar, 'kind'>) =>
		historyUnavailable && bar.kind !== 'future';
	// Heartbeats in the SELECTED hour, ran or due: the day's total says nothing
	// about why one hour's list is empty.
	const selectedHeartbeats = !selected
		? 0
		: selected.kind === 'past'
			? (summary.hours.find((h) => h.startMs === selected.startMs)?.heartbeat.runs ?? 0)
			: (summary.upcoming.find((h) => h.startMs === selected.startMs)?.heartbeat.fires ?? 0);

	// The runs of a past hour come from the database on demand, grouped there.
	// They refetch with each summary refresh, a closed hour too: a run that
	// started in it can finish or fail later. The rows already shown stay until
	// the new ones arrive.
	// No history to read: nothing to ask for (the detail says it is unknown).
	const selectedPastStart =
		selected?.kind === 'past' && !historyUnavailable ? selected.startMs : null;
	const refreshKey = summary.generatedAtMs;
	const shownQueryRef = useRef<string | null>(null);
	useEffect(() => {
		if (selectedPastStart === null) {
			shownQueryRef.current = null;
			setPastRuns(null);
			return;
		}
		let cancelled = false;
		const query = `${selectedPastStart}:${hideHeartbeats}`;
		if (shownQueryRef.current !== query) {
			shownQueryRef.current = query;
			setPastRuns(null);
		}
		cueService
			.getFleetHourRuns({
				startMs: selectedPastStart,
				endMs: selectedPastStart + HOUR_MS,
				includeHeartbeats: !hideHeartbeats,
			})
			.then(
				(rows) => {
					if (!cancelled) setPastRuns({ rows });
				},
				(err: unknown) => {
					if (!cancelled) {
						setPastRuns({ error: err instanceof Error ? err.message : 'Could not load this hour' });
					}
				}
			);
		return () => {
			cancelled = true;
		};
	}, [selectedPastStart, hideHeartbeats, refreshKey]);

	const hourRows: HourRow[] | null = useMemo(() => {
		if (!selected) return null;
		// Fires still to come in this hour: every row of a future hour, and the
		// rest of the current one, listed after what already ran.
		const dueRows: HourRow[] =
			selected.kind === 'future' || selected.current
				? summary.upcomingFires
						.filter((f) => f.hourStartMs === selected.startMs && (!hideHeartbeats || !f.heartbeat))
						.map((f) => ({
							key: `due\u0000${f.sessionId}\u0000${f.subscriptionName}`,
							pipelineName: f.pipelineName,
							subscriptionName: f.subscriptionName,
							sessionName: f.sessionName,
							count: f.fires,
							failed: 0,
							runtimeMs: f.estRuntimeMs,
							heartbeat: f.heartbeat,
							due: true,
						}))
				: [];
		if (selected.kind === 'future') return dueRows;
		if (!pastRuns?.rows) return null;
		return [
			...pastRuns.rows.map((run) => ({
				key: `${run.sessionId}\u0000${run.subscriptionName}\u0000${run.outputPhase ? 'output' : 'run'}`,
				pipelineName: run.pipelineName,
				subscriptionName: run.subscriptionName,
				sessionName: run.sessionName,
				count: run.runs,
				failed: run.failed,
				runtimeMs: run.runtimeMs,
				heartbeat: run.heartbeat,
				due: false,
			})),
			...dueRows,
		];
	}, [selected, pastRuns, summary.upcomingFires, hideHeartbeats]);

	const heightOf = (value: number) =>
		max > 0 && value > 0 ? Math.max(2, Math.round((value / max) * CHART_HEIGHT)) : 0;

	const renderBar = (bar: FleetChartBar) => {
		const isSelected = bar.startMs === selectedStart;
		const solid = heightOf(bar.value);
		const pending = bar.pending > 0 ? Math.max(2, heightOf(bar.value + bar.pending) - solid) : 0;
		const failedHeight =
			metric === 'runs' && bar.failed > 0 && bar.value > 0
				? Math.max(2, Math.round((bar.failed / bar.value) * solid))
				: 0;
		return (
			<button
				key={bar.key}
				type="button"
				className="flex-1 min-w-0 flex flex-col items-stretch justify-end focus-ring-inset rounded-sm group"
				style={{ height: CHART_HEIGHT + 18 }}
				onClick={() => setSelectedStart(isSelected ? null : bar.startMs)}
				onMouseMove={(e) => setHover({ bar, x: e.clientX, y: e.clientY })}
				onMouseLeave={() => setHover(null)}
				aria-label={`${bar.kind === 'future' ? 'Due' : 'Ran'} ${rangeLabel(bar)}: ${
					pastUnknown(bar) ? 'unknown, run history unavailable' : formatValue(bar.value, metric)
				}`}
				aria-pressed={isSelected}
				data-testid={`cue-fleet-bar-${bar.kind}-${bar.hour}`}
			>
				<div className="flex-1 flex flex-col justify-end px-[2px]">
					{pending > 0 && (
						<div
							className="rounded-t-sm"
							style={{
								height: pending,
								border: `1px dashed ${theme.colors.accent}`,
								borderBottom: 'none',
							}}
						/>
					)}
					{bar.kind === 'future' ? (
						solid > 0 && (
							<div
								className="rounded-sm group-hover:opacity-80"
								style={{
									height: solid,
									border: `1px dashed ${theme.colors.accent}`,
									boxShadow: isSelected ? `0 0 0 2px ${theme.colors.textMain}` : undefined,
								}}
							/>
						)
					) : (
						<div
							className={`flex flex-col justify-end overflow-hidden group-hover:opacity-80 ${
								pending > 0 ? 'rounded-b-sm' : 'rounded-sm'
							}`}
							style={{
								height: solid,
								backgroundColor: theme.colors.accent,
								boxShadow: isSelected ? `0 0 0 2px ${theme.colors.textMain}` : undefined,
							}}
						>
							{failedHeight > 0 && (
								<div style={{ height: failedHeight, backgroundColor: theme.colors.error }} />
							)}
						</div>
					)}
				</div>
				<div
					className="h-[18px] pt-1 text-2xs text-center tabular-nums"
					style={{ color: bar.current ? theme.colors.textMain : theme.colors.textDim }}
				>
					{bar.label ?? ''}
				</div>
			</button>
		);
	};

	return (
		<section
			className="rounded-lg px-4 py-3"
			style={{ backgroundColor: theme.colors.bgActivity }}
			data-testid="cue-fleet-when"
		>
			<div className="flex items-center gap-3 flex-wrap mb-2">
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					When it runs
				</h3>
				<span className="text-xs" style={{ color: theme.colors.textDim }}>
					last 24h, local time
				</span>
				<span className="flex-1" />
				<SegmentedControl
					value={metric}
					onChange={setMetric}
					options={[
						{ value: 'runs', label: 'Runs' },
						{
							value: 'runtime',
							label: 'Runtime',
							title: 'Wall-clock time of the runs that started in each hour',
						},
					]}
					theme={theme}
					ariaLabel="Chart metric"
					testId="cue-fleet-metric"
				/>
				<label
					className="flex items-center gap-1.5 text-xs cursor-pointer select-none"
					style={{ color: theme.colors.textDim }}
					title={
						historyUnavailable
							? 'time.heartbeat runs: unknown, run history unavailable'
							: `time.heartbeat runs: ${formatCount(heartbeatShare)} in the last 24h`
					}
				>
					<input
						type="checkbox"
						checked={hideHeartbeats}
						onChange={(e) => setHideHeartbeats(e.target.checked)}
						className="cursor-pointer"
						style={{ accentColor: theme.colors.accent }}
						data-testid="cue-fleet-hide-heartbeats"
					/>
					Hide heartbeats
				</label>
			</div>

			{historyUnavailable && (
				<div
					className="text-xs mb-2"
					style={{ color: theme.colors.warning }}
					data-testid="cue-fleet-history-unavailable"
				>
					Run history is unavailable: the Cue database could not be read. Past hours are not
					counted, so an empty bar does not mean nothing ran.
				</div>
			)}
			<div className="flex items-end gap-0">
				<div
					className="flex items-end"
					style={{ flex: `${pastBars.length} 1 0`, opacity: historyUnavailable ? 0.35 : 1 }}
				>
					{pastBars.map(renderBar)}
				</div>
				<div
					className="relative mx-1 self-stretch"
					style={{ borderLeft: `1px dashed ${theme.colors.accent}`, marginBottom: 18 }}
				>
					<span className="absolute top-0 left-1 text-2xs" style={{ color: theme.colors.accent }}>
						now
					</span>
				</div>
				<div className="flex flex-col" style={{ flex: `${futureBars.length} 1 0` }}>
					<div className="flex items-end">{futureBars.map(renderBar)}</div>
				</div>
			</div>
			<div className="flex text-2xs -mt-[14px]" style={{ color: theme.colors.textDim }}>
				<div style={{ flex: `${pastBars.length} 1 0` }} />
				<div
					className="text-center whitespace-nowrap"
					style={{ flex: `${futureBars.length} 1 0`, paddingLeft: 8 }}
				>
					{!summary.engineEnabled
						? 'Cue is off: nothing is scheduled'
						: summary.upcomingFires.length > 0
							? 'next 8h, from schedules'
							: 'next 8h: nothing scheduled'}
				</div>
			</div>

			{selected && (
				<div
					className="mt-3 pt-3 border-t select-text"
					style={{ borderColor: theme.colors.border }}
					data-testid="cue-fleet-hour-detail"
				>
					<div className="flex items-center gap-2 mb-2 text-xs">
						<span className="font-semibold" style={{ color: theme.colors.textMain }}>
							{selected.kind === 'future' ? 'Due' : 'Ran'} {rangeLabel(selected)}
						</span>
						<span style={{ color: theme.colors.textDim }}>
							{selected.kind === 'future'
								? `${formatValue(selected.value, metric)} ${metric === 'runs' ? 'fires' : 'estimated'}`
								: pastUnknown(selected)
									? `unknown${
											selected.pending > 0
												? `, ${formatValue(selected.pending, metric)} still due`
												: ''
										}`
									: `${formatValue(selected.value + selected.pending, metric)}${
											selected.current && selected.pending > 0 ? ' incl. still to come' : ''
										}`}
						</span>
						<span className="flex-1" />
						<button
							onClick={() => setSelectedStart(null)}
							className="opacity-60 hover:opacity-100"
							style={{ color: theme.colors.textDim }}
							aria-label="Close hour detail"
						>
							<X className="w-3.5 h-3.5" />
						</button>
					</div>
					{historyUnavailable && selected.kind === 'past' ? (
						<div className="text-xs py-2" style={{ color: theme.colors.textDim }}>
							Run history is unavailable, so what ran in this hour is unknown.
						</div>
					) : pastRuns?.error && selected.kind === 'past' ? (
						<div
							className="text-xs py-2"
							style={{ color: theme.colors.error }}
							data-testid="cue-fleet-hour-error"
						>
							Could not load this hour: {pastRuns.error}
						</div>
					) : hourRows === null ? (
						<div className="text-xs py-2" style={{ color: theme.colors.textDim }}>
							Loading...
						</div>
					) : hourRows.length === 0 ? (
						<div className="text-xs py-2" style={{ color: theme.colors.textDim }}>
							{selected.kind === 'future'
								? hideHeartbeats && selectedHeartbeats > 0
									? 'Only heartbeats are due in this hour.'
									: 'Nothing on a schedule in this hour.'
								: hideHeartbeats && selectedHeartbeats > 0
									? 'Nothing but heartbeats ran in this hour.'
									: 'Nothing ran in this hour.'}
						</div>
					) : (
						<ul className="space-y-0.5 max-h-48 overflow-y-auto">
							{hourRows.map((row) => (
								<li key={row.key}>
									<button
										type="button"
										className="w-full flex items-center gap-2 px-2 py-1 rounded text-xs text-left hover:bg-white/5 disabled:cursor-default"
										onClick={() => row.pipelineName && onOpenPipeline(row.pipelineName)}
										disabled={!row.pipelineName}
										title={row.pipelineName ? 'Open on the Pipeline Graph tab' : undefined}
									>
										{row.pipelineName && pipelineColors.get(row.pipelineName) && (
											<PipelineDot
												color={pipelineColors.get(row.pipelineName)!}
												name={row.pipelineName}
											/>
										)}
										<span className="truncate" style={{ color: theme.colors.textMain }}>
											{row.pipelineName ? `${row.pipelineName} / ` : ''}
											{row.subscriptionName}
										</span>
										<span className="truncate" style={{ color: theme.colors.textDim }}>
											on {row.sessionName}
										</span>
										<span className="flex-1" />
										{row.failed > 0 && (
											<span style={{ color: theme.colors.error }}>{row.failed} failed</span>
										)}
										<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
											{row.due ? `due ${row.count}x` : `${row.count}x`}
										</span>
										<span
											className="tabular-nums w-16 text-right"
											style={{ color: theme.colors.textDim }}
										>
											{row.runtimeMs > 0
												? `${row.due ? '~' : ''}${formatDurationCompact(row.runtimeMs)}`
												: '-'}
										</span>
									</button>
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			<ChartTooltip
				anchor={hover ? { x: hover.x, y: hover.y } : null}
				theme={theme}
				testId="cue-fleet-tooltip"
			>
				{hover && (
					<>
						<div className="font-semibold">
							{hover.bar.kind === 'future' ? 'Due ' : ''}
							{rangeLabel(hover.bar)}
						</div>
						{pastUnknown(hover.bar) ? (
							<div>Run history unavailable</div>
						) : (
							<div>
								{formatValue(hover.bar.value, metric)}{' '}
								{metric === 'runs' ? (hover.bar.kind === 'future' ? 'fires' : 'runs') : ''}
								{hover.bar.failed > 0 ? ` · ${hover.bar.failed} failed` : ''}
							</div>
						)}
						{hover.bar.pending > 0 && (
							<div>+{formatValue(hover.bar.pending, metric)} still due this hour</div>
						)}
					</>
				)}
			</ChartTooltip>
		</section>
	);
}
