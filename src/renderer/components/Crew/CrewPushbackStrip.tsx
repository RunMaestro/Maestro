/**
 * CrewPushbackStrip - Interactive `[CREW-PUSHBACK]` Decision Cards for Live Stage.
 *
 * Reconciled against `expansion-board.md` Post #18 (Floor #6) & `ux-expansion-design.md`:
 * - Signal-only disclosure right above the Live Stage UML: returns `null` (0px steady-state
 *   height!) whenever there are zero open pushbacks.
 * - Shows highest-severity open pushback with a `1 of N` pager when multiple are open.
 * - `Approve Crew Call` and `Override with Reason` inline form (requires non-empty reason,
 *   <= 500 chars; **Override locked/hidden when `safeGateHardBlock === true` or
 *   `severity === 'hard-block'`**).
 * - Optimistic UML node flip via `useCrewStore.resolvePushback`.
 * - CLI-absent local-journal notice with Open Setup action when `persistedTo === 'maestro_local_journal'`.
 * - Zero hardcoded hex colors and zero raw HTML injection.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	AlertOctagon,
	CheckCircle2,
	ChevronLeft,
	ChevronRight,
	Crosshair,
	Lock,
	ShieldAlert,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import { MAX_PUSHBACK_REASON_CHARS } from '../../../shared/crew/constants';
import type { CrewPushbackItem, CrewPushbackReceipt } from '../../../shared/crew/types';
import { Spinner } from '../ui/Spinner';
import { useSwipeNavigation } from '../../hooks/ui/useSwipeNavigation';
import {
	getCrewSemanticColor,
	getCrewSemanticTextColor,
	sanitizeBoardDisplayText,
} from './crewTheme';

export interface CrewPushbackStripProps {
	theme: Theme;
	colorBlindMode: boolean;
	pushbacks: CrewPushbackItem[];
	resolvingPushbackId: string | null;
	focusedPushbackId?: string | null;
	lastReceipt?: CrewPushbackReceipt | null;
	onResolve: (req: {
		pushbackId: string;
		action: 'approve' | 'override';
		reason?: string;
		expectedStatus: 'open';
		personaId?: string;
		safeGateHardBlock?: boolean;
		workspaceHash?: string;
	}) => Promise<CrewPushbackReceipt | null>;
	onJumpToNode?: (personaId: string) => void;
	onOpenSetup?: () => void;
	/** Floor #7: disable pushback mutations when viewing a read-only hosted peer mirror. */
	readOnly?: boolean;
	readOnlyReason?: string;
}

function getPushbackCardKey(card: Pick<CrewPushbackItem, 'pushbackId' | 'workspaceHash'>): string {
	return `${card.workspaceHash ?? ''}:${card.pushbackId}`;
}

export function CrewPushbackStrip({
	theme,
	colorBlindMode,
	pushbacks,
	resolvingPushbackId,
	focusedPushbackId,
	lastReceipt,
	onResolve,
	onJumpToNode,
	onOpenSetup,
	readOnly = false,
	readOnlyReason,
}: CrewPushbackStripProps) {
	// In read-only hosted mirror mode, peer pushbacks are not mirrored; never present local
	// pushbacks or local-journal notices as hosted decisions.
	const openPushbacks = useMemo(
		() => (readOnly ? [] : pushbacks.filter((pb) => pb.status === 'open')),
		[pushbacks, readOnly]
	);

	const [activeIndex, setActiveIndex] = useState(0);
	const [overrideOpen, setOverrideOpen] = useState(false);
	const [overrideReason, setOverrideReason] = useState('');
	const [inlineError, setInlineError] = useState<string | null>(null);
	const [dismissedJournalId, setDismissedJournalId] = useState<string | null>(null);
	const activeCardIdRef = useRef<string | null>(null);
	const formInstanceRef = useRef(0);

	useEffect(() => {
		if (!focusedPushbackId) return;
		const exactIdx = openPushbacks.findIndex((pb) => getPushbackCardKey(pb) === focusedPushbackId);
		const idx =
			exactIdx >= 0
				? exactIdx
				: openPushbacks.findIndex((pb) => pb.pushbackId === focusedPushbackId);
		if (idx >= 0) {
			setActiveIndex(idx);
		}
	}, [focusedPushbackId, openPushbacks]);

	useEffect(() => {
		if (activeIndex >= openPushbacks.length && openPushbacks.length > 0) {
			setActiveIndex(0);
		}
	}, [activeIndex, openPushbacks.length]);

	const showPreviousPushback = () =>
		setActiveIndex((idx) => (idx - 1 + openPushbacks.length) % openPushbacks.length);
	const showNextPushback = () => setActiveIndex((idx) => (idx + 1) % openPushbacks.length);
	// Swipe left for the next pushback, right for the previous one (phone, tablet).
	// Off while the override confirmation is open inside the strip.
	const swipeNavigation = useSwipeNavigation({
		onPrevious: showPreviousPushback,
		onNext: showNextPushback,
		enabled: openPushbacks.length > 1 && !overrideOpen,
	});

	const currentCard = openPushbacks[activeIndex] ?? null;
	const currentCardKey = currentCard ? getPushbackCardKey(currentCard) : null;
	activeCardIdRef.current = currentCardKey;

	useEffect(() => {
		formInstanceRef.current += 1;
		setOverrideOpen(false);
		setOverrideReason('');
		setInlineError(null);
	}, [currentCardKey]);

	// Close any open override confirmation immediately if Crew switches to a read-only hosted mirror.
	useEffect(() => {
		if (!readOnly) return;
		formInstanceRef.current += 1;
		setOverrideOpen(false);
		setOverrideReason('');
		setInlineError(null);
	}, [readOnly]);

	const handleApprove = useCallback(async () => {
		if (!currentCard || readOnly) return;
		const targetId = currentCard.pushbackId;
		const targetCardKey = getPushbackCardKey(currentCard);
		const instanceId = formInstanceRef.current;
		setInlineError(null);
		const receipt = await onResolve({
			pushbackId: targetId,
			action: 'approve',
			expectedStatus: 'open',
			personaId: currentCard.personaId,
			safeGateHardBlock: currentCard.safeGateHardBlock,
			workspaceHash: currentCard.workspaceHash ?? undefined,
		});
		if (activeCardIdRef.current !== targetCardKey || formInstanceRef.current !== instanceId) {
			return;
		}
		if (receipt && !receipt.ok) {
			setInlineError(receipt.error ?? 'Failed to record pushback approval.');
		} else {
			setOverrideOpen(false);
			setOverrideReason('');
		}
	}, [currentCard, onResolve, readOnly]);

	const handleConfirmOverride = useCallback(async () => {
		if (!currentCard || readOnly) return;
		const trimmed = overrideReason.trim();
		if (trimmed.length === 0) {
			setInlineError('A non-empty override rationale is required.');
			return;
		}
		if (trimmed.length > MAX_PUSHBACK_REASON_CHARS) {
			setInlineError(`Reason must be ${MAX_PUSHBACK_REASON_CHARS} characters or fewer.`);
			return;
		}
		const targetId = currentCard.pushbackId;
		const targetCardKey = getPushbackCardKey(currentCard);
		const instanceId = formInstanceRef.current;
		setInlineError(null);
		const receipt = await onResolve({
			pushbackId: targetId,
			action: 'override',
			reason: trimmed,
			expectedStatus: 'open',
			personaId: currentCard.personaId,
			safeGateHardBlock: currentCard.safeGateHardBlock,
			workspaceHash: currentCard.workspaceHash ?? undefined,
		});
		if (activeCardIdRef.current !== targetCardKey || formInstanceRef.current !== instanceId) {
			return;
		}
		if (receipt && !receipt.ok) {
			setInlineError(receipt.error ?? 'Failed to record pushback override.');
		} else {
			setOverrideOpen(false);
			setOverrideReason('');
		}
	}, [currentCard, onResolve, overrideReason, readOnly]);

	// Show local-journal notice right after an offline resolution even if 0 cards remain open
	const journalReceiptKey = lastReceipt
		? `${lastReceipt.item?.workspaceHash ?? ''}:${lastReceipt.pushbackId}:${lastReceipt.resolvedAtMs}`
		: null;
	const showLocalJournalNotice =
		!readOnly &&
		openPushbacks.length === 0 &&
		lastReceipt?.ok === true &&
		lastReceipt.persistedTo === 'maestro_local_journal' &&
		journalReceiptKey !== dismissedJournalId;

	// Signal-only disclosure: 0px steady-state height when zero pushbacks are open
	if (openPushbacks.length === 0 && !showLocalJournalNotice) {
		return null;
	}

	const errorColor = getCrewSemanticColor('error', theme, colorBlindMode);
	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);
	const warningText = getCrewSemanticTextColor('warning', theme, colorBlindMode);
	const accentText = getCrewSemanticTextColor('accent', theme, colorBlindMode);

	if (showLocalJournalNotice && lastReceipt) {
		return (
			<div
				className="rounded border px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
				data-testid="crew-pushback-local-journal-notice"
			>
				<span className="inline-flex items-center gap-1.5" style={{ color: theme.colors.textMain }}>
					<CheckCircle2
						className="w-3.5 h-3.5"
						style={{ color: successColor }}
						aria-hidden="true"
					/>
					<span>
						Decision for {lastReceipt.pushbackId} saved to Maestro local journal (crew CLI not
						detected).
					</span>
				</span>
				<div className="flex items-center gap-2">
					{onOpenSetup && (
						<button
							type="button"
							onClick={onOpenSetup}
							className="text-2xs font-medium underline"
							style={{ color: accentText }}
							data-testid="crew-pushback-open-setup"
						>
							Open Setup
						</button>
					)}
					<button
						type="button"
						onClick={() => setDismissedJournalId(journalReceiptKey)}
						aria-label="Dismiss local journal notice"
						className="p-0.5 rounded opacity-70 hover:opacity-100"
						style={{ color: theme.colors.textDim }}
						data-testid="crew-pushback-dismiss-journal-notice"
					>
						<X className="w-3.5 h-3.5" aria-hidden="true" />
					</button>
				</div>
			</div>
		);
	}

	if (!currentCard) return null;

	const isSafeGate = currentCard.safeGateHardBlock || currentCard.severity === 'hard-block';
	const resolvingMatchesAnyComposite =
		resolvingPushbackId !== null &&
		openPushbacks.some((pb) => getPushbackCardKey(pb) === resolvingPushbackId);
	const isBusy =
		resolvingPushbackId !== null &&
		(resolvingPushbackId === currentCardKey ||
			(!resolvingMatchesAnyComposite && resolvingPushbackId === currentCard.pushbackId));
	const accentTone = isSafeGate ? errorColor : warningColor;
	const accentToneText = isSafeGate ? errorText : warningText;

	return (
		<section
			aria-label="Crew pushback decision required"
			className="rounded-lg border p-3 space-y-2.5"
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: accentTone,
			}}
			data-testid="crew-pushback-strip"
			{...swipeNavigation}
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex items-center gap-2 min-w-0">
					{isSafeGate ? (
						<AlertOctagon
							className="w-4 h-4 shrink-0"
							style={{ color: errorColor }}
							aria-hidden="true"
						/>
					) : (
						<ShieldAlert
							className="w-4 h-4 shrink-0"
							style={{ color: warningColor }}
							aria-hidden="true"
						/>
					)}
					<span
						className="text-xs font-bold uppercase tracking-wide"
						style={{ color: accentToneText }}
					>
						Crew Pushback
					</span>
					<span className="text-xs font-medium truncate" style={{ color: theme.colors.textMain }}>
						{sanitizeBoardDisplayText(currentCard.title)}
					</span>
					{isSafeGate && (
						<span
							className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-semibold border"
							style={{
								color: errorText,
								borderColor: errorColor,
								backgroundColor: theme.colors.bgMain,
							}}
							data-testid="crew-pushback-safegate-badge"
						>
							<Lock className="w-2.5 h-2.5" aria-hidden="true" />
							SafeGate Hard-Block
						</span>
					)}
				</div>

				{openPushbacks.length > 1 && (
					<div
						className="flex items-center gap-1 text-2xs tabular-nums"
						style={{ color: theme.colors.textDim }}
					>
						<button
							type="button"
							onClick={showPreviousPushback}
							aria-label="Previous pushback"
							className="p-0.5 rounded border hover:opacity-100 opacity-80"
							style={{ borderColor: theme.colors.border }}
						>
							<ChevronLeft className="w-3 h-3" aria-hidden="true" />
						</button>
						<span>
							{activeIndex + 1} of {openPushbacks.length}
						</span>
						<button
							type="button"
							onClick={showNextPushback}
							aria-label="Next pushback"
							className="p-0.5 rounded border hover:opacity-100 opacity-80"
							style={{ borderColor: theme.colors.border }}
						>
							<ChevronRight className="w-3 h-3" aria-hidden="true" />
						</button>
					</div>
				)}
			</div>

			<div className="text-xs leading-relaxed" style={{ color: theme.colors.textMain }}>
				{sanitizeBoardDisplayText(currentCard.askSummary)}
			</div>

			<div className="text-2xs" style={{ color: theme.colors.textDim }}>
				Recommended call: {sanitizeBoardDisplayText(currentCard.recommendedCall)}
			</div>

			<div className="flex flex-wrap items-center gap-2 pt-0.5">
				<button
					type="button"
					disabled={isBusy || readOnly}
					title={readOnly ? readOnlyReason : undefined}
					onClick={() => void handleApprove()}
					className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium disabled:opacity-50"
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
					data-testid="crew-pushback-approve-btn"
				>
					{isBusy ? (
						<Spinner size={12} />
					) : (
						<CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
					)}
					Approve Crew Call
				</button>

				{!isSafeGate ? (
					<button
						type="button"
						disabled={isBusy || readOnly}
						title={readOnly ? readOnlyReason : undefined}
						onClick={() => {
							setOverrideOpen((prev) => !prev);
							setInlineError(null);
						}}
						className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium disabled:opacity-50"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
							backgroundColor: theme.colors.bgMain,
						}}
						data-testid="crew-pushback-override-toggle"
					>
						Override with Reason
					</button>
				) : (
					<span
						className="inline-flex items-center gap-1 text-2xs"
						style={{ color: theme.colors.textDim }}
						data-testid="crew-pushback-override-locked-note"
					>
						<Lock className="w-3 h-3" aria-hidden="true" />
						SafeGate hard-block cannot be overridden.
					</span>
				)}

				{onJumpToNode && (
					<button
						type="button"
						onClick={() => onJumpToNode(currentCard.personaId)}
						className="inline-flex items-center gap-1 px-2 py-1 rounded text-2xs hover:underline ml-auto"
						style={{ color: theme.colors.textDim }}
						data-testid="crew-pushback-jump-node"
					>
						<Crosshair className="w-3 h-3" aria-hidden="true" />
						Jump to UML Node
					</button>
				)}
			</div>

			{/* Inline Override with Reason form (strictly hidden for SafeGate hard-block or read-only mirror) */}
			{!readOnly && !isSafeGate && overrideOpen && (
				<div
					className="rounded border p-2.5 space-y-2"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
					}}
					data-testid="crew-pushback-override-form"
				>
					<label
						htmlFor="crew-pushback-override-reason"
						className="block text-2xs font-medium"
						style={{ color: theme.colors.textDim }}
					>
						Override rationale (required, logged to audit trail, max {MAX_PUSHBACK_REASON_CHARS}{' '}
						chars)
					</label>
					<input
						id="crew-pushback-override-reason"
						type="text"
						value={overrideReason}
						onChange={(e) => setOverrideReason(e.target.value)}
						maxLength={MAX_PUSHBACK_REASON_CHARS}
						placeholder="Explain why you are overriding this Crew call..."
						className="w-full rounded border px-2 py-1.5 text-xs"
						style={{
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="crew-pushback-override-input"
					/>
					<div className="flex items-center justify-end gap-2">
						<button
							type="button"
							onClick={() => {
								setOverrideOpen(false);
								setInlineError(null);
							}}
							className="px-2 py-1 rounded border text-2xs"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
						>
							Cancel
						</button>
						<button
							type="button"
							disabled={readOnly || isBusy || overrideReason.trim().length === 0}
							onClick={() => void handleConfirmOverride()}
							className="px-2.5 py-1 rounded text-2xs font-medium disabled:opacity-40"
							style={{
								backgroundColor: warningColor,
								color: theme.colors.bgMain,
							}}
							data-testid="crew-pushback-override-confirm"
						>
							Confirm Override
						</button>
					</div>
				</div>
			)}

			{inlineError && (
				<div className="text-2xs" style={{ color: errorText }} data-testid="crew-pushback-error">
					{inlineError}
				</div>
			)}
		</section>
	);
}
