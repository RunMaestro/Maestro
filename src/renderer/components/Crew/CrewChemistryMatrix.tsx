/**
 * CrewChemistryMatrix - `$0` Local Writer x Verifier Chemistry & Friction Matrix
 * inside Crew HQ Roster (`Roster | Quadrant | Chemistry`, Phase 7D / Feature #6).
 *
 * Hard Invariants:
 * - Default UI grid cap `<= 16x16` (`uiDefaultCap = 16`, backed by `<= 32` / `<= 496` backend caps).
 * - `early_signal` (`n >= 3`) renders `k/n`, ranked/highlighted at `n >= 5`.
 * - Rubber-Stamp detector (`approvedSlices >= 15` with `0%` rejection) renders explicit
 *   `Rubber-Stamp Alert` (verified downstream defect receipts) or `Low-Friction / Check Rigor`.
 * - Pair Detail Drawer with banter-gated `Send to Watercooler (Roast / PIP)` link.
 * - Accessible `Heatmap | Table` toggle, explicit Enclave Notice on `All Workspaces`,
 *   zero hardcoded hex colors, zero raw HTML injection, zero em/en dashes.
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Eye, Flame, Grid3X3, ShieldAlert, Table2, X } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewAnalyticsHorizon,
	CrewChemistryPairCell,
	CrewChemistryReport,
	CrewWorkspaceScope,
} from '../../../shared/crew/types';
import { getColorBlindHeatmapColor } from '../../constants/colorblindPalettes';
import { SegmentedControl } from '../ui/SegmentedControl';
import { SortableTh } from '../ui/SortableTh';
import { useTableSort } from '../../hooks/ui/useTableSort';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewChemistryMatrixProps {
	theme: Theme;
	colorBlindMode: boolean;
	report: CrewChemistryReport | null;
	loading?: boolean;
	horizon: CrewAnalyticsHorizon;
	onHorizonChange: (horizon: CrewAnalyticsHorizon) => void;
	workspaceScope: CrewWorkspaceScope;
	onWorkspaceScopeChange: (scope: CrewWorkspaceScope) => void;
	banterEnabled?: boolean;
	onSendToWatercooler?: (writerPersonaId: string, verifierPersonaId: string) => void;
	onSelectPersona?: (personaId: string) => void;
}

type ChemistryViewMode = 'heatmap' | 'table';
type ChemistrySortKey = 'pair' | 'slices' | 'firstPass' | 'rounds' | 'cost';

export function CrewChemistryMatrix({
	theme,
	colorBlindMode,
	report,
	loading = false,
	horizon,
	onHorizonChange,
	workspaceScope,
	onWorkspaceScopeChange,
	banterEnabled = true,
	onSendToWatercooler,
	onSelectPersona,
}: CrewChemistryMatrixProps) {
	const [viewMode, setViewMode] = useState<ChemistryViewMode>('heatmap');
	const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null);

	const { sortKey, direction, isDescending, toggleSort } = useTableSort<ChemistrySortKey>(
		'slices',
		{
			defaultDirectionFor: (k) => (k === 'pair' ? 'asc' : 'desc'),
		}
	);

	const uiCap = report?.uiDefaultCap ?? 16;
	const visibleWriters = useMemo(() => (report?.writers ?? []).slice(0, uiCap), [report, uiCap]);
	const visibleVerifiers = useMemo(
		() => (report?.verifiers ?? []).slice(0, uiCap),
		[report, uiCap]
	);

	const cellLookup = useMemo(() => {
		const map = new Map<string, CrewChemistryPairCell>();
		for (const c of report?.cells ?? []) {
			map.set(`${c.writerPersonaId}::${c.verifierPersonaId}`, c);
		}
		return map;
	}, [report]);

	const selectedCell = selectedPairKey ? (cellLookup.get(selectedPairKey) ?? null) : null;
	const setSelectedCell = (cell: CrewChemistryPairCell | null) => {
		setSelectedPairKey(cell ? `${cell.writerPersonaId}::${cell.verifierPersonaId}` : null);
	};

	useEffect(() => {
		if (selectedPairKey && !cellLookup.has(selectedPairKey)) {
			setSelectedPairKey(null);
		}
	}, [selectedPairKey, cellLookup]);

	const sortedCells = useMemo(() => {
		const list = [...(report?.cells ?? [])];
		return list.sort((a, b) => {
			let diff = 0;
			if (sortKey === 'pair') {
				diff = `${a.writerPersonaId}:${a.verifierPersonaId}`.localeCompare(
					`${b.writerPersonaId}:${b.verifierPersonaId}`
				);
			} else if (sortKey === 'firstPass') {
				diff = (a.pairFirstPassRatePct ?? -1) - (b.pairFirstPassRatePct ?? -1);
			} else if (sortKey === 'rounds') {
				diff = (a.avgReviewRounds ?? 0) - (b.avgReviewRounds ?? 0);
			} else if (sortKey === 'cost') {
				diff =
					(a.combinedCostPerAcceptedSliceUsd ?? Number.POSITIVE_INFINITY) -
					(b.combinedCostPerAcceptedSliceUsd ?? Number.POSITIVE_INFINITY);
			} else {
				diff = a.sharedSlices - b.sharedSlices;
			}
			return isDescending ? -diff : diff;
		});
	}, [report, sortKey, isDescending]);

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	const getCellFill = (cell: CrewChemistryPairCell): { bg: string; fg: string; border: string } => {
		if (!cell.meetsMinSample) {
			return {
				bg: theme.colors.bgMain,
				fg: theme.colors.textDim,
				border: theme.colors.border,
			};
		}
		const rate = cell.pairFirstPassRatePct ?? 0;
		if (colorBlindMode) {
			const tier = rate >= 85 ? 4 : rate >= 70 ? 3 : rate >= 55 ? 2 : 1;
			return {
				bg: getColorBlindHeatmapColor(tier),
				fg: theme.colors.textMain,
				border: theme.colors.border,
			};
		}
		if (rate >= 85) {
			return {
				bg: `color-mix(in srgb, ${successColor} 22%, ${theme.colors.bgMain})`,
				fg: theme.colors.textMain,
				border: successColor,
			};
		}
		if (rate >= 65) {
			return {
				bg: `color-mix(in srgb, ${warningColor} 22%, ${theme.colors.bgMain})`,
				fg: theme.colors.textMain,
				border: warningColor,
			};
		}
		return {
			bg: `color-mix(in srgb, ${errorColor} 22%, ${theme.colors.bgMain})`,
			fg: theme.colors.textMain,
			border: errorColor,
		};
	};

	const enclaveNotice =
		report?.scope.enclaveIsolationNotice ??
		(workspaceScope === 'all'
			? 'All Workspaces (commercial compartment only; regulated enclaves excluded)'
			: null);

	return (
		<div className="space-y-3" data-testid="crew-chemistry-matrix">
			{/* Controls Toolbar */}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl<CrewAnalyticsHorizon>
						value={horizon}
						onChange={onHorizonChange}
						theme={theme}
						ariaLabel="Chemistry horizon"
						testId="crew-chemistry-horizon"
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
						ariaLabel="Chemistry workspace scope"
						testId="crew-chemistry-scope"
						options={[
							{ value: 'current', label: 'Current Workspace', shortLabel: 'Workspace' },
							{ value: 'all', label: 'All Workspaces', shortLabel: 'All WS' },
						]}
					/>
				</div>

				<SegmentedControl<ChemistryViewMode>
					value={viewMode}
					onChange={setViewMode}
					theme={theme}
					ariaLabel="Chemistry display mode"
					testId="crew-chemistry-view-toggle"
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

			{/* Explicit Enclave Isolation Notice */}
			{enclaveNotice && (
				<div
					className="flex items-center gap-2 rounded border px-3 py-1.5 text-2xs"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-chemistry-enclave-notice"
				>
					<ShieldAlert
						className="w-3.5 h-3.5 shrink-0"
						style={{ color: accentColor }}
						aria-hidden="true"
					/>
					<span>{enclaveNotice}</span>
				</div>
			)}

			{/* Best Duo & Highest Friction Summary Strip */}
			{(report?.bestDuo || report?.highestFrictionPair) && (
				<div className="flex flex-wrap gap-2 text-2xs">
					{report.bestDuo && (
						<div
							className="rounded border px-2.5 py-1"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: successColor,
								color: theme.colors.textMain,
							}}
							data-testid="crew-chemistry-best-duo"
						>
							<strong style={{ color: successText }}>Best Duo:</strong>{' '}
							{sanitizeBoardDisplayText(report.bestDuo.writerPersonaId)} -&gt;{' '}
							{sanitizeBoardDisplayText(report.bestDuo.verifierPersonaId)} (
							{sanitizeBoardDisplayText(report.bestDuo.reason)})
						</div>
					)}
					{report.highestFrictionPair && (
						<div
							className="rounded border px-2.5 py-1"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: warningColor,
								color: theme.colors.textMain,
							}}
							data-testid="crew-chemistry-highest-friction"
						>
							<strong style={{ color: warningText }}>Highest Friction:</strong>{' '}
							{sanitizeBoardDisplayText(report.highestFrictionPair.writerPersonaId)} -&gt;{' '}
							{sanitizeBoardDisplayText(report.highestFrictionPair.verifierPersonaId)} (
							{sanitizeBoardDisplayText(report.highestFrictionPair.reason)})
						</div>
					)}
				</div>
			)}

			{loading && !report ? (
				<div className="text-xs py-6 text-center" style={{ color: theme.colors.textDim }}>
					Computing $0 local Writer x Verifier Chemistry Matrix...
				</div>
			) : (
				<div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
					{viewMode === 'heatmap' ? (
						<div
							className={`${selectedCell ? 'lg:col-span-8' : 'lg:col-span-12'} rounded-lg border p-3 overflow-x-auto`}
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							{visibleWriters.length === 0 || visibleVerifiers.length === 0 ? (
								<div
									className="text-xs py-10 text-center"
									style={{ color: theme.colors.textDim }}
									data-testid="crew-chemistry-empty"
								>
									No directed Writer x Verifier pairs recorded in this window yet.
								</div>
							) : (
								<div
									role="grid"
									aria-label="Writer by Verifier Chemistry Matrix"
									className="space-y-1.5"
									data-testid="crew-chemistry-grid"
								>
									<table className="w-full border-collapse text-2xs tabular-nums">
										<thead>
											<tr>
												<th
													className="p-1.5 text-left font-semibold"
													style={{ color: theme.colors.textDim }}
												>
													Writer \ Verifier
												</th>
												{visibleVerifiers.map((v) => (
													<th
														key={v}
														className="p-1.5 text-center font-semibold truncate max-w-[76px]"
														style={{ color: theme.colors.textMain }}
														title={v}
													>
														{sanitizeBoardDisplayText(v)}
													</th>
												))}
											</tr>
										</thead>
										<tbody>
											{visibleWriters.map((w) => (
												<tr key={w}>
													<td
														className="p-1.5 font-semibold truncate max-w-[110px]"
														style={{ color: theme.colors.textMain }}
													>
														{sanitizeBoardDisplayText(w)}
													</td>
													{visibleVerifiers.map((v) => {
														if (w === v) {
															return (
																<td key={`${w}-${v}`} className="p-1 text-center">
																	<div
																		className="rounded px-1.5 py-2 text-center border"
																		style={{
																			backgroundColor: theme.colors.bgMain,
																			borderColor: theme.colors.border,
																			color: theme.colors.textDim,
																		}}
																		aria-label="Self-review not applicable under cross-family rule"
																	>
																		--
																	</div>
																</td>
															);
														}
														const cell = cellLookup.get(`${w}::${v}`);
														if (!cell || !cell.meetsEarlySignal) {
															return (
																<td key={`${w}-${v}`} className="p-1 text-center">
																	<div
																		className="rounded px-1.5 py-2 border"
																		style={{
																			backgroundColor: theme.colors.bgMain,
																			borderColor: theme.colors.border,
																			color: theme.colors.textDim,
																		}}
																	>
																		{cell ? `n=${cell.sharedSlices}` : '·'}
																	</div>
																</td>
															);
														}

														const styleColors = getCellFill(cell);
														const isSelected =
															selectedCell?.writerPersonaId === w &&
															selectedCell?.verifierPersonaId === v;

														return (
															<td key={`${w}-${v}`} className="p-1 text-center">
																<button
																	type="button"
																	role="gridcell"
																	onClick={() => setSelectedCell(cell)}
																	className="w-full rounded px-1.5 py-1.5 border cursor-pointer transition-opacity hover:opacity-90 flex flex-col items-center justify-center gap-0.5"
																	style={{
																		backgroundColor: styleColors.bg,
																		borderColor: isSelected ? accentColor : styleColors.border,
																		borderStyle: cell.meetsMinSample ? 'solid' : 'dashed',
																		color: styleColors.fg,
																	}}
																	aria-label={`${w} verified by ${v}: ${cell.firstPassSlices}/${cell.sharedSlices} first pass${cell.rubberStampBadge ? `, ${cell.rubberStampBadge}` : ''}`}
																	data-testid={`crew-chemistry-cell-${w}-${v}`}
																>
																	<span className="font-semibold">
																		{cell.meetsMinSample && cell.pairFirstPassRatePct !== null
																			? `${Math.round(cell.pairFirstPassRatePct)}%`
																			: `${cell.firstPassSlices}/${cell.sharedSlices}`}
																	</span>
																	{cell.rubberStampBadge && (
																		<span
																			className="inline-flex items-center gap-0.5 text-3xs font-semibold leading-none"
																			style={{
																				color:
																					cell.rubberStampStatus === 'confirmed_rubber_stamp'
																						? errorText
																						: warningText,
																			}}
																			data-testid={`crew-chemistry-rs-${w}-${v}`}
																		>
																			{cell.rubberStampStatus === 'confirmed_rubber_stamp' ? (
																				<AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
																			) : (
																				<Eye className="w-2.5 h-2.5" aria-hidden="true" />
																			)}
																			{cell.rubberStampStatus === 'confirmed_rubber_stamp'
																				? 'RS!'
																				: 'Check'}
																		</span>
																	)}
																</button>
															</td>
														);
													})}
												</tr>
											))}
										</tbody>
									</table>
									<div
										className="flex flex-wrap items-center gap-3 pt-1 text-2xs"
										style={{ color: theme.colors.textDim }}
									>
										<span>[-- Self N/A]</span>
										<span>[dashed: early_signal n&gt;=3]</span>
										<span>[solid: ranked n&gt;=5]</span>
										<span>[RS! / Check: approved &gt;=15, 0% reject]</span>
									</div>
								</div>
							)}
						</div>
					) : (
						/* Accessible Table Mode */
						<div
							className={`${selectedCell ? 'lg:col-span-8' : 'lg:col-span-12'} rounded-lg border overflow-x-auto`}
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-chemistry-table"
						>
							<table className="w-full text-left border-collapse text-xs">
								<thead>
									<tr className="border-b" style={{ borderColor: theme.colors.border }}>
										<SortableTh
											columnKey="pair"
											label="Writer -> Verifier"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											className="py-2 px-3"
										/>
										<SortableTh
											columnKey="slices"
											label="Slices"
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
											columnKey="rounds"
											label="Avg Rounds"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="py-2 px-3"
										/>
										<SortableTh
											columnKey="cost"
											label="Cost / Slice"
											sortKey={sortKey}
											direction={direction}
											onSort={toggleSort}
											theme={theme}
											align="right"
											className="py-2 px-3"
										/>
										<th
											className="py-2 px-3 text-left font-medium"
											style={{ color: theme.colors.textDim }}
										>
											Signal / Rigor
										</th>
									</tr>
								</thead>
								<tbody>
									{sortedCells.map((c) => (
										<tr
											key={`${c.writerPersonaId}-${c.verifierPersonaId}`}
											tabIndex={0}
											role="button"
											className="border-b last:border-b-0 cursor-pointer hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
											style={{
												borderColor: theme.colors.border,
												outlineColor: theme.colors.accent,
											}}
											onClick={() => setSelectedCell(c)}
											onKeyDown={(e) => {
												if (e.key === 'Enter' || e.key === ' ') {
													e.preventDefault();
													setSelectedCell(c);
												}
											}}
										>
											<td
												className="py-2 px-3 font-medium"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(c.writerPersonaId)} -&gt;{' '}
												{sanitizeBoardDisplayText(c.verifierPersonaId)}
											</td>
											<td
												className="py-2 px-3 text-right tabular-nums"
												style={{ color: theme.colors.textMain }}
											>
												{c.sharedSlices}
											</td>
											<td
												className="py-2 px-3 text-right tabular-nums"
												style={{ color: theme.colors.textMain }}
											>
												{c.pairFirstPassRatePct !== null
													? `${c.pairFirstPassRatePct.toFixed(1)}%`
													: 'n/a'}
											</td>
											<td
												className="py-2 px-3 text-right tabular-nums"
												style={{ color: theme.colors.textMain }}
											>
												{c.avgReviewRounds !== null ? c.avgReviewRounds.toFixed(2) : 'n/a'}
											</td>
											<td
												className="py-2 px-3 text-right tabular-nums"
												style={{ color: theme.colors.textMain }}
											>
												{c.combinedCostPerAcceptedSliceUsd !== null
													? `$${c.combinedCostPerAcceptedSliceUsd.toFixed(2)}`
													: 'n/a'}
											</td>
											<td className="py-2 px-3 text-2xs" style={{ color: theme.colors.textDim }}>
												{c.rubberStampBadge ?? c.sampleTier}
											</td>
										</tr>
									))}
									{sortedCells.length === 0 && (
										<tr>
											<td
												colSpan={6}
												className="py-6 text-center text-xs"
												style={{ color: theme.colors.textDim }}
											>
												No directed Writer x Verifier pairs recorded in this window.
											</td>
										</tr>
									)}
								</tbody>
							</table>
						</div>
					)}

					{/* Pair Detail Drawer (shared across Heatmap and Accessible Table modes) */}
					{selectedCell && (
						<aside
							aria-label="Pair chemistry detail"
							className="lg:col-span-4 rounded-lg border p-3.5 space-y-2.5 text-xs"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
							data-testid="crew-chemistry-pair-drawer"
						>
							<div className="flex items-start justify-between gap-2">
								<div>
									<div
										className="text-2xs font-semibold uppercase"
										style={{ color: theme.colors.textDim }}
									>
										Pair Detail
									</div>
									<div className="font-semibold" style={{ color: theme.colors.textMain }}>
										{sanitizeBoardDisplayText(selectedCell.writerPersonaId)} -&gt;{' '}
										{sanitizeBoardDisplayText(selectedCell.verifierPersonaId)}
									</div>
								</div>
								<button
									type="button"
									onClick={() => setSelectedCell(null)}
									className="p-1 rounded hover:opacity-80 cursor-pointer"
									style={{ color: theme.colors.textDim }}
									aria-label="Close pair detail"
								>
									<X className="w-3.5 h-3.5" aria-hidden="true" />
								</button>
							</div>

							{selectedCell.rubberStampBadge && (
								<div
									className="rounded border px-2.5 py-1.5 text-2xs font-semibold flex items-center gap-1.5"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor:
											selectedCell.rubberStampStatus === 'confirmed_rubber_stamp'
												? errorColor
												: warningColor,
										color:
											selectedCell.rubberStampStatus === 'confirmed_rubber_stamp'
												? errorText
												: warningText,
									}}
									data-testid="crew-chemistry-drawer-rs-badge"
								>
									<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
									<span>{selectedCell.rubberStampBadge}</span>
								</div>
							)}

							<div
								className="rounded border p-2.5 space-y-1 text-2xs tabular-nums"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
							>
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>1st-Pass Rate</span>
									<span style={{ color: theme.colors.textMain }}>
										{selectedCell.pairFirstPassRatePct !== null
											? `${selectedCell.pairFirstPassRatePct.toFixed(1)}% (${selectedCell.firstPassSlices}/${selectedCell.sharedSlices})`
											: 'n/a'}
									</span>
								</div>
								{selectedCell.pairFirstPassWilson95CiPct && (
									<div className="flex justify-between">
										<span style={{ color: theme.colors.textDim }}>95% Wilson CI</span>
										<span style={{ color: theme.colors.textMain }}>
											[{selectedCell.pairFirstPassWilson95CiPct[0]}%..
											{selectedCell.pairFirstPassWilson95CiPct[1]}%]
										</span>
									</div>
								)}
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Avg Review Rounds</span>
									<span style={{ color: theme.colors.textMain }}>
										{selectedCell.avgReviewRounds !== null
											? selectedCell.avgReviewRounds.toFixed(2)
											: 'n/a'}
									</span>
								</div>
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Cross-Family Catch</span>
									<span style={{ color: theme.colors.textMain }}>
										{selectedCell.crossFamilySampleAdequate &&
										selectedCell.crossFamilyDefectCatchRatePct !== null
											? `${selectedCell.crossFamilyDefectCatchRatePct.toFixed(1)}% (n=${selectedCell.crossFamilySlices})`
											: `Small sample (n=${selectedCell.crossFamilySlices})`}
									</span>
								</div>
								<div className="flex justify-between">
									<span style={{ color: theme.colors.textDim }}>Combined Cost / Slice</span>
									<span style={{ color: theme.colors.textMain }}>
										{selectedCell.combinedCostPerAcceptedSliceUsd !== null
											? `$${selectedCell.combinedCostPerAcceptedSliceUsd.toFixed(2)}`
											: 'n/a'}
									</span>
								</div>
							</div>

							{selectedCell.downstreamDefectCanonicalIds.length > 0 && (
								<div className="space-y-1 text-2xs">
									<div className="font-semibold" style={{ color: errorText }}>
										Downstream Defect Receipts:
									</div>
									<ul className="space-y-0.5 font-mono">
										{selectedCell.downstreamDefectCanonicalIds.slice(0, 5).map((id) => (
											<li key={id} className="truncate" style={{ color: theme.colors.textDim }}>
												{sanitizeBoardDisplayText(id)}
											</li>
										))}
									</ul>
									{selectedCell.downstreamDefectCanonicalIds.length > 5 && (
										<div className="text-2xs" style={{ color: theme.colors.textDim }}>
											+{selectedCell.downstreamDefectCanonicalIds.length - 5} more receipts
										</div>
									)}
								</div>
							)}

							<div className="flex flex-wrap items-center gap-2 pt-1">
								{banterEnabled && onSendToWatercooler && (
									<button
										type="button"
										onClick={() =>
											onSendToWatercooler(
												selectedCell.writerPersonaId,
												selectedCell.verifierPersonaId
											)
										}
										className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-chemistry-watercooler-roast-btn"
									>
										<Flame className="w-3 h-3" style={{ color: warningColor }} aria-hidden="true" />
										Send to Watercooler (Roast / PIP)
									</button>
								)}
								{onSelectPersona && (
									<button
										type="button"
										onClick={() => onSelectPersona(selectedCell.writerPersonaId)}
										className="text-2xs underline cursor-pointer"
										style={{ color: accentText }}
									>
										Inspect Writer Dossier
									</button>
								)}
							</div>
						</aside>
					)}
				</div>
			)}
		</div>
	);
}
