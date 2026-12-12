/**
 * CrewModelParetoScatter - View 4 ("Efficiency") inside Crew HQ's Model Efficacy tab.
 *
 * Implements:
 * - Declarative React JSX `<svg>` Pareto frontier scatter plot wrapped in `ChartErrorBoundary`,
 *   paired with a `Visual | Table` toggle (`SegmentedControl`).
 * - Y-axis selector: `Verified Pass %` (default) | `1st-Pass %`.
 * - X-axis selector: `Cost / Pass ($)` | `VVU / $` | `Median Speed (s)` | `VVU / 1M Tok`.
 * - Distinct geometric provider shapes (`circle`/`diamond`/`square`/`triangle`/`hex`) sized by
 *   `sqrt(n)`, dashed outline for `n <= 2`, and a dashed Pareto Frontier polyline connecting
 *   non-dominated models toward the labeled `PARETO SWEET SPOT` corner.
 * - Explicit **Unpriced & Zero-Pass Bench** tray below the plot quarantining `$0` unpriced
 *   harnesses and `0%`-pass timed-out models with clear reason pills (`Unpriced harness ($0)`,
 *   `No verified pass (0/n)`), clickable to open the Cell Evidence Drawer.
 * - Full keyboard navigation (`Enter`/`Space` on SVG points, table rows, and bench buttons).
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx only).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - WCAG AA >= 4.5:1 across all themes and colorblind mode + zero em/en dashes.
 */

import { useCallback, useMemo, useState, type KeyboardEvent } from 'react';
import { ScatterChart, Table2 } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewModelBenchEntry,
	CrewModelEfficacyReport,
	CrewModelParetoPoint,
	CrewModelParetoSeries,
	CrewModelParetoXAxis,
} from '../../../shared/crew/types';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SortableTh } from '../ui/SortableTh';
import { useTableSort } from '../../hooks/ui/useTableSort';
import { ChartErrorBoundary } from '../widgets';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CrewModelProviderGlyph,
	CrewModelProviderShapeMark,
	formatConfidenceLabel,
	formatModelCost,
	getConfidenceBorderStyle,
	getCrewProviderVisual,
} from './crewModelVisuals';

export type CrewModelParetoYAxis = 'passRate' | 'firstPassRate';
export type CrewModelParetoViewMode = 'visual' | 'table';

type ParetoTableSortKey = 'model' | 'status' | 'xValue' | 'yValue' | 'n';

export interface CrewModelParetoScatterProps {
	report: CrewModelEfficacyReport;
	theme: Theme;
	colorBlindMode: boolean;
	selectedBucketId: string;
	selectedCell: { modelKey: string; bucketId: string } | null;
	onSelectCell: (modelKey: string, bucketId: string) => void;
}

const X_AXIS_OPTIONS: ReadonlyArray<{ value: CrewModelParetoXAxis; label: string }> = [
	{ value: 'costPerPass', label: 'Cost / Pass ($)' },
	{ value: 'vvuPerDollar', label: 'VVU / $' },
	{ value: 'medianSpeed', label: 'Median Speed (s)' },
	{ value: 'vvuPerMtok', label: 'VVU / 1M Tok' },
];

const Y_AXIS_OPTIONS: ReadonlyArray<{ value: CrewModelParetoYAxis; label: string }> = [
	{ value: 'passRate', label: 'Verified Pass %' },
	{ value: 'firstPassRate', label: '1st-Pass %' },
];

const SVG_W = 720;
const SVG_H = 330;
const PAD_L = 60;
const PAD_R = 32;
const PAD_T = 26;
const PAD_B = 46;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;
const Y_TICKS: readonly number[] = [0, 25, 50, 75, 100];
const X_TICK_FRACTIONS: readonly number[] = [0, 0.25, 0.5, 0.75, 1];

/**
 * Compute bucket-scoped Pareto series mirroring `model-efficacy-engine.ts` so
 * filtering via Quick Pick work-domain chips never leaks `$0` unpriced or `0`-pass
 * models onto cost axes.
 */
function buildScopedParetoSeries(
	report: CrewModelEfficacyReport,
	xAxis: CrewModelParetoXAxis,
	selectedBucketId: string
): CrewModelParetoSeries {
	if (selectedBucketId === 'all') {
		return report.paretoByAxis[xAxis];
	}

	const lowerXBetter = xAxis === 'costPerPass' || xAxis === 'medianSpeed';
	const points: CrewModelParetoPoint[] = [];
	const bench: CrewModelBenchEntry[] = [];

	for (const m of report.byModel) {
		const cell = report.cells[`${m.key}||${selectedBucketId}`];
		if (!cell) continue;

		let xVal: number | null = null;
		let reason: string | null = null;

		if (cell.n === 0 && (cell.inProgressCount ?? 0) > 0) {
			reason = `In progress (${cell.inProgressCount} active)`;
		} else if (cell.n === 0) {
			reason = 'No settled runs';
		} else if (xAxis === 'costPerPass') {
			if (cell.passes === 0) {
				reason = `No verified pass (0/${cell.n})`;
			} else if (cell.costPerPass === null) {
				reason = 'Unpriced harness ($0)';
			} else {
				xVal = cell.costPerPass;
			}
		} else if (xAxis === 'vvuPerDollar') {
			if (cell.totalCostUsd <= 0) {
				reason = 'Unpriced harness ($0)';
			} else if (cell.vvuPerDollar === null) {
				reason = '0 VVU recorded';
			} else {
				xVal = cell.vvuPerDollar;
			}
		} else if (xAxis === 'medianSpeed') {
			if (cell.medianMs <= 0) {
				reason = 'No latency data';
			} else {
				xVal = Math.round((cell.medianMs / 1000) * 100) / 100;
			}
		} else {
			if (cell.totalTokens <= 0) {
				reason = 'No token telemetry';
			} else if (cell.vvuPerMtok === null) {
				reason = '0 VVU recorded';
			} else {
				xVal = cell.vvuPerMtok;
			}
		}

		if (reason !== null || xVal === null) {
			bench.push({
				modelKey: m.key,
				modelId: m.modelId,
				provider: m.provider,
				n: cell.n,
				passes: cell.passes,
				passRate: cell.passRate,
				confidenceTier: cell.confidenceTier,
				reason: reason ?? 'Insufficient telemetry',
			});
		} else {
			points.push({
				modelKey: m.key,
				modelId: m.modelId,
				provider: m.provider,
				x: xVal,
				yPassRate: cell.passRate,
				yFirstPassRate: cell.firstPassRate,
				n: cell.n,
				passes: cell.passes,
				confidenceTier: cell.confidenceTier,
				onFrontierPassRate: false,
				onFrontierFirstPass: false,
			});
		}
	}

	const isDominated = (
		p: CrewModelParetoPoint,
		getY: (pt: CrewModelParetoPoint) => number
	): boolean => {
		const py = getY(p);
		return points.some((q) => {
			if (q === p) return false;
			const qy = getY(q);
			const weakX = lowerXBetter ? q.x <= p.x : q.x >= p.x;
			const strictX = lowerXBetter ? q.x < p.x : q.x > p.x;
			return weakX && qy >= py && (strictX || qy > py);
		});
	};

	const frontierPass: CrewModelParetoPoint[] = [];
	const frontierFirst: CrewModelParetoPoint[] = [];

	for (const p of points) {
		if (!isDominated(p, (pt) => pt.yPassRate)) {
			p.onFrontierPassRate = true;
			frontierPass.push(p);
		}
		if (!isDominated(p, (pt) => pt.yFirstPassRate)) {
			p.onFrontierFirstPass = true;
			frontierFirst.push(p);
		}
	}

	frontierPass.sort((a, b) => a.x - b.x || b.yPassRate - a.yPassRate);
	frontierFirst.sort((a, b) => a.x - b.x || b.yFirstPassRate - a.yFirstPassRate);

	return {
		xAxis,
		lowerXBetter,
		points,
		frontierModelKeysPassRate: frontierPass.map((p) => p.modelKey),
		frontierModelKeysFirstPass: frontierFirst.map((p) => p.modelKey),
		bench,
	};
}

function formatXAxisValue(xAxis: CrewModelParetoXAxis, val: number): string {
	if (xAxis === 'costPerPass') return formatModelCost(val);
	if (xAxis === 'medianSpeed') return `${Math.round(val)}s`;
	if (xAxis === 'vvuPerDollar') return `${val.toFixed(1)}x`;
	return val.toFixed(1);
}

function getXAxisLabel(xAxis: CrewModelParetoXAxis): string {
	switch (xAxis) {
		case 'costPerPass':
			return 'Cost per Verified Pass (USD, lower is better)';
		case 'vvuPerDollar':
			return 'VVU per Dollar (higher is better)';
		case 'medianSpeed':
			return 'Median Wall-Clock Speed (seconds, lower is better)';
		case 'vvuPerMtok':
			return 'VVU per 1M Tokens (higher is better)';
	}
}

export function CrewModelParetoScatter({
	report,
	theme,
	colorBlindMode,
	selectedBucketId,
	selectedCell,
	onSelectCell,
}: CrewModelParetoScatterProps) {
	const [xAxis, setXAxis] = useState<CrewModelParetoXAxis>('costPerPass');
	const [yAxis, setYAxis] = useState<CrewModelParetoYAxis>('passRate');
	const [viewMode, setViewMode] = useState<CrewModelParetoViewMode>('visual');

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<ParetoTableSortKey>(
		'yValue',
		{
			defaultDirectionFor: (key) =>
				key === 'model' || key === 'status' || key === 'xValue' ? 'asc' : 'desc',
		}
	);

	const series = useMemo(
		() => buildScopedParetoSeries(report, xAxis, selectedBucketId),
		[report, xAxis, selectedBucketId]
	);

	const targetBucketId = selectedBucketId === 'all' ? 'ALL' : selectedBucketId;

	// Semantic WCAG AA colors (zero hardcoded hexes).
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);
	const svgDimText = readableTextOn(theme.colors.textDim, [theme.colors.bgMain], AA_CONTRAST);

	const successTint = transparentize(successColor, theme.colors.bgMain, 0.14);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);
	const accentTint = transparentize(accentColor, theme.colors.bgMain, 0.15);

	const maxX = useMemo(() => {
		if (series.points.length === 0) return 1;
		const peak = Math.max(...series.points.map((p) => p.x));
		return peak > 0 ? peak * 1.15 : 1;
	}, [series.points]);

	const scaleX = useCallback(
		(val: number) => PAD_L + (Math.max(0, Math.min(maxX, val)) / maxX) * PLOT_W,
		[maxX]
	);
	const scaleY = useCallback(
		(pct: number) => PAD_T + PLOT_H - (Math.max(0, Math.min(100, pct)) / 100) * PLOT_H,
		[]
	);

	const frontierPoints = useMemo(() => {
		const keys =
			yAxis === 'firstPassRate'
				? series.frontierModelKeysFirstPass
				: series.frontierModelKeysPassRate;
		const byKey = new Map(series.points.map((p) => [p.modelKey, p]));
		return keys
			.map((k) => byKey.get(k))
			.filter((p): p is CrewModelParetoPoint => p !== undefined)
			.sort((a, b) => a.x - b.x);
	}, [series, yAxis]);

	const frontierSet = useMemo(
		() => new Set(frontierPoints.map((p) => p.modelKey)),
		[frontierPoints]
	);

	const handlePointKeyDown = useCallback(
		(event: KeyboardEvent<SVGGElement>, modelKey: string) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onSelectCell(modelKey, targetBucketId);
			}
		},
		[onSelectCell, targetBucketId]
	);

	const handleTableRowKeyDown = useCallback(
		(event: KeyboardEvent<HTMLTableRowElement>, modelKey: string) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onSelectCell(modelKey, targetBucketId);
			}
		},
		[onSelectCell, targetBucketId]
	);

	const getScopedInProgressCount = useCallback(
		(modelKey: string): number => {
			const cell =
				selectedBucketId === 'all'
					? report.byModel.find((m) => m.key === modelKey)?.overall
					: report.cells[`${modelKey}||${selectedBucketId}`];
			return cell?.inProgressCount ?? 0;
		},
		[report.byModel, report.cells, selectedBucketId]
	);

	// Combined rows for Table mode (plotted + quarantined bench)
	const tableRows = useMemo(() => {
		interface RowItem {
			modelKey: string;
			provider: string;
			n: number;
			inProgressCount: number;
			confidenceTier: CrewModelParetoPoint['confidenceTier'];
			plotted: boolean;
			onFrontier: boolean;
			xValue: number | null;
			yValue: number;
			statusLabel: string;
		}

		const rows: RowItem[] = [
			...series.points.map((pt) => {
				const onFrontier = frontierSet.has(pt.modelKey);
				return {
					modelKey: pt.modelKey,
					provider: pt.provider,
					n: pt.n,
					inProgressCount: getScopedInProgressCount(pt.modelKey),
					confidenceTier: pt.confidenceTier,
					plotted: true,
					onFrontier,
					xValue: pt.x,
					yValue: yAxis === 'firstPassRate' ? pt.yFirstPassRate : pt.yPassRate,
					statusLabel: onFrontier ? 'Pareto Frontier' : 'Dominated',
				};
			}),
			...series.bench.map((b) => ({
				modelKey: b.modelKey,
				provider: b.provider,
				n: b.n,
				inProgressCount: getScopedInProgressCount(b.modelKey),
				confidenceTier: b.confidenceTier,
				plotted: false,
				onFrontier: false,
				xValue: null,
				yValue: b.passRate,
				statusLabel: b.reason,
			})),
		];

		rows.sort((a, b) => {
			let diff = 0;
			switch (sortKey) {
				case 'model':
					diff = a.modelKey.localeCompare(b.modelKey);
					break;
				case 'status':
					diff = a.statusLabel.localeCompare(b.statusLabel);
					break;
				case 'xValue': {
					const ax = a.xValue ?? Number.POSITIVE_INFINITY;
					const bx = b.xValue ?? Number.POSITIVE_INFINITY;
					diff = ax - bx;
					break;
				}
				case 'n':
					diff = a.n - b.n;
					break;
				case 'yValue':
				default:
					diff = a.yValue - b.yValue;
					break;
			}
			if (diff === 0) diff = a.modelKey.localeCompare(b.modelKey);
			return isDescending ? -diff : diff;
		});

		return rows;
	}, [series, frontierSet, yAxis, sortKey, isDescending, getScopedInProgressCount]);

	const yAxisLabel = yAxis === 'firstPassRate' ? '1st-Pass %' : 'Verified Pass %';

	return (
		<section
			aria-label="Pareto Efficiency Frontier"
			className="rounded-lg border p-3 flex flex-col gap-3"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-models-subview-panel-efficiency"
			data-pareto-xaxis={xAxis}
			data-pareto-yaxis={yAxis}
			data-pareto-view={viewMode}
		>
			{/* Header + View Mode Toggle */}
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
						Quality vs. Cost / Speed Pareto Frontier
					</h3>
					<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Non-dominated models connect along the dashed Pareto frontier toward the sweet spot.
						Marker area scales with sqrt(n); dashed outlines indicate early samples (n &lt;= 2).
					</p>
				</div>

				<SegmentedControl<CrewModelParetoViewMode>
					value={viewMode}
					onChange={setViewMode}
					theme={theme}
					ariaLabel="Efficiency view mode"
					testId="crew-models-pareto-mode"
					options={[
						{
							value: 'visual',
							label: 'Visual',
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

			{/* Axis Controls */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegmentedControl<CrewModelParetoXAxis>
					value={xAxis}
					onChange={setXAxis}
					theme={theme}
					ariaLabel="Efficiency X-axis metric"
					testId="crew-models-pareto-xaxis"
					options={X_AXIS_OPTIONS}
				/>
				<SegmentedControl<CrewModelParetoYAxis>
					value={yAxis}
					onChange={setYAxis}
					theme={theme}
					ariaLabel="Efficiency Y-axis metric"
					testId="crew-models-pareto-yaxis"
					options={Y_AXIS_OPTIONS}
				/>
			</div>

			{viewMode === 'visual' ? (
				<div
					className="rounded-lg border p-2.5 overflow-x-auto"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
				>
					{series.points.length === 0 ? (
						<div
							className="py-8 text-center text-xs"
							style={{ color: theme.colors.textDim }}
							data-testid="crew-models-pareto-empty-plot"
						>
							No priced or passing models qualify for this axis yet. Inspect quarantined models in
							the bench below.
						</div>
					) : (
						<ChartErrorBoundary theme={theme} chartName="Pareto Efficiency Frontier">
							<svg
								viewBox={`0 0 ${SVG_W} ${SVG_H}`}
								role="img"
								aria-label={`Pareto efficiency scatter plot of ${yAxisLabel} versus ${getXAxisLabel(xAxis)}`}
								className="w-full min-w-[540px] h-auto select-none"
								data-testid="crew-models-pareto-svg"
							>
								{/* Sweet Spot corner highlight */}
								<rect
									x={series.lowerXBetter ? PAD_L : PAD_L + PLOT_W * 0.65}
									y={PAD_T}
									width={PLOT_W * 0.35}
									height={PLOT_H * 0.32}
									fill={successColor}
									fillOpacity={0.07}
									rx={4}
								/>

								{/* Y-axis horizontal gridlines & labels */}
								{Y_TICKS.map((yv) => {
									const y = scaleY(yv);
									return (
										<g key={`y-${yv}`}>
											<line
												x1={PAD_L}
												y1={y}
												x2={SVG_W - PAD_R}
												y2={y}
												stroke={theme.colors.border}
												strokeOpacity={yv === 50 ? 0.65 : 0.4}
												strokeDasharray={yv === 50 ? '4 4' : undefined}
											/>
											<text
												x={PAD_L - 8}
												y={y + 3.5}
												textAnchor="end"
												fill={svgDimText}
												fontSize={10}
											>
												{yv}%
											</text>
										</g>
									);
								})}

								{/* X-axis vertical gridlines & labels */}
								{X_TICK_FRACTIONS.map((f) => {
									const val = maxX * f;
									const x = scaleX(val);
									return (
										<g key={`x-${f}`}>
											<line
												x1={x}
												y1={PAD_T}
												x2={x}
												y2={PAD_T + PLOT_H}
												stroke={theme.colors.border}
												strokeOpacity={0.35}
											/>
											<text
												x={x}
												y={PAD_T + PLOT_H + 16}
												textAnchor="middle"
												fill={svgDimText}
												fontSize={10}
											>
												{formatXAxisValue(xAxis, val)}
											</text>
										</g>
									);
								})}

								{/* Axis captions */}
								<text
									x={PAD_L + PLOT_W / 2}
									y={SVG_H - 8}
									textAnchor="middle"
									fill={svgDimText}
									fontSize={10}
									fontWeight={600}
								>
									{getXAxisLabel(xAxis)}
								</text>
								<text
									x={15}
									y={PAD_T + PLOT_H / 2}
									textAnchor="middle"
									fill={svgDimText}
									fontSize={10}
									fontWeight={600}
									transform={`rotate(-90 15 ${PAD_T + PLOT_H / 2})`}
								>
									{yAxisLabel}
								</text>

								{/* PARETO SWEET SPOT corner label */}
								<text
									x={series.lowerXBetter ? PAD_L + 8 : SVG_W - PAD_R - 8}
									y={PAD_T + 15}
									textAnchor={series.lowerXBetter ? 'start' : 'end'}
									fill={successText}
									fontSize={10}
									fontWeight={700}
									data-testid="crew-models-pareto-sweet-spot"
								>
									PARETO SWEET SPOT
								</text>

								{/* Dashed Pareto Frontier polyline */}
								{frontierPoints.length >= 2 && (
									<polyline
										points={frontierPoints
											.map((pt) => {
												const py = yAxis === 'firstPassRate' ? pt.yFirstPassRate : pt.yPassRate;
												return `${scaleX(pt.x).toFixed(1)},${scaleY(py).toFixed(1)}`;
											})
											.join(' ')}
										fill="none"
										stroke={successColor}
										strokeWidth={2}
										strokeDasharray="5 3"
										data-testid="crew-models-pareto-frontier-line"
									/>
								)}

								{/* Model geometric provider scatter points */}
								{series.points.map((pt) => {
									const yVal = yAxis === 'firstPassRate' ? pt.yFirstPassRate : pt.yPassRate;
									const cx = scaleX(pt.x);
									const cy = scaleY(yVal);
									const radius = Math.min(16, Math.max(7, 5 + Math.sqrt(pt.n) * 2.2));
									const visual = getCrewProviderVisual(pt.provider, theme, colorBlindMode);
									const isFront = frontierSet.has(pt.modelKey);
									const isEarly = pt.n <= 2 || pt.confidenceTier === 'early';
									const isSelected =
										selectedCell?.modelKey === pt.modelKey &&
										selectedCell?.bucketId === targetBucketId;
									const labelLeft = cx > SVG_W - 180;
									const lx = labelLeft ? cx - radius - 7 : cx + radius + 7;

									return (
										<g
											key={pt.modelKey}
											role="button"
											tabIndex={0}
											onClick={() => onSelectCell(pt.modelKey, targetBucketId)}
											onKeyDown={(ev) => handlePointKeyDown(ev, pt.modelKey)}
											className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
											aria-label={`${pt.modelKey}: ${Math.round(yVal)}% ${yAxisLabel}, ${formatXAxisValue(xAxis, pt.x)}, n=${pt.n}${isFront ? ', on Pareto frontier' : ''}`}
											data-testid={`crew-models-pareto-point-${pt.modelKey}`}
											data-on-frontier={isFront ? 'true' : 'false'}
											data-early-dashed={isEarly ? 'true' : 'false'}
										>
											{isSelected && (
												<circle
													cx={cx}
													cy={cy}
													r={radius + 4}
													fill="none"
													stroke={accentColor}
													strokeWidth={2}
												/>
											)}
											<CrewModelProviderShapeMark
												shape={visual.shape}
												cx={cx}
												cy={cy}
												r={radius}
												fill={visual.color}
												fillOpacity={0.82}
												stroke={isFront ? theme.colors.textMain : visual.color}
												strokeWidth={isFront ? 2 : 1.4}
												strokeDasharray={isEarly ? '3 2' : undefined}
											/>
											<text
												x={lx}
												y={cy + 3.5}
												textAnchor={labelLeft ? 'end' : 'start'}
												fill={theme.colors.textMain}
												fontSize={10.5}
												fontWeight={isFront ? 700 : 500}
											>
												{sanitizeBoardDisplayText(pt.modelKey)} (n={pt.n})
											</text>
											<title>
												{`${pt.modelKey} (${visual.label}): ${Math.round(yVal)}% ${yAxisLabel}, ${formatXAxisValue(xAxis, pt.x)}, ${pt.passes}/${pt.n} verified passes`}
											</title>
										</g>
									);
								})}
							</svg>
						</ChartErrorBoundary>
					)}
				</div>
			) : (
				/* Accessible Sortable Table Mode */
				<div
					className="rounded-lg border overflow-x-auto"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-models-pareto-table-wrap"
				>
					<table
						className="w-full text-left border-collapse text-xs tabular-nums"
						data-testid="crew-models-pareto-table"
					>
						<thead>
							<tr
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderBottom: `1px solid ${theme.colors.border}`,
								}}
							>
								<SortableTh<ParetoTableSortKey>
									columnKey="model"
									label="Model"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									className="p-2 text-left text-2xs"
									testId="crew-models-pareto-sort-model"
								/>
								<SortableTh<ParetoTableSortKey>
									columnKey="yValue"
									label={yAxisLabel}
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-pareto-sort-yValue"
								/>
								<SortableTh<ParetoTableSortKey>
									columnKey="xValue"
									label={X_AXIS_OPTIONS.find((o) => o.value === xAxis)?.label ?? xAxis}
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-pareto-sort-xValue"
								/>
								<SortableTh<ParetoTableSortKey>
									columnKey="n"
									label="Runs"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-pareto-sort-n"
								/>
								<SortableTh<ParetoTableSortKey>
									columnKey="status"
									label="Frontier / Bench Status"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									className="p-2 text-left text-2xs"
									testId="crew-models-pareto-sort-status"
								/>
							</tr>
						</thead>
						<tbody>
							{tableRows.map((row) => {
								const isSelected =
									selectedCell?.modelKey === row.modelKey &&
									selectedCell?.bucketId === targetBucketId;
								const isInProgressOnly = row.n === 0 && row.inProgressCount > 0;
								return (
									<tr
										key={row.modelKey}
										tabIndex={0}
										role="button"
										onClick={() => onSelectCell(row.modelKey, targetBucketId)}
										onKeyDown={(ev) => handleTableRowKeyDown(ev, row.modelKey)}
										className="cursor-pointer motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
										style={{
											backgroundColor: isSelected ? accentTint : theme.colors.bgMain,
											borderBottom: `1px solid ${theme.colors.border}`,
											color: theme.colors.textMain,
										}}
										aria-label={
											isInProgressOnly
												? `${row.modelKey}: LIVE (${row.inProgressCount} active), ${row.statusLabel}. Open evidence drawer.`
												: `${row.modelKey}: ${Math.round(row.yValue)}% ${yAxisLabel}, ${row.statusLabel}. Open evidence drawer.`
										}
										data-testid={`crew-models-pareto-tablerow-${row.modelKey}`}
									>
										<td className="p-2 font-semibold">
											<span className="inline-flex items-center gap-1.5">
												<CrewModelProviderGlyph
													provider={row.provider}
													theme={theme}
													colorBlindMode={colorBlindMode}
													size={11}
												/>
												<span>{sanitizeBoardDisplayText(row.modelKey)}</span>
											</span>
										</td>
										<td className="p-2 text-right font-semibold">
											{isInProgressOnly ? (
												<span style={{ color: accentText }}>LIVE</span>
											) : (
												`${Math.round(row.yValue)}%`
											)}
										</td>
										<td className="p-2 text-right">
											{row.xValue !== null ? formatXAxisValue(xAxis, row.xValue) : '--'}
										</td>
										<td className="p-2 text-right">
											{isInProgressOnly ? `${row.inProgressCount} active` : row.n}
										</td>
										<td className="p-2">
											<span
												className="inline-flex items-center rounded-full border px-2 py-0.5 text-3xs font-semibold"
												style={{
													backgroundColor: row.onFrontier
														? successTint
														: isInProgressOnly
															? accentTint
															: !row.plotted
																? warningTint
																: theme.colors.bgSidebar,
													borderColor: row.onFrontier
														? successColor
														: isInProgressOnly
															? accentColor
															: !row.plotted
																? warningColor
																: theme.colors.border,
													borderStyle: isInProgressOnly
														? 'dashed'
														: getConfidenceBorderStyle(row.confidenceTier),
													color: row.onFrontier
														? successText
														: isInProgressOnly
															? accentText
															: !row.plotted
																? warningText
																: theme.colors.textDim,
												}}
											>
												{row.statusLabel}
											</span>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			{/* Unpriced & Zero-Pass Bench Tray */}
			<div
				className="rounded-lg border border-dashed p-2.5 flex flex-col gap-2"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-models-pareto-bench"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<span className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
						Unpriced &amp; Zero-Pass Bench ({series.bench.length})
					</span>
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						Quarantined so $0 local/OAuth harnesses and 0%-pass timed-out models never distort cost
						axes.
					</span>
				</div>

				{series.bench.length === 0 ? (
					<span className="text-2xs" style={{ color: theme.colors.textDim }}>
						All tracked models have verified telemetry for this axis.
					</span>
				) : (
					<div className="flex flex-wrap gap-2">
						{series.bench.map((entry) => {
							const isSelected =
								selectedCell?.modelKey === entry.modelKey &&
								selectedCell?.bucketId === targetBucketId;
							const activeCount = getScopedInProgressCount(entry.modelKey);
							const isInProgressOnly = entry.n === 0 && activeCount > 0;
							return (
								<button
									key={entry.modelKey}
									type="button"
									onClick={() => onSelectCell(entry.modelKey, targetBucketId)}
									className="inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 min-h-[44px] text-xs cursor-pointer motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
									style={{
										backgroundColor: isSelected ? accentTint : theme.colors.bgSidebar,
										borderColor: isSelected ? accentColor : theme.colors.border,
										borderStyle: isInProgressOnly
											? 'dashed'
											: getConfidenceBorderStyle(entry.confidenceTier),
										color: theme.colors.textMain,
									}}
									aria-label={`${entry.modelKey}: ${entry.reason}, ${isInProgressOnly ? `${activeCount} active` : formatConfidenceLabel(entry.n)}. Open evidence drawer.`}
									data-testid={`crew-models-pareto-bench-item-${entry.modelKey}`}
								>
									<CrewModelProviderGlyph
										provider={entry.provider}
										theme={theme}
										colorBlindMode={colorBlindMode}
										size={12}
									/>
									<span className="font-semibold">{sanitizeBoardDisplayText(entry.modelKey)}</span>
									<span className="text-3xs tabular-nums" style={{ color: theme.colors.textDim }}>
										{isInProgressOnly ? `${activeCount} active` : `n=${entry.n}`}
									</span>
									<span
										className="inline-flex items-center rounded-full border px-2 py-0.5 text-3xs font-semibold"
										style={{
											backgroundColor: isInProgressOnly ? accentTint : warningTint,
											borderColor: isInProgressOnly ? accentColor : warningColor,
											color: isInProgressOnly ? accentText : warningText,
										}}
									>
										{sanitizeBoardDisplayText(entry.reason)}
									</span>
								</button>
							);
						})}
					</div>
				)}
			</div>
		</section>
	);
}
