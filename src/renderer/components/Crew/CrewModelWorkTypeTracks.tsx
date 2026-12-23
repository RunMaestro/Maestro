/**
 * CrewModelWorkTypeTracks - View 2 ("By Work Type") inside Crew HQ's Model Efficacy tab.
 *
 * Flips the lens so each row is a Work Domain (or Task Shape) along a 0 -> 100 visual
 * dot-strip track (`<svg>` wrapped in `ChartErrorBoundary`):
 * - Shaded Risk Zone (< 50) on the left and Strong Zone (>= 80) on the right.
 * - Plots every model with its provider geometric shape + colorblind-safe series color
 *   and gentle vertical collision jitter; clicking or pressing Enter/Space opens the
 *   Cell Evidence Drawer.
 * - Top "Trace Model" pill bar draws a bold vertical zig-zag polyline connecting the
 *   selected model's dots down every work-domain row.
 * - Right-side column displays `★ Best` and `! Caution` (for models scoring < 70,
 *   timing out, or with 0 verified passes) for every row.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx only).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - WCAG AA >= 4.5:1 + zero color-only encoding.
 */

import { useCallback, useMemo, useState, type KeyboardEvent } from 'react';
import type { Theme } from '../../types';
import type {
	CrewModelEfficacyReport,
	CrewModelRadarMetric,
	CrewModelSummary,
	CrewModelWorkCell,
	CrewModelWorkTrackRow,
} from '../../../shared/crew/types';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { SegmentedControl } from '../ui/SegmentedControl';
import { ChartErrorBoundary } from '../widgets';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CREW_MODEL_RADAR_METRIC_OPTIONS,
	CrewModelProviderGlyph,
	CrewModelProviderShapeMark,
	formatCellWeaknessReason,
	formatModelSpeed,
	getCellMetricValue,
	getCrewModelSeriesColor,
	getCrewProviderVisual,
} from './crewModelVisuals';

export interface CrewModelWorkTypeTracksProps {
	report: CrewModelEfficacyReport;
	theme: Theme;
	colorBlindMode: boolean;
	selectedBucketId: string;
	selectedCell: { modelKey: string; bucketId: string } | null;
	onSelectCell: (modelKey: string, bucketId: string) => void;
}

const TRACK_SVG_WIDTH = 960;
const TRACK_PAD_LEFT = 158;
const TRACK_PAD_RIGHT = 258;
const TRACK_PAD_TOP = 38;
const TRACK_PAD_BOTTOM = 28;
const TRACK_ROW_HEIGHT = 60;
const TRACK_PLOT_WIDTH = TRACK_SVG_WIDTH - TRACK_PAD_LEFT - TRACK_PAD_RIGHT;
const TRACK_GRID_TICKS: readonly number[] = [0, 25, 50, 75, 80, 100];

function scaleX(score: number): number {
	const clamped = Math.max(0, Math.min(100, score));
	return TRACK_PAD_LEFT + (clamped / 100) * TRACK_PLOT_WIDTH;
}

interface PlottedTrackDot {
	model: CrewModelSummary;
	cell: CrewModelWorkCell;
	score: number;
	x: number;
	y: number;
	color: string;
}

interface InProgressTrackModel {
	model: CrewModelSummary;
	cell: CrewModelWorkCell;
	activeCount: number;
}

interface ComputedTrackRow {
	track: CrewModelWorkTrackRow;
	cy: number;
	dots: PlottedTrackDot[];
	inProgressModels: InProgressTrackModel[];
	best: { modelKey: string; score: number } | null;
	caution: { modelKey: string; reason: string } | null;
}

export function CrewModelWorkTypeTracks({
	report,
	theme,
	colorBlindMode,
	selectedBucketId,
	selectedCell,
	onSelectCell,
}: CrewModelWorkTypeTracksProps) {
	const [metric, setMetric] = useState<CrewModelRadarMetric>('composite');
	const [tracedModelKeyState, setTracedModelKeyState] = useState<string>(
		() => report.byModel[0]?.key ?? ''
	);

	const modelColorMap = useMemo(() => {
		const map = new Map<string, string>();
		report.byModel.forEach((m, idx) => {
			map.set(m.key, getCrewModelSeriesColor(idx, theme, colorBlindMode));
		});
		return map;
	}, [report.byModel, theme, colorBlindMode]);

	const tracedModelKey = useMemo(() => {
		if (report.byModel.length === 0) return '';
		const found = report.byModel.some((m) => m.key === tracedModelKeyState);
		return found ? tracedModelKeyState : report.byModel[0].key;
	}, [report.byModel, tracedModelKeyState]);

	const tailBucketId = report.lens === 'domain' ? 'unclassified' : 'custom';

	const rowsToShow = useMemo(() => {
		const primary = report.workTracks.filter(
			(t) => t.bucketId !== tailBucketId && (!report.isSparseCoverage || t.totalRuns > 0)
		);
		const tail = report.workTracks.find((t) => t.bucketId === tailBucketId && t.totalRuns > 0);
		const combined = tail ? [...primary, tail] : primary;
		if (combined.length > 0) return combined;
		return report.workTracks.filter((t) => t.totalRuns > 0);
	}, [report.workTracks, report.isSparseCoverage, tailBucketId]);

	// Semantic WCAG AA colors (zero hardcoded hexes).
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);
	const svgDimText = readableTextOn(theme.colors.textDim, [theme.colors.bgMain], AA_CONTRAST);

	const computedRows: ComputedTrackRow[] = useMemo(() => {
		return rowsToShow.map((track, rowIdx) => {
			const cy = TRACK_PAD_TOP + rowIdx * TRACK_ROW_HEIGHT + TRACK_ROW_HEIGHT / 2;
			const placed: Array<{ x: number; dy: number }> = [];
			const dots: PlottedTrackDot[] = [];
			const evaluated: Array<{
				model: CrewModelSummary;
				cell: CrewModelWorkCell;
				score: number;
			}> = [];
			const inProgressModels: InProgressTrackModel[] = [];

			for (const model of report.byModel) {
				const cell = report.cells[`${model.key}||${track.bucketId}`] ?? null;
				if (!cell) continue;
				if (cell.n <= 0) {
					const activeCount = cell.inProgressCount ?? 0;
					if (activeCount > 0) {
						inProgressModels.push({ model, cell, activeCount });
					}
					continue;
				}
				const score = getCellMetricValue(cell, metric);
				evaluated.push({ model, cell, score });

				const x = scaleX(score);
				let dy = 0;
				for (const prev of placed) {
					if (Math.abs(prev.x - x) < 12) {
						dy += prev.dy <= 0 ? 11 : -11;
					}
				}
				// Keep vertical jitter bounded inside the row track height
				const clampedDy = Math.max(-16, Math.min(16, dy));
				placed.push({ x, dy: clampedDy });

				dots.push({
					model,
					cell,
					score,
					x,
					y: cy + clampedDy,
					color: modelColorMap.get(model.key) ?? accentColor,
				});
			}

			// Compute ★ Best (never a 0-pass model; prefer n >= 3 when available)
			const passing = evaluated.filter((e) => e.cell.n > 0 && e.cell.passes > 0);
			let best: { modelKey: string; score: number } | null = null;
			if (passing.length > 0) {
				const ranked = passing.filter((e) => e.cell.n >= 3);
				const pool = ranked.length > 0 ? [...ranked] : [...passing];
				pool.sort(
					(a, b) =>
						b.score - a.score ||
						b.cell.passRate - a.cell.passRate ||
						b.cell.n - a.cell.n ||
						a.model.key.localeCompare(b.model.key)
				);
				best = { modelKey: pool[0].model.key, score: pool[0].score };
			}

			// Compute ! Caution (settled runs only: score < 70, timeout, or 0 verified passes)
			const settledEvaluated = evaluated.filter((e) => e.cell.n > 0);
			let caution: { modelKey: string; reason: string } | null = null;
			if (settledEvaluated.length > 0) {
				const sortedWorst = [...settledEvaluated].sort(
					(a, b) =>
						a.score - b.score ||
						b.cell.timeouts - a.cell.timeouts ||
						a.cell.passRate - b.cell.passRate ||
						a.model.key.localeCompare(b.model.key)
				);
				const worst = sortedWorst[0];
				const triggersCaution =
					worst.score < 70 || worst.cell.timeouts > 0 || worst.cell.passes === 0;
				if (triggersCaution && (!best || worst.model.key !== best.modelKey)) {
					caution = {
						modelKey: worst.model.key,
						reason: formatCellWeaknessReason(worst.cell),
					};
				}
			}

			return { track, cy, dots, inProgressModels, best, caution };
		});
	}, [rowsToShow, report.byModel, report.cells, metric, modelColorMap, accentColor]);

	const rowsWithInProgress = useMemo(
		() => computedRows.filter((row) => row.inProgressModels.length > 0),
		[computedRows]
	);

	// Zig-zag polyline connecting the traced model's markers across rows.
	const tracePoints = useMemo(() => {
		const pts: Array<{ x: number; y: number; bucketId: string; score: number }> = [];
		for (const row of computedRows) {
			const match = row.dots.find((d) => d.model.key === tracedModelKey);
			if (match) {
				pts.push({
					x: match.x,
					y: match.y,
					bucketId: row.track.bucketId,
					score: match.score,
				});
			}
		}
		return pts;
	}, [computedRows, tracedModelKey]);

	const handleDotKeyDown = useCallback(
		(event: KeyboardEvent<SVGGElement>, modelKey: string, bucketId: string) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onSelectCell(modelKey, bucketId);
			}
		},
		[onSelectCell]
	);

	const svgHeight = Math.max(
		140,
		TRACK_PAD_TOP + rowsToShow.length * TRACK_ROW_HEIGHT + TRACK_PAD_BOTTOM
	);
	const plotHeight = rowsToShow.length * TRACK_ROW_HEIGHT;
	const tracedColor = modelColorMap.get(tracedModelKey) ?? accentColor;
	const domainNoun = report.lens === 'domain' ? 'Work Domain' : 'Task Shape';

	return (
		<section
			aria-label="Model Comparison by Work Type"
			className="rounded-lg border p-3 flex flex-col gap-3"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-models-subview-panel-worktypes"
			data-traced-model={tracedModelKey}
		>
			{/* Header & Metric Switcher */}
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
						Model Spread by {domainNoun} (Trace Path)
					</h3>
					<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Select a model below to trace its zig-zag strength and weakness path across every{' '}
						{domainNoun.toLowerCase()}. Select any marker to inspect run receipts.
					</p>
				</div>

				<SegmentedControl<CrewModelRadarMetric>
					value={metric}
					onChange={setMetric}
					theme={theme}
					ariaLabel="Work type track metric"
					testId="crew-models-worktracks-metric"
					options={CREW_MODEL_RADAR_METRIC_OPTIONS}
				/>
			</div>

			{/* Top Trace Model Pill Bar */}
			<div
				className="flex flex-wrap items-center gap-1.5"
				role="group"
				aria-label="Trace model path"
				data-testid="crew-models-trace-pills"
			>
				<span
					className="text-2xs font-semibold uppercase tracking-wide"
					style={{ color: theme.colors.textDim }}
				>
					Trace Model:
				</span>
				{report.byModel.map((model) => {
					const isTraced = model.key === tracedModelKey;
					const col = modelColorMap.get(model.key) ?? accentColor;
					const activeTint = transparentize(col, theme.colors.bgMain, 0.18);

					return (
						<button
							key={model.key}
							type="button"
							onClick={() => setTracedModelKeyState(model.key)}
							aria-pressed={isTraced}
							className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
							style={{
								backgroundColor: isTraced ? activeTint : theme.colors.bgMain,
								borderColor: isTraced ? col : theme.colors.border,
								color: isTraced ? theme.colors.textMain : theme.colors.textDim,
							}}
							data-testid={`crew-models-trace-pill-${model.key}`}
						>
							<CrewModelProviderGlyph
								provider={model.provider}
								theme={theme}
								colorBlindMode={colorBlindMode}
								size={11}
								colorOverride={col}
							/>
							<span className="truncate max-w-[160px]">{sanitizeBoardDisplayText(model.key)}</span>
						</button>
					);
				})}
			</div>

			{/* 0 -> 100 Dot-Strip SVG wrapped in ChartErrorBoundary */}
			<div
				className="rounded-lg border p-2.5 overflow-x-auto"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
			>
				{rowsToShow.length === 0 ? (
					<div className="py-6 text-center text-xs" style={{ color: theme.colors.textDim }}>
						No {domainNoun.toLowerCase()} runs recorded in this horizon.
					</div>
				) : (
					<ChartErrorBoundary theme={theme} chartName="Model Comparison by Work Type">
						<svg
							viewBox={`0 0 ${TRACK_SVG_WIDTH} ${svgHeight}`}
							role="img"
							aria-label={`Model comparison dot-strip across ${rowsToShow.length} ${domainNoun.toLowerCase()} rows`}
							className="w-full min-w-[700px] h-auto select-none"
							data-testid="crew-models-worktracks-svg"
						>
							{/* Shaded Risk Zone (< 50) & Strong Zone (>= 80) */}
							<rect
								x={TRACK_PAD_LEFT}
								y={TRACK_PAD_TOP}
								width={TRACK_PLOT_WIDTH * 0.5}
								height={plotHeight}
								fill={errorColor}
								fillOpacity={0.07}
								data-testid="crew-models-worktracks-risk-zone"
							/>
							<rect
								x={scaleX(80)}
								y={TRACK_PAD_TOP}
								width={TRACK_PLOT_WIDTH * 0.2}
								height={plotHeight}
								fill={successColor}
								fillOpacity={0.09}
								data-testid="crew-models-worktracks-strong-zone"
							/>

							{/* Zone Header Labels */}
							<text
								x={scaleX(25)}
								y={23}
								textAnchor="middle"
								fill={errorText}
								fontSize={10}
								fontWeight={700}
							>
								WEAK / RISK ZONE (&lt; 50)
							</text>
							<text
								x={scaleX(65)}
								y={23}
								textAnchor="middle"
								fill={svgDimText}
								fontSize={10}
								fontWeight={600}
							>
								MIXED (50 - 79)
							</text>
							<text
								x={scaleX(90)}
								y={23}
								textAnchor="middle"
								fill={successText}
								fontSize={10}
								fontWeight={700}
							>
								STRONG ZONE (&gt;= 80)
							</text>

							{/* Vertical Grid Ticks */}
							{TRACK_GRID_TICKS.map((tick) => {
								const x = scaleX(tick);
								const isBoundary = tick === 50 || tick === 80;
								return (
									<g key={tick}>
										<line
											x1={x.toFixed(1)}
											y1={TRACK_PAD_TOP}
											x2={x.toFixed(1)}
											y2={svgHeight - TRACK_PAD_BOTTOM}
											stroke={theme.colors.border}
											strokeOpacity={isBoundary ? 0.72 : 0.35}
											strokeDasharray={isBoundary ? '4 3' : undefined}
										/>
										<text
											x={x.toFixed(1)}
											y={svgHeight - 9}
											textAnchor="middle"
											fill={svgDimText}
											fontSize={10}
										>
											{tick}
										</text>
									</g>
								);
							})}

							{/* Per-Row Tracks, Labels, and Best / Caution Summary */}
							{computedRows.map((row, rowIdx) => {
								const rowTop = TRACK_PAD_TOP + rowIdx * TRACK_ROW_HEIGHT;
								const rowBottom = rowTop + TRACK_ROW_HEIGHT;
								const isFilterHighlighted = selectedBucketId === row.track.bucketId;
								const rx = TRACK_PAD_LEFT + TRACK_PLOT_WIDTH + 14;

								const rowActiveTotal = row.inProgressModels.reduce(
									(sum, item) => sum + item.activeCount,
									0
								);

								return (
									<g
										key={row.track.bucketId}
										data-testid={`crew-models-worktrack-row-${row.track.bucketId}`}
									>
										{isFilterHighlighted && (
											<rect
												x={4}
												y={rowTop + 2}
												width={TRACK_SVG_WIDTH - 8}
												height={TRACK_ROW_HEIGHT - 4}
												rx={6}
												fill={accentColor}
												fillOpacity={0.07}
												stroke={accentColor}
												strokeOpacity={0.45}
											/>
										)}

										<line
											x1={8}
											y1={rowBottom}
											x2={TRACK_SVG_WIDTH - 8}
											y2={rowBottom}
											stroke={theme.colors.border}
											strokeOpacity={0.4}
										/>

										{/* Horizontal 0 -> 100 track rail */}
										<line
											x1={TRACK_PAD_LEFT}
											y1={row.cy}
											x2={TRACK_PAD_LEFT + TRACK_PLOT_WIDTH}
											y2={row.cy}
											stroke={theme.colors.border}
											strokeWidth={2}
											strokeOpacity={0.62}
										/>

										{/* Left Work Domain Label */}
										<text
											x={12}
											y={row.cy - 3}
											fill={isFilterHighlighted ? accentText : theme.colors.textMain}
											fontSize={12}
											fontWeight={700}
										>
											{sanitizeBoardDisplayText(row.track.short)}
										</text>
										<text x={12} y={row.cy + 13} fill={svgDimText} fontSize={10}>
											n={row.track.totalRuns} runs
										</text>

										{/* Right-Side ★ Best & ! Caution Summary */}
										{row.best ? (
											<text
												x={rx}
												y={row.cy - 4}
												fill={successText}
												fontSize={10.5}
												fontWeight={700}
												data-testid={`crew-models-track-best-${row.track.bucketId}`}
											>
												{`★ Best: ${sanitizeBoardDisplayText(row.best.modelKey)} (${row.best.score})`}
											</text>
										) : (
											<text
												x={rx}
												y={row.cy - 4}
												fill={svgDimText}
												fontSize={10}
												data-testid={`crew-models-track-best-${row.track.bucketId}`}
											>
												{row.dots.length === 0 && rowActiveTotal > 0
													? `In progress (${rowActiveTotal} active)`
													: 'No passing runs yet'}
											</text>
										)}

										{row.caution ? (
											<text
												x={rx}
												y={row.cy + 13}
												fill={errorText}
												fontSize={10}
												fontWeight={600}
												data-testid={`crew-models-track-caution-${row.track.bucketId}`}
											>
												{`! Caution: ${sanitizeBoardDisplayText(row.caution.modelKey)} (${sanitizeBoardDisplayText(row.caution.reason)})`}
											</text>
										) : (
											<text x={rx} y={row.cy + 13} fill={svgDimText} fontSize={10}>
												{row.dots.length === 0 && rowActiveTotal > 0
													? 'Awaiting settled runs'
													: `${row.dots.length} ${row.dots.length === 1 ? 'model' : 'models'} evaluated${rowActiveTotal > 0 ? ` · ${rowActiveTotal} active` : ''}`}
											</text>
										)}
									</g>
								);
							})}

							{/* Bold Vertical Zig-Zag Trace Polyline behind markers */}
							{tracePoints.length >= 2 && (
								<polyline
									points={tracePoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}
									fill="none"
									stroke={tracedColor}
									strokeWidth={2.5}
									strokeDasharray="5 3"
									strokeOpacity={0.9}
									strokeLinejoin="round"
									data-testid="crew-models-worktracks-trace-polyline"
									data-traced-model={tracedModelKey}
								/>
							)}

							{/* Provider-Shaped Model Markers */}
							{computedRows.map((row) =>
								row.dots.map((dot) => {
									const isTraced = dot.model.key === tracedModelKey;
									const isSelected =
										selectedCell?.modelKey === dot.model.key &&
										selectedCell?.bucketId === row.track.bucketId;
									const visual = getCrewProviderVisual(dot.model.provider, theme, colorBlindMode);
									const r = isSelected ? 9 : isTraced ? 8 : 5.5;

									return (
										<g
											key={`${row.track.bucketId}-${dot.model.key}`}
											role="button"
											tabIndex={0}
											aria-label={`${dot.model.key} on ${row.track.label}: score ${dot.score} (${dot.cell.passes}/${dot.cell.n} pass, ${formatModelSpeed(dot.cell.medianMs)})`}
											onClick={() => onSelectCell(dot.model.key, row.track.bucketId)}
											onKeyDown={(e) => handleDotKeyDown(e, dot.model.key, row.track.bucketId)}
											className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
											data-testid={`crew-models-track-dot-${dot.model.key}-${row.track.bucketId}`}
											data-traced={isTraced ? 'true' : 'false'}
											data-score={dot.score}
										>
											<title>
												{`${dot.model.key} on ${row.track.label}: score ${dot.score} (${dot.cell.passes}/${dot.cell.n} verified pass, ${formatModelSpeed(dot.cell.medianMs)})`}
											</title>
											{/* Generous invisible hit area for >= 44px touch/click ergonomics */}
											<circle
												cx={dot.x.toFixed(1)}
												cy={dot.y.toFixed(1)}
												r={16}
												fill="transparent"
											/>
											{isSelected && (
												<circle
													cx={dot.x.toFixed(1)}
													cy={dot.y.toFixed(1)}
													r={r + 3.5}
													fill="none"
													stroke={accentColor}
													strokeWidth={1.8}
												/>
											)}
											<CrewModelProviderShapeMark
												shape={visual.shape}
												cx={dot.x}
												cy={dot.y}
												r={r}
												fill={dot.color}
												fillOpacity={isTraced || isSelected ? 1 : 0.6}
												stroke={theme.colors.bgMain}
												strokeWidth={1.6}
											/>
											{isTraced && (
												<text
													x={dot.x.toFixed(1)}
													y={(dot.y - r - 4).toFixed(1)}
													textAnchor="middle"
													fill={theme.colors.textMain}
													fontSize={9.5}
													fontWeight={700}
												>
													{dot.score}
												</text>
											)}
										</g>
									);
								})
							)}
						</svg>
					</ChartErrorBoundary>
				)}

				{/* Subtle neutral strip for in-progress-only models excluded from 0-100 risk/strong tracks */}
				{rowsWithInProgress.length > 0 && (
					<div
						className="mt-2.5 pt-2 border-t flex flex-wrap items-center gap-2 text-2xs"
						style={{ borderColor: theme.colors.border }}
						data-testid="crew-models-worktracks-inprogress-strip"
					>
						<span
							className="font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							In progress:
						</span>
						{rowsWithInProgress.flatMap((row) =>
							row.inProgressModels.map(({ model, activeCount }) => {
								const isSelected =
									selectedCell?.modelKey === model.key &&
									selectedCell?.bucketId === row.track.bucketId;
								return (
									<button
										key={`${row.track.bucketId}-${model.key}`}
										type="button"
										onClick={() => onSelectCell(model.key, row.track.bucketId)}
										className="min-w-0 max-w-full inline-flex items-center gap-1.5 rounded-full border border-dashed px-2 py-0.5 text-2xs font-medium tabular-nums cursor-pointer motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: isSelected
												? transparentize(accentColor, theme.colors.bgMain, 0.14)
												: theme.colors.bgSidebar,
											borderColor: isSelected ? accentColor : theme.colors.border,
											color: theme.colors.textMain,
										}}
										aria-label={`${model.key} on ${row.track.label}: In progress (${activeCount} active). Open evidence drawer.`}
										data-testid={`crew-models-worktracks-inprogress-${model.key}-${row.track.bucketId}`}
									>
										<CrewModelProviderGlyph
											provider={model.provider}
											theme={theme}
											colorBlindMode={colorBlindMode}
											size={10}
										/>
										<span className="truncate">{sanitizeBoardDisplayText(model.key)}</span>
										<span style={{ color: theme.colors.textDim }}>
											{sanitizeBoardDisplayText(row.track.short)} · In progress ({activeCount}{' '}
											active)
										</span>
									</button>
								);
							})
						)}
					</div>
				)}
			</div>
		</section>
	);
}
