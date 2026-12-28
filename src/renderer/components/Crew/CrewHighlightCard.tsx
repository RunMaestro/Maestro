/**
 * CrewHighlightCard - 5-Horizon Most Important Contribution Spotlight.
 *
 * Implements:
 * - Segmented `1D | 1W | 1M | 1Q | 1Y` selector + `Rolling | Calendar` mode toggle.
 * - Left 3px accent rail (`theme.colors.accent`).
 * - Winning effort title, executive summary, CIS score + weight profile badge, VV awarded
 *   (or explicit `Board Approved (Unscored VV)` badge when unscored).
 * - Expandable verifiable evidence receipt drawer (`effortTitle`, basename `projectName`,
 *   run/board post/commit references) and expandable `#2` / `#3` runners-up with `Pin as Top`.
 * - Opt-in `Polish Summary (AI)` button clearly displaying `$0 Deterministic` vs `Cached AI`.
 * - Honest `No Verified Activity` (with 1-click jump to `nearestVerifiedHorizon`) and
 *   `Unverified Activity Only` states (never fabricating VV).
 */

import { useState } from 'react';
import {
	Award,
	ChevronDown,
	ChevronRight,
	FileCheck2,
	Pin,
	PinOff,
	RefreshCw,
	Sparkles,
	AlertCircle,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewWindowMode,
} from '../../../shared/crew/types';
import {
	CREW_CONTRIBUTION_HORIZONS,
	CREW_HORIZON_SHORT_LABELS,
} from '../../../shared/crew/constants';
import { formatTokensCompact } from '../../../shared/formatters';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Spinner } from '../ui/Spinner';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewHighlightCardProps {
	theme: Theme;
	colorBlindMode: boolean;
	personaDisplayName: string;
	horizon: CrewContributionHorizon;
	onHorizonChange: (horizon: CrewContributionHorizon) => void;
	windowMode: CrewWindowMode;
	onWindowModeChange: (mode: CrewWindowMode) => void;
	highlights: Partial<Record<CrewContributionHorizon, CrewContributionHighlight>>;
	onPinCandidate?: (horizon: CrewContributionHorizon, candidateId: string | null) => void;
	onRefreshHighlight?: (horizon: CrewContributionHorizon, ai: boolean) => Promise<void> | void;
	aiPolishEnabled?: boolean;
}

const HORIZON_FULL_LABELS: Record<CrewContributionHorizon, string> = {
	day: 'Last 24 Hours',
	week: 'Last 7 Days',
	month: 'Last 30 Days',
	quarter: 'Last Quarter',
	year: 'Last Year',
};

export function CrewHighlightCard({
	theme,
	colorBlindMode,
	personaDisplayName,
	horizon,
	onHorizonChange,
	windowMode,
	onWindowModeChange,
	highlights,
	onPinCandidate,
	onRefreshHighlight,
	aiPolishEnabled = false,
}: CrewHighlightCardProps) {
	const [receiptOpen, setReceiptOpen] = useState(false);
	const [runnersUpOpen, setRunnersUpOpen] = useState(false);
	const [refreshingMode, setRefreshingMode] = useState<'deterministic' | 'ai' | null>(null);

	const rawHighlight = highlights[horizon] ?? null;
	// Reject spotlight results belonging to a different window mode (e.g. a Rolling
	// result while Calendar is selected) so stale data and pin actions are hidden.
	const activeHighlight =
		rawHighlight && (!rawHighlight.windowMode || rawHighlight.windowMode === windowMode)
			? rawHighlight
			: null;

	const handleRefresh = async (ai: boolean) => {
		if (!onRefreshHighlight || refreshingMode) return;
		setRefreshingMode(ai ? 'ai' : 'deterministic');
		try {
			await onRefreshHighlight(horizon, ai);
		} finally {
			setRefreshingMode(null);
		}
	};

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	return (
		<section
			aria-label="Most Important Contribution Spotlight"
			className="rounded-lg border overflow-hidden"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
				borderLeftWidth: 3,
				borderLeftColor: theme.colors.accent,
			}}
			data-testid="crew-highlight-card"
		>
			{/* Header bar with 1D | 1W | 1M | 1Q | 1Y and Rolling | Calendar controls */}
			<div
				className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 border-b"
				style={{ borderColor: theme.colors.border }}
			>
				<div className="flex items-center gap-2">
					<Award
						className="w-4 h-4 shrink-0"
						style={{ color: theme.colors.accent }}
						aria-hidden="true"
					/>
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textMain }}
					>
						Most Important Contribution
					</h3>
				</div>

				<div className="flex flex-wrap items-center gap-2">
					<SegmentedControl<CrewContributionHorizon>
						value={horizon}
						onChange={onHorizonChange}
						theme={theme}
						ariaLabel="Contribution time horizon"
						testId="crew-highlight-horizon"
						options={CREW_CONTRIBUTION_HORIZONS.map((h) => ({
							value: h,
							label: CREW_HORIZON_SHORT_LABELS[h],
							title: HORIZON_FULL_LABELS[h],
						}))}
					/>

					<SegmentedControl<CrewWindowMode>
						value={windowMode}
						onChange={onWindowModeChange}
						theme={theme}
						ariaLabel="Contribution window mode"
						testId="crew-highlight-window-mode"
						options={[
							{ value: 'rolling', label: 'Rolling' },
							{ value: 'calendar', label: 'Calendar' },
						]}
					/>
				</div>
			</div>

			{/* Body */}
			<div className="p-3.5 space-y-3">
				{!activeHighlight || activeHighlight.status === 'no_activity' ? (
					<div className="space-y-2 py-1" data-testid="crew-highlight-empty">
						<div
							className="flex items-center gap-2 text-xs font-semibold"
							style={{ color: theme.colors.textMain }}
						>
							<AlertCircle
								className="w-3.5 h-3.5"
								style={{ color: theme.colors.textDim }}
								aria-hidden="true"
							/>
							<span>No Verified Activity ({CREW_HORIZON_SHORT_LABELS[horizon]})</span>
						</div>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							No verified contributions were recorded for {personaDisplayName} in{' '}
							{HORIZON_FULL_LABELS[horizon].toLowerCase()}.
						</p>
						{activeHighlight?.nearestVerifiedHorizon && (
							<button
								type="button"
								onClick={() => onHorizonChange(activeHighlight.nearestVerifiedHorizon!)}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.accent,
									color: accentText,
								}}
								data-testid="crew-highlight-nearest-btn"
							>
								View Top Contribution in{' '}
								{CREW_HORIZON_SHORT_LABELS[activeHighlight.nearestVerifiedHorizon]}
							</button>
						)}
					</div>
				) : activeHighlight.status === 'unverified_activity_only' ? (
					<div className="space-y-2 py-1" data-testid="crew-highlight-unverified">
						<div
							className="flex items-center gap-2 text-xs font-semibold"
							style={{ color: warningText }}
						>
							<AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
							<span>Unverified Activity Only ({CREW_HORIZON_SHORT_LABELS[horizon]})</span>
						</div>
						<p className="text-xs" style={{ color: theme.colors.textDim }}>
							{personaDisplayName} logged {activeHighlight.unverifiedRunsCount} unverified runs (
							{formatTokensCompact(activeHighlight.unverifiedTokens)} tokens) in this window, but
							zero runs cleared a verified acceptance gate (0.0 Audited VV).
						</p>
						{activeHighlight.nearestVerifiedHorizon && (
							<button
								type="button"
								onClick={() => onHorizonChange(activeHighlight.nearestVerifiedHorizon!)}
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.accent,
									color: accentText,
								}}
								data-testid="crew-highlight-nearest-btn"
							>
								Jump to Verified Window (
								{CREW_HORIZON_SHORT_LABELS[activeHighlight.nearestVerifiedHorizon]})
							</button>
						)}
					</div>
				) : (
					<div className="space-y-2.5" data-testid="crew-highlight-populated">
						{/* Top metadata badges */}
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-1.5 min-w-0">
								<span
									className="text-2xs font-semibold px-1.5 py-0.5 rounded border"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: activeHighlight.pinned ? theme.colors.accent : theme.colors.border,
										color: activeHighlight.pinned ? accentText : theme.colors.textMain,
									}}
									data-testid="crew-highlight-source-badge"
								>
									{activeHighlight.pinned ? 'Pinned by You' : 'Maestro Pick'}
								</span>

								{activeHighlight.effortTitle && (
									<span
										className="text-xs font-semibold truncate"
										style={{ color: theme.colors.textMain }}
									>
										{sanitizeBoardDisplayText(activeHighlight.effortTitle)}
									</span>
								)}

								{activeHighlight.cisScore !== null && (
									<span
										className="text-2xs tabular-nums px-1.5 py-0.5 rounded border"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
										data-testid="crew-highlight-cis"
									>
										CIS {activeHighlight.cisScore.toFixed(1)}
										{activeHighlight.weightProfile
											? ` · ${activeHighlight.weightProfile === 'gate_specialist' ? 'Gate Specialist' : 'Standard Delivery'}`
											: ''}
									</span>
								)}

								<span
									className="text-2xs px-1.5 py-0.5 rounded border"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textDim,
									}}
									data-testid="crew-highlight-narrative-badge"
								>
									{activeHighlight.narrativeSource === 'ai_cached'
										? `Cached AI${activeHighlight.aiModelUsed ? ` (${activeHighlight.aiModelUsed})` : ''}`
										: '$0 Deterministic'}
								</span>
							</div>

							<div className="flex items-center gap-1.5">
								{activeHighlight.receipt?.vvTier === 'unscored_board_approved' ? (
									<span
										className="text-2xs font-semibold px-2 py-0.5 rounded border"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: warningColor,
											color: warningText,
										}}
										data-testid="crew-highlight-vv-badge"
									>
										Board Approved (Unscored VV)
									</span>
								) : (
									<span
										className="text-2xs font-semibold tabular-nums px-2 py-0.5 rounded border"
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: successColor,
											color: successText,
										}}
										data-testid="crew-highlight-vv-badge"
									>
										+{(activeHighlight.receipt?.vvAwarded ?? 0).toFixed(1)} VV
									</span>
								)}
							</div>
						</div>

						{/* Executive summary & why it mattered */}
						<div className="space-y-1">
							<p className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								{sanitizeBoardDisplayText(activeHighlight.title)}
							</p>
							<p className="text-xs leading-relaxed" style={{ color: theme.colors.textMain }}>
								{sanitizeBoardDisplayText(activeHighlight.summary)}
							</p>
							{activeHighlight.whyItMattered && (
								<p className="text-xs" style={{ color: theme.colors.textDim }}>
									{sanitizeBoardDisplayText(activeHighlight.whyItMattered)}
								</p>
							)}
						</div>

						{/* Action controls row */}
						<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
							<div className="flex flex-wrap items-center gap-2">
								{activeHighlight.receipt && (
									<button
										type="button"
										onClick={() => setReceiptOpen((prev) => !prev)}
										aria-expanded={receiptOpen}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-highlight-receipt-toggle"
									>
										{receiptOpen ? (
											<ChevronDown className="w-3 h-3" aria-hidden="true" />
										) : (
											<ChevronRight className="w-3 h-3" aria-hidden="true" />
										)}
										<FileCheck2 className="w-3 h-3" aria-hidden="true" />
										Evidence Receipt
									</button>
								)}

								{activeHighlight.runnersUp.length > 0 && (
									<button
										type="button"
										onClick={() => setRunnersUpOpen((prev) => !prev)}
										aria-expanded={runnersUpOpen}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-highlight-runnersup-toggle"
									>
										{runnersUpOpen ? (
											<ChevronDown className="w-3 h-3" aria-hidden="true" />
										) : (
											<ChevronRight className="w-3 h-3" aria-hidden="true" />
										)}
										Runners-Up ({activeHighlight.runnersUp.map((r) => `#${r.rank}`).join(', ')})
									</button>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-1.5">
								{onPinCandidate && activeHighlight.candidateId && (
									<button
										type="button"
										onClick={() =>
											onPinCandidate(
												horizon,
												activeHighlight.pinned ? null : activeHighlight.candidateId
											)
										}
										className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: activeHighlight.pinned
												? theme.colors.accent
												: theme.colors.border,
											color: activeHighlight.pinned
												? getCrewSemanticTextColor('accent', theme, colorBlindMode)
												: theme.colors.textMain,
										}}
										data-testid="crew-highlight-pin-btn"
									>
										{activeHighlight.pinned ? (
											<>
												<PinOff className="w-3 h-3" aria-hidden="true" />
												Unpin
											</>
										) : (
											<>
												<Pin className="w-3 h-3" aria-hidden="true" />
												Pin as Top
											</>
										)}
									</button>
								)}

								{onRefreshHighlight && (
									<>
										<button
											type="button"
											onClick={() => void handleRefresh(false)}
											disabled={refreshingMode !== null}
											className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs disabled:opacity-50"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
											title="Re-evaluate deterministic impact ranking ($0)"
											data-testid="crew-highlight-reeval-btn"
										>
											{refreshingMode === 'deterministic' ? (
												<Spinner size={12} color={theme.colors.accent} />
											) : (
												<RefreshCw className="w-3 h-3" aria-hidden="true" />
											)}
											Re-evaluate
										</button>

										<button
											type="button"
											onClick={() => void handleRefresh(true)}
											disabled={refreshingMode !== null || !aiPolishEnabled}
											className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs disabled:opacity-50"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}}
											title={
												aiPolishEnabled
													? 'Opt-in cached zero-tool AI summary polish'
													: 'Enable AI Spotlight Polish in Settings -> Encore -> Maestro Crew to use'
											}
											data-testid="crew-highlight-ai-polish-btn"
										>
											{refreshingMode === 'ai' ? (
												<Spinner size={12} color={theme.colors.accent} />
											) : (
												<Sparkles className="w-3 h-3" aria-hidden="true" />
											)}
											Polish Summary (AI)
										</button>
									</>
								)}
							</div>
						</div>

						{/* Verifiable Evidence Receipt Drawer */}
						{receiptOpen && activeHighlight.receipt && (
							<div
								className="rounded border p-2.5 text-2xs space-y-1.5"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
								data-testid="crew-highlight-receipt-drawer"
							>
								<div
									className="flex flex-wrap gap-3 font-mono"
									style={{ color: theme.colors.textDim }}
								>
									<span>
										Effort: {sanitizeBoardDisplayText(activeHighlight.receipt.effortTitle)}
									</span>
									<span>
										Workspace: {sanitizeBoardDisplayText(activeHighlight.receipt.projectName)}
									</span>
									<span>Tier: {activeHighlight.receipt.sourceTier}</span>
									{activeHighlight.receipt.runId && (
										<span>Run: {activeHighlight.receipt.runId}</span>
									)}
									{activeHighlight.receipt.flashmobSlug && (
										<span>
											Board: {sanitizeBoardDisplayText(activeHighlight.receipt.flashmobSlug)}
											{activeHighlight.receipt.postNumber !== null
												? ` #${activeHighlight.receipt.postNumber}`
												: ''}
										</span>
									)}
									{activeHighlight.receipt.commitSha && (
										<span>Commit: {activeHighlight.receipt.commitSha.slice(0, 10)}</span>
									)}
								</div>
								{activeHighlight.receipt.evidenceSnippet && (
									<p className="text-xs" style={{ color: theme.colors.textMain }}>
										{sanitizeBoardDisplayText(activeHighlight.receipt.evidenceSnippet)}
									</p>
								)}
							</div>
						)}

						{/* Expandable #2 and #3 Runners-Up Drawer */}
						{runnersUpOpen && activeHighlight.runnersUp.length > 0 && (
							<div
								className="rounded border divide-y"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
								data-testid="crew-highlight-runnersup-drawer"
							>
								{activeHighlight.runnersUp.map((runner) => (
									<div
										key={runner.candidateId}
										className="flex flex-wrap items-center justify-between gap-2 p-2.5 text-xs"
										style={{ borderColor: theme.colors.border }}
										data-testid={`crew-highlight-runner-${runner.rank}`}
									>
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-2">
												<span
													className="font-mono text-2xs font-bold"
													style={{ color: theme.colors.textDim }}
												>
													#{runner.rank}
												</span>
												<span
													className="font-medium truncate"
													style={{ color: theme.colors.textMain }}
												>
													{sanitizeBoardDisplayText(runner.title)}
												</span>
											</div>
											<div
												className="text-2xs tabular-nums mt-0.5"
												style={{ color: theme.colors.textDim }}
											>
												CIS {runner.cisScore.toFixed(1)} · +{runner.vvAwarded.toFixed(1)} VV ·{' '}
												{sanitizeBoardDisplayText(runner.receipt.projectName)}
											</div>
										</div>
										{onPinCandidate && (
											<button
												type="button"
												onClick={() => onPinCandidate(horizon, runner.candidateId)}
												className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium"
												style={{
													backgroundColor: theme.colors.bgActivity,
													borderColor: theme.colors.border,
													color: theme.colors.textMain,
												}}
												data-testid={`crew-highlight-pin-runner-${runner.rank}`}
											>
												<Pin className="w-3 h-3" aria-hidden="true" />
												Pin as Top
											</button>
										)}
									</div>
								))}
							</div>
						)}
					</div>
				)}
			</div>
		</section>
	);
}
