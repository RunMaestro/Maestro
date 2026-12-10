/**
 * CrewEfficiencyQuadrant - `$0` Local Cost-to-VV Efficiency Quadrant Sub-View
 * inside Crew HQ Roster (`Roster | Quadrant | Chemistry`, Phase 7D / Feature #5).
 *
 * Hard Invariants:
 * - Strictly declarative React JSX `<svg>` scatter plot (zero raw HTML injection).
 * - Zero hardcoded hex colors (resolves strictly via `theme.colors.*` + `COLORBLIND_*`).
 * - 4 archetypes (`Surgical Aces`, `Heavy Lifters`, `Volatile Bargains`, `Retry Burners`),
 *   `n < 5` Low-Sample Bench tray, `<= 200` point cap + overflow indicator,
 *   accessible `Scatter | Table` toggle, and explicit Enclave Notice on `All Workspaces`.
 */

import { useMemo, useState } from 'react';
import { AlertTriangle, ScatterChart, ShieldAlert, Table2 } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewAnalyticsHorizon,
	CrewQuadrantArchetype,
	CrewQuadrantBenchReason,
	CrewQuadrantPoint,
	CrewQuadrantReport,
	CrewWorkspaceScope,
} from '../../../shared/crew/types';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SortableTh } from '../ui/SortableTh';
import { ChartErrorBoundary } from '../widgets';
import { useTableSort } from '../../hooks/ui/useTableSort';
import {
	getCrewPersonaColor,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewEfficiencyQuadrantProps {
	theme: Theme;
	colorBlindMode: boolean;
	report: CrewQuadrantReport | null;
	loading?: boolean;
	horizon: CrewAnalyticsHorizon;
	onHorizonChange: (horizon: CrewAnalyticsHorizon) => void;
	workspaceScope: CrewWorkspaceScope;
	onWorkspaceScopeChange: (scope: CrewWorkspaceScope) => void;
	onSelectPersona?: (personaId: string) => void;
	onRetry?: () => void;
}

type QuadrantViewMode = 'scatter' | 'table';
type QuadrantSortKey = 'name' | 'archetype' | 'runs' | 'xValue' | 'firstPass' | 'vv';

const ARCHETYPE_LABELS: Record<CrewQuadrantArchetype, string> = {
	surgical_ace: 'Surgical Aces',
	heavy_lifter: 'Heavy Lifters',
	volatile_bargain: 'Volatile Bargains',
	retry_burner: 'Retry Burners',
};

const BENCH_REASON_LABELS: Record<CrewQuadrantBenchReason, string> = {
	insufficient_verified_runs: 'n < 5 verified runs',
	unscored_vv_only: 'Board-verified only (unscored VV)',
	tier_c_unverified_only: 'Unverified local turns only',
	missing_token_telemetry: 'Missing token telemetry',
	no_activity: 'No activity',
};

const SVG_WIDTH = 640;
const SVG_HEIGHT = 340;
const PAD_LEFT = 56;
const PAD_RIGHT = 24;
const PAD_TOP = 24;
const PAD_BOTTOM = 40;
const PLOT_W = SVG_WIDTH - PAD_LEFT - PAD_RIGHT;
const PLOT_H = SVG_HEIGHT - PAD_TOP - PAD_BOTTOM;

function renderSquadShape(
	squad: string,
	cx: number,
	cy: number,
	r: number,
	fill: string,
	stroke: string,
	dashed: boolean
) {
	const dashArray = dashed ? '3 2' : undefined;
	switch (squad.toLowerCase()) {
		case 'governance': {
			const pts = `${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`;
			return (
				<polygon
					points={pts}
					fill={fill}
					fillOpacity={dashed ? 0.2 : 0.78}
					stroke={stroke}
					strokeWidth={1.6}
					strokeDasharray={dashArray}
				/>
			);
		}
		case 'ops':
			return (
				<rect
					x={cx - r * 0.85}
					y={cy - r * 0.85}
					width={r * 1.7}
					height={r * 1.7}
					rx={2}
					fill={fill}
					fillOpacity={dashed ? 0.2 : 0.78}
					stroke={stroke}
					strokeWidth={1.6}
					strokeDasharray={dashArray}
				/>
			);
		case 'growth': {
			const pts = `${cx},${cy - r} ${cx + r * 0.95},${cy + r * 0.8} ${cx - r * 0.95},${cy + r * 0.8}`;
			return (
				<polygon
					points={pts}
					fill={fill}
					fillOpacity={dashed ? 0.2 : 0.78}
					stroke={stroke}
					strokeWidth={1.6}
					strokeDasharray={dashArray}
				/>
			);
		}
		default:
			return (
				<circle
					cx={cx}
					cy={cy}
					r={r}
					fill={fill}
					fillOpacity={dashed ? 0.2 : 0.78}
					stroke={stroke}
					strokeWidth={1.6}
					strokeDasharray={dashArray}
				/>
			);
	}
}

export function CrewEfficiencyQuadrant({
	theme,
	colorBlindMode,
	report,
	loading = false,
	horizon,
	onHorizonChange,
	workspaceScope,
	onWorkspaceScopeChange,
	onSelectPersona,
	onRetry,
}: CrewEfficiencyQuadrantProps) {
	const [viewMode, setViewMode] = useState<QuadrantViewMode>('scatter');
	const [hoveredPoint, setHoveredPoint] = useState<CrewQuadrantPoint | null>(null);

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<QuadrantSortKey>('vv', {
		defaultDirectionFor: (k) => (k === 'name' || k === 'archetype' ? 'asc' : 'desc'),
	});

	const points = useMemo(() => (report?.points ?? []).slice(0, 200), [report]);
	const bench = useMemo(() => report?.lowSampleBench ?? [], [report]);

	const sortedPoints = useMemo(() => {
		return [...points].sort((a, b) => {
			let diff = 0;
			if (sortKey === 'name') diff = a.displayName.localeCompare(b.displayName);
			else if (sortKey === 'archetype') diff = a.archetype.localeCompare(b.archetype);
			else if (sortKey === 'runs') diff = a.nEvaluated - b.nEvaluated;
			else if (sortKey === 'xValue') diff = a.xValue - b.xValue;
			else if (sortKey === 'firstPass') diff = a.firstPassGateRatePct - b.firstPassGateRatePct;
			else diff = a.totalAuditedVv - b.totalAuditedVv;
			return isDescending ? -diff : diff;
		});
	}, [points, sortKey, isDescending]);

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const xMax = useMemo(() => {
		const vals = points.map((p) => p.xValue);
		if (report?.xThreshold !== null && report?.xThreshold !== undefined) {
			vals.push(report.xThreshold * 1.4);
		}
		return Math.max(1, ...vals) * 1.12;
	}, [points, report]);

	const mapX = (x: number) => PAD_LEFT + (Math.max(0, x) / xMax) * PLOT_W;
	const mapY = (yPct: number) =>
		PAD_TOP + PLOT_H - (Math.max(0, Math.min(100, yPct)) / 100) * PLOT_H;

	const xAxisLabel =
		report?.xAxisMode === 'vv_per_1m_billable_tokens'
			? 'Audited VV / 1M Billable Tokens'
			: 'Audited VV / $ USD';

	const enclaveNotice =
		report?.scope.enclaveIsolationNotice ??
		(workspaceScope === 'all'
			? 'All Workspaces (commercial compartment only; regulated enclaves excluded)'
			: null);

	return (
		<div className="space-y-3" data-testid="crew-efficiency-quadrant">
			{/* Controls Toolbar */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl<CrewAnalyticsHorizon>
						value={horizon}
						onChange={onHorizonChange}
						theme={theme}
						ariaLabel="Quadrant horizon"
						testId="crew-quadrant-horizon"
						options={[
							{ value: '1w', label: '1W' },
							{ value: '1m', label: '1M' },
							{ value: '1q', label: '1Q' },
							{ value: '1y', label: '1Y' },
							{ value: 'all', label: 'All' },
						]}
					/>

					<SegmentedControl<CrewWorkspaceScope>
						value={workspaceScope}
						onChange={onWorkspaceScopeChange}
						theme={theme}
						ariaLabel="Quadrant workspace scope"
						testId="crew-quadrant-scope"
						options={[
							{ value: 'current', label: 'Current Workspace', shortLabel: 'Workspace' },
							{ value: 'all', label: 'All Workspaces', shortLabel: 'All WS' },
						]}
					/>
				</div>

				<div className="flex items-center gap-2">
					{report?.xAxisFallbackReason && (
						<span
							className="inline-flex items-center gap-1 text-2xs px-2 py-0.5 rounded border"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: warningColor,
								color: getCrewSemanticTextColor('warning', theme, colorBlindMode),
							}}
							data-testid="crew-quadrant-fallback-badge"
						>
							<AlertTriangle className="w-3 h-3" aria-hidden="true" />
							Token X-Axis ({report.fleetPricedTurnCoveragePct ?? 0}% priced)
						</span>
					)}

					<SegmentedControl<QuadrantViewMode>
						value={viewMode}
						onChange={setViewMode}
						theme={theme}
						ariaLabel="Quadrant display mode"
						testId="crew-quadrant-view-toggle"
						options={[
							{
								value: 'scatter',
								label: 'Scatter',
								icon: <ScatterChart className="w-3.5 h-3.5" aria-hidden="true" />,
							},
							{
								value: 'table',
								label: 'Table',
								icon: <Table2 className="w-3.5 h-3.5" aria-hidden="true" />,
							},
						]}
					/>
				</div>
			</div>

			{/* Explicit Enclave Isolation Notice when All Workspaces is selected */}
			{enclaveNotice && (
				<div
					className="flex items-center gap-2 rounded border px-3 py-1.5 text-2xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-quadrant-enclave-notice"
				>
					<ShieldAlert
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: accentColor }}
						aria-hidden="true"
					/>
					<span>{enclaveNotice}</span>
				</div>
			)}

			{loading && !report ? (
				<div className="text-xs py-6 text-center" style={{ color: theme.colors.textDim }}>
					Computing $0 local Cost-to-VV Quadrant...
				</div>
			) : viewMode === 'scatter' ? (
				<ChartErrorBoundary
					theme={theme}
					chartName="Cost-to-VV Efficiency Quadrant"
					onRetry={onRetry}
				>
					<div
						className="rounded-lg border p-3 space-y-2"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
					>
						{points.length === 0 ? (
							<div
								className="text-xs py-10 text-center"
								style={{ color: theme.colors.textDim }}
								data-testid="crew-quadrant-empty"
							>
								No personas have reached the n &gt;= 5 verified run threshold in this horizon yet.
								Inspect developing personas on the Low-Sample Bench below.
							</div>
						) : (
							<div className="relative overflow-x-auto">
								<svg
									viewBox={`0 0 ${SVG_WIDTH} ${SVG_HEIGHT}`}
									className="w-full h-auto max-h-[360px]"
									role="img"
									aria-label="Cost-to-VV Efficiency Quadrant scatter plot"
									data-testid="crew-quadrant-svg"
								>
									{/* Plot frame */}
									<rect
										x={PAD_LEFT}
										y={PAD_TOP}
										width={PLOT_W}
										height={PLOT_H}
										fill={theme.colors.bgMain}
										stroke={theme.colors.border}
										strokeWidth={1}
									/>

									{/* Dashed threshold crosshairs */}
									{report?.xThreshold !== null && report?.xThreshold !== undefined && (
										<line
											x1={mapX(report.xThreshold)}
											y1={PAD_TOP}
											x2={mapX(report.xThreshold)}
											y2={PAD_TOP + PLOT_H}
											stroke={theme.colors.border}
											strokeDasharray="4 4"
											strokeWidth={1.2}
										/>
									)}
									<line
										x1={PAD_LEFT}
										y1={mapY(report?.yThresholdPct ?? 75)}
										x2={PAD_LEFT + PLOT_W}
										y2={mapY(report?.yThresholdPct ?? 75)}
										stroke={theme.colors.border}
										strokeDasharray="4 4"
										strokeWidth={1.2}
									/>

									{/* 4 Archetype corner labels */}
									<text
										x={PAD_LEFT + PLOT_W - 8}
										y={PAD_TOP + 16}
										textAnchor="end"
										fontSize={10}
										fontWeight={600}
										fill={successColor}
									>
										Surgical Aces
									</text>
									<text
										x={PAD_LEFT + 8}
										y={PAD_TOP + 16}
										textAnchor="start"
										fontSize={10}
										fontWeight={600}
										fill={accentColor}
									>
										Heavy Lifters
									</text>
									<text
										x={PAD_LEFT + PLOT_W - 8}
										y={PAD_TOP + PLOT_H - 8}
										textAnchor="end"
										fontSize={10}
										fontWeight={600}
										fill={warningColor}
									>
										Volatile Bargains
									</text>
									<text
										x={PAD_LEFT + 8}
										y={PAD_TOP + PLOT_H - 8}
										textAnchor="start"
										fontSize={10}
										fontWeight={600}
										fill={errorColor}
									>
										Retry Burners
									</text>

									{/* Axis labels */}
									<text
										x={PAD_LEFT + PLOT_W / 2}
										y={SVG_HEIGHT - 8}
										textAnchor="middle"
										fontSize={11}
										fill={theme.colors.textDim}
									>
										{xAxisLabel}
									</text>
									<text
										x={14}
										y={PAD_TOP + PLOT_H / 2}
										textAnchor="middle"
										fontSize={11}
										fill={theme.colors.textDim}
										transform={`rotate(-90 14 ${PAD_TOP + PLOT_H / 2})`}
									>
										1st-Pass Gate %
									</text>

									{/* Plotted persona bubbles (<= 200 cap) */}
									{points.map((pt, idx) => {
										const cx = mapX(pt.xValue);
										const cy = mapY(pt.firstPassGateRatePct);
										const r = Math.max(6, Math.min(20, pt.bubbleRadiusPx * 0.72));
										const color = getCrewPersonaColor(idx, theme, colorBlindMode);
										const isDashed = pt.zeroVvIndicator || pt.sampleTier === 'developing';
										const isHovered = hoveredPoint?.personaId === pt.personaId;

										return (
											<g
												key={pt.personaId}
												tabIndex={0}
												role="button"
												aria-label={`${pt.displayName}: ${ARCHETYPE_LABELS[pt.archetype]}, X ${pt.xValue.toFixed(2)}, 1st-pass ${pt.firstPassGateRatePct.toFixed(1)}%, Audited VV ${pt.totalAuditedVv.toFixed(1)}, n=${pt.nEvaluated}`}
												className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
												style={{ outlineColor: theme.colors.accent }}
												onClick={() => onSelectPersona?.(pt.personaId)}
												onKeyDown={(e) => {
													if (e.key === 'Enter' || e.key === ' ') {
														e.preventDefault();
														onSelectPersona?.(pt.personaId);
													}
												}}
												onMouseEnter={() => setHoveredPoint(pt)}
												onMouseLeave={() => setHoveredPoint(null)}
												onFocus={() => setHoveredPoint(pt)}
												onBlur={() => setHoveredPoint(null)}
												data-testid={`crew-quadrant-node-${pt.personaId}`}
											>
												{renderSquadShape(
													pt.squad,
													cx,
													cy,
													r,
													color,
													isHovered ? theme.colors.textMain : color,
													isDashed
												)}
												{(isHovered || idx < 5) && (
													<text
														x={cx}
														y={cy - r - 4}
														textAnchor="middle"
														fontSize={10}
														fontWeight={isHovered ? 700 : 500}
														fill={theme.colors.textMain}
													>
														{sanitizeBoardDisplayText(pt.displayName)}
													</text>
												)}
											</g>
										);
									})}
								</svg>

								{hoveredPoint && (
									<div
										className="mt-2 rounded border px-3 py-2 text-2xs flex flex-wrap items-center justify-between gap-2 tabular-nums"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-quadrant-inspector"
									>
										<span className="font-semibold">
											{sanitizeBoardDisplayText(hoveredPoint.displayName)} (
											{ARCHETYPE_LABELS[hoveredPoint.archetype]})
										</span>
										<span>
											X: <strong>{hoveredPoint.xValue.toFixed(2)}</strong> · 1st-Pass:{' '}
											<strong>{hoveredPoint.firstPassGateRatePct.toFixed(1)}%</strong> [
											{hoveredPoint.firstPassWilson95CiPct[0]}%..
											{hoveredPoint.firstPassWilson95CiPct[1]}%] · Audited VV:{' '}
											<strong>{hoveredPoint.totalAuditedVv.toFixed(1)}</strong> · n=
											{hoveredPoint.nEvaluated}
											{hoveredPoint.sampleTier === 'developing' ? ' (developing)' : ''}
										</span>
									</div>
								)}
							</div>
						)}

						{report?.overflowBucket && (
							<div
								className="text-2xs px-2.5 py-1 rounded border"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-quadrant-overflow-bucket"
							>
								+{report.overflowBucket.omittedPersonaCount} additional personas omitted beyond{' '}
								{report.maxPointsCap}-point display cap (
								{report.overflowBucket.totalAuditedVv.toFixed(1)} Audited VV across{' '}
								{report.overflowBucket.totalEvaluatedSlices} slices).
							</div>
						)}
					</div>
				</ChartErrorBoundary>
			) : (
				/* Accessible Data Table Mode */
				<div
					className="rounded-lg border overflow-x-auto"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-quadrant-table"
				>
					<table className="w-full text-left border-collapse text-xs">
						<thead>
							<tr className="border-b" style={{ borderColor: theme.colors.border }}>
								<SortableTh
									columnKey="name"
									label="Persona"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									className="py-2 px-3"
								/>
								<SortableTh
									columnKey="archetype"
									label="Archetype"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									className="py-2 px-3"
								/>
								<SortableTh
									columnKey="runs"
									label="Runs (n)"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="py-2 px-3"
								/>
								<SortableTh
									columnKey="xValue"
									label={
										report?.xAxisMode === 'vv_per_1m_billable_tokens' ? 'VV / 1M Tok' : 'VV / $'
									}
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="py-2 px-3"
								/>
								<SortableTh
									columnKey="firstPass"
									label="1st-Pass %"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="py-2 px-3"
								/>
								<SortableTh
									columnKey="vv"
									label="Audited VV"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="py-2 px-3"
								/>
							</tr>
						</thead>
						<tbody>
							{sortedPoints.map((pt) => (
								<tr
									key={pt.personaId}
									tabIndex={0}
									role="button"
									className="border-b last:border-b-0 cursor-pointer hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
									style={{
										borderColor: theme.colors.border,
										outlineColor: theme.colors.accent,
									}}
									onClick={() => onSelectPersona?.(pt.personaId)}
									onKeyDown={(e) => {
										if (e.key === 'Enter' || e.key === ' ') {
											e.preventDefault();
											onSelectPersona?.(pt.personaId);
										}
									}}
								>
									<td className="py-2 px-3 font-medium" style={{ color: theme.colors.textMain }}>
										{sanitizeBoardDisplayText(pt.displayName)}
									</td>
									<td className="py-2 px-3" style={{ color: theme.colors.textDim }}>
										{ARCHETYPE_LABELS[pt.archetype]}
									</td>
									<td
										className="py-2 px-3 text-right tabular-nums"
										style={{ color: theme.colors.textMain }}
									>
										{pt.nEvaluated}
									</td>
									<td
										className="py-2 px-3 text-right tabular-nums"
										style={{ color: theme.colors.textMain }}
									>
										{pt.xValue.toFixed(2)}
									</td>
									<td
										className="py-2 px-3 text-right tabular-nums"
										style={{ color: theme.colors.textMain }}
									>
										{pt.firstPassGateRatePct.toFixed(1)}%
									</td>
									<td
										className="py-2 px-3 text-right tabular-nums font-medium"
										style={{ color: theme.colors.textMain }}
									>
										{pt.totalAuditedVv.toFixed(1)}
									</td>
								</tr>
							))}
							{sortedPoints.length === 0 && (
								<tr>
									<td
										colSpan={6}
										className="py-6 text-center text-xs"
										style={{ color: theme.colors.textDim }}
									>
										No personas qualify for the active Quadrant yet (requires n &gt;= 5 verified
										runs).
									</td>
								</tr>
							)}
						</tbody>
					</table>
				</div>
			)}

			{/* Low-Sample Bench Tray (n < 5) */}
			{bench.length > 0 && (
				<div
					className="rounded-lg border p-3 space-y-2"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-quadrant-low-sample-bench"
				>
					<div
						className="text-2xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Low-Sample Bench (n &lt; 5 verified runs - excluded from quadrant medians)
					</div>
					<div className="flex flex-wrap gap-2">
						{bench.map((entry) => (
							<button
								key={entry.personaId}
								type="button"
								onClick={() => onSelectPersona?.(entry.personaId)}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-2xs cursor-pointer hover:opacity-90"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid={`crew-quadrant-bench-${entry.personaId}`}
							>
								<span className="font-medium">{sanitizeBoardDisplayText(entry.displayName)}</span>
								<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
									({entry.nEvaluated}/5 · {BENCH_REASON_LABELS[entry.benchReason]})
								</span>
							</button>
						))}
					</div>
				</div>
			)}
		</div>
	);
}
