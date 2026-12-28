/**
 * CrewWorkDistributionBar - Interactive stacked proportional workload distribution strip.
 *
 * Sits directly between the Choreography Stage and the Transactions & Actions feed.
 * Displays each active persona's real share of actions (and optionally Tokens / VV when
 * real non-zero telemetry exists) using deterministic WCAG AA roster color tokens.
 * Clicking any bar segment or legend pill solos/filters that persona; clicking again
 * clears back to `All Crew`.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (strictly `theme.colors.*` + `getCrewPersonaTokens`).
 * - Zero raw HTML injection (declarative React text nodes only).
 * - Never fabricates token/VV metrics when zero.
 */

import { useState } from 'react';
import { BarChart3, X } from 'lucide-react';
import type { Theme } from '../../types';
import { AA_CONTRAST, readableTextOn } from '../../../shared/colorContrast';
import { formatTokensCompact } from '../../../shared/formatters';
import { CrewPersonaGlyph, getCrewPersonaTokens, sanitizeBoardDisplayText } from './crewTheme';
import type { CrewWorkloadMetric, CrewWorkloadShare } from './crewChoreography';

export interface CrewWorkDistributionBarProps {
	theme: Theme;
	colorBlindMode: boolean;
	shares: readonly CrewWorkloadShare[];
	hasTokenOrVvMetrics: boolean;
	totalActionCount: number;
	totalTokens: number;
	totalVvProduced: number;
	selectedParticipantId: string | null;
	hoveredParticipantId?: string | null;
	onSelectParticipant: (participantId: string | null) => void;
	onHoverParticipant?: (participantId: string | null) => void;
}

function formatSharePct(pct: number): string {
	return `${Math.round(pct)}%`;
}

export function CrewWorkDistributionBar({
	theme,
	colorBlindMode,
	shares,
	hasTokenOrVvMetrics,
	totalActionCount,
	totalTokens,
	totalVvProduced,
	selectedParticipantId,
	hoveredParticipantId = null,
	onSelectParticipant,
	onHoverParticipant,
}: CrewWorkDistributionBarProps) {
	const [metric, setMetric] = useState<CrewWorkloadMetric>('actions');
	const activeMetric: CrewWorkloadMetric =
		metric === 'tokens_vv' && hasTokenOrVvMetrics ? 'tokens_vv' : 'actions';

	const activeAccentText = readableTextOn(
		theme.colors.accent,
		[theme.colors.accentDim, theme.colors.bgSidebar],
		AA_CONTRAST
	);

	if (shares.length === 0) {
		return null;
	}

	const getShareValue = (share: CrewWorkloadShare): number =>
		activeMetric === 'tokens_vv' ? share.tokensVvScore : share.actionCount;

	const getSharePct = (share: CrewWorkloadShare): number =>
		activeMetric === 'tokens_vv' ? share.tokensVvPct : share.actionPct;

	const formatShareValue = (share: CrewWorkloadShare): string => {
		if (activeMetric === 'tokens_vv') {
			if (totalTokens > 0) {
				const base = `${formatTokensCompact(share.tokensTotal)} tok`;
				return share.vvProduced > 0 ? `${base} · +${share.vvProduced} VV` : base;
			}
			return `+${share.vvProduced} VV`;
		}
		return `${share.actionCount}`;
	};

	const visibleBarShares = shares.filter((s) => getShareValue(s) > 0);
	const totalSummaryLabel =
		activeMetric === 'tokens_vv'
			? totalTokens > 0
				? `${formatTokensCompact(totalTokens)} tok${totalVvProduced > 0 ? ` · +${totalVvProduced} VV` : ''}`
				: `+${totalVvProduced} VV`
			: `${totalActionCount} action${totalActionCount === 1 ? '' : 's'}`;

	return (
		<section
			aria-label="Crew workload distribution"
			className="rounded-lg border p-2.5 space-y-2"
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-work-distribution-bar"
		>
			<div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
				<div className="flex items-center gap-2 min-w-0">
					<span
						className="font-semibold uppercase tracking-wide inline-flex items-center gap-1"
						style={{ color: theme.colors.textDim }}
					>
						<BarChart3 className="w-3 h-3 shrink-0" aria-hidden="true" />
						Work Distribution
					</span>
					<span
						className="tabular-nums font-medium"
						style={{ color: theme.colors.textMain }}
						data-testid="crew-workload-total-label"
					>
						{totalSummaryLabel}
					</span>
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{hasTokenOrVvMetrics && (
						<div
							className="inline-flex items-center rounded border p-0.5"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
							role="group"
							aria-label="Workload distribution metric"
							data-testid="crew-workload-metric-switcher"
						>
							<button
								type="button"
								onClick={() => setMetric('actions')}
								aria-pressed={activeMetric === 'actions'}
								className="px-2 py-0.5 rounded text-2xs font-medium cursor-pointer"
								style={{
									backgroundColor:
										activeMetric === 'actions' ? theme.colors.accentDim : 'transparent',
									color: activeMetric === 'actions' ? activeAccentText : theme.colors.textDim,
								}}
								data-testid="crew-workload-metric-actions"
							>
								By Actions
							</button>
							<button
								type="button"
								onClick={() => setMetric('tokens_vv')}
								aria-pressed={activeMetric === 'tokens_vv'}
								className="px-2 py-0.5 rounded text-2xs font-medium cursor-pointer"
								style={{
									backgroundColor:
										activeMetric === 'tokens_vv' ? theme.colors.accentDim : 'transparent',
									color: activeMetric === 'tokens_vv' ? activeAccentText : theme.colors.textDim,
								}}
								data-testid="crew-workload-metric-tokens-vv"
							>
								By Tokens / VV
							</button>
						</div>
					)}

					{selectedParticipantId && (
						<button
							type="button"
							onClick={() => onSelectParticipant(null)}
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-workload-clear-filter"
						>
							<span>All Crew</span>
							<X className="w-2.5 h-2.5" aria-hidden="true" />
						</button>
					)}
				</div>
			</div>

			{/* Stacked horizontal proportional bar */}
			<div
				className="h-3 rounded-full overflow-hidden flex gap-0.5"
				style={{ backgroundColor: theme.colors.bgSidebar }}
				role="group"
				aria-label="Proportional persona workload bar"
				data-testid="crew-workload-stacked-bar"
			>
				{visibleBarShares.map((share) => {
					const tokens = getCrewPersonaTokens(
						share.personaId ?? share.participantId,
						theme,
						colorBlindMode
					);
					const pct = getSharePct(share);
					const isSelected = selectedParticipantId === share.participantId;
					const isDimmed =
						(selectedParticipantId !== null && !isSelected) ||
						(hoveredParticipantId !== null && hoveredParticipantId !== share.participantId);
					const safeName = sanitizeBoardDisplayText(share.displayName);
					const valText = formatShareValue(share);

					return (
						<button
							key={share.participantId}
							type="button"
							onClick={() => onSelectParticipant(isSelected ? null : share.participantId)}
							onMouseEnter={() => onHoverParticipant?.(share.participantId)}
							onMouseLeave={() => onHoverParticipant?.(null)}
							aria-pressed={isSelected}
							aria-label={`Filter by ${safeName}: ${valText} (${formatSharePct(pct)})`}
							title={`${safeName} · ${valText} (${formatSharePct(pct)})`}
							className="h-full transition-opacity cursor-pointer focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px]"
							style={{
								width: `${Math.max(pct, 2)}%`,
								backgroundColor: tokens.solid,
								opacity: isDimmed ? 0.3 : 1,
							}}
							data-testid={`crew-workload-segment-${share.participantId}`}
							data-share-pct={pct}
						/>
					);
				})}
			</div>

			{/* Clickable Persona Filter Pills */}
			<div
				className="flex flex-wrap items-center gap-1.5"
				role="group"
				aria-label="Filter transactions by persona"
				data-testid="crew-workload-pills"
			>
				<button
					type="button"
					onClick={() => onSelectParticipant(null)}
					aria-pressed={selectedParticipantId === null}
					className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-2xs font-medium tabular-nums cursor-pointer"
					style={{
						backgroundColor:
							selectedParticipantId === null ? theme.colors.accentDim : theme.colors.bgSidebar,
						borderColor: selectedParticipantId === null ? theme.colors.accent : theme.colors.border,
						color: selectedParticipantId === null ? activeAccentText : theme.colors.textDim,
					}}
					data-testid="crew-workload-pill-all"
				>
					<span>All Crew</span>
					<span>· {totalActionCount}</span>
				</button>

				{shares.map((share) => {
					const tokens = getCrewPersonaTokens(
						share.personaId ?? share.participantId,
						theme,
						colorBlindMode
					);
					const pct = getSharePct(share);
					const isSelected = selectedParticipantId === share.participantId;
					const isHovered = hoveredParticipantId === share.participantId;
					const safeName = sanitizeBoardDisplayText(share.displayName);
					const valText = formatShareValue(share);

					return (
						<button
							key={share.participantId}
							type="button"
							onClick={() => onSelectParticipant(isSelected ? null : share.participantId)}
							onMouseEnter={() => onHoverParticipant?.(share.participantId)}
							onMouseLeave={() => onHoverParticipant?.(null)}
							aria-pressed={isSelected}
							title={`${safeName} · ${valText} (${formatSharePct(pct)})`}
							className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-2xs font-medium tabular-nums transition-colors cursor-pointer max-w-full"
							style={{
								backgroundColor: isSelected || isHovered ? tokens.tint : theme.colors.bgSidebar,
								borderColor: isSelected || isHovered ? tokens.solid : tokens.border,
								color: isSelected ? tokens.text : theme.colors.textMain,
							}}
							data-testid={`crew-workload-pill-${share.participantId}`}
						>
							{colorBlindMode ? (
								<CrewPersonaGlyph kind={tokens.glyphKind} color={tokens.solid} size={9} />
							) : (
								<span
									className="w-2 h-2 rounded-full shrink-0"
									style={{ backgroundColor: tokens.solid }}
									aria-hidden="true"
								/>
							)}
							<span className="truncate max-w-28">{safeName}</span>
							<span style={{ color: isSelected ? tokens.text : theme.colors.textDim }}>
								· {valText} ({formatSharePct(pct)})
							</span>
						</button>
					);
				})}
			</div>
		</section>
	);
}
