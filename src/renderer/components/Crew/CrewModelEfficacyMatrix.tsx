/**
 * CrewModelEfficacyMatrix - View 3 ("Matrix") inside Crew HQ's Model Efficacy tab.
 *
 * Implements:
 * - Toggle between Heatmap (`role="grid"`, >= 44px cell buttons) and sortable Table
 *   (`SortableTh` + `useTableSort` with keyboard-accessible rows).
 * - 6-way metric switcher: Verified Pass % (default), 1st-Pass %, Median Speed,
 *   Cost / Pass, VVU / $, Check Score*.
 * - Check Score* timeout guardrail: any cell containing `success === 0` or `timedOut`
 *   renders `*` + warning indicator (`!`) and is explicitly barred from solid green
 *   styling, accompanied by an explanatory guardrail banner.
 * - Small-sample visual grammar: `n=0` muted dot (`·`), `n=1..2` dashed border + `k/n`
 *   fraction (+ diagonal hatch in colorblind mode), `n=3..4` dotted border, `n>=5` solid
 *   border + column leader crown (`★`).
 * - Version-tag disclosure (`▸/▾` + `N tags` pill) expanding inline version sub-rows
 *   when `groupVersions` is enabled and a model merged multiple versions.
 * - Pins `Untagged` / `Custom` rightmost behind a vertical divider with percentage share.
 * - Clicking or pressing Enter/Space on any cell or table row opens the Cell Evidence Drawer.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (theme.colors.* + colorContrast.ts + crewTheme.tsx + colorblindPalettes.ts).
 * - Zero raw HTML injection (strictly declarative React JSX).
 * - WCAG AA >= 4.5:1 across all themes and colorblind mode + zero em/en dashes.
 */

import {
	Fragment,
	useCallback,
	useMemo,
	useState,
	type CSSProperties,
	type KeyboardEvent,
} from 'react';
import { AlertTriangle, ChevronDown, ChevronRight, Grid3X3, Table2 } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewModelEfficacyReport,
	CrewModelSummary,
	CrewModelWorkCell,
} from '../../../shared/crew/types';
import type { CrewWorkDomainMeta } from '../../../shared/crew/constants';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { getColorBlindHeatmapColor } from '../../constants/colorblindPalettes';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SortableTh } from '../ui/SortableTh';
import { useTableSort } from '../../hooks/ui/useTableSort';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import {
	CrewModelProviderGlyph,
	formatConfidenceLabel,
	formatModelCost,
	formatModelSpeed,
	getConfidenceBorderStyle,
} from './crewModelVisuals';

export type CrewModelMatrixViewMode = 'heatmap' | 'table';

export type CrewModelMatrixMetric =
	| 'passRate'
	| 'firstPassRate'
	| 'medianSpeed'
	| 'costPerPass'
	| 'vvuPerDollar'
	| 'checkScore';

type MatrixTableSortKey =
	| 'model'
	| 'bucket'
	| 'n'
	| 'passRate'
	| 'firstPassRate'
	| 'speed'
	| 'costPerPass'
	| 'vvuPerDollar'
	| 'checkScore';

export interface CrewModelEfficacyMatrixProps {
	report: CrewModelEfficacyReport;
	theme: Theme;
	colorBlindMode: boolean;
	selectedBucketId: string;
	selectedCell: { modelKey: string; bucketId: string } | null;
	onSelectCell: (modelKey: string, bucketId: string) => void;
}

type CellTone = 'high' | 'mid' | 'low' | 'neutral';

interface MetricCellDisplay {
	primary: string;
	sub: string;
	tone: CellTone;
	warn: boolean;
	timeoutGuarded: boolean;
}

const MATRIX_METRIC_OPTIONS: ReadonlyArray<{ value: CrewModelMatrixMetric; label: string }> = [
	{ value: 'passRate', label: 'Verified Pass %' },
	{ value: 'firstPassRate', label: '1st-Pass %' },
	{ value: 'medianSpeed', label: 'Median Speed' },
	{ value: 'costPerPass', label: 'Cost / Pass' },
	{ value: 'vvuPerDollar', label: 'VVU / $' },
	{ value: 'checkScore', label: 'Check Score*' },
];

/**
 * Pure cell display formatter enforcing the Check Score* timeout guardrail
 * and small-sample `k/n` fraction grammar.
 */
export function formatMatrixMetricCell(
	cell: CrewModelWorkCell | null,
	metric: CrewModelMatrixMetric
): MetricCellDisplay {
	if (!cell) {
		return { primary: '·', sub: '', tone: 'neutral', warn: false, timeoutGuarded: false };
	}

	if (cell.n === 0 && (cell.inProgressCount ?? 0) > 0) {
		return {
			primary: 'LIVE',
			sub: `${cell.inProgressCount} active`,
			tone: 'neutral',
			warn: false,
			timeoutGuarded: false,
		};
	}

	let primary = '';
	let sub = `n=${cell.n}`;
	let tone: CellTone = 'neutral';
	let warn = false;
	let timeoutGuarded = false;

	if (metric === 'passRate') {
		primary = cell.n <= 2 ? `${cell.passes}/${cell.n}` : `${Math.round(cell.passRate)}%`;
		tone = cell.passRate >= 80 ? 'high' : cell.passRate >= 50 ? 'mid' : 'low';
		if (cell.timeouts > 0) {
			warn = true;
			sub = `n=${cell.n} · ${cell.timeouts} TO`;
		}
	} else if (metric === 'firstPassRate') {
		primary = cell.n <= 2 ? `${cell.firstPasses}/${cell.n}` : `${Math.round(cell.firstPassRate)}%`;
		tone = cell.firstPassRate >= 75 ? 'high' : cell.firstPassRate >= 45 ? 'mid' : 'low';
		if (cell.timeouts > 0) {
			warn = true;
			sub = `n=${cell.n} · ${cell.timeouts} TO`;
		}
	} else if (metric === 'medianSpeed') {
		primary = formatModelSpeed(cell.medianMs);
		tone =
			cell.medianMs > 0 && cell.medianMs <= 100_000
				? 'high'
				: cell.medianMs > 0 && cell.medianMs <= 240_000
					? 'mid'
					: 'low';
		if (cell.passes === 0) {
			tone = 'low';
			warn = true;
			sub = '0 pass';
		}
	} else if (metric === 'costPerPass') {
		if (cell.costPerPass === null) {
			primary = '--';
			sub = cell.passes === 0 ? '0 pass' : '$0 unpriced';
			tone = cell.passes === 0 ? 'low' : 'neutral';
			warn = cell.passes === 0;
		} else {
			primary = formatModelCost(cell.costPerPass);
			tone = cell.costPerPass <= 0.45 ? 'high' : cell.costPerPass <= 1.25 ? 'mid' : 'low';
		}
	} else if (metric === 'vvuPerDollar') {
		if (cell.vvuPerDollar === null) {
			primary = '--';
			sub = cell.totalCostUsd <= 0 ? '$0 unpriced' : '0 VVU';
			tone = 'neutral';
		} else {
			primary = `${cell.vvuPerDollar.toFixed(1)}x`;
			tone = cell.vvuPerDollar >= 6 ? 'high' : cell.vvuPerDollar >= 2.5 ? 'mid' : 'low';
		}
	} else {
		// Check Score* with strict timeout/failure guardrail:
		// Any cell containing success === 0 or timedOut MUST render `*` + `!` and is
		// explicitly barred from solid green (`high`) styling.
		const guarded = cell.hasTimeoutOrFail || cell.timeouts > 0 || cell.failedOrTimeout > 0;
		primary = `${Math.round(cell.avgScore)}%${guarded ? '*' : ''}`;
		warn = guarded;
		timeoutGuarded = guarded;
		if (guarded) {
			tone = cell.passRate >= 50 ? 'mid' : 'low';
			sub = `${Math.round(cell.passRate)}% pass`;
		} else {
			tone = cell.avgScore >= 90 ? 'high' : cell.avgScore >= 75 ? 'mid' : 'low';
		}
	}

	return { primary, sub, tone, warn, timeoutGuarded };
}

function isTailBucket(bucket: CrewWorkDomainMeta, lens: CrewModelEfficacyReport['lens']): boolean {
	return (
		bucket.isCustom || (lens === 'domain' ? bucket.id === 'unclassified' : bucket.id === 'custom')
	);
}

export function CrewModelEfficacyMatrix({
	report,
	theme,
	colorBlindMode,
	selectedBucketId,
	selectedCell,
	onSelectCell,
}: CrewModelEfficacyMatrixProps) {
	const [viewMode, setViewMode] = useState<CrewModelMatrixViewMode>('heatmap');
	const [metric, setMetric] = useState<CrewModelMatrixMetric>('passRate');
	const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>({});

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<MatrixTableSortKey>(
		'passRate',
		{
			defaultDirectionFor: (key) =>
				key === 'model' || key === 'bucket' || key === 'speed' || key === 'costPerPass'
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

	const warningTint = transparentize(warningColor, theme.colors.bgMain, 0.14);
	const accentTint = transparentize(accentColor, theme.colors.bgMain, 0.15);

	const bucketRunCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const track of report.workTracks) {
			counts.set(track.bucketId, track.totalRuns);
		}
		return counts;
	}, [report.workTracks]);

	// Order visible buckets with Untagged/Custom pinned rightmost behind a vertical divider.
	const visibleBuckets = useMemo(() => {
		const filtered = report.buckets.filter((b) => {
			if (selectedBucketId !== 'all') return b.id === selectedBucketId;
			if (report.isSparseCoverage) {
				const count = bucketRunCounts.get(b.id) ?? 0;
				return count > 0 || !isTailBucket(b, report.lens);
			}
			return true;
		});
		const primary = filtered.filter((b) => !isTailBucket(b, report.lens));
		const tail = filtered.filter((b) => isTailBucket(b, report.lens));
		return [...primary, ...tail];
	}, [report.buckets, report.isSparseCoverage, report.lens, selectedBucketId, bucketRunCounts]);

	const toggleExpandModel = useCallback((modelKey: string) => {
		setExpandedModels((prev) => ({ ...prev, [modelKey]: !prev[modelKey] }));
	}, []);

	const getHeatmapCellStyle = useCallback(
		(
			tone: CellTone,
			cell: CrewModelWorkCell,
			isSelected: boolean
		): { style: CSSProperties; metaColor: string; warnColor: string; crownColor: string } => {
			const isInProgressOnly = cell.n === 0 && (cell.inProgressCount ?? 0) > 0;
			const borderStyle = isInProgressOnly
				? 'dashed'
				: getConfidenceBorderStyle(cell.confidenceTier);
			let bg = theme.colors.bgMain;
			let borderColor = isInProgressOnly ? accentColor : theme.colors.border;

			if (colorBlindMode) {
				if (tone === 'high') {
					bg = transparentize(getColorBlindHeatmapColor(4), theme.colors.bgMain, 0.34);
					borderColor = getColorBlindHeatmapColor(3);
				} else if (tone === 'mid') {
					bg = transparentize(getColorBlindHeatmapColor(2), theme.colors.bgMain, 0.28);
					borderColor = getColorBlindHeatmapColor(2);
				} else if (tone === 'low') {
					bg = transparentize(errorColor, theme.colors.bgMain, 0.22);
					borderColor = errorColor;
				}
			} else if (tone === 'high') {
				bg = transparentize(successColor, theme.colors.bgMain, 0.18);
				borderColor = successColor;
			} else if (tone === 'mid') {
				bg = transparentize(warningColor, theme.colors.bgMain, 0.18);
				borderColor = warningColor;
			} else if (tone === 'low') {
				bg = transparentize(errorColor, theme.colors.bgMain, 0.18);
				borderColor = errorColor;
			}

			const fg = readableTextOn(theme.colors.textMain, [bg], AA_CONTRAST);
			const metaColor = readableTextOn(theme.colors.textDim, [bg], AA_CONTRAST);
			const warnColor = readableTextOn(errorColor, [bg], AA_CONTRAST);
			const crownColor = readableTextOn(accentColor, [bg], AA_CONTRAST);

			const hatchStripe = transparentize(borderColor, bg, 0.24);
			const backgroundImage =
				colorBlindMode && cell.confidenceTier === 'early'
					? `repeating-linear-gradient(135deg, transparent 0px, transparent 5px, ${hatchStripe} 5px, ${hatchStripe} 7px)`
					: undefined;

			return {
				style: {
					backgroundColor: bg,
					backgroundImage,
					borderColor: isSelected ? accentColor : borderColor,
					borderStyle,
					borderWidth: isSelected ? 2 : 1,
					color: fg,
				},
				metaColor,
				warnColor,
				crownColor,
			};
		},
		[theme, colorBlindMode, successColor, warningColor, errorColor, accentColor]
	);

	// Flattened rows for Table view
	const tableRows = useMemo(() => {
		const rows: Array<{
			model: CrewModelSummary;
			bucket: CrewWorkDomainMeta;
			cell: CrewModelWorkCell;
		}> = [];
		for (const model of report.byModel) {
			for (const bucket of visibleBuckets) {
				const cell = report.cells[`${model.key}||${bucket.id}`];
				if (cell) {
					rows.push({ model, bucket, cell });
				}
			}
		}

		rows.sort((a, b) => {
			let diff = 0;
			switch (sortKey) {
				case 'model':
					diff = a.model.key.localeCompare(b.model.key);
					break;
				case 'bucket':
					diff = a.bucket.short.localeCompare(b.bucket.short);
					break;
				case 'n':
					diff = a.cell.n - b.cell.n;
					break;
				case 'firstPassRate':
					diff = a.cell.firstPassRate - b.cell.firstPassRate;
					break;
				case 'speed': {
					const aMs = a.cell.medianMs > 0 ? a.cell.medianMs : Number.POSITIVE_INFINITY;
					const bMs = b.cell.medianMs > 0 ? b.cell.medianMs : Number.POSITIVE_INFINITY;
					diff = aMs - bMs;
					break;
				}
				case 'costPerPass': {
					const aCost = a.cell.costPerPass ?? Number.POSITIVE_INFINITY;
					const bCost = b.cell.costPerPass ?? Number.POSITIVE_INFINITY;
					diff = aCost - bCost;
					break;
				}
				case 'vvuPerDollar': {
					const aVvu = a.cell.vvuPerDollar ?? -1;
					const bVvu = b.cell.vvuPerDollar ?? -1;
					diff = aVvu - bVvu;
					break;
				}
				case 'checkScore':
					diff = a.cell.avgScore - b.cell.avgScore;
					break;
				case 'passRate':
				default:
					diff = a.cell.passRate - b.cell.passRate;
					break;
			}
			if (diff === 0) {
				diff =
					a.model.key.localeCompare(b.model.key) || a.bucket.short.localeCompare(b.bucket.short);
			}
			return isDescending ? -diff : diff;
		});
		return rows;
	}, [report.byModel, report.cells, visibleBuckets, sortKey, isDescending]);

	const handleRowKeyDown = useCallback(
		(event: KeyboardEvent<HTMLTableRowElement>, modelKey: string, bucketId: string) => {
			if (event.key === 'Enter' || event.key === ' ') {
				event.preventDefault();
				onSelectCell(modelKey, bucketId);
			}
		},
		[onSelectCell]
	);

	const domainNoun = report.lens === 'domain' ? 'Work Domain' : 'Task Shape';

	return (
		<section
			aria-label="Model by Work-Type Matrix"
			className="rounded-lg border p-3 flex flex-col gap-3"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-models-subview-panel-matrix"
			data-matrix-metric={metric}
			data-matrix-view={viewMode}
		>
			{/* Header: Metric Switcher + Heatmap/Table Toggle */}
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<h3 className="text-xs font-bold" style={{ color: theme.colors.textMain }}>
						Model x {domainNoun} Detailed Matrix
					</h3>
					<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Dense numeric breakdown with confidence borders, version-tag disclosure, and Check Score
						timeout guardrail. Select any cell to inspect run receipts.
					</p>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl<CrewModelMatrixViewMode>
						value={viewMode}
						onChange={setViewMode}
						theme={theme}
						ariaLabel="Matrix display mode"
						testId="crew-models-matrix-mode"
						options={[
							{
								value: 'heatmap',
								label: 'Heatmap',
								icon: <Grid3X3 className="w-3.5 h-3.5" aria-hidden="true" />,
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

			{/* 6-Way Metric Switcher */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<SegmentedControl<CrewModelMatrixMetric>
					value={metric}
					onChange={setMetric}
					theme={theme}
					ariaLabel="Matrix metric"
					testId="crew-models-matrix-metric"
					options={MATRIX_METRIC_OPTIONS}
				/>
			</div>

			{/* Check Score* Timeout Guardrail Banner */}
			{metric === 'checkScore' && (
				<div
					className="flex items-start gap-2 rounded border px-3 py-2 text-2xs"
					style={{
						backgroundColor: warningTint,
						borderColor: warningColor,
						color: theme.colors.textMain,
					}}
					role="note"
					data-testid="crew-models-checkscore-guardrail-banner"
				>
					<AlertTriangle
						className="w-3.5 h-3.5 shrink-0 mt-0.5"
						style={{ color: warningText }}
						aria-hidden="true"
					/>
					<div>
						<strong style={{ color: warningText }}>Check Score* Timeout Guardrail:</strong>{' '}
						<code>*</code> and <code>!</code> mark cells containing failed or timed-out runs. Those
						cells are explicitly barred from solid green styling so partial check scores never mask
						timeouts or failed passes.
					</div>
				</div>
			)}

			{viewMode === 'heatmap' ? (
				<div
					className="rounded-lg border overflow-x-auto"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
				>
					<table
						role="grid"
						aria-label={`Model by ${domainNoun} Heatmap`}
						className="w-full border-collapse text-2xs tabular-nums"
						data-testid="crew-models-matrix-grid"
					>
						<thead>
							<tr style={{ borderBottom: `1px solid ${theme.colors.border}` }}>
								<th
									scope="col"
									className="p-2 text-left font-semibold min-w-[190px]"
									style={{ color: theme.colors.textDim }}
								>
									Model ({report.byModel.length})
								</th>
								{visibleBuckets.map((bucket) => {
									const isTail = isTailBucket(bucket, report.lens);
									const count = bucketRunCounts.get(bucket.id) ?? 0;
									const sharePct =
										report.totalRuns > 0 ? Math.round((count / report.totalRuns) * 100) : 0;
									return (
										<th
											key={bucket.id}
											scope="col"
											className={`p-2 text-center font-semibold min-w-[84px] ${
												isTail ? 'border-l-2' : ''
											}`}
											style={{
												color: isTail ? theme.colors.textDim : theme.colors.textMain,
												borderLeftColor: isTail ? theme.colors.border : undefined,
											}}
											data-testid={`crew-models-matrix-col-${bucket.id}`}
											data-tail-column={isTail ? 'true' : undefined}
										>
											<div className="truncate">
												{isTail
													? `${sanitizeBoardDisplayText(bucket.short)} (${sharePct}%)`
													: sanitizeBoardDisplayText(bucket.short)}
											</div>
											<div
												className="font-normal text-3xs mt-0.5"
												style={{ color: theme.colors.textDim }}
											>
												n={count}
											</div>
										</th>
									);
								})}
								<th
									scope="col"
									className="p-2 text-center font-semibold min-w-[84px] border-l"
									style={{
										color: theme.colors.textMain,
										borderLeftColor: theme.colors.border,
									}}
								>
									<div>Overall</div>
									<div
										className="font-normal text-3xs mt-0.5"
										style={{ color: theme.colors.textDim }}
									>
										n={report.totalRuns}
									</div>
								</th>
							</tr>
						</thead>
						<tbody>
							{report.byModel.map((model) => {
								const hasMultiVersion = report.groupVersions && model.versionBreakdowns.length > 1;
								const isExpanded = Boolean(expandedModels[model.key]);
								const overallDisp = formatMatrixMetricCell(model.overall, metric);
								const overallSelected =
									selectedCell?.modelKey === model.key && selectedCell?.bucketId === 'ALL';
								const overallVisual = getHeatmapCellStyle(
									overallDisp.tone,
									model.overall,
									overallSelected
								);

								return (
									<Fragment key={model.key}>
										<tr
											style={{ borderBottom: `1px solid ${theme.colors.border}` }}
											data-testid={`crew-models-matrix-row-${model.key}`}
										>
											<th
												scope="row"
												className="p-2 text-left font-normal align-middle"
												style={{ color: theme.colors.textMain }}
											>
												<div className="flex items-center gap-1.5 min-w-0">
													{hasMultiVersion ? (
														<button
															type="button"
															onClick={() => toggleExpandModel(model.key)}
															aria-expanded={isExpanded}
															aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${model.versionBreakdowns.length} version tags for ${model.key}`}
															className="inline-flex items-center justify-center w-6 h-6 rounded border shrink-0 motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-2"
															style={{
																backgroundColor: theme.colors.bgActivity,
																borderColor: theme.colors.border,
																color: theme.colors.textMain,
															}}
															data-testid={`crew-models-matrix-expand-${model.key}`}
														>
															{isExpanded ? (
																<ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
															) : (
																<ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
															)}
														</button>
													) : (
														<span className="inline-block w-6 shrink-0" aria-hidden="true" />
													)}

													<CrewModelProviderGlyph
														provider={model.provider}
														theme={theme}
														colorBlindMode={colorBlindMode}
														size={12}
													/>

													<div className="min-w-0">
														<div className="flex items-center gap-1.5 min-w-0">
															<span className="font-semibold text-xs truncate">
																{sanitizeBoardDisplayText(model.key)}
															</span>
															{hasMultiVersion && (
																<span
																	className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-3xs font-semibold shrink-0"
																	style={{
																		backgroundColor: accentTint,
																		borderColor: accentColor,
																		color: accentText,
																	}}
																	data-testid={`crew-models-matrix-tags-pill-${model.key}`}
																>
																	{model.versionBreakdowns.length} tags
																</span>
															)}
														</div>
														<div
															className="text-3xs truncate"
															style={{ color: theme.colors.textDim }}
														>
															{sanitizeBoardDisplayText(model.provider)} ·{' '}
															{model.overall.n === 0 && (model.overall.inProgressCount ?? 0) > 0
																? `${model.overall.inProgressCount} active`
																: `n=${model.overall.n}${(model.overall.inProgressCount ?? 0) > 0 ? ` · ${model.overall.inProgressCount} active` : ''}`}
														</div>
													</div>
												</div>
											</th>

											{visibleBuckets.map((bucket) => {
												const isTail = isTailBucket(bucket, report.lens);
												const cell = report.cells[`${model.key}||${bucket.id}`] ?? null;

												if (!cell) {
													return (
														<td
															key={`${model.key}-${bucket.id}`}
															className={`p-1 text-center align-middle ${isTail ? 'border-l-2' : ''}`}
															style={{
																borderLeftColor: isTail ? theme.colors.border : undefined,
															}}
														>
															<div
																className="w-full min-h-[44px] rounded border flex items-center justify-center text-xs"
																style={{
																	backgroundColor: theme.colors.bgSidebar,
																	borderColor: theme.colors.border,
																	color: theme.colors.textDim,
																	opacity: 0.6,
																}}
																aria-label={`${model.key} on ${bucket.label}: no runs`}
																data-testid={`crew-models-matrix-empty-${model.key}-${bucket.id}`}
															>
																·
															</div>
														</td>
													);
												}

												const disp = formatMatrixMetricCell(cell, metric);
												const isSelected =
													selectedCell?.modelKey === model.key &&
													selectedCell?.bucketId === bucket.id;
												const isLeader =
													cell.confidenceTier === 'ranked' &&
													report.leadersByBucket[bucket.id] === model.key;
												const visual = getHeatmapCellStyle(disp.tone, cell, isSelected);

												return (
													<td
														key={`${model.key}-${bucket.id}`}
														className={`p-1 text-center align-middle ${isTail ? 'border-l-2' : ''}`}
														style={{
															borderLeftColor: isTail ? theme.colors.border : undefined,
														}}
													>
														<button
															type="button"
															role="gridcell"
															onClick={() => onSelectCell(model.key, bucket.id)}
															className="relative w-full min-h-[44px] min-w-[76px] rounded px-1.5 py-1 flex flex-col items-center justify-center gap-0.5 cursor-pointer motion-safe:transition-opacity hover:opacity-95 focus-visible:outline-2 focus-visible:outline-offset-2"
															style={visual.style}
															aria-label={`${model.key} on ${bucket.label}: ${disp.primary}, ${disp.sub}${isLeader ? ', column leader' : ''}${disp.warn ? ', contains timeout or failure' : ''}`}
															data-testid={`crew-models-matrix-cell-${model.key}-${bucket.id}`}
															data-confidence={cell.confidenceTier}
															data-tone={disp.tone}
															data-timeout-guarded={disp.timeoutGuarded ? 'true' : undefined}
															data-hatch={
																colorBlindMode && cell.confidenceTier === 'early'
																	? 'true'
																	: undefined
															}
														>
															{disp.warn && (
																<span
																	className="absolute top-0.5 left-1 text-3xs font-extrabold leading-none"
																	style={{ color: visual.warnColor }}
																	aria-hidden="true"
																	data-testid={`crew-models-matrix-warn-${model.key}-${bucket.id}`}
																>
																	!
																</span>
															)}
															{isLeader && (
																<span
																	className="absolute top-0.5 right-1 text-3xs font-bold leading-none"
																	style={{ color: visual.crownColor }}
																	aria-hidden="true"
																	data-testid={`crew-models-matrix-crown-${model.key}-${bucket.id}`}
																>
																	★
																</span>
															)}
															<span className="text-xs font-bold leading-tight">
																{disp.primary}
															</span>
															<span
																className="text-3xs leading-tight"
																style={{ color: visual.metaColor }}
															>
																{disp.sub}
															</span>
														</button>
													</td>
												);
											})}

											{/* Overall Column */}
											<td
												className="p-1 text-center align-middle border-l"
												style={{ borderLeftColor: theme.colors.border }}
											>
												<button
													type="button"
													role="gridcell"
													onClick={() => onSelectCell(model.key, 'ALL')}
													className="relative w-full min-h-[44px] min-w-[76px] rounded px-1.5 py-1 flex flex-col items-center justify-center gap-0.5 cursor-pointer motion-safe:transition-opacity hover:opacity-95 focus-visible:outline-2 focus-visible:outline-offset-2"
													style={overallVisual.style}
													aria-label={`${model.key} overall: ${overallDisp.primary}, ${model.overall.n === 0 && (model.overall.inProgressCount ?? 0) > 0 ? overallDisp.sub : `n=${model.overall.n}`}`}
													data-testid={`crew-models-matrix-cell-${model.key}-ALL`}
													data-confidence={model.overall.confidenceTier}
													data-tone={overallDisp.tone}
													data-timeout-guarded={overallDisp.timeoutGuarded ? 'true' : undefined}
												>
													{overallDisp.warn && (
														<span
															className="absolute top-0.5 left-1 text-3xs font-extrabold leading-none"
															style={{ color: overallVisual.warnColor }}
															aria-hidden="true"
														>
															!
														</span>
													)}
													<span className="text-xs font-bold leading-tight">
														{overallDisp.primary}
													</span>
													<span
														className="text-3xs leading-tight"
														style={{ color: overallVisual.metaColor }}
													>
														{model.overall.n === 0 && (model.overall.inProgressCount ?? 0) > 0
															? overallDisp.sub
															: `n=${model.overall.n}`}
													</span>
												</button>
											</td>
										</tr>

										{/* Expandable Multi-Version Sub-Rows */}
										{hasMultiVersion &&
											isExpanded &&
											model.versionBreakdowns.map((vb) => {
												const vOverallDisp = formatMatrixMetricCell(vb.overall, metric);
												return (
													<tr
														key={`${model.key}@@${vb.modelVersion}`}
														style={{
															backgroundColor: theme.colors.bgSidebar,
															borderBottom: `1px solid ${theme.colors.border}`,
														}}
														data-testid={`crew-models-matrix-subrow-${model.key}-${vb.modelVersion}`}
													>
														<th
															scope="row"
															className="py-1.5 pl-9 pr-2 text-left font-normal"
															style={{ color: theme.colors.textDim }}
														>
															<span
																className="font-mono text-2xs font-semibold"
																style={{ color: theme.colors.textMain }}
															>
																@{sanitizeBoardDisplayText(vb.modelVersion)}
															</span>{' '}
															<span className="text-3xs">
																(
																{vb.overall.n === 0 && (vb.overall.inProgressCount ?? 0) > 0
																	? `${vb.overall.inProgressCount} active`
																	: `n=${vb.overall.n}`}
																)
															</span>
														</th>
														{visibleBuckets.map((bucket) => {
															const isTail = isTailBucket(bucket, report.lens);
															const vCell = vb.byBucket[bucket.id] ?? null;
															if (!vCell) {
																return (
																	<td
																		key={`${vb.modelVersion}-${bucket.id}`}
																		className={`p-1 text-center ${isTail ? 'border-l-2' : ''}`}
																		style={{
																			color: theme.colors.textDim,
																			borderLeftColor: isTail ? theme.colors.border : undefined,
																			opacity: 0.5,
																		}}
																	>
																		·
																	</td>
																);
															}
															const vDisp = formatMatrixMetricCell(vCell, metric);
															const badgeColor =
																vDisp.tone === 'high'
																	? successText
																	: vDisp.tone === 'mid'
																		? warningText
																		: vDisp.tone === 'low'
																			? errorText
																			: theme.colors.textDim;
															const badgeBorder =
																vDisp.tone === 'high'
																	? successColor
																	: vDisp.tone === 'mid'
																		? warningColor
																		: vDisp.tone === 'low'
																			? errorColor
																			: theme.colors.border;
															return (
																<td
																	key={`${vb.modelVersion}-${bucket.id}`}
																	className={`p-1 text-center ${isTail ? 'border-l-2' : ''}`}
																	style={{
																		borderLeftColor: isTail ? theme.colors.border : undefined,
																	}}
																>
																	<span
																		className="inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-3xs font-semibold tabular-nums"
																		style={{
																			backgroundColor: theme.colors.bgMain,
																			borderColor:
																				vCell.n === 0 && (vCell.inProgressCount ?? 0) > 0
																					? accentColor
																					: badgeBorder,
																			borderStyle:
																				vCell.n === 0 && (vCell.inProgressCount ?? 0) > 0
																					? 'dashed'
																					: getConfidenceBorderStyle(vCell.confidenceTier),
																			color:
																				vCell.n === 0 && (vCell.inProgressCount ?? 0) > 0
																					? accentText
																					: badgeColor,
																		}}
																		data-tone={vDisp.tone}
																	>
																		{vCell.n === 0 && (vCell.inProgressCount ?? 0) > 0
																			? `${vDisp.primary} (${vDisp.sub})`
																			: `${vDisp.primary} (n=${vCell.n})`}
																	</span>
																</td>
															);
														})}
														<td
															className="p-1 text-center border-l"
															style={{ borderLeftColor: theme.colors.border }}
														>
															<span
																className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-3xs font-semibold tabular-nums"
																style={{
																	backgroundColor: theme.colors.bgMain,
																	borderColor: theme.colors.border,
																	color: theme.colors.textMain,
																}}
															>
																{vOverallDisp.primary}
															</span>
														</td>
													</tr>
												);
											})}
									</Fragment>
								);
							})}
						</tbody>
					</table>
				</div>
			) : (
				/* Sortable Table View */
				<div
					className="rounded-lg border overflow-x-auto"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-models-matrix-table-wrap"
				>
					<table
						className="w-full text-left border-collapse text-xs tabular-nums"
						data-testid="crew-models-matrix-table"
					>
						<thead>
							<tr
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderBottom: `1px solid ${theme.colors.border}`,
								}}
							>
								<SortableTh<MatrixTableSortKey>
									columnKey="model"
									label="Model"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									className="p-2 text-left text-2xs"
									testId="crew-models-matrix-sort-model"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="bucket"
									label={domainNoun}
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									className="p-2 text-left text-2xs"
									testId="crew-models-matrix-sort-bucket"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="n"
									label="Runs"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-n"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="passRate"
									label="Verified Pass %"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-passRate"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="firstPassRate"
									label="1st-Pass %"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-firstPassRate"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="speed"
									label="Median Speed"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-speed"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="costPerPass"
									label="Cost / Pass"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-costPerPass"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="vvuPerDollar"
									label="VVU / $"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-vvuPerDollar"
								/>
								<SortableTh<MatrixTableSortKey>
									columnKey="checkScore"
									label="Check Score*"
									sortKey={sortKey}
									direction={direction}
									onSort={toggleSort}
									theme={theme}
									align="right"
									className="p-2 text-right text-2xs"
									testId="crew-models-matrix-sort-checkScore"
								/>
								<th
									scope="col"
									className="p-2 text-left text-2xs font-medium"
									style={{ color: theme.colors.textDim }}
								>
									Confidence
								</th>
							</tr>
						</thead>
						<tbody>
							{tableRows.map(({ model, bucket, cell }) => {
								const isSelected =
									selectedCell?.modelKey === model.key && selectedCell?.bucketId === bucket.id;
								const activeCount = cell.inProgressCount ?? 0;
								const isInProgressOnly = cell.n === 0 && activeCount > 0;
								const checkDisp = formatMatrixMetricCell(cell, 'checkScore');
								const confColor = isInProgressOnly
									? accentText
									: cell.confidenceTier === 'ranked'
										? successText
										: cell.confidenceTier === 'developing'
											? warningText
											: theme.colors.textDim;
								const confBorder = isInProgressOnly
									? accentColor
									: cell.confidenceTier === 'ranked'
										? successColor
										: cell.confidenceTier === 'developing'
											? warningColor
											: theme.colors.border;

								return (
									<tr
										key={`${model.key}::${bucket.id}`}
										tabIndex={0}
										role="button"
										onClick={() => onSelectCell(model.key, bucket.id)}
										onKeyDown={(ev) => handleRowKeyDown(ev, model.key, bucket.id)}
										className="cursor-pointer motion-safe:transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
										style={{
											backgroundColor: isSelected ? accentTint : theme.colors.bgMain,
											borderBottom: `1px solid ${theme.colors.border}`,
											color: theme.colors.textMain,
										}}
										aria-label={
											isInProgressOnly
												? `${model.key} on ${bucket.label}: In progress (${activeCount} active). Open evidence drawer.`
												: `${model.key} on ${bucket.label}: ${Math.round(cell.passRate)}% verified pass across ${cell.n} runs. Open evidence drawer.`
										}
										data-testid={`crew-models-matrix-tablerow-${model.key}-${bucket.id}`}
									>
										<td className="p-2 font-semibold">
											<span className="inline-flex items-center gap-1.5">
												<CrewModelProviderGlyph
													provider={model.provider}
													theme={theme}
													colorBlindMode={colorBlindMode}
													size={11}
												/>
												<span>{sanitizeBoardDisplayText(model.key)}</span>
											</span>
										</td>
										<td className="p-2">{sanitizeBoardDisplayText(bucket.short)}</td>
										<td className="p-2 text-right">
											{isInProgressOnly ? `${activeCount} active` : cell.n}
										</td>
										<td className="p-2 text-right font-semibold">
											{isInProgressOnly ? (
												<span style={{ color: accentText }}>LIVE · In progress</span>
											) : (
												<>
													{cell.n <= 2
														? `${cell.passes}/${cell.n}`
														: `${Math.round(cell.passRate)}% (${cell.passes}/${cell.n})`}
													{cell.timeouts > 0 && (
														<span
															className="ml-1 inline-flex items-center rounded-full border px-1.5 py-0.5 text-3xs font-semibold"
															style={{
																backgroundColor: transparentize(
																	errorColor,
																	theme.colors.bgMain,
																	0.14
																),
																borderColor: errorColor,
																color: errorText,
															}}
														>
															{cell.timeouts} TO
														</span>
													)}
												</>
											)}
										</td>
										<td className="p-2 text-right">
											{isInProgressOnly ? 'In progress' : `${Math.round(cell.firstPassRate)}%`}
										</td>
										<td className="p-2 text-right">{formatModelSpeed(cell.medianMs)}</td>
										<td className="p-2 text-right">
											{cell.costPerPass !== null ? formatModelCost(cell.costPerPass) : '--'}
										</td>
										<td className="p-2 text-right">
											{cell.vvuPerDollar !== null ? `${cell.vvuPerDollar.toFixed(1)}x` : '--'}
										</td>
										<td
											className="p-2 text-right font-medium"
											style={{
												color: checkDisp.timeoutGuarded
													? checkDisp.tone === 'mid'
														? warningText
														: errorText
													: theme.colors.textMain,
											}}
											data-tone={checkDisp.tone}
										>
											{checkDisp.primary}
										</td>
										<td className="p-2">
											<span
												className="inline-flex items-center rounded-full border px-1.5 py-0.5 text-3xs font-semibold"
												style={{
													backgroundColor: isInProgressOnly ? accentTint : theme.colors.bgSidebar,
													borderColor: confBorder,
													borderStyle: isInProgressOnly
														? 'dashed'
														: getConfidenceBorderStyle(cell.confidenceTier),
													color: confColor,
												}}
											>
												{isInProgressOnly ? 'Active' : formatConfidenceLabel(cell.n)}
											</span>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			{/* Matrix Grammar Footer Hint */}
			<div
				className="flex flex-wrap items-center gap-3 text-3xs"
				style={{ color: theme.colors.textDim }}
			>
				<span>· n=0 no runs</span>
				<span>[dashed] n=1..2 (k/n{colorBlindMode ? ' + hatch' : ''})</span>
				<span>[dotted] n=3..4</span>
				<span>[solid + ★] n&gt;=5 ranked leader</span>
				<span>[! / *] timeout or failure guardrail</span>
			</div>
		</section>
	);
}
