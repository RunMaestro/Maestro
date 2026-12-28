/**
 * CrewModelCapabilityRadar - Default Hero View ("Strengths & Weaknesses")
 * inside Crew HQ's Model Efficacy tab.
 *
 * Composes three synchronized panels:
 * 1. Left: Multi-Model Capability Radar (`<svg>` inside `ChartErrorBoundary`) comparing
 *    up to 3 model silhouettes against the dashed Fleet Average across active Work Domains
 *    (or Task Shapes), with 5-way metric switcher and clickable/keyboard-focusable vertices.
 * 2. Right: Focused Model Diverging "Good At vs. Weak At" Bar Chart anchored on a center
 *    Fleet Average spine, shooting right (strong) or left (weak with explicit failure cause)
 *    with Crew persona hints and empty-domain tracks.
 * 3. Bottom: Model Capability Cards strip with inline 7-bar mini work-domain spark profile
 *    and explicit Good At / Weak At pills; clicking any card focuses it above and overlays
 *    it onto the radar.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx only).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - WCAG AA >= 4.5:1 + zero color-only encoding (provider shapes + dash patterns + labels).
 */

import { useCallback, useMemo, useState, type KeyboardEvent } from 'react';
import type { Theme } from '../../types';
import type { CrewWorkDomainMeta } from '../../../shared/crew/constants';
import type {
	CrewModelEfficacyReport,
	CrewModelRadarMetric,
	CrewModelSummary,
	CrewModelWorkCell,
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
	CREW_MODEL_OVERLAY_DASHES,
	CREW_MODEL_RADAR_METRIC_OPTIONS,
	CrewModelProviderGlyph,
	CrewModelProviderShapeMark,
	formatCellWeaknessReason,
	formatModelSpeed,
	getCellMetricValue,
	getConfidenceBorderStyle,
	getCrewModelSeriesColor,
	getCrewProviderVisual,
} from './crewModelVisuals';

export interface CrewModelCapabilityRadarProps {
	report: CrewModelEfficacyReport;
	theme: Theme;
	colorBlindMode: boolean;
	selectedBucketId: string;
	selectedCell: { modelKey: string; bucketId: string } | null;
	onSelectCell: (modelKey: string, bucketId: string) => void;
}

const RADAR_WIDTH = 460;
const RADAR_HEIGHT = 330;
const RADAR_CX = 230;
const RADAR_CY = 166;
const RADAR_RADIUS = 108;
const RADAR_RINGS: readonly number[] = [25, 50, 75, 100];
const MAX_OVERLAY_MODELS = 3;

function isInProgressOnlyCell(cell: CrewModelWorkCell | null): boolean {
	return cell !== null && cell.n === 0 && (cell.inProgressCount ?? 0) > 0;
}

function polarPoint(
	axisIdx: number,
	axisCount: number,
	pct: number
): { x: number; y: number; angle: number } {
	const safeCount = Math.max(3, axisCount);
	const angle = -Math.PI / 2 + (2 * Math.PI * axisIdx) / safeCount;
	const clamped = Math.max(0, Math.min(100, pct));
	const rad = (clamped / 100) * RADAR_RADIUS;
	return {
		x: RADAR_CX + rad * Math.cos(angle),
		y: RADAR_CY + rad * Math.sin(angle),
		angle,
	};
}

export function CrewModelCapabilityRadar({
	report,
	theme,
	colorBlindMode,
	selectedBucketId,
	selectedCell,
	onSelectCell,
}: CrewModelCapabilityRadarProps) {
	const [radarMetric, setRadarMetric] = useState<CrewModelRadarMetric>('composite');
	const [focusedModelKeyState, setFocusedModelKeyState] = useState<string>(
		() => report.byModel[0]?.key ?? ''
	);
	const [overlayModelKeysState, setOverlayModelKeysState] = useState<string[]>(() =>
		report.byModel.slice(0, MAX_OVERLAY_MODELS).map((m) => m.key)
	);

	// Derive valid focused & overlay keys without needing synchronous effects.
	const modelByKey = useMemo(() => {
		const map = new Map<string, CrewModelSummary>();
		for (const m of report.byModel) {
			map.set(m.key, m);
		}
		return map;
	}, [report.byModel]);

	const focusedModel: CrewModelSummary | null = useMemo(() => {
		if (report.byModel.length === 0) return null;
		return modelByKey.get(focusedModelKeyState) ?? report.byModel[0];
	}, [modelByKey, focusedModelKeyState, report.byModel]);

	const activeOverlayKeys: string[] = useMemo(() => {
		const valid = overlayModelKeysState
			.filter((k) => modelByKey.has(k))
			.slice(0, MAX_OVERLAY_MODELS);
		if (valid.length > 0) return valid;
		return report.byModel.slice(0, MAX_OVERLAY_MODELS).map((m) => m.key);
	}, [overlayModelKeysState, modelByKey, report.byModel]);

	// Resolve primary buckets & active radar axes (gracefully adapts to >= 3 axes in sparse mode).
	const tailBucketId = report.lens === 'domain' ? 'unclassified' : 'custom';

	const bucketRunCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const track of report.workTracks) {
			counts.set(track.bucketId, track.totalRuns);
		}
		return counts;
	}, [report.workTracks]);

	const primaryBuckets: CrewWorkDomainMeta[] = useMemo(() => {
		const nonTail = report.buckets.filter((b) => b.id !== tailBucketId);
		return nonTail.length > 0 ? nonTail : [...report.buckets];
	}, [report.buckets, tailBucketId]);

	const axes: CrewWorkDomainMeta[] = useMemo(() => {
		if (!report.isSparseCoverage) {
			return primaryBuckets;
		}
		const populated = report.buckets.filter((b) => (bucketRunCounts.get(b.id) ?? 0) > 0);
		if (populated.length >= 3) {
			return populated;
		}
		// Pad with remaining primary buckets so the radar polygon always has >= 3 axes.
		const picked = [...populated];
		const pickedIds = new Set(picked.map((b) => b.id));
		for (const b of primaryBuckets) {
			if (picked.length >= Math.min(4, primaryBuckets.length)) break;
			if (!pickedIds.has(b.id)) {
				picked.push(b);
				pickedIds.add(b.id);
			}
		}
		return picked.length >= 3 ? picked : primaryBuckets;
	}, [report.isSparseCoverage, report.buckets, primaryBuckets, bucketRunCounts]);

	// Semantic WCAG AA colors (zero hardcoded hexes).
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	const successTint = transparentize(successColor, theme.colors.bgMain, 0.16);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.16);
	const errorTint = transparentize(errorColor, theme.colors.bgMain, 0.16);
	const accentTint = transparentize(accentColor, theme.colors.bgMain, 0.16);
	const successBarFill = transparentize(successColor, theme.colors.bgMain, 0.72);
	const warningBarFill = transparentize(warningColor, theme.colors.bgMain, 0.72);
	const errorBarFill = transparentize(errorColor, theme.colors.bgMain, 0.72);
	const outerRingFill = transparentize(theme.colors.bgActivity, theme.colors.bgMain, 0.28);
	const miniBarTrackBg = transparentize(theme.colors.bgSidebar, theme.colors.bgMain, 0.65);
	const svgDimText = readableTextOn(
		theme.colors.textDim,
		[theme.colors.bgMain, outerRingFill],
		AA_CONTRAST
	);

	const handleToggleOverlay = useCallback(
		(modelKey: string) => {
			setOverlayModelKeysState((prev) => {
				const cleaned = prev.filter((k) => modelByKey.has(k));
				const base =
					cleaned.length > 0
						? cleaned
						: report.byModel.slice(0, MAX_OVERLAY_MODELS).map((m) => m.key);
				const idx = base.indexOf(modelKey);
				if (idx >= 0) {
					if (base.length <= 1) return base;
					return base.filter((k) => k !== modelKey);
				}
				const next = [...base, modelKey];
				if (next.length > MAX_OVERLAY_MODELS) {
					next.shift();
				}
				return next;
			});
			setFocusedModelKeyState((prevFocused) => {
				if (activeOverlayKeys.includes(modelKey)) return prevFocused;
				return modelKey;
			});
		},
		[activeOverlayKeys, modelByKey, report.byModel]
	);

	const handleFocusCard = useCallback(
		(modelKey: string) => {
			setFocusedModelKeyState(modelKey);
			setOverlayModelKeysState((prev) => {
				const cleaned = prev.filter((k) => modelByKey.has(k));
				const base =
					cleaned.length > 0
						? cleaned
						: report.byModel.slice(0, MAX_OVERLAY_MODELS).map((m) => m.key);
				if (base.includes(modelKey)) return base;
				return [modelKey, ...base].slice(0, MAX_OVERLAY_MODELS);
			});
		},
		[modelByKey, report.byModel]
	);

	const handleActivateCellKeyDown = useCallback(
		(event: KeyboardEvent<HTMLElement | SVGGElement>, modelKey: string, bucketId: string) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onSelectCell(modelKey, bucketId);
			}
		},
		[onSelectCell]
	);

	// Fleet average polygon points for the selected radarMetric.
	const fleetPolygonPoints = useMemo(() => {
		return axes
			.map((ax, i) => {
				const fs = report.fleetStatsByBucket[ax.id];
				const val = fs && fs.n > 0 ? getCellMetricValue(fs, radarMetric) : 0;
				const pt = polarPoint(i, axes.length, val);
				return `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`;
			})
			.join(' ');
	}, [axes, report.fleetStatsByBucket, radarMetric]);

	if (!focusedModel) {
		return null;
	}

	const domainNoun = report.lens === 'domain' ? 'Work Domain' : 'Task Shape';

	return (
		<div
			className="flex flex-col gap-3"
			data-testid="crew-models-subview-panel-profiles"
			data-radar-metric={radarMetric}
		>
			{/* Top Split: Multi-Model Capability Radar (Left) + Diverging Bar Chart (Right) */}
			<div className="grid grid-cols-1 xl:grid-cols-12 gap-3 items-stretch">
				{/* LEFT PANEL: Multi-Model Capability Radar */}
				<section
					aria-label="Multi-Model Capability Radar"
					className="xl:col-span-6 rounded-lg border p-3 flex flex-col gap-2.5 min-w-0"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-models-radar-panel"
				>
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div className="min-w-0">
							<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
								Capability Fingerprint by {domainNoun}
							</h3>
							<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
								Compare up to 3 model silhouettes against the dashed fleet average. Select any
								vertex for run receipts.
							</p>
						</div>

						<SegmentedControl<CrewModelRadarMetric>
							value={radarMetric}
							onChange={setRadarMetric}
							theme={theme}
							ariaLabel="Radar metric"
							testId="crew-models-radar-metric"
							options={CREW_MODEL_RADAR_METRIC_OPTIONS}
						/>
					</div>

					{/* Overlay Toggle Pills (max 3 simultaneous) */}
					<div
						className="flex flex-wrap items-center gap-1.5"
						role="group"
						aria-label="Overlay models on radar (max 3)"
						data-testid="crew-models-radar-overlays"
					>
						<span
							className="text-2xs font-semibold uppercase tracking-wide"
							style={{ color: theme.colors.textDim }}
						>
							Overlay (max 3):
						</span>
						{report.byModel.map((model) => {
							const overlayIdx = activeOverlayKeys.indexOf(model.key);
							const isOn = overlayIdx >= 0;
							const seriesColor = isOn
								? getCrewModelSeriesColor(overlayIdx, theme, colorBlindMode)
								: theme.colors.textDim;
							const activeTint = isOn
								? transparentize(seriesColor, theme.colors.bgMain, 0.16)
								: theme.colors.bgMain;
							const dash = isOn
								? CREW_MODEL_OVERLAY_DASHES[overlayIdx % CREW_MODEL_OVERLAY_DASHES.length]
								: '';

							return (
								<button
									key={model.key}
									type="button"
									onClick={() => handleToggleOverlay(model.key)}
									aria-pressed={isOn}
									className="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-2xs font-medium motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
									style={{
										backgroundColor: activeTint,
										borderColor: isOn ? seriesColor : theme.colors.border,
										borderStyle: isOn && dash ? 'dashed' : 'solid',
										color: isOn ? theme.colors.textMain : theme.colors.textDim,
									}}
									data-testid={`crew-models-radar-overlay-${model.key}`}
									data-overlay-active={isOn ? 'true' : 'false'}
								>
									<CrewModelProviderGlyph
										provider={model.provider}
										theme={theme}
										colorBlindMode={colorBlindMode}
										size={10}
										colorOverride={seriesColor}
									/>
									<span className="truncate max-w-[140px]">
										{sanitizeBoardDisplayText(model.key)}
									</span>
								</button>
							);
						})}
					</div>

					{/* Polar Fingerprint SVG inside ChartErrorBoundary */}
					<div
						className="rounded-lg border p-2 flex items-center justify-center flex-1 min-h-[280px]"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
					>
						<ChartErrorBoundary theme={theme} chartName="Multi-Model Capability Radar">
							<svg
								viewBox={`0 0 ${RADAR_WIDTH} ${RADAR_HEIGHT}`}
								role="img"
								aria-label={`Multi-model capability radar chart across ${axes.length} ${report.lens === 'domain' ? 'work domains' : 'task shapes'}`}
								className="w-full max-w-[460px] h-auto select-none"
								data-testid="crew-models-radar-svg"
							>
								{/* Concentric grid rings */}
								{RADAR_RINGS.map((ring) => {
									const ringPts = axes
										.map((_, i) => {
											const p = polarPoint(i, axes.length, ring);
											return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
										})
										.join(' ');
									return (
										<g key={ring}>
											<polygon
												points={ringPts}
												fill={ring === 100 ? outerRingFill : 'none'}
												stroke={theme.colors.border}
												strokeOpacity={ring === 75 ? 0.8 : 0.45}
												strokeDasharray={ring === 50 ? '3 3' : undefined}
											/>
											<text
												x={RADAR_CX + 4}
												y={RADAR_CY - (ring / 100) * RADAR_RADIUS + 3}
												fill={svgDimText}
												fontSize={9}
											>
												{ring}
											</text>
										</g>
									);
								})}

								{/* Radial spokes & axis labels */}
								{axes.map((ax, i) => {
									const outer = polarPoint(i, axes.length, 100);
									const lbl = polarPoint(i, axes.length, 121);
									const anchor: 'start' | 'middle' | 'end' =
										Math.abs(lbl.x - RADAR_CX) < 12 ? 'middle' : lbl.x > RADAR_CX ? 'start' : 'end';
									const dy =
										lbl.y < RADAR_CY - RADAR_RADIUS ? -2 : lbl.y > RADAR_CY + RADAR_RADIUS ? 11 : 3;
									const isHighlightedAxis = selectedBucketId === ax.id;
									return (
										<g key={ax.id} data-radar-axis={ax.id}>
											<line
												x1={RADAR_CX}
												y1={RADAR_CY}
												x2={outer.x.toFixed(1)}
												y2={outer.y.toFixed(1)}
												stroke={isHighlightedAxis ? accentColor : theme.colors.border}
												strokeOpacity={isHighlightedAxis ? 0.9 : 0.55}
												strokeWidth={isHighlightedAxis ? 1.5 : 1}
											/>
											<text
												x={lbl.x.toFixed(1)}
												y={(lbl.y + dy).toFixed(1)}
												textAnchor={anchor}
												fill={isHighlightedAxis ? accentText : theme.colors.textMain}
												fontSize={10.5}
												fontWeight={isHighlightedAxis ? 700 : 600}
											>
												{sanitizeBoardDisplayText(ax.short)}
											</text>
										</g>
									);
								})}

								{/* Dashed Fleet Average polygon */}
								<polygon
									points={fleetPolygonPoints}
									fill="none"
									stroke={theme.colors.textDim}
									strokeWidth={1.5}
									strokeDasharray="4 3"
									strokeOpacity={0.78}
									data-testid="crew-models-radar-fleet"
								/>

								{/* Active overlay model silhouettes (max 3) */}
								{activeOverlayKeys.map((modelKey, overlayIdx) => {
									const model = modelByKey.get(modelKey);
									if (!model) return null;
									const strokeColor = getCrewModelSeriesColor(overlayIdx, theme, colorBlindMode);
									const dash =
										CREW_MODEL_OVERLAY_DASHES[overlayIdx % CREW_MODEL_OVERLAY_DASHES.length];
									const isFocused = model.key === focusedModel.key;
									const providerVisual = getCrewProviderVisual(
										model.provider,
										theme,
										colorBlindMode
									);

									const vertices = axes.map((ax, axisIdx) => {
										const cell = report.cells[`${model.key}||${ax.id}`] ?? null;
										const inProgressOnly = isInProgressOnlyCell(cell);
										const score =
											cell && !inProgressOnly ? getCellMetricValue(cell, radarMetric) : 0;
										const pt = polarPoint(axisIdx, axes.length, score);
										return { ax, cell, inProgressOnly, score, pt };
									});

									const polyPoints = vertices
										.map((v) => `${v.pt.x.toFixed(1)},${v.pt.y.toFixed(1)}`)
										.join(' ');

									return (
										<g
											key={model.key}
											data-testid={`crew-models-radar-series-${model.key}`}
											data-focused={isFocused ? 'true' : 'false'}
										>
											<polygon
												points={polyPoints}
												fill={strokeColor}
												fillOpacity={isFocused ? 0.2 : 0.1}
												stroke={strokeColor}
												strokeWidth={isFocused ? 2.4 : 1.7}
												strokeDasharray={dash || undefined}
												strokeLinejoin="round"
												data-testid={`crew-models-radar-polygon-${model.key}`}
											/>

											{vertices.map(({ ax, cell, inProgressOnly, score, pt }) => {
												if (!cell) {
													return (
														<circle
															key={`${model.key}-${ax.id}-empty`}
															cx={pt.x.toFixed(1)}
															cy={pt.y.toFixed(1)}
															r={3}
															fill={theme.colors.bgMain}
															stroke={strokeColor}
															strokeWidth={1.2}
															strokeDasharray="2 1"
														/>
													);
												}
												const isSelectedVertex =
													selectedCell?.modelKey === model.key && selectedCell?.bucketId === ax.id;

												if (inProgressOnly) {
													const activeCount = cell.inProgressCount ?? 0;
													const markerR = isSelectedVertex ? 5.6 : 4;
													const activeLabel = `${model.key} on ${ax.label}: In progress (${activeCount} active)`;
													return (
														<g
															key={`${model.key}-${ax.id}`}
															role="button"
															tabIndex={0}
															aria-label={activeLabel}
															onClick={() => onSelectCell(model.key, ax.id)}
															onKeyDown={(e) => handleActivateCellKeyDown(e, model.key, ax.id)}
															className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
															data-testid={`crew-models-radar-vertex-${model.key}-${ax.id}`}
															data-vertex-state="in-progress"
														>
															<title>{activeLabel}</title>
															<circle
																cx={pt.x.toFixed(1)}
																cy={pt.y.toFixed(1)}
																r={12}
																fill="transparent"
															/>
															{isSelectedVertex && (
																<circle
																	cx={pt.x.toFixed(1)}
																	cy={pt.y.toFixed(1)}
																	r={markerR + 3}
																	fill="none"
																	stroke={accentColor}
																	strokeWidth={1.8}
																/>
															)}
															<circle
																cx={pt.x.toFixed(1)}
																cy={pt.y.toFixed(1)}
																r={markerR}
																fill={theme.colors.bgMain}
																stroke={strokeColor}
																strokeWidth={1.5}
																strokeDasharray="2 1"
															/>
														</g>
													);
												}

												const markerR = isSelectedVertex ? 6.4 : isFocused ? 5.2 : 4.2;

												return (
													<g
														key={`${model.key}-${ax.id}`}
														role="button"
														tabIndex={0}
														aria-label={`${model.key} on ${ax.label}: ${score} (${cell.passes}/${cell.n} pass, ${formatModelSpeed(cell.medianMs)})`}
														onClick={() => onSelectCell(model.key, ax.id)}
														onKeyDown={(e) => handleActivateCellKeyDown(e, model.key, ax.id)}
														className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
														data-testid={`crew-models-radar-vertex-${model.key}-${ax.id}`}
														data-metric-value={score}
													>
														<title>
															{`${model.key} on ${ax.label}: ${score} (${cell.passes}/${cell.n} pass, ${formatModelSpeed(cell.medianMs)})`}
														</title>
														<circle
															cx={pt.x.toFixed(1)}
															cy={pt.y.toFixed(1)}
															r={12}
															fill="transparent"
														/>
														{isSelectedVertex && (
															<circle
																cx={pt.x.toFixed(1)}
																cy={pt.y.toFixed(1)}
																r={markerR + 3}
																fill="none"
																stroke={accentColor}
																strokeWidth={1.8}
															/>
														)}
														<CrewModelProviderShapeMark
															shape={providerVisual.shape}
															cx={pt.x}
															cy={pt.y}
															r={markerR}
															fill={strokeColor}
															stroke={theme.colors.bgMain}
															strokeWidth={1.4}
														/>
													</g>
												);
											})}
										</g>
									);
								})}
							</svg>
						</ChartErrorBoundary>
					</div>
				</section>

				{/* RIGHT PANEL: Focused Model Diverging "Good At vs. Weak At" Bar Chart */}
				<section
					aria-label="Focused Model Strengths and Weaknesses"
					className="xl:col-span-6 rounded-lg border p-3 flex flex-col gap-2.5 min-w-0"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-models-diverging-panel"
					data-focused-model={focusedModel.key}
				>
					<div className="flex flex-wrap items-start justify-between gap-2">
						<div className="min-w-0">
							<h3
								className="text-xs font-bold flex items-center gap-1.5"
								style={{ color: theme.colors.textMain }}
							>
								<CrewModelProviderGlyph
									provider={focusedModel.provider}
									theme={theme}
									colorBlindMode={colorBlindMode}
									size={14}
								/>
								<span className="truncate">
									{sanitizeBoardDisplayText(focusedModel.key)} - Good At vs. Weak At
								</span>
							</h3>
							<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
								Deviation vs. Fleet Average per {domainNoun.toLowerCase()}. Right = beats fleet;
								Left = trails fleet.
							</p>
						</div>

						<button
							type="button"
							onClick={() => onSelectCell(focusedModel.key, 'ALL')}
							className="inline-flex items-center rounded border px-2.5 py-1 text-2xs font-medium tabular-nums shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-models-diverging-all-runs-btn"
						>
							{isInProgressOnlyCell(focusedModel.overall)
								? `${focusedModel.overall.inProgressCount} Active ${(focusedModel.overall.inProgressCount ?? 0) === 1 ? 'Run' : 'Runs'}`
								: `All ${focusedModel.overall.n} Runs`}
						</button>
					</div>

					{/* Focused Model Strength & Weakness Summary Pills */}
					<div className="flex flex-wrap items-center gap-1.5">
						{focusedModel.strengths.length > 0 ? (
							focusedModel.strengths.map((st) => (
								<span
									key={`focus-str-${st.bucketId}`}
									className="inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-semibold tabular-nums"
									style={{
										backgroundColor: successTint,
										borderColor: successColor,
										color: successText,
									}}
								>
									Best: {sanitizeBoardDisplayText(st.bucketShort)} ({Math.round(st.passRate)}% ·{' '}
									{formatModelSpeed(st.medianMs)})
								</span>
							))
						) : (
							<span
								className="inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
							>
								No verified standout yet
							</span>
						)}

						{focusedModel.weaknesses.length > 0 ? (
							focusedModel.weaknesses.map((wk) => (
								<span
									key={`focus-wk-${wk.bucketId}`}
									className="inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-semibold tabular-nums"
									style={{
										backgroundColor: errorTint,
										borderColor: errorColor,
										color: errorText,
									}}
								>
									Avoid/Watch: {sanitizeBoardDisplayText(wk.bucketShort)} (
									{sanitizeBoardDisplayText(wk.reason)})
								</span>
							))
						) : focusedModel.overall.n === 0 ? (
							<span
								className="inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium"
								style={{
									backgroundColor:
										(focusedModel.overall.inProgressCount ?? 0) > 0
											? accentTint
											: theme.colors.bgActivity,
									borderColor:
										(focusedModel.overall.inProgressCount ?? 0) > 0
											? accentColor
											: theme.colors.border,
									color:
										(focusedModel.overall.inProgressCount ?? 0) > 0
											? accentText
											: theme.colors.textDim,
								}}
								data-testid="crew-models-diverging-awaiting-settled"
							>
								Awaiting settled runs
							</span>
						) : (
							<span
								className="inline-flex items-center rounded-full border px-2 py-0.5 text-2xs font-medium"
								style={{
									backgroundColor: successTint,
									borderColor: successColor,
									color: successText,
								}}
							>
								No major weak spots in tested work types
							</span>
						)}
					</div>

					{/* Column Legend Header */}
					<div
						className="grid grid-cols-[118px_minmax(0,1fr)_88px] gap-2 px-1.5 pt-0.5 text-2xs font-bold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						<span>{domainNoun}</span>
						<div className="flex items-center justify-between gap-1">
							<span style={{ color: errorText }}>&lt;- Trails Fleet (Weak)</span>
							<span>Fleet Avg</span>
							<span style={{ color: successText }}>Beats Fleet (Strong) -&gt;</span>
						</div>
						<span className="text-right">Outcome</span>
					</div>

					{/* Diverging Rows */}
					<div className="flex flex-col gap-1" data-testid="crew-models-diverging-rows">
						{axes.map((ax) => {
							const cell = report.cells[`${focusedModel.key}||${ax.id}`] ?? null;
							const fleetCell = report.fleetStatsByBucket[ax.id] ?? null;
							const fleetVal =
								fleetCell && fleetCell.n > 0 ? getCellMetricValue(fleetCell, radarMetric) : 70;
							const isHighlightedRow = selectedBucketId === ax.id;
							const isSelectedRow =
								selectedCell?.modelKey === focusedModel.key && selectedCell?.bucketId === ax.id;

							if (!cell) {
								return (
									<div
										key={ax.id}
										className="grid grid-cols-[118px_minmax(0,1fr)_88px] gap-2 items-center rounded px-1.5 py-1.5 min-h-[44px] opacity-60"
										style={{
											backgroundColor: isHighlightedRow
												? transparentize(accentColor, theme.colors.bgMain, 0.08)
												: 'transparent',
										}}
										data-testid={`crew-models-diverging-empty-${ax.id}`}
									>
										<div className="min-w-0">
											<div
												className="text-xs font-semibold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(ax.short)}
											</div>
											{ax.personas && (
												<div className="text-2xs truncate" style={{ color: theme.colors.textDim }}>
													{sanitizeBoardDisplayText(ax.personas)}
												</div>
											)}
										</div>
										<div
											className="relative h-6 rounded border overflow-hidden flex items-center justify-center"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
											}}
										>
											<div
												className="absolute left-1/2 top-0 bottom-0 w-[1.5px]"
												style={{ backgroundColor: theme.colors.border }}
												aria-hidden="true"
											/>
											<span
												className="relative z-10 text-2xs px-1.5 rounded"
												style={{
													backgroundColor: theme.colors.bgMain,
													color: theme.colors.textDim,
												}}
											>
												No runs recorded
											</span>
										</div>
										<span
											className="text-right text-2xs tabular-nums"
											style={{ color: theme.colors.textDim }}
										>
											--
										</span>
									</div>
								);
							}

							if (isInProgressOnlyCell(cell)) {
								const activeCount = cell.inProgressCount ?? 0;
								return (
									<button
										key={ax.id}
										type="button"
										onClick={() => onSelectCell(focusedModel.key, ax.id)}
										onKeyDown={(e) => handleActivateCellKeyDown(e, focusedModel.key, ax.id)}
										className="card-button grid grid-cols-[118px_minmax(0,1fr)_88px] gap-2 items-center text-left rounded border px-1.5 py-1.5 min-h-[44px] motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
										style={{
											backgroundColor: isSelectedRow
												? transparentize(accentColor, theme.colors.bgMain, 0.12)
												: isHighlightedRow
													? transparentize(accentColor, theme.colors.bgMain, 0.06)
													: 'transparent',
											borderColor: isSelectedRow ? accentColor : 'transparent',
										}}
										title="Inspect active in-progress run receipts for this model and work domain"
										data-testid={`crew-models-diverging-row-${ax.id}`}
										data-direction="in-progress"
									>
										<div className="min-w-0">
											<div
												className="text-xs font-semibold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(ax.short)}
											</div>
											<div
												className="text-2xs truncate tabular-nums"
												style={{ color: theme.colors.textDim }}
											>
												{ax.personas ? `${sanitizeBoardDisplayText(ax.personas)} · ` : ''}
												{activeCount} active
											</div>
										</div>

										<div
											className="relative h-6 rounded border overflow-hidden flex items-center justify-center"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: accentColor,
												borderStyle: 'dashed',
											}}
											data-testid={`crew-models-diverging-inprogress-${ax.id}`}
										>
											<div
												className="absolute left-1/2 top-0 bottom-0 w-[1.5px]"
												style={{ backgroundColor: theme.colors.border }}
												aria-hidden="true"
											/>
											<span
												className="relative z-10 text-2xs font-medium px-1.5 rounded tabular-nums"
												style={{
													backgroundColor: theme.colors.bgMain,
													color: accentText,
												}}
											>
												In progress ({activeCount} active)
											</span>
										</div>

										<span
											className="inline-flex items-center justify-center rounded-full border px-1.5 py-0.5 text-2xs font-semibold tabular-nums truncate"
											style={{
												backgroundColor: accentTint,
												borderColor: accentColor,
												borderStyle: 'dashed',
												color: accentText,
											}}
										>
											LIVE
										</span>
									</button>
								);
							}

							const val = getCellMetricValue(cell, radarMetric);
							const delta = val - fleetVal;
							const magPct = Math.min(48, Math.max(5, Math.abs(delta) * 0.96));
							const isPositive = delta >= 0 && cell.passRate >= 65 && cell.timeouts === 0;
							const isSevereWeak = !isPositive && (cell.passRate < 50 || cell.timeouts > 0);

							const barFill = isPositive
								? successBarFill
								: isSevereWeak
									? errorBarFill
									: warningBarFill;
							const barBorder = isPositive
								? successColor
								: isSevereWeak
									? errorColor
									: warningColor;
							const toneText = isPositive ? successText : isSevereWeak ? errorText : warningText;
							const toneTint = isPositive ? successTint : isSevereWeak ? errorTint : warningTint;

							const deltaLabel = `${delta >= 0 ? '+' : ''}${delta} vs fleet`;
							const placeOnOppositeSide = magPct > 22;

							const outcomeText = isPositive
								? `${val} · ${cell.n <= 2 ? `${cell.passes}/${cell.n}` : `${Math.round(cell.passRate)}%`}`
								: formatCellWeaknessReason(cell);

							return (
								<button
									key={ax.id}
									type="button"
									onClick={() => onSelectCell(focusedModel.key, ax.id)}
									onKeyDown={(e) => handleActivateCellKeyDown(e, focusedModel.key, ax.id)}
									className="grid grid-cols-[118px_minmax(0,1fr)_88px] gap-2 items-center text-left rounded border px-1.5 py-1.5 min-h-[44px] motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
									style={{
										backgroundColor: isSelectedRow
											? transparentize(accentColor, theme.colors.bgMain, 0.12)
											: isHighlightedRow
												? transparentize(accentColor, theme.colors.bgMain, 0.06)
												: 'transparent',
										borderColor: isSelectedRow ? accentColor : 'transparent',
									}}
									title="Inspect run receipts for this model and work domain"
									data-testid={`crew-models-diverging-row-${ax.id}`}
									data-direction={isPositive ? 'positive' : 'negative'}
									data-delta={delta}
								>
									<div className="min-w-0">
										<div
											className="text-xs font-semibold truncate"
											style={{ color: theme.colors.textMain }}
										>
											{sanitizeBoardDisplayText(ax.short)}
										</div>
										<div
											className="text-2xs truncate tabular-nums"
											style={{ color: theme.colors.textDim }}
										>
											{ax.personas ? `${sanitizeBoardDisplayText(ax.personas)} · ` : ''}n={cell.n}
										</div>
									</div>

									{/* Diverging Track around center Fleet Avg spine */}
									<div
										className="relative h-6 rounded border overflow-hidden"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
										}}
									>
										<div
											className="absolute left-1/2 top-0 bottom-0 w-[1.5px] z-10"
											style={{ backgroundColor: theme.colors.border }}
											aria-hidden="true"
										/>
										<div
											className="absolute top-[3px] bottom-[3px] rounded-sm border"
											style={{
												...(isPositive ? { left: '50%' } : { right: '50%' }),
												width: `${magPct.toFixed(1)}%`,
												backgroundColor: barFill,
												borderColor: barBorder,
											}}
											data-testid={`crew-models-diverging-bar-${ax.id}`}
											data-bar-side={isPositive ? 'right' : 'left'}
										/>
										<span
											className="absolute top-1/2 -translate-y-1/2 z-20 text-2xs font-bold tabular-nums whitespace-nowrap pointer-events-none"
											style={{
												color: toneText,
												...(isPositive
													? placeOnOppositeSide
														? { right: 'calc(50% + 6px)' }
														: { left: `calc(50% + ${(magPct + 2).toFixed(1)}%)` }
													: placeOnOppositeSide
														? { left: 'calc(50% + 6px)' }
														: { right: `calc(50% + ${(magPct + 2).toFixed(1)}%)` }),
											}}
										>
											{deltaLabel}
										</span>
									</div>

									<span
										className="inline-flex items-center justify-center rounded-full border px-1.5 py-0.5 text-2xs font-semibold tabular-nums truncate"
										style={{
											backgroundColor: toneTint,
											borderColor: barBorder,
											borderStyle: getConfidenceBorderStyle(cell.confidenceTier),
											color: toneText,
										}}
									>
										{sanitizeBoardDisplayText(outcomeText)}
									</span>
								</button>
							);
						})}
					</div>
				</section>
			</div>

			{/* BOTTOM STRIP: Model Capability Cards */}
			<section
				aria-label="Model Capability Cards"
				className="rounded-lg border p-3 flex flex-col gap-2.5"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-models-capability-cards-section"
			>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
							Model Capability Cards
						</h3>
						<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Mini {primaryBuckets.length}-bar work-domain profile + Good At / Weak At tags for
							every tracked model. Click any card to focus above and overlay on the radar.
						</p>
					</div>
					<span className="text-2xs tabular-nums" style={{ color: theme.colors.textDim }}>
						{report.byModel.length} tracked {report.byModel.length === 1 ? 'model' : 'models'}
					</span>
				</div>

				<div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-2.5">
					{report.byModel.map((model) => {
						const isFocused = model.key === focusedModel.key;
						const isModelInProgressOnly = isInProgressOnlyCell(model.overall);
						const modelActiveCount = model.overall.inProgressCount ?? 0;
						const overallScore = model.overall.composite;
						const badgeColor = isModelInProgressOnly
							? accentColor
							: overallScore >= 78 && model.overall.passes > 0
								? successColor
								: overallScore >= 55 && model.overall.passes > 0
									? warningColor
									: errorColor;
						const badgeText = isModelInProgressOnly
							? accentText
							: overallScore >= 78 && model.overall.passes > 0
								? successText
								: overallScore >= 55 && model.overall.passes > 0
									? warningText
									: errorText;
						const badgeTint = isModelInProgressOnly
							? accentTint
							: overallScore >= 78 && model.overall.passes > 0
								? successTint
								: overallScore >= 55 && model.overall.passes > 0
									? warningTint
									: errorTint;

						return (
							<button
								key={model.key}
								type="button"
								onClick={() => handleFocusCard(model.key)}
								aria-pressed={isFocused}
								className="card-button text-left rounded-lg border p-2.5 flex flex-col gap-2 motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: isFocused ? accentColor : theme.colors.border,
									boxShadow: isFocused ? `0 0 0 1px ${accentColor}` : undefined,
								}}
								data-testid={`crew-models-capability-card-${model.key}`}
								data-focused={isFocused ? 'true' : 'false'}
							>
								{/* Card Header */}
								<div className="flex items-start justify-between gap-2">
									<div className="flex items-center gap-1.5 min-w-0">
										<CrewModelProviderGlyph
											provider={model.provider}
											theme={theme}
											colorBlindMode={colorBlindMode}
											size={13}
										/>
										<div className="min-w-0">
											<div
												className="text-xs font-bold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(model.key)}
											</div>
											<div
												className="text-2xs tabular-nums truncate"
												style={{ color: theme.colors.textDim }}
											>
												{sanitizeBoardDisplayText(model.provider)} ·{' '}
												{isModelInProgressOnly
													? `${modelActiveCount} active`
													: `n=${model.overall.n}`}{' '}
												· {formatModelSpeed(model.overall.medianMs)}
											</div>
										</div>
									</div>

									<span
										className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-bold tabular-nums shrink-0"
										style={{
											backgroundColor: badgeTint,
											borderColor: badgeColor,
											borderStyle: isModelInProgressOnly
												? 'dashed'
												: getConfidenceBorderStyle(model.overall.confidenceTier),
											color: badgeText,
										}}
										data-badge-state={isModelInProgressOnly ? 'in-progress' : 'settled'}
									>
										{isModelInProgressOnly
											? `LIVE · ${modelActiveCount} active`
											: `${overallScore} idx`}
									</span>
								</div>

								{/* Inline Mini Work-Domain Spark Profile */}
								<div
									className="grid items-end gap-1 h-11 px-1.5 pt-1.5 pb-0.5 rounded border"
									style={{
										gridTemplateColumns: `repeat(${primaryBuckets.length}, minmax(0, 1fr))`,
										backgroundColor: miniBarTrackBg,
										borderColor: theme.colors.border,
									}}
									aria-label={`${model.key} work domain profile`}
									data-testid={`crew-models-spark-profile-${model.key}`}
								>
									{primaryBuckets.map((bucket) => {
										const cell = report.cells[`${model.key}||${bucket.id}`] ?? null;
										if (!cell) {
											return (
												<div
													key={bucket.id}
													className="flex flex-col items-center justify-end gap-0.5 h-full"
													title={`${bucket.label}: no runs`}
												>
													<div
														className="w-full max-w-[16px] rounded-t-sm border"
														style={{
															height: 5,
															borderColor: theme.colors.border,
															borderStyle: 'dashed',
															backgroundColor: 'transparent',
														}}
														data-spark-state="hollow"
													/>
													<span
														className="text-[8.5px] leading-none truncate max-w-full"
														style={{ color: theme.colors.textDim }}
													>
														{sanitizeBoardDisplayText(bucket.tiny)}
													</span>
												</div>
											);
										}

										if (isInProgressOnlyCell(cell)) {
											const activeCount = cell.inProgressCount ?? 0;
											return (
												<div
													key={bucket.id}
													className="flex flex-col items-center justify-end gap-0.5 h-full"
													title={`${bucket.label}: In progress (${activeCount} active)`}
												>
													<div
														className="w-full max-w-[16px] rounded-t-sm border"
														style={{
															height: 9,
															borderColor: accentColor,
															borderStyle: 'dashed',
															backgroundColor: accentTint,
														}}
														data-spark-state="in-progress"
													/>
													<span
														className="text-[8.5px] leading-none truncate max-w-full"
														style={{ color: theme.colors.textDim }}
													>
														{sanitizeBoardDisplayText(bucket.tiny)}
													</span>
												</div>
											);
										}

										const score = getCellMetricValue(cell, radarMetric);
										const barColor =
											cell.passes === 0 || score < 50
												? errorColor
												: score >= 78
													? successColor
													: warningColor;
										const hPx = Math.max(5, Math.round((score / 100) * 26));

										return (
											<div
												key={bucket.id}
												className="flex flex-col items-center justify-end gap-0.5 h-full"
												title={`${bucket.label}: ${score} (${cell.passes}/${cell.n} pass)`}
											>
												<div
													className="w-full max-w-[16px] rounded-t-sm"
													style={{
														height: hPx,
														backgroundColor: barColor,
														opacity: cell.confidenceTier === 'early' ? 0.65 : 1,
													}}
													data-spark-state="filled"
												/>
												<span
													className="text-[8.5px] leading-none truncate max-w-full"
													style={{ color: theme.colors.textDim }}
												>
													{sanitizeBoardDisplayText(bucket.tiny)}
												</span>
											</div>
										);
									})}
								</div>

								{/* Explicit Good At / Weak At Pills */}
								<div className="flex flex-col gap-1">
									<div className="flex flex-wrap items-center gap-1 text-2xs">
										<span
											className="text-[9.5px] font-bold uppercase tracking-wide min-w-[48px]"
											style={{ color: successText }}
										>
											Good At
										</span>
										{model.strengths.length > 0 ? (
											model.strengths.map((st) => (
												<span
													key={`card-good-${st.bucketId}`}
													className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-medium tabular-nums"
													style={{
														backgroundColor: successTint,
														borderColor: successColor,
														color: successText,
													}}
												>
													{sanitizeBoardDisplayText(st.bucketShort)} {Math.round(st.passRate)}%
												</span>
											))
										) : (
											<span style={{ color: theme.colors.textDim }}>None yet</span>
										)}
									</div>

									<div className="flex flex-wrap items-center gap-1 text-2xs">
										<span
											className="text-[9.5px] font-bold uppercase tracking-wide min-w-[48px]"
											style={{ color: errorText }}
										>
											Weak At
										</span>
										{model.weaknesses.length > 0 ? (
											model.weaknesses.map((wk) => (
												<span
													key={`card-weak-${wk.bucketId}`}
													className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs font-medium tabular-nums"
													style={{
														backgroundColor: errorTint,
														borderColor: errorColor,
														color: errorText,
													}}
												>
													{sanitizeBoardDisplayText(wk.bucketShort)} (
													{sanitizeBoardDisplayText(wk.reason)})
												</span>
											))
										) : (
											<span
												className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-2xs"
												style={{
													backgroundColor: theme.colors.bgActivity,
													borderColor: theme.colors.border,
													color: theme.colors.textDim,
												}}
											>
												{isModelInProgressOnly ? 'Awaiting settled runs' : 'None detected'}
											</span>
										)}
									</div>
								</div>
							</button>
						);
					})}
				</div>
			</section>
		</div>
	);
}
