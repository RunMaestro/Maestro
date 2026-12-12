/**
 * CrewTransactionsFeed - Unified, color-coded Crew Transactions & Actions feed.
 *
 * Displays all Crew tool invocations and FlashMob board handoffs in one deterministic
 * stream (`All Crew` default) OR filtered to a single persona. Every row carries:
 * - Full-height `3.5px` left roster-color rail (`tokens.solid`, wrapping the expanded drawer).
 * - Color-coded `CrewPersonaBadge` (or dual-colored `CrewHandoffPill` `[From] -> [To]` when
 *   sender and receiver differ).
 * - Semantic status icon (`CheckCircle2` / `Loader2` / `AlertTriangle`), wire tag badge or
 *   tool verb, monospace target with tooltip, right-aligned `tabular-nums` time/step, and
 *   expandable detail drawer (zero dead-end truncations).
 * - Bidirectional hover/select sync with the Choreography Stage above.
 *
 * Hard invariants:
 * - Zero hardcoded hex colors (strictly `theme.colors.*` + `getCrewPersonaTokens` + `getCrewSemanticColor`).
 * - Zero raw HTML injection (declarative React text nodes only).
 * - Never fabricates timestamps for timeless board.md steps (`timestampMs: null`).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
	AlertTriangle,
	ArrowRight,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Loader2,
	MessageSquare,
	ShieldCheck,
	Wrench,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { formatRelativeTime } from '../../../shared/formatters';
import {
	CrewPersonaBadge,
	getCrewPersonaTokens,
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';
import type { CrewChoreographyBeat, CrewChoreographyParticipant } from './crewChoreography';

export interface CrewHandoffPillProps {
	fromPersonaId: string | null;
	fromParticipantId: string | null;
	fromDisplayName: string;
	fromAvatarDataUrl?: string | null;
	toPersonaId: string | null;
	toParticipantId: string | null;
	toDisplayName: string | null;
	toAvatarDataUrl?: string | null;
	theme: Theme;
	colorBlindMode: boolean;
	compact?: boolean;
}

function SponsorChip({
	label,
	theme,
	compact,
}: {
	label: string;
	theme: Theme;
	compact?: boolean;
}) {
	return (
		<span
			className={`inline-flex items-center rounded border font-medium leading-none ${
				compact ? 'px-1.5 py-0.5 text-2xs' : 'px-2 py-0.5 text-xs'
			}`}
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
				color: theme.colors.textDim,
			}}
			data-testid="crew-persona-badge-user"
		>
			{sanitizeBoardDisplayText(label) || 'You'}
		</span>
	);
}

/**
 * Reusable single-persona attribution chip OR dual-colored `[From Chip] -> [To Chip]`
 * handoff pill shared across `CrewTransactionsFeed` and `CrewStageView`.
 */
export function CrewHandoffPill({
	fromPersonaId,
	fromParticipantId,
	fromDisplayName,
	fromAvatarDataUrl = null,
	toPersonaId,
	toParticipantId,
	toDisplayName,
	toAvatarDataUrl = null,
	theme,
	colorBlindMode,
	compact = false,
}: CrewHandoffPillProps) {
	const fromKey = (fromPersonaId ?? fromParticipantId ?? 'shared').toLowerCase();
	const toKey = toParticipantId ? (toPersonaId ?? toParticipantId).toLowerCase() : null;
	const isDual = Boolean(toDisplayName && toKey && toKey !== fromKey);

	const fromBadge =
		fromParticipantId === 'user' ? (
			<SponsorChip label={fromDisplayName} theme={theme} compact={compact} />
		) : (
			<CrewPersonaBadge
				personaId={fromPersonaId ?? fromParticipantId}
				displayName={fromDisplayName}
				avatarDataUrl={fromAvatarDataUrl}
				theme={theme}
				colorBlindMode={colorBlindMode}
				compact={compact}
			/>
		);

	if (!isDual || !toDisplayName) {
		return <span className="inline-flex items-center shrink-0">{fromBadge}</span>;
	}

	const toBadge =
		toParticipantId === 'user' ? (
			<SponsorChip label={toDisplayName} theme={theme} compact={compact} />
		) : (
			<CrewPersonaBadge
				personaId={toPersonaId ?? toParticipantId}
				displayName={toDisplayName}
				avatarDataUrl={toAvatarDataUrl}
				theme={theme}
				colorBlindMode={colorBlindMode}
				compact={compact}
			/>
		);

	return (
		<span
			className="inline-flex items-center gap-1 shrink-0"
			data-testid={`crew-handoff-pill-${fromKey}-to-${toKey}`}
		>
			{fromBadge}
			<ArrowRight
				className="w-3 h-3 shrink-0"
				style={{ color: theme.colors.textDim }}
				aria-hidden="true"
			/>
			{toBadge}
		</span>
	);
}

export interface CrewTransactionsFeedProps {
	theme: Theme;
	colorBlindMode: boolean;
	paused: boolean;
	beats: readonly CrewChoreographyBeat[];
	participants?: readonly CrewChoreographyParticipant[];
	/** Active participant filter (`null` = `All Crew`). */
	selectedParticipantId: string | null;
	selectedParticipantLabel?: string | null;
	onClearParticipantFilter?: () => void;
	/** Bidirectional sync callbacks with the Choreography Stage above. */
	hoveredBeatId?: string | null;
	activeBeatId?: string | null;
	hoveredParticipantId?: string | null;
	onHoverBeat?: (beatId: string | null) => void;
	onSelectBeat?: (beatId: string) => void;
	maxHeightClassName?: string;
	emptyMessage?: string;
}

function getBeatPrimaryPersonaKey(beat: CrewChoreographyBeat): string {
	if (beat.fromParticipantId === 'user' && (beat.toPersonaId || beat.toParticipantId)) {
		return (beat.toPersonaId ?? beat.toParticipantId ?? 'headhoncho').toLowerCase();
	}
	return (beat.fromPersonaId ?? beat.fromParticipantId ?? 'shared').toLowerCase();
}

function formatAttributionConfidenceLabel(
	confidence: CrewChoreographyBeat['attributionConfidence']
): string | null {
	switch (confidence) {
		case 'exact':
			return 'Exact attribution';
		case 'inferred':
			return 'Inferred from turn';
		case 'shared_tab':
			return 'Shared tab';
		default:
			return null;
	}
}

export function CrewTransactionsFeed({
	theme,
	colorBlindMode,
	paused,
	beats,
	participants = [],
	selectedParticipantId,
	selectedParticipantLabel = null,
	onClearParticipantFilter,
	hoveredBeatId = null,
	activeBeatId = null,
	hoveredParticipantId = null,
	onHoverBeat,
	onSelectBeat,
	maxHeightClassName = 'max-h-96',
	emptyMessage,
}: CrewTransactionsFeedProps) {
	const [expandedBeatIds, setExpandedBeatIds] = useState<Set<string>>(() => new Set());
	const reducedMotion =
		typeof window !== 'undefined' && typeof window.matchMedia === 'function'
			? window.matchMedia('(prefers-reduced-motion: reduce)').matches
			: false;
	const allowMotion = !paused && !reducedMotion;

	// Auto-expand a beat when selected externally (e.g. clicking a notehead/ticket on the Visual Stage)
	useEffect(() => {
		if (!activeBeatId) return;
		setExpandedBeatIds((prev) => {
			if (prev.has(activeBeatId)) return prev;
			const next = new Set(prev);
			next.add(activeBeatId);
			return next;
		});
	}, [activeBeatId]);

	const avatarByParticipantId = useMemo(() => {
		const map = new Map<string, string | null>();
		for (const p of participants) {
			map.set(p.id, p.avatarDataUrl);
			if (p.personaId) map.set(p.personaId.toLowerCase(), p.avatarDataUrl);
		}
		return map;
	}, [participants]);

	const filteredBeats = useMemo(() => {
		if (!selectedParticipantId) return beats;
		const key = selectedParticipantId.toLowerCase();
		return beats.filter((beat) => {
			const fromP = beat.fromParticipantId?.toLowerCase() ?? null;
			const fromId = beat.fromPersonaId?.toLowerCase() ?? null;
			const toP = beat.toParticipantId?.toLowerCase() ?? null;
			const toId = beat.toPersonaId?.toLowerCase() ?? null;
			return fromP === key || fromId === key || toP === key || toId === key;
		});
	}, [beats, selectedParticipantId]);

	const toggleExpanded = useCallback(
		(beatId: string) => {
			setExpandedBeatIds((prev) => {
				const next = new Set(prev);
				if (next.has(beatId)) next.delete(beatId);
				else next.add(beatId);
				return next;
			});
			onSelectBeat?.(beatId);
		},
		[onSelectBeat]
	);

	return (
		<div className="space-y-2" data-testid="crew-roster-inspector-transactions">
			<div className="flex flex-wrap items-center justify-between gap-2 text-2xs">
				<div className="flex flex-wrap items-center gap-2">
					<span
						className="font-semibold uppercase tracking-wide inline-flex items-center gap-1"
						style={{ color: theme.colors.textDim }}
					>
						<Wrench className="w-3 h-3 shrink-0" aria-hidden="true" />
						Transactions &amp; Actions ({filteredBeats.length}
						{selectedParticipantId && beats.length !== filteredBeats.length
							? ` of ${beats.length}`
							: ''}
						)
					</span>
					{selectedParticipantId ? (
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-medium"
							style={{
								backgroundColor: theme.colors.accentDim,
								borderColor: theme.colors.accent,
								color: getCrewSemanticTextColor('accent', theme, colorBlindMode, [
									theme.colors.bgMain,
									theme.colors.bgSidebar,
									transparentize(theme.colors.accent, theme.colors.bgMain, 0.18),
								]),
							}}
							data-testid="crew-tx-active-filter-chip"
						>
							<span>
								Filtered:{' '}
								{sanitizeBoardDisplayText(selectedParticipantLabel ?? selectedParticipantId)}
							</span>
							{onClearParticipantFilter && (
								<button
									type="button"
									onClick={onClearParticipantFilter}
									aria-label="Clear persona filter and show All Crew"
									className="hover:opacity-80 cursor-pointer"
									data-testid="crew-tx-clear-filter-btn"
								>
									<X className="w-2.5 h-2.5" aria-hidden="true" />
								</button>
							)}
						</span>
					) : (
						<span
							className="px-1.5 py-0.5 rounded border font-medium"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
							data-testid="crew-tx-all-crew-badge"
						>
							All Crew
						</span>
					)}
				</div>

				{filteredBeats.length > 0 && (
					<span style={{ color: theme.colors.textDim }}>Click any row to inspect details</span>
				)}
			</div>

			{filteredBeats.length === 0 ? (
				<div
					className="rounded border px-3 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-roster-inspector-empty-tx"
				>
					<span>
						{emptyMessage ??
							(selectedParticipantId
								? `No transactions or tool actions recorded for ${sanitizeBoardDisplayText(
										selectedParticipantLabel ?? selectedParticipantId
									)} in this session yet.`
								: 'No transactions, tool actions, or board handoffs recorded yet.')}
					</span>
					{selectedParticipantId && onClearParticipantFilter && beats.length > 0 && (
						<button
							type="button"
							onClick={onClearParticipantFilter}
							className="px-2 py-0.5 rounded border text-2xs font-medium cursor-pointer"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-tx-empty-show-all-btn"
						>
							Show All Crew ({beats.length})
						</button>
					)}
				</div>
			) : (
				<ul
					className={`space-y-1.5 overflow-y-auto ${maxHeightClassName}`}
					data-testid="crew-transactions-feed-list"
				>
					{filteredBeats.map((beat) => {
						const isOpen = expandedBeatIds.has(beat.id);
						const primaryKey = getBeatPrimaryPersonaKey(beat);
						const primaryTokens = getCrewPersonaTokens(primaryKey, theme, colorBlindMode);
						const isHovered =
							hoveredBeatId === beat.id ||
							(hoveredParticipantId !== null &&
								(beat.fromParticipantId === hoveredParticipantId ||
									beat.toParticipantId === hoveredParticipantId));
						const isActive = activeBeatId === beat.id;

						const isErrorOrPushback =
							beat.status === 'failed' || beat.status === 'blocked' || beat.phase === 'pushback';
						const isRunning = beat.status === 'running';
						const statusColor = isErrorOrPushback
							? getCrewSemanticColor('error', theme, colorBlindMode)
							: isRunning
								? getCrewSemanticColor('accent', theme, colorBlindMode)
								: getCrewSemanticColor('success', theme, colorBlindMode);
						const statusTextOnBg = readableTextOn(statusColor, [theme.colors.bgMain], AA_CONTRAST);
						const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
						const successTextOnBg = readableTextOn(
							successColor,
							[theme.colors.bgMain],
							AA_CONTRAST
						);

						const inv = beat.toolInvocation;
						const step = beat.sequenceStep;
						const safeVerb = sanitizeBoardDisplayText(beat.verb);
						const safeDetail = sanitizeBoardDisplayText(beat.detail);
						const safeQuote = beat.quote ? sanitizeBoardDisplayText(beat.quote) : null;
						const safeSliceId = beat.sliceId ? sanitizeBoardDisplayText(beat.sliceId) : null;
						const safeGateStamp = beat.gateStamp ? sanitizeBoardDisplayText(beat.gateStamp) : null;
						const safeInvDesc = inv?.description ? sanitizeBoardDisplayText(inv.description) : null;
						const safeInvCmd = inv?.commandOrDetail
							? sanitizeBoardDisplayText(inv.commandOrDetail)
							: null;
						const safeInvOut = inv?.outputPreview
							? sanitizeBoardDisplayText(inv.outputPreview)
							: null;
						const safeInvTab = inv?.tabName ? sanitizeBoardDisplayText(inv.tabName) : null;
						const fullTargetTooltip = sanitizeBoardDisplayText(
							inv?.commandOrDetail || beat.detail || beat.verb
						);
						const isMonoDetail = Boolean(inv?.targetIsCode || inv?.commandOrDetail);
						const safeWire = beat.wireTag ? sanitizeBoardDisplayText(beat.wireTag) : null;
						const confidenceLabel = formatAttributionConfidenceLabel(beat.attributionConfidence);
						const showDistinctQuote = Boolean(safeQuote && safeQuote !== safeDetail);
						const fromAvatar =
							(beat.fromParticipantId ? avatarByParticipantId.get(beat.fromParticipantId) : null) ??
							null;
						const toAvatar =
							(beat.toParticipantId ? avatarByParticipantId.get(beat.toParticipantId) : null) ??
							null;

						const rowOuterBorderColor = isErrorOrPushback
							? statusColor
							: isHovered || isActive
								? primaryTokens.border
								: theme.colors.border;

						return (
							<li
								key={beat.id}
								onMouseEnter={() => onHoverBeat?.(beat.id)}
								onMouseLeave={() => onHoverBeat?.(null)}
								className="rounded border text-2xs transition-colors"
								style={{
									backgroundColor:
										isHovered || isActive ? primaryTokens.tint : theme.colors.bgSidebar,
									borderTopColor: rowOuterBorderColor,
									borderRightColor: rowOuterBorderColor,
									borderBottomColor: rowOuterBorderColor,
									borderLeftWidth: 3.5,
									borderLeftColor: primaryTokens.solid,
								}}
								data-testid={`crew-tx-row-${beat.id}`}
								data-persona-id={primaryKey}
								data-rail-color={primaryTokens.solid}
								data-beat-phase={beat.phase}
							>
								<button
									type="button"
									onClick={() => toggleExpanded(beat.id)}
									aria-expanded={isOpen}
									className="w-full flex flex-wrap sm:flex-nowrap items-center gap-1.5 px-2.5 py-1.5 text-left cursor-pointer min-w-0"
									style={{ color: theme.colors.textMain }}
									data-testid={`crew-tx-row-toggle-${beat.id}`}
								>
									{isOpen ? (
										<ChevronDown
											className="w-3 h-3 shrink-0"
											style={{ color: theme.colors.textDim }}
											aria-hidden="true"
										/>
									) : (
										<ChevronRight
											className="w-3 h-3 shrink-0"
											style={{ color: theme.colors.textDim }}
											aria-hidden="true"
										/>
									)}

									{isErrorOrPushback ? (
										<AlertTriangle
											className="w-3 h-3 shrink-0"
											style={{ color: statusColor }}
											aria-hidden="true"
										/>
									) : isRunning ? (
										<Loader2
											className={`w-3 h-3 shrink-0 ${allowMotion ? 'motion-safe:animate-spin' : ''}`}
											style={{ color: statusColor }}
											aria-hidden="true"
										/>
									) : (
										<CheckCircle2
											className="w-3 h-3 shrink-0"
											style={{ color: statusColor }}
											aria-hidden="true"
										/>
									)}

									<CrewHandoffPill
										fromPersonaId={beat.fromPersonaId}
										fromParticipantId={beat.fromParticipantId}
										fromDisplayName={beat.fromDisplayName}
										fromAvatarDataUrl={fromAvatar}
										toPersonaId={beat.toPersonaId}
										toParticipantId={beat.toParticipantId}
										toDisplayName={beat.toDisplayName}
										toAvatarDataUrl={toAvatar}
										theme={theme}
										colorBlindMode={colorBlindMode}
										compact={true}
									/>

									{safeWire && (
										<span
											className="font-mono px-1.5 py-0.5 rounded border shrink-0 leading-none"
											style={{
												borderColor: isErrorOrPushback ? statusColor : primaryTokens.border,
												color: isErrorOrPushback ? statusTextOnBg : primaryTokens.text,
												backgroundColor: theme.colors.bgMain,
											}}
										>
											{safeWire}
										</span>
									)}

									{safeSliceId && (
										<span
											className="font-mono px-1 py-0.5 rounded border shrink-0 leading-none tabular-nums"
											style={{
												borderColor: theme.colors.border,
												backgroundColor: theme.colors.bgMain,
												color: theme.colors.textDim,
											}}
										>
											{safeSliceId}
										</span>
									)}

									<span className="font-semibold shrink-0">{safeVerb}</span>

									{safeDetail && (
										<>
											{' '}
											<span
												className={`truncate flex-1 min-w-0 ${isMonoDetail ? 'font-mono' : ''}`}
												style={{ color: theme.colors.textMain }}
												title={fullTargetTooltip}
											>
												{safeDetail}
											</span>
										</>
									)}

									<span
										className="tabular-nums shrink-0 ml-auto"
										style={{ color: theme.colors.textDim }}
									>
										{beat.timestampMs !== null
											? formatRelativeTime(beat.timestampMs)
											: `#${beat.postNumber ?? beat.stepNumber}`}
									</span>
								</button>

								{isOpen && (
									<div
										className="px-3 pb-2.5 pt-1.5 border-t space-y-1.5 text-2xs"
										style={{
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid={`crew-tx-drawer-${beat.id}`}
									>
										{safeInvDesc && (
											<div style={{ color: theme.colors.textDim }}>{safeInvDesc}</div>
										)}

										{safeInvCmd ? (
											<pre
												className="font-mono whitespace-pre-wrap break-all rounded px-2 py-1"
												style={{ backgroundColor: theme.colors.bgMain }}
											>
												{safeInvCmd}
											</pre>
										) : (
											<p className="whitespace-pre-wrap break-words">{safeDetail}</p>
										)}

										{safeInvOut && (
											<pre
												className="font-mono whitespace-pre-wrap break-words rounded px-2 py-1 max-h-36 overflow-y-auto"
												style={{
													backgroundColor: theme.colors.bgMain,
													color: theme.colors.textDim,
												}}
											>
												{safeInvOut}
											</pre>
										)}

										{showDistinctQuote && safeQuote && (
											<div
												className="flex items-start gap-1.5 rounded border px-2 py-1"
												style={{
													backgroundColor: theme.colors.bgMain,
													borderColor: primaryTokens.border,
													color: theme.colors.textMain,
												}}
											>
												<MessageSquare
													className="w-3 h-3 shrink-0 mt-0.5"
													style={{ color: primaryTokens.solid }}
													aria-hidden="true"
												/>
												<span className="italic">{safeQuote}</span>
											</div>
										)}

										<div
											className="flex flex-wrap items-center gap-2.5 tabular-nums"
											style={{ color: theme.colors.textDim }}
										>
											<span>Step #{beat.stepNumber}</span>
											{step?.postNumber !== null && step?.postNumber !== undefined && (
												<span>Post #{step.postNumber}</span>
											)}
											{step && <span>Verdict: {step.verdict}</span>}
											{step?.latencyMs !== null && step?.latencyMs !== undefined && (
												<span>Latency: {Math.round(step.latencyMs)}ms</span>
											)}
											{confidenceLabel && <span>{confidenceLabel}</span>}
											{safeInvTab && <span>Tab: {safeInvTab}</span>}
											{safeGateStamp && (
												<span
													className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-mono font-semibold"
													style={{
														backgroundColor: theme.colors.bgMain,
														borderColor: successColor,
														color: successTextOnBg,
													}}
													data-testid={`crew-tx-gate-stamp-${beat.id}`}
												>
													<ShieldCheck className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
													{safeGateStamp}
												</span>
											)}
										</div>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
