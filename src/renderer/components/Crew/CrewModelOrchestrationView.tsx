/**
 * CrewModelOrchestrationView - View 5 ("Orchestration & Pairings") inside Crew HQ's
 * Model Efficacy tab.
 *
 * Implements a clean 3-way inner `SegmentedControl`:
 * 1. `Topology & Slice Size`:
 *    - Left: Declarative SVG Topology & Prompt-Weight Shootout dumbbell chart wrapped in
 *      `ChartErrorBoundary`, comparing `Single` vs. `FlashMob-Lean` vs. `FlashMob-Guided`
 *      (or `Lean` vs. `Guided` prompt weight) Verified Pass % per model.
 *    - Right: Slice-Size Degradation bar grid (`1-2`, `3-4`, `5+` slices per model) showing
 *      pass-rate drop-off alongside each model's active `preferSingleBelowSlices` threshold
 *      from `model-profiles.json`.
 * 2. `Cross-Family Verifiers`:
 *    - Worker Model Family x Verifier Model Family heatmap from `wave_events` reusing
 *      `CrewChemistryMatrix`'s `-- Self N/A` diagonal, colorblind-safe ramp, small-sample
 *      border grammar, and `RS!` rubber-stamp / correlated blind-spot indicator, plus a
 *      Cross-Family Lift callout.
 * 3. `Persona Lanes & Volume`:
 *    - Sortable table (`SortableTh` + `useTableSort`) of `Crew Persona x Lane x Model Family`
 *      (`Slices`, `1st-Pass %`, `Avg Retries`, `Median Latency`, `Avg Cost`) using deterministic
 *      `CrewPersonaGlyph` shapes.
 *    - Bottom Live Multi-Harness Volume & Cache Savings strip powered by `sessions_cache`
 *      (showing sessions, turns, spend, and cache savings per `(harness, model)` with zero
 *      raw file paths).
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx + colorblindPalettes.ts).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - WCAG AA >= 4.5:1 across all themes and colorblind mode + zero em/en dashes.
 */

import { useCallback, useMemo, useState, type KeyboardEvent } from 'react';
import { AlertTriangle, Cpu, ShieldCheck, SlidersHorizontal, Users } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewModelEfficacyReport,
	CrewModelVerifierPair,
	CrewModelWorkCell,
} from '../../../shared/crew/types';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { formatCost, formatCount } from '../../../shared/formatters';
import { getColorBlindHeatmapColor } from '../../constants/colorblindPalettes';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SortableTh } from '../ui/SortableTh';
import { useTableSort } from '../../hooks/ui/useTableSort';
import { ChartErrorBoundary } from '../widgets';
import {
	CrewPersonaGlyph,
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CrewModelProviderGlyph,
	CrewModelProviderShapeMark,
	formatModelCost,
	formatModelSpeed,
	getConfidenceBorderStyle,
} from './crewModelVisuals';

export type CrewModelOpsSubTab = 'orchestration' | 'verifiers' | 'personas';
export type CrewModelShootoutMode = 'topology' | 'promptWeight';

type PersonaLaneSortKey =
	| 'persona'
	| 'lane'
	| 'modelFamily'
	| 'slices'
	| 'firstPass'
	| 'retries'
	| 'latency'
	| 'cost';

export interface CrewModelOrchestrationViewProps {
	report: CrewModelEfficacyReport;
	theme: Theme;
	colorBlindMode: boolean;
	onSelectCell: (modelKey: string, bucketId: string) => void;
	onOpenTuning: (focusModelId?: string) => void;
}

const DUMBBELL_W = 560;
const DUMBBELL_PAD_L = 162;
const DUMBBELL_PAD_R = 26;
const DUMBBELL_PAD_T = 30;
const DUMBBELL_PAD_B = 28;
const DUMBBELL_ROW_H = 54;
const DUMBBELL_PLOT_W = DUMBBELL_W - DUMBBELL_PAD_L - DUMBBELL_PAD_R;
const DUMBBELL_TICKS: readonly number[] = [0, 25, 50, 75, 100];

const TOPOLOGY_COHORT_LABELS: Readonly<Record<string, string>> = {
	'single-freehand': 'Single',
	'flashmob-lean': 'FlashMob-Lean',
	'flashmob-guided': 'FlashMob-Guided',
	'prompt-lean': 'Lean Prompt',
	'prompt-guided': 'Guided Prompt',
};

/**
 * Resolve a topology or prompt-weight shootout cohort bucketId against `report.topologyComparisons`
 * so the Evidence Drawer can display cohort-scoped receipts instead of falling back to `ALL`.
 */
export function resolveTopologyCohortCell(
	report: CrewModelEfficacyReport | null | undefined,
	modelKey: string,
	bucketId: string
): { cell: CrewModelWorkCell; label: string } | null {
	if (!report) return null;
	const row = report.topologyComparisons.find((r) => r.modelKey === modelKey);
	if (!row) return null;
	const candidates: ReadonlyArray<CrewModelWorkCell | null> = [
		row.singleFreehand,
		row.flashmobLean,
		row.flashmobGuided,
		row.promptLean,
		row.promptGuided,
	];
	const match = candidates.find((c) => c !== null && c.bucketId === bucketId) ?? null;
	if (!match) return null;
	return {
		cell: match,
		label: TOPOLOGY_COHORT_LABELS[bucketId] ?? bucketId,
	};
}

function scalePctX(pct: number): number {
	const clamped = Math.max(0, Math.min(100, pct));
	return DUMBBELL_PAD_L + (clamped / 100) * DUMBBELL_PLOT_W;
}

/** Strip path separators so raw filesystem paths never leak into session footprint cards. */
function sanitizeFootprintIdentifier(raw: string): string {
	const cleaned = sanitizeBoardDisplayText(raw);
	if (!cleaned) return 'unknown';
	const segments = cleaned.split(/[\\/]/).filter(Boolean);
	return segments.length > 0 ? segments[segments.length - 1] : cleaned;
}

export function CrewModelOrchestrationView({
	report,
	theme,
	colorBlindMode,
	onSelectCell,
	onOpenTuning,
}: CrewModelOrchestrationViewProps) {
	const [opsTab, setOpsTab] = useState<CrewModelOpsSubTab>('orchestration');
	const [shootoutMode, setShootoutMode] = useState<CrewModelShootoutMode>('topology');

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<PersonaLaneSortKey>(
		'slices',
		{
			defaultDirectionFor: (key) =>
				key === 'persona' ||
				key === 'lane' ||
				key === 'modelFamily' ||
				key === 'retries' ||
				key === 'latency' ||
				key === 'cost'
					? 'asc'
					: 'desc',
		}
	);

	// Semantic & WCAG AA contrast tokens (zero hardcoded hexes).
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);

	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);
	const svgDimText = readableTextOn(theme.colors.textDim, [theme.colors.bgMain], AA_CONTRAST);

	const successTint = transparentize(successColor, theme.colors.bgMain, 0.14);
	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);
	const errorTint = transparentize(errorColor, theme.colors.bgMain, 0.14);
	const accentTint = transparentize(accentColor, theme.colors.bgMain, 0.15);

	const handleSvgPointKeyDown = useCallback(
		(event: KeyboardEvent<SVGGElement>, modelKey: string, bucketId = 'ALL') => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onSelectCell(modelKey, bucketId);
			}
		},
		[onSelectCell]
	);

	const modelByKey = useMemo(() => {
		const map = new Map(report.byModel.map((m) => [m.key, m]));
		return map;
	}, [report.byModel]);

	// Verifier lookup map
	const verifierLookup = useMemo(() => {
		const map = new Map<string, CrewModelVerifierPair>();
		for (const pair of report.verifierPairs) {
			map.set(`${pair.workerFamily}||${pair.verifierFamily}`, pair);
		}
		return map;
	}, [report.verifierPairs]);

	// Sorted Persona x Lane x Model Family rows
	const sortedPersonaLanes = useMemo(() => {
		const rows = [...report.personaLanes];
		rows.sort((a, b) => {
			let diff = 0;
			switch (sortKey) {
				case 'persona':
					diff = a.personaId.localeCompare(b.personaId);
					break;
				case 'lane':
					diff = a.lane.localeCompare(b.lane);
					break;
				case 'modelFamily':
					diff = a.modelFamily.localeCompare(b.modelFamily);
					break;
				case 'firstPass':
					diff = a.firstPassRatePct - b.firstPassRatePct;
					break;
				case 'retries':
					diff = a.avgRetries - b.avgRetries;
					break;
				case 'latency':
					diff = a.medianLatencyMs - b.medianLatencyMs;
					break;
				case 'cost': {
					const aCost = a.avgCostUsd ?? Number.POSITIVE_INFINITY;
					const bCost = b.avgCostUsd ?? Number.POSITIVE_INFINITY;
					diff = aCost - bCost;
					break;
				}
				case 'slices':
				default:
					diff = a.slices - b.slices;
					break;
			}
			if (diff === 0) {
				diff = a.personaId.localeCompare(b.personaId) || a.lane.localeCompare(b.lane);
			}
			return isDescending ? -diff : diff;
		});
		return rows;
	}, [report.personaLanes, sortKey, isDescending]);

	const activeSessions = useMemo(
		() => report.sessionFootprint.filter((s) => s.turns > 0 || s.sessions > 0),
		[report.sessionFootprint]
	);

	const getVerifierCellStyle = useCallback(
		(pair: CrewModelVerifierPair) => {
			let bg = theme.colors.bgMain;
			let border = theme.colors.border;

			if (pair.rubberStamp) {
				bg = transparentize(errorColor, theme.colors.bgMain, 0.2);
				border = errorColor;
			} else if (colorBlindMode) {
				const tier = pair.catchRatePct >= 90 ? 4 : pair.catchRatePct >= 75 ? 3 : 2;
				bg = transparentize(getColorBlindHeatmapColor(tier), theme.colors.bgMain, 0.34);
				border = getColorBlindHeatmapColor(tier);
			} else if (pair.catchRatePct >= 90) {
				bg = transparentize(successColor, theme.colors.bgMain, 0.18);
				border = successColor;
			} else if (pair.catchRatePct >= 70) {
				bg = transparentize(warningColor, theme.colors.bgMain, 0.18);
				border = warningColor;
			} else {
				bg = transparentize(errorColor, theme.colors.bgMain, 0.18);
				border = errorColor;
			}

			const fg = readableTextOn(theme.colors.textMain, [bg], AA_CONTRAST);
			const metaFg = readableTextOn(theme.colors.textDim, [bg], AA_CONTRAST);
			const rsFg = readableTextOn(errorColor, [bg], AA_CONTRAST);

			return { bg, border, fg, metaFg, rsFg };
		},
		[theme, colorBlindMode, successColor, warningColor, errorColor]
	);

	const dumbbellHeight = Math.max(
		180,
		DUMBBELL_PAD_T + report.topologyComparisons.length * DUMBBELL_ROW_H + DUMBBELL_PAD_B
	);

	const renderSliceBar = (cell: CrewModelWorkCell | null) => {
		if (!cell) {
			return (
				<span className="text-2xs" style={{ color: theme.colors.textDim, opacity: 0.5 }}>
					--
				</span>
			);
		}
		if (cell.n === 0) {
			const activeCount = cell.inProgressCount ?? 0;
			if (activeCount > 0) {
				return (
					<div
						className="flex flex-col gap-0.5 items-center justify-center tabular-nums"
						data-testid="crew-models-slice-inprogress"
					>
						<span
							className="inline-flex items-center rounded-full border border-dashed px-1.5 py-0.5 text-3xs font-semibold"
							style={{
								backgroundColor: accentTint,
								borderColor: accentColor,
								color: accentText,
							}}
						>
							In progress
						</span>
						<span className="text-3xs" style={{ color: theme.colors.textDim }}>
							{activeCount} active
						</span>
					</div>
				);
			}
			return (
				<span className="text-2xs" style={{ color: theme.colors.textDim, opacity: 0.5 }}>
					--
				</span>
			);
		}
		const barColor =
			cell.passRate >= 80 ? successColor : cell.passRate >= 50 ? warningColor : errorColor;
		const pctText =
			cell.passRate >= 80 ? successText : cell.passRate >= 50 ? warningText : errorText;
		return (
			<div className="flex flex-col gap-1 min-w-0 tabular-nums">
				<div className="flex items-center justify-between gap-1 text-2xs">
					<span className="font-bold" style={{ color: pctText }}>
						{Math.round(cell.passRate)}%
					</span>
					<span className="text-3xs" style={{ color: theme.colors.textDim }}>
						n={cell.n}
					</span>
				</div>
				<div
					className="w-full h-2 rounded-full overflow-hidden"
					style={{ backgroundColor: theme.colors.bgSidebar }}
				>
					<div
						className="h-full rounded-full motion-safe:transition-all"
						style={{
							width: `${Math.max(4, Math.round(cell.passRate))}%`,
							backgroundColor: barColor,
						}}
					/>
				</div>
			</div>
		);
	};

	const { crossFamilyLift } = report;

	return (
		<section
			aria-label="Orchestration and Cross-Family Pairings"
			className="rounded-lg border p-3 flex flex-col gap-3"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-models-subview-panel-ops"
			data-ops-tab={opsTab}
		>
			{/* Header + Inner 3-Way SegmentedControl */}
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
						Orchestration, Verifier Pairings &amp; Live Volume
					</h3>
					<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Compare orchestration topology, slice-size thresholds, cross-family verifier rigor,
						persona lane affinity, and multi-harness cache savings.
					</p>
				</div>

				<SegmentedControl<CrewModelOpsSubTab>
					value={opsTab}
					onChange={setOpsTab}
					theme={theme}
					ariaLabel="Orchestration and pairings sections"
					testId="crew-models-ops-tabs"
					options={[
						{
							value: 'orchestration',
							label: 'Topology & Slice Size',
							icon: <Cpu className="w-3.5 h-3.5" aria-hidden="true" />,
						},
						{
							value: 'verifiers',
							label: 'Cross-Family Verifiers',
							icon: <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />,
						},
						{
							value: 'personas',
							label: 'Persona Lanes & Volume',
							icon: <Users className="w-3.5 h-3.5" aria-hidden="true" />,
						},
					]}
				/>
			</div>

			{/* INNER TAB 1: Topology & Slice Size */}
			{opsTab === 'orchestration' && (
				<div
					className="grid grid-cols-1 xl:grid-cols-12 gap-3 items-start"
					data-testid="crew-models-ops-orchestration"
				>
					{/* Left: Topology / Prompt-Weight Shootout Dumbbell Chart */}
					<div
						className="xl:col-span-7 rounded-lg border p-3 flex flex-col gap-2.5 overflow-x-auto"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-models-topology-shootout"
					>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="min-w-0">
								<h4 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
									{shootoutMode === 'topology'
										? 'Topology Shootout (Single vs. FlashMob-Lean vs. Guided)'
										: 'Prompt-Weight Shootout (Lean vs. Guided)'}
								</h4>
								<p className="text-3xs" style={{ color: theme.colors.textDim }}>
									Verified Pass % per model. Select any marker to open its run receipts.
								</p>
							</div>
							<SegmentedControl<CrewModelShootoutMode>
								value={shootoutMode}
								onChange={setShootoutMode}
								theme={theme}
								ariaLabel="Shootout comparison mode"
								testId="crew-models-shootout-mode"
								options={[
									{ value: 'topology', label: 'Topology' },
									{ value: 'promptWeight', label: 'Prompt Weight' },
								]}
							/>
						</div>

						{/* Legend (distinct shapes + colors) */}
						<div
							className="flex flex-wrap items-center gap-3 text-3xs"
							style={{ color: theme.colors.textDim }}
						>
							{shootoutMode === 'topology' ? (
								<>
									<span className="inline-flex items-center gap-1">
										<svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
											<CrewModelProviderShapeMark
												shape="circle"
												cx={5}
												cy={5}
												r={4}
												fill={accentColor}
											/>
										</svg>
										Single
									</span>
									<span className="inline-flex items-center gap-1">
										<svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
											<CrewModelProviderShapeMark
												shape="diamond"
												cx={5}
												cy={5}
												r={4.2}
												fill={successColor}
											/>
										</svg>
										FlashMob-Lean
									</span>
									<span className="inline-flex items-center gap-1">
										<svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
											<CrewModelProviderShapeMark
												shape="square"
												cx={5}
												cy={5}
												r={3.8}
												fill={warningColor}
											/>
										</svg>
										FlashMob-Guided
									</span>
								</>
							) : (
								<>
									<span className="inline-flex items-center gap-1">
										<svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
											<CrewModelProviderShapeMark
												shape="diamond"
												cx={5}
												cy={5}
												r={4.2}
												fill={successColor}
											/>
										</svg>
										Lean Prompt
									</span>
									<span className="inline-flex items-center gap-1">
										<svg width={10} height={10} viewBox="0 0 10 10" aria-hidden="true">
											<CrewModelProviderShapeMark
												shape="square"
												cx={5}
												cy={5}
												r={3.8}
												fill={warningColor}
											/>
										</svg>
										Guided Prompt
									</span>
								</>
							)}
						</div>

						{report.topologyComparisons.length === 0 ? (
							<div className="py-6 text-center text-xs" style={{ color: theme.colors.textDim }}>
								No topology comparisons recorded yet.
							</div>
						) : (
							<ChartErrorBoundary theme={theme} chartName="Topology Shootout Dumbbell">
								<svg
									viewBox={`0 0 ${DUMBBELL_W} ${dumbbellHeight}`}
									role="img"
									aria-label="Topology and prompt-weight verified pass rate comparison per model"
									className="w-full min-w-[440px] h-auto select-none"
									data-testid="crew-models-topology-svg"
								>
									{/* Vertical Grid Ticks */}
									{DUMBBELL_TICKS.map((v) => {
										const x = scalePctX(v);
										return (
											<g key={`tick-${v}`}>
												<line
													x1={x}
													y1={DUMBBELL_PAD_T}
													x2={x}
													y2={dumbbellHeight - DUMBBELL_PAD_B}
													stroke={theme.colors.border}
													strokeOpacity={v === 50 ? 0.65 : 0.35}
													strokeDasharray={v === 50 ? '4 3' : undefined}
												/>
												<text
													x={x}
													y={dumbbellHeight - 8}
													textAnchor="middle"
													fill={svgDimText}
													fontSize={10}
												>
													{v}%
												</text>
											</g>
										);
									})}

									{/* Model Dumbbell Rows */}
									{report.topologyComparisons.map((row, rowIdx) => {
										const cy = DUMBBELL_PAD_T + rowIdx * DUMBBELL_ROW_H + DUMBBELL_ROW_H / 2;
										const pts: Array<{
											id: string;
											label: string;
											short: string;
											cell: CrewModelWorkCell;
											color: string;
											shape: 'circle' | 'diamond' | 'square';
										}> = [];

										const modeCells =
											shootoutMode === 'topology'
												? [row.singleFreehand, row.flashmobLean, row.flashmobGuided]
												: [row.promptLean, row.promptGuided];
										const cellActiveOnlyCount = modeCells.reduce(
											(sum, c) =>
												c && c.n === 0 && (c.inProgressCount ?? 0) > 0
													? sum + (c.inProgressCount ?? 0)
													: sum,
											0
										);
										const overallCell = modelByKey.get(row.modelKey)?.overall ?? null;
										const rowActiveOnlyCount =
											cellActiveOnlyCount > 0
												? cellActiveOnlyCount
												: overallCell &&
													  overallCell.n === 0 &&
													  (overallCell.inProgressCount ?? 0) > 0
													? (overallCell.inProgressCount ?? 0)
													: 0;

										if (shootoutMode === 'topology') {
											if (row.singleFreehand && row.singleFreehand.n > 0) {
												pts.push({
													id: 'single',
													label: 'Single',
													short: 'Single',
													cell: row.singleFreehand,
													color: accentColor,
													shape: 'circle',
												});
											}
											if (row.flashmobLean && row.flashmobLean.n > 0) {
												pts.push({
													id: 'fm-lean',
													label: 'FlashMob-Lean',
													short: 'FM-Lean',
													cell: row.flashmobLean,
													color: successColor,
													shape: 'diamond',
												});
											}
											if (row.flashmobGuided && row.flashmobGuided.n > 0) {
												pts.push({
													id: 'fm-guided',
													label: 'FlashMob-Guided',
													short: 'FM-Guided',
													cell: row.flashmobGuided,
													color: warningColor,
													shape: 'square',
												});
											}
										} else {
											if (row.promptLean && row.promptLean.n > 0) {
												pts.push({
													id: 'lean',
													label: 'Lean Prompt',
													short: 'Lean',
													cell: row.promptLean,
													color: successColor,
													shape: 'diamond',
												});
											}
											if (row.promptGuided && row.promptGuided.n > 0) {
												pts.push({
													id: 'guided',
													label: 'Guided Prompt',
													short: 'Guided',
													cell: row.promptGuided,
													color: warningColor,
													shape: 'square',
												});
											}
										}

										const xs = pts.map((p) => scalePctX(p.cell.passRate));
										const minX = xs.length >= 2 ? Math.min(...xs) : null;
										const maxX = xs.length >= 2 ? Math.max(...xs) : null;

										return (
											<g
												key={row.modelKey}
												data-testid={`crew-models-dumbbell-row-${row.modelKey}`}
											>
												<line
													x1={8}
													y1={DUMBBELL_PAD_T + (rowIdx + 1) * DUMBBELL_ROW_H}
													x2={DUMBBELL_W - 8}
													y2={DUMBBELL_PAD_T + (rowIdx + 1) * DUMBBELL_ROW_H}
													stroke={theme.colors.border}
													strokeOpacity={0.35}
												/>
												<text
													x={DUMBBELL_PAD_L - 10}
													y={cy + 3.5}
													textAnchor="end"
													fill={theme.colors.textMain}
													fontSize={11}
													fontWeight={600}
												>
													{sanitizeBoardDisplayText(row.modelKey)}
												</text>

												{minX !== null && maxX !== null && (
													<line
														x1={minX}
														y1={cy}
														x2={maxX}
														y2={cy}
														stroke={theme.colors.border}
														strokeWidth={3}
														strokeLinecap="round"
													/>
												)}

												{pts.length === 0 && rowActiveOnlyCount > 0 && (
													<g
														role="button"
														tabIndex={0}
														onClick={() => onSelectCell(row.modelKey, 'ALL')}
														onKeyDown={(ev) => handleSvgPointKeyDown(ev, row.modelKey)}
														className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
														aria-label={`${row.modelKey}: In progress (${rowActiveOnlyCount} active). Open evidence drawer.`}
														data-testid={`crew-models-dumbbell-inprogress-${row.modelKey}`}
													>
														<rect
															x={DUMBBELL_PAD_L + DUMBBELL_PLOT_W / 2 - 72}
															y={cy - 10}
															width={144}
															height={20}
															rx={10}
															fill={accentTint}
															stroke={accentColor}
															strokeWidth={1}
															strokeDasharray="3 2"
														/>
														<text
															x={DUMBBELL_PAD_L + DUMBBELL_PLOT_W / 2}
															y={cy + 3.5}
															textAnchor="middle"
															fill={accentText}
															fontSize={9.5}
															fontWeight={600}
														>
															In progress ({rowActiveOnlyCount} active)
														</text>
													</g>
												)}

												{pts.map((pt, pi) => {
													const px = scalePctX(pt.cell.passRate);
													const labelOffset = pi % 2 === 0 ? -10 : 18;
													const cohortBucketId = pt.cell.bucketId || pt.id;
													return (
														<g
															key={pt.id}
															role="button"
															tabIndex={0}
															onClick={() => onSelectCell(row.modelKey, cohortBucketId)}
															onKeyDown={(ev) =>
																handleSvgPointKeyDown(ev, row.modelKey, cohortBucketId)
															}
															className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2"
															aria-label={`${row.modelKey} under ${pt.label}: ${Math.round(pt.cell.passRate)}% verified pass across ${pt.cell.n} runs`}
															data-testid={`crew-models-dumbbell-pt-${row.modelKey}-${pt.id}`}
														>
															<CrewModelProviderShapeMark
																shape={pt.shape}
																cx={px}
																cy={cy}
																r={6}
																fill={pt.color}
																stroke={theme.colors.bgMain}
																strokeWidth={1.5}
															/>
															<text
																x={px}
																y={cy + labelOffset}
																textAnchor="middle"
																fill={svgDimText}
																fontSize={9}
																fontWeight={600}
															>
																{pt.short} {Math.round(pt.cell.passRate)}%
															</text>
															<title>
																{`${row.modelKey} (${pt.label}): ${Math.round(pt.cell.passRate)}% pass (${pt.cell.passes}/${pt.cell.n}), ${formatModelSpeed(pt.cell.medianMs)}`}
															</title>
														</g>
													);
												})}
											</g>
										);
									})}
								</svg>
							</ChartErrorBoundary>
						)}
					</div>

					{/* Right: Slice-Size Degradation Grid */}
					<div
						className="xl:col-span-5 rounded-lg border p-3 flex flex-col gap-2.5"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-models-slice-degradation"
					>
						<div>
							<h4 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
								Slice-Size Degradation (1-2 vs. 3-4 vs. 5+ Slices)
							</h4>
							<p className="text-3xs" style={{ color: theme.colors.textDim }}>
								Pass-rate drop-off alongside each model's active{' '}
								<code>preferSingleBelowSlices</code> threshold from <code>model-profiles.json</code>
								.
							</p>
						</div>

						{report.sliceDegradation.length === 0 ? (
							<div className="py-6 text-center text-xs" style={{ color: theme.colors.textDim }}>
								No multi-slice runs recorded yet.
							</div>
						) : (
							<div className="flex flex-col divide-y" style={{ borderColor: theme.colors.border }}>
								<div
									className="grid grid-cols-12 gap-2 pb-1.5 text-3xs font-bold uppercase tracking-wide"
									style={{ color: theme.colors.textDim }}
								>
									<span className="col-span-5">Model / Threshold</span>
									<span className="col-span-2 text-center">1-2</span>
									<span className="col-span-2 text-center">3-4</span>
									<span className="col-span-3 text-center">5+</span>
								</div>

								{report.sliceDegradation.map((row) => (
									<div
										key={row.modelKey}
										className="grid grid-cols-12 gap-2 py-2 items-center"
										style={{ borderColor: theme.colors.border }}
										data-testid={`crew-models-slice-row-${row.modelKey}`}
									>
										<div className="col-span-5 min-w-0 flex flex-col gap-0.5">
											<span className="inline-flex items-center gap-1.5 text-xs font-semibold truncate">
												<CrewModelProviderGlyph
													provider={row.provider}
													theme={theme}
													colorBlindMode={colorBlindMode}
													size={11}
												/>
												<span className="truncate">{sanitizeBoardDisplayText(row.modelKey)}</span>
											</span>
											<button
												type="button"
												onClick={() => onOpenTuning(row.modelId)}
												className="inline-flex items-center gap-1 self-start rounded border px-1.5 py-0.5 text-3xs font-mono cursor-pointer motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
												style={{
													backgroundColor: accentTint,
													borderColor: accentColor,
													color: accentText,
												}}
												title="Inspect or tune preferSingleBelowSlices in model-profiles.json"
												data-testid={`crew-models-slice-threshold-${row.modelKey}`}
											>
												<SlidersHorizontal className="w-2.5 h-2.5" aria-hidden="true" />
												<span>preferSingle &lt; {row.preferSingleBelowSlices}</span>
											</button>
										</div>

										<div className="col-span-2">{renderSliceBar(row.bucket1to2)}</div>
										<div className="col-span-2">{renderSliceBar(row.bucket3to4)}</div>
										<div className="col-span-3">{renderSliceBar(row.bucket5Plus)}</div>
									</div>
								))}
							</div>
						)}
					</div>
				</div>
			)}

			{/* INNER TAB 2: Cross-Family Verifiers */}
			{opsTab === 'verifiers' && (
				<div className="flex flex-col gap-3" data-testid="crew-models-ops-verifiers">
					<div
						className="rounded-lg border p-3 overflow-x-auto"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
					>
						{report.verifierFamilies.length === 0 ? (
							<div
								className="py-8 text-center text-xs"
								style={{ color: theme.colors.textDim }}
								data-testid="crew-models-verifiers-empty"
							>
								No cross-family verification wave events recorded yet. Run a multi-agent Crew wave
								with cross-family verifiers to populate this heatmap.
							</div>
						) : (
							<table
								role="grid"
								aria-label="Worker Model Family by Verifier Model Family Rigor Heatmap"
								className="w-full border-collapse text-2xs tabular-nums"
								data-testid="crew-models-verifier-grid"
							>
								<thead>
									<tr style={{ borderBottom: `1px solid ${theme.colors.border}` }}>
										<th
											scope="col"
											className="p-2 text-left font-semibold"
											style={{ color: theme.colors.textDim }}
										>
											Worker \ Verifier
										</th>
										{report.verifierFamilies.map((vf) => (
											<th
												key={vf}
												scope="col"
												className="p-2 text-center font-semibold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(vf)}
											</th>
										))}
									</tr>
								</thead>
								<tbody>
									{report.verifierFamilies.map((wf) => (
										<tr key={wf} style={{ borderBottom: `1px solid ${theme.colors.border}` }}>
											<th
												scope="row"
												className="p-2 text-left font-semibold"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(wf)}
											</th>
											{report.verifierFamilies.map((vf) => {
												if (wf === vf) {
													const samePair = verifierLookup.get(`${wf}||${vf}`) ?? null;
													return (
														<td key={`${wf}-${vf}`} className="p-1 text-center">
															<div
																className="w-full min-h-[44px] rounded border px-2 py-1 flex flex-col items-center justify-center gap-0.5"
																style={{
																	backgroundColor: samePair?.rubberStamp
																		? errorTint
																		: theme.colors.bgSidebar,
																	borderColor: samePair?.rubberStamp
																		? errorColor
																		: theme.colors.border,
																	color: samePair?.rubberStamp ? errorText : theme.colors.textDim,
																}}
																aria-label={
																	samePair?.rubberStamp
																		? `${wf} self-review rubber-stamp alert: ${samePair.rubberStampReason ?? 'same-family echo risk'}`
																		: 'Self-review not applicable under cross-family rule'
																}
																data-testid={`crew-models-verifier-self-${wf}`}
															>
																<span className="font-semibold">-- Self N/A</span>
																{samePair?.rubberStamp && (
																	<span
																		className="inline-flex items-center gap-0.5 text-3xs font-bold"
																		style={{ color: errorText }}
																		data-testid={`crew-models-verifier-rs-${wf}-${vf}`}
																	>
																		<AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
																		RS!
																	</span>
																)}
															</div>
														</td>
													);
												}

												const pair = verifierLookup.get(`${wf}||${vf}`) ?? null;
												if (!pair) {
													return (
														<td key={`${wf}-${vf}`} className="p-1 text-center">
															<div
																className="w-full min-h-[44px] rounded border flex items-center justify-center"
																style={{
																	backgroundColor: theme.colors.bgSidebar,
																	borderColor: theme.colors.border,
																	color: theme.colors.textDim,
																	opacity: 0.55,
																}}
															>
																·
															</div>
														</td>
													);
												}

												const cellStyle = getVerifierCellStyle(pair);
												return (
													<td key={`${wf}-${vf}`} className="p-1 text-center">
														<div
															role="gridcell"
															tabIndex={0}
															className="relative w-full min-h-[44px] min-w-[92px] rounded px-2 py-1 border flex flex-col items-center justify-center gap-0.5 focus-visible:outline-2 focus-visible:outline-offset-2"
															style={{
																backgroundColor: cellStyle.bg,
																borderColor: cellStyle.border,
																borderStyle: getConfidenceBorderStyle(pair.confidenceTier),
																color: cellStyle.fg,
															}}
															title={
																pair.rubberStampReason
																	? `${wf} verified by ${vf}: ${pair.rubberStampReason}`
																	: `${wf} verified by ${vf}: ${Math.round(pair.catchRatePct)}% catch, ${pair.rejectedSlices}/${pair.slices} rejected`
															}
															aria-label={`${wf} verified by ${vf}: ${Math.round(pair.catchRatePct)}% catch across ${pair.slices} slices${pair.rubberStamp ? `, rubber-stamp warning: ${pair.rubberStampReason ?? 'correlated blind spot'}` : ''}`}
															data-testid={`crew-models-verifier-cell-${wf}-${vf}`}
															data-rubber-stamp={pair.rubberStamp ? 'true' : 'false'}
														>
															{pair.rubberStamp && (
																<span
																	className="inline-flex items-center gap-0.5 text-3xs font-extrabold leading-none"
																	style={{ color: cellStyle.rsFg }}
																	data-testid={`crew-models-verifier-rs-${wf}-${vf}`}
																>
																	<AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
																	RS!
																</span>
															)}
															<span className="text-xs font-bold leading-tight">
																{Math.round(pair.catchRatePct)}% catch
															</span>
															<span
																className="text-3xs leading-tight"
																style={{ color: cellStyle.metaFg }}
															>
																n={pair.slices}
																{pair.avgCostUsd !== null
																	? ` · ${formatModelCost(pair.avgCostUsd)}`
																	: ''}
															</span>
														</div>
													</td>
												);
											})}
										</tr>
									))}
								</tbody>
							</table>
						)}
					</div>

					{/* Cross-Family Lift Callout */}
					<div
						className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs"
						style={{
							backgroundColor: accentTint,
							borderColor: accentColor,
							color: theme.colors.textMain,
						}}
						data-testid="crew-models-cross-family-lift"
					>
						<div className="flex items-start gap-2 min-w-0">
							<ShieldCheck
								className="w-4 h-4 shrink-0 mt-0.5"
								style={{ color: accentText }}
								aria-hidden="true"
							/>
							<div>
								<strong style={{ color: accentText }}>Cross-Family Lift:</strong>{' '}
								{crossFamilyLift.crossFamilyCatchRatePct !== null ? (
									<>
										Cross-family verifier pairs achieve{' '}
										<strong>{Math.round(crossFamilyLift.crossFamilyCatchRatePct)}%</strong> rigor
										across {formatCount(crossFamilyLift.crossFamilySlices)} slices
										{crossFamilyLift.sameFamilyCatchRatePct !== null ? (
											<>
												{' '}
												vs. <strong>
													{Math.round(crossFamilyLift.sameFamilyCatchRatePct)}%
												</strong>{' '}
												on same-family pairs ({formatCount(crossFamilyLift.sameFamilySlices)}{' '}
												slices; <code>RS!</code> flags rubber-stamp / correlated blind-spot risk).
											</>
										) : (
											<> (zero same-family self-reviews recorded; cross-family policy enforced).</>
										)}
									</>
								) : (
									'Record cross-family wave verifications to measure defect catch lift over same-family reviews.'
								)}
							</div>
						</div>
					</div>
				</div>
			)}

			{/* INNER TAB 3: Persona Lanes & Volume */}
			{opsTab === 'personas' && (
				<div className="flex flex-col gap-3" data-testid="crew-models-ops-personas">
					{/* Sortable Crew Persona x Lane x Model Family Table */}
					<div
						className="rounded-lg border overflow-x-auto"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
					>
						{sortedPersonaLanes.length === 0 ? (
							<div
								className="py-8 text-center text-xs"
								style={{ color: theme.colors.textDim }}
								data-testid="crew-models-persona-lanes-empty"
							>
								No persona lane telemetry recorded yet.
							</div>
						) : (
							<table
								className="w-full text-left border-collapse text-xs tabular-nums"
								data-testid="crew-models-persona-lanes-table"
							>
								<thead>
									<tr
										style={{
											backgroundColor: theme.colors.bgSidebar,
											borderBottom: `1px solid ${theme.colors.border}`,
										}}
									>
										<SortableTh<PersonaLaneSortKey>
											columnKey="persona"
											label="Crew Persona"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="p-2 text-left text-2xs"
											testId="crew-models-personas-sort-persona"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="lane"
											label="Lane"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="p-2 text-left text-2xs"
											testId="crew-models-personas-sort-lane"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="modelFamily"
											label="Model Family"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="p-2 text-left text-2xs"
											testId="crew-models-personas-sort-modelFamily"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="slices"
											label="Slices"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="p-2 text-right text-2xs"
											testId="crew-models-personas-sort-slices"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="firstPass"
											label="1st-Pass %"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="p-2 text-right text-2xs"
											testId="crew-models-personas-sort-firstPass"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="retries"
											label="Avg Retries"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="p-2 text-right text-2xs"
											testId="crew-models-personas-sort-retries"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="latency"
											label="Median Latency"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="p-2 text-right text-2xs"
											testId="crew-models-personas-sort-latency"
										/>
										<SortableTh<PersonaLaneSortKey>
											columnKey="cost"
											label="Avg Cost"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="p-2 text-right text-2xs"
											testId="crew-models-personas-sort-cost"
										/>
									</tr>
								</thead>
								<tbody>
									{sortedPersonaLanes.map((row) => {
										const tokens = getCrewPersonaTokens(row.personaId, theme, colorBlindMode);
										const rateTone =
											row.firstPassRatePct >= 85
												? { bg: successTint, border: successColor, text: successText }
												: row.firstPassRatePct >= 65
													? { bg: warningTint, border: warningColor, text: warningText }
													: { bg: errorTint, border: errorColor, text: errorText };

										return (
											<tr
												key={`${row.personaId}::${row.lane}::${row.modelFamily}`}
												style={{
													borderBottom: `1px solid ${theme.colors.border}`,
													color: theme.colors.textMain,
												}}
												data-testid={`crew-models-persona-lane-row-${row.personaId}-${row.lane}-${row.modelFamily}`}
											>
												<td className="p-2">
													<span
														className="inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 text-2xs font-semibold"
														style={{
															backgroundColor: tokens.tint,
															borderColor: tokens.border,
															color: tokens.text,
														}}
													>
														<CrewPersonaGlyph
															kind={tokens.glyphKind}
															color={tokens.solid}
															size={10}
														/>
														<span>{sanitizeBoardDisplayText(row.personaId)}</span>
													</span>
												</td>
												<td className="p-2">
													<span
														className="inline-flex items-center rounded-full border px-2 py-0.5 text-3xs font-medium"
														style={{
															backgroundColor: theme.colors.bgSidebar,
															borderColor: theme.colors.border,
															color: theme.colors.textMain,
														}}
													>
														{sanitizeBoardDisplayText(row.lane)}
													</span>
												</td>
												<td className="p-2 font-mono text-2xs">
													{sanitizeBoardDisplayText(row.modelFamily)}
												</td>
												<td className="p-2 text-right">{row.slices}</td>
												<td className="p-2 text-right">
													<span
														className="inline-flex items-center rounded-full border px-2 py-0.5 text-3xs font-bold"
														style={{
															backgroundColor: rateTone.bg,
															borderColor: rateTone.border,
															color: rateTone.text,
														}}
													>
														{row.firstPassRatePct.toFixed(1)}%
													</span>
												</td>
												<td className="p-2 text-right">{row.avgRetries.toFixed(2)}</td>
												<td className="p-2 text-right">{formatModelSpeed(row.medianLatencyMs)}</td>
												<td className="p-2 text-right">
													{row.avgCostUsd !== null ? formatModelCost(row.avgCostUsd) : '--'}
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						)}
					</div>

					{/* Bottom Live Multi-Harness Volume & Cache Savings Strip (sessions_cache) */}
					<div
						className="rounded-lg border p-3 flex flex-col gap-2"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-models-sessions-cache-strip"
					>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
								Live Multi-Harness Volume &amp; Cache Savings (<code>sessions_cache</code>)
							</span>
							<span className="text-3xs" style={{ color: theme.colors.textDim }}>
								Aggregated per (harness, model); zero raw file paths or prompts exposed.
							</span>
						</div>

						{activeSessions.length === 0 ? (
							<span className="text-2xs" style={{ color: theme.colors.textDim }}>
								No live harness sessions cached yet.
							</span>
						) : (
							<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
								{activeSessions.map((sess) => {
									const safeHarness = sanitizeFootprintIdentifier(sess.harness);
									const safeModel = sanitizeFootprintIdentifier(sess.model);
									return (
										<div
											key={`${safeHarness}::${safeModel}`}
											className="rounded-lg border p-2.5 flex flex-col gap-1 tabular-nums"
											style={{
												backgroundColor: theme.colors.bgSidebar,
												borderColor: theme.colors.border,
											}}
											data-testid={`crew-models-session-card-${safeHarness}-${safeModel}`}
										>
											<div
												className="text-3xs uppercase font-semibold tracking-wide"
												style={{ color: theme.colors.textDim }}
											>
												{safeHarness} · {formatCount(sess.sessions)} sessions
											</div>
											<div
												className="text-xs font-bold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{safeModel}
											</div>
											<div
												className="text-2xs flex flex-wrap items-center gap-x-2 gap-y-0.5"
												style={{ color: theme.colors.textDim }}
											>
												<span>{formatCount(sess.turns)} turns</span>
												<span>Spend {formatCost(sess.costUsd)}</span>
												<span className="font-semibold" style={{ color: successText }}>
													Saved {formatCost(sess.cacheSavingsUsd)}
												</span>
											</div>
										</div>
									);
								})}
							</div>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
