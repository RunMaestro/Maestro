/**
 * CrewTrophyCase - Evidence-Grounded Personal Records & Milestones inside `CrewDossierView`
 * (Phase 7D / Feature #8).
 *
 * Hard Invariants:
 * - Up to 5 canonical receipt-backed milestones (zero XP, zero confetti, zero participation trophies).
 * - Strictly audited Tier A evidence only (never mixes Non-VV Manager Kudos).
 * - Declarative React JSX `<svg>` geometric emblems colored strictly via `theme.colors.*` /
 *   `COLORBLIND_STATUS_COLORS` (zero hardcoded hexes, zero raw HTML injection, zero em/en dashes).
 * - Explicit calm empty state when unearned; clickable receipt links on unlocked records.
 */

import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewTrophyCase as CrewTrophyCaseData,
	CrewTrophyId,
} from '../../../shared/crew/types';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewTrophyCaseProps {
	theme: Theme;
	colorBlindMode: boolean;
	trophyCase: CrewTrophyCaseData | null;
	loading?: boolean;
	onInspectReceipt?: (receiptId: string, trophyId: CrewTrophyId) => void;
}

/** Crisp 24x24 declarative geometric SVG emblem per canonical milestone (zero hardcoded hexes). */
function TrophyEmblemSvg({
	trophyId,
	strokeColor,
}: {
	trophyId: CrewTrophyId;
	strokeColor: string;
}) {
	return (
		<svg
			width={24}
			height={24}
			viewBox="0 0 24 24"
			fill="none"
			stroke={strokeColor}
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			{trophyId === 'clean_sweep_streak' && (
				<>
					<circle cx="12" cy="12" r="9" />
					<path d="M8.5 12.5L11 15L16 9.5" />
				</>
			)}
			{trophyId === 'cache_whisperer' && (
				<>
					<polygon points="12 3 20 8 12 13 4 8 12 3" />
					<polyline points="4 12.5 12 17.5 20 12.5" />
					<polyline points="4 16.5 12 21.5 20 16.5" />
				</>
			)}
			{trophyId === 'shield_wall' && (
				<>
					<path d="M12 3L19 6V12C19 16.5 15.8 19.8 12 21C8.2 19.8 5 16.5 5 12V6L12 3Z" />
					<path d="M9.5 12L11.2 13.8L14.8 10" />
				</>
			)}
			{trophyId === 'bloat_slayer' && (
				<>
					<polygon points="12 2 21 12 12 22 3 12 12 2" />
					<line x1="8" y1="12" x2="16" y2="12" />
				</>
			)}
			{trophyId === 'personal_best_yield' && (
				<>
					<polyline points="4 18 9 12 13 15 20 6" />
					<polyline points="15 6 20 6 20 11" />
				</>
			)}
		</svg>
	);
}

export function CrewTrophyCase({
	theme,
	colorBlindMode,
	trophyCase,
	loading = false,
	onInspectReceipt,
}: CrewTrophyCaseProps) {
	const unlockedRecords = (trophyCase?.trophies ?? []).filter(
		(t) => t.unlocked && t.proofIds.length > 0
	);
	const [expanded, setExpanded] = useState(unlockedRecords.length > 0);
	const [selectedReceiptId, setSelectedReceiptId] = useState<string | null>(null);
	const userToggledRef = useRef(false);
	const prevPersonaIdRef = useRef<string | null>(trophyCase?.personaId ?? null);

	// Expand cleanly once async trophies load, and reset toggle state when switching personas.
	useEffect(() => {
		const nextPersonaId = trophyCase?.personaId ?? null;
		if (prevPersonaIdRef.current !== nextPersonaId) {
			prevPersonaIdRef.current = nextPersonaId;
			userToggledRef.current = false;
			setSelectedReceiptId(null);
			setExpanded(unlockedRecords.length > 0);
			return;
		}
		if (!userToggledRef.current && unlockedRecords.length > 0 && !expanded) {
			setExpanded(true);
		}
	}, [trophyCase?.personaId, unlockedRecords.length, expanded]);

	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const accentColor = getCrewSemanticColor('accent', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	const handleReceiptClick = (receiptId: string, trophyId: CrewTrophyId) => {
		setSelectedReceiptId(receiptId);
		onInspectReceipt?.(receiptId, trophyId);
	};

	return (
		<section
			aria-label="Personal Records and Milestones"
			className="rounded-lg border p-3.5 space-y-2.5"
			style={{
				backgroundColor: theme.colors.bgSidebar,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-trophy-case"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<button
					type="button"
					onClick={() => {
						userToggledRef.current = true;
						setExpanded((prev) => !prev);
					}}
					className="inline-flex items-center gap-1.5 text-left cursor-pointer"
					aria-expanded={expanded}
					data-testid="crew-trophy-case-toggle"
				>
					{expanded ? (
						<ChevronDown
							className="w-3.5 h-3.5"
							style={{ color: theme.colors.textDim }}
							aria-hidden="true"
						/>
					) : (
						<ChevronRight
							className="w-3.5 h-3.5"
							style={{ color: theme.colors.textDim }}
							aria-hidden="true"
						/>
					)}
					<h3
						className="text-xs font-semibold uppercase tracking-wide"
						style={{ color: theme.colors.textDim }}
					>
						Personal Records & Milestones
					</h3>
				</button>

				<span
					className="text-2xs tabular-nums px-2 py-0.5 rounded border"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: unlockedRecords.length > 0 ? successColor : theme.colors.border,
						color: unlockedRecords.length > 0 ? successText : theme.colors.textDim,
					}}
					data-testid="crew-trophy-unlocked-count"
				>
					{unlockedRecords.length}/{trophyCase?.totalCount ?? 5} Verified Records
				</span>
			</div>

			{loading && !trophyCase ? (
				<div className="text-xs py-2" style={{ color: theme.colors.textDim }}>
					Evaluating audited receipts...
				</div>
			) : unlockedRecords.length === 0 ? (
				<div
					className="text-xs rounded border px-3 py-2"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-trophy-empty-state"
				>
					No verified personal records unlocked yet. Milestones unlock only from verified ledger
					receipts (no participation trophies or XP).
				</div>
			) : expanded ? (
				<div className="space-y-2">
					<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
						{unlockedRecords.map((record) => {
							const primaryReceipt = record.winningCanonicalId ?? record.proofIds[0];
							return (
								<div
									key={record.trophyId}
									className="rounded-lg border p-3 flex flex-col justify-between gap-2"
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
									}}
									data-testid={`crew-trophy-card-${record.trophyId}`}
								>
									<div className="flex items-start gap-2.5">
										<TrophyEmblemSvg
											trophyId={record.trophyId}
											strokeColor={
												record.trophyId === 'shield_wall' ||
												record.trophyId === 'clean_sweep_streak'
													? successColor
													: accentColor
											}
										/>
										<div className="min-w-0 space-y-0.5">
											<div
												className="text-xs font-semibold truncate"
												style={{ color: theme.colors.textMain }}
											>
												{sanitizeBoardDisplayText(record.title)}
											</div>
											<div
												className="text-2xs tabular-nums"
												style={{ color: theme.colors.textDim }}
											>
												{sanitizeBoardDisplayText(record.summaryLine)}
											</div>
										</div>
									</div>

									<div
										className="flex items-center justify-between gap-2 pt-1.5 border-t text-2xs"
										style={{ borderColor: theme.colors.border }}
									>
										<span className="tabular-nums" style={{ color: theme.colors.textDim }}>
											{record.totalQualifyingReceipts} receipt
											{record.totalQualifyingReceipts === 1 ? '' : 's'}
										</span>

										{primaryReceipt && (
											<button
												type="button"
												onClick={() => handleReceiptClick(primaryReceipt, record.trophyId)}
												className="inline-flex items-center gap-1 font-medium cursor-pointer hover:underline"
												style={{ color: accentText }}
												data-testid={`crew-trophy-receipt-${record.trophyId}`}
											>
												<span>Receipt</span>
												<ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
											</button>
										)}
									</div>
								</div>
							);
						})}
					</div>

					{selectedReceiptId && (
						<div
							className="flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-2xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-trophy-selected-receipt"
						>
							<span className="font-mono truncate">
								Verified Receipt: {sanitizeBoardDisplayText(selectedReceiptId)}
							</span>
							<button
								type="button"
								onClick={() => setSelectedReceiptId(null)}
								className="underline cursor-pointer shrink-0"
								style={{ color: theme.colors.textDim }}
							>
								Dismiss
							</button>
						</div>
					)}
				</div>
			) : null}
		</section>
	);
}
