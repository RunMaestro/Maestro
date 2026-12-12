/**
 * CueEscalationDrawer - Right-hand slide-over drawer for pending runtime escalations.
 *
 * Registered at `MODAL_PRIORITIES.CUE_ESCALATION_DRAWER` (471) so Escape closes
 * the drawer without touching `CueModal` (460) or unsaved Pipeline Graph edits,
 * while Tier 2 (`1006`) and Tier 3 (`1007`) consent modals cleanly outrank it.
 *
 * Threads each escalation's single-use `correlationToken` and optional
 * `overrideValue` (e.g. `[Allow +25 Runs]` for chain caps) to `CueEscalationGate`.
 * On `web-desktop`, `[Abort]` / `[Stop]`, Tier 1 flex, and `[Copy CLI]` remain
 * active while Tier 2/3 approval buttons show the desktop/CLI guidance banner.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
	Check,
	CheckCircle2,
	Copy,
	Loader2,
	AlertOctagon,
	ShieldAlert,
	SlidersHorizontal,
	Square,
} from 'lucide-react';
import type {
	CuePendingEscalationSummary,
	CueWaiverRecord,
} from '../../../../shared/cue/policy-contracts';
import type { CueEscalationResolveResult } from '../../../../main/cue/policy/cue-policy-runtime';
import type {
	CueEscalationResolvedEvent,
	CuePolicyAbortEscalationInput,
	CuePolicyApproveEscalationInput,
	CueTier1GrantRequest,
} from '../../../../main/preload/cuePolicy';
import type { Theme } from '../../../types';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import { useModalLayer } from '../../../hooks/ui/useModalLayer';
import { EscCloseButton } from '../../ui/EscCloseButton';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { isCoarsePointer } from '../../../utils/touch';
import { CueBlastRadiusCard } from './CueBlastRadiusCard';
import { CuePolicyRiskModal } from './CuePolicyRiskModal';
import { CuePolicyCriticalModal } from './CuePolicyCriticalModal';
import { copyCliRemediation, formatRemainingTtl } from './policyUiHelpers';

export interface CueEscalationDrawerSusFactorNotice {
	message: string;
	onSwitchFailClosed?: () => void | Promise<void>;
	onRetry?: () => void | Promise<void>;
}

export interface CueEscalationDrawerProps {
	theme: Theme;
	escalations: CuePendingEscalationSummary[];
	/** Externally resolved escalations (e.g. resolved via CLI while drawer open). */
	resolvedEscalations?: Record<string, CueEscalationResolvedEvent>;
	/** Optional escalation ID to highlight and scroll into view. */
	focusedEscalationId?: string | null;
	loading?: boolean;
	nowMs?: number;
	/** Optional SusFactor detector fail-open warning card inside the drawer. */
	susFactorNotice?: CueEscalationDrawerSusFactorNotice;
	onApproveEscalation: (
		input: CuePolicyApproveEscalationInput
	) => Promise<CueEscalationResolveResult>;
	onAbortEscalation: (input: CuePolicyAbortEscalationInput) => Promise<CueEscalationResolveResult>;
	/** Remote-safe Tier 1 waiver grant (resolves the Tier 1 escalation card on web-desktop). */
	onGrantTier1Waiver?: (request: CueTier1GrantRequest) => Promise<CueWaiverRecord>;
	/** Optional custom callback when Tier 2/3 review is requested; if omitted, drawer opens the modal itself. */
	onReviewElevatedEscalation?: (escalation: CuePendingEscalationSummary) => void;
	/** Optional action to jump to Audit Trail from the empty state. */
	onOpenAuditTrail?: () => void;
	onClose: () => void;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

const CHAIN_RUNS_STEP = 25;
const MAX_CHAIN_RUNS_OVERRIDE = 250;

function computeNextChainRunsOverride(escalation: CuePendingEscalationSummary): number {
	const current =
		typeof escalation.violation.currentValue === 'number' &&
		Number.isFinite(escalation.violation.currentValue)
			? escalation.violation.currentValue
			: typeof escalation.violation.limitValue === 'number' &&
				  Number.isFinite(escalation.violation.limitValue)
				? escalation.violation.limitValue
				: 25;
	return Math.min(MAX_CHAIN_RUNS_OVERRIDE, Math.max(current + CHAIN_RUNS_STEP, CHAIN_RUNS_STEP));
}

function tierBadgeMeta(tier: 1 | 2 | 3, theme: Theme) {
	if (tier === 3) {
		return {
			label: 'CRITICAL',
			color: theme.colors.error,
			border: `${theme.colors.error}60`,
			bg: `${theme.colors.error}15`,
			borderStyle: 'solid' as const,
			Icon: AlertOctagon,
		};
	}
	if (tier === 2) {
		return {
			label: 'HIGH RISK',
			color: theme.colors.warning,
			border: `${theme.colors.warning}60`,
			bg: `${theme.colors.warning}15`,
			borderStyle: 'solid' as const,
			Icon: ShieldAlert,
		};
	}
	return {
		label: 'GUARDRAIL',
		color: theme.colors.warning,
		border: `${theme.colors.warning}60`,
		bg: `${theme.colors.warning}15`,
		borderStyle: 'dashed' as const,
		Icon: SlidersHorizontal,
	};
}

export function CueEscalationDrawer({
	theme,
	escalations,
	resolvedEscalations = {},
	focusedEscalationId,
	loading = false,
	nowMs = Date.now(),
	susFactorNotice,
	onApproveEscalation,
	onAbortEscalation,
	onGrantTier1Waiver,
	onReviewElevatedEscalation,
	onOpenAuditTrail,
	onClose,
	webDesktopOverride,
}: CueEscalationDrawerProps) {
	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const isTouch = isCoarsePointer();
	const touchClass = isTouch ? 'min-h-[44px]' : '';

	const [busyIds, setBusyIds] = useState<Record<string, boolean>>({});
	const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const [stoppingAll, setStoppingAll] = useState(false);
	const [activeReviewEscalation, setActiveReviewEscalation] =
		useState<CuePendingEscalationSummary | null>(null);

	const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});

	useModalLayer(MODAL_PRIORITIES.CUE_ESCALATION_DRAWER, 'Pending Escalations', onClose, {
		focusTrap: 'strict',
		blocksLowerLayers: true,
	});

	// Sort pending escalations by severity (Tier 3 -> Tier 2 -> Tier 1), newest first
	const sortedPending = useMemo(() => {
		return escalations
			.filter((e) => e.status === 'pending' && e.expiresAt > nowMs)
			.sort((a, b) => {
				if (b.tier !== a.tier) return b.tier - a.tier;
				return b.createdAt - a.createdAt;
			});
	}, [escalations, nowMs]);

	// Track items that resolved while the drawer is open (or were deep-linked after CLI resolution)
	const resolvedList = useMemo(() => {
		const seen = new Set<string>();
		const items: Array<{
			escalationId: string;
			status: 'approved' | 'aborted' | 'expired';
			policyReceiptId?: string;
			policyId?: string;
			subscriptionName?: string;
		}> = [];

		for (const esc of escalations) {
			const evt = resolvedEscalations[esc.escalationId];
			if (
				evt ||
				esc.status === 'approved' ||
				esc.status === 'aborted' ||
				esc.status === 'expired'
			) {
				seen.add(esc.escalationId);
				items.push({
					escalationId: esc.escalationId,
					status: evt?.status ?? (esc.status as 'approved' | 'aborted' | 'expired'),
					policyReceiptId: evt?.policyReceiptId,
					policyId: esc.policyId,
					subscriptionName: esc.subscriptionName,
				});
			}
		}

		for (const [id, evt] of Object.entries(resolvedEscalations)) {
			if (!seen.has(id)) {
				items.push({
					escalationId: id,
					status: evt.status,
					policyReceiptId: evt.policyReceiptId,
				});
			}
		}
		return items;
	}, [escalations, resolvedEscalations]);

	useEffect(() => {
		if (!focusedEscalationId) return;
		const node = cardRefs.current[focusedEscalationId];
		if (node && typeof node.scrollIntoView === 'function') {
			node.scrollIntoView({ block: 'nearest' });
		}
	}, [focusedEscalationId]);

	const setBusy = (id: string, busy: boolean) => {
		setBusyIds((prev) => ({ ...prev, [id]: busy }));
	};

	const clearError = (id: string) => {
		setCardErrors((prev) => {
			if (!(id in prev)) return prev;
			const next = { ...prev };
			delete next[id];
			return next;
		});
	};

	const handleTier1Flex = async (escalation: CuePendingEscalationSummary) => {
		if (stoppingAll) return;
		const id = escalation.escalationId;
		setBusy(id, true);
		clearError(id);
		try {
			const isChainCap = escalation.policyId === 'cue.guard.chain-depth';
			const nextChainRuns = isChainCap ? computeNextChainRunsOverride(escalation) : undefined;
			const overrideValue = isChainCap ? { max_chain_runs: nextChainRuns } : undefined;

			const reason = isChainCap
				? webDesktop
					? `Allowed +${CHAIN_RUNS_STEP} chain runs from web-desktop escalation drawer`
					: `Allowed +${CHAIN_RUNS_STEP} chain runs from escalation drawer`
				: webDesktop
					? 'Allowed Tier 1 escalation once from web-desktop escalation drawer'
					: 'Allowed Tier 1 escalation once';

			// On web-desktop, cuePolicy:approveEscalation is desktop-only (PM-04);
			// route Tier 1 Allow Once through the remote-safe grantTier1Waiver channel
			// WITH escalationId + correlationToken so the server resolves this exact
			// Tier 1 escalation card atomically.
			if (webDesktop && onGrantTier1Waiver) {
				await onGrantTier1Waiver({
					policyId: escalation.policyId,
					scope: 'once',
					sessionId: escalation.sessionId,
					subscriptionName: escalation.subscriptionName,
					overrideValue,
					reason,
					escalationId: escalation.escalationId,
					correlationToken: escalation.correlationToken,
				});
			} else {
				await onApproveEscalation({
					escalationId: escalation.escalationId,
					correlationToken: escalation.correlationToken,
					scope: 'once',
					overrideValue,
					reason,
				});
			}
		} catch (err) {
			setCardErrors((prev) => ({
				...prev,
				[id]: err instanceof Error ? err.message : 'Failed to flex guardrail.',
			}));
		} finally {
			setBusy(id, false);
		}
	};

	const handleAbort = async (escalation: CuePendingEscalationSummary) => {
		const id = escalation.escalationId;
		setBusy(id, true);
		clearError(id);
		try {
			await onAbortEscalation({
				escalationId: escalation.escalationId,
				correlationToken: escalation.correlationToken,
				reason: 'Aborted from escalation drawer',
			});
		} catch (err) {
			setCardErrors((prev) => ({
				...prev,
				[id]: err instanceof Error ? err.message : 'Failed to abort escalation.',
			}));
		} finally {
			setBusy(id, false);
		}
	};

	const handleStopAll = async () => {
		if (stoppingAll || sortedPending.length === 0) return;
		setStoppingAll(true);
		try {
			for (const escalation of sortedPending) {
				try {
					await onAbortEscalation({
						escalationId: escalation.escalationId,
						correlationToken: escalation.correlationToken,
						reason: 'Stopped all paused escalations from drawer',
					});
				} catch (err) {
					setCardErrors((prev) => ({
						...prev,
						[escalation.escalationId]:
							err instanceof Error ? err.message : 'Failed to abort escalation.',
					}));
				}
			}
		} finally {
			setStoppingAll(false);
		}
	};

	const handleCopyCli = async (escalation: CuePendingEscalationSummary) => {
		const cmd = escalation.violation.remediation.cliCommand;
		if (!cmd) return;
		const ok = await copyCliRemediation(cmd);
		if (ok) {
			setCopiedId(escalation.escalationId);
			setTimeout(() => {
				setCopiedId((current) => (current === escalation.escalationId ? null : current));
			}, 2000);
		}
	};

	const handleOpenElevatedReview = (escalation: CuePendingEscalationSummary) => {
		if (webDesktop) return;
		if (onReviewElevatedEscalation) {
			onReviewElevatedEscalation(escalation);
		} else {
			setActiveReviewEscalation(escalation);
		}
	};

	const drawer = (
		<div
			className="fixed inset-0 flex justify-end"
			style={{ zIndex: MODAL_PRIORITIES.CUE_ESCALATION_DRAWER }}
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
			data-testid="cue-escalation-drawer-backdrop"
		>
			<div className="absolute inset-0 bg-black/40" aria-hidden="true" />

			<aside
				role="dialog"
				aria-modal="true"
				aria-label="Pending Escalations"
				className="relative h-full w-[420px] max-w-[95vw] border-l shadow-2xl flex flex-col"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: theme.colors.border,
				}}
				onClick={(e) => e.stopPropagation()}
				onKeyDown={(e) => e.stopPropagation()}
				data-testid="cue-escalation-drawer"
			>
				{/* Header */}
				<div
					className="shrink-0 flex items-center justify-between gap-2 px-4 py-3.5 border-b"
					style={{ borderColor: theme.colors.border }}
				>
					<div className="flex items-center gap-2 min-w-0">
						<ShieldAlert
							className="w-4 h-4 shrink-0"
							style={{
								color: sortedPending.some((e) => e.tier === 3)
									? theme.colors.error
									: theme.colors.warning,
							}}
						/>
						<h2 className="text-sm font-bold truncate" style={{ color: theme.colors.textMain }}>
							Pending Escalations
						</h2>
						<span
							className="text-xs font-semibold tabular-nums px-1.5 py-0.5 rounded"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textMain,
							}}
							data-testid="escalation-drawer-count"
						>
							{sortedPending.length}
						</span>
					</div>
					<EscCloseButton theme={theme} onClose={onClose} testId="escalation-drawer-close" />
				</div>

				{/* Body */}
				<div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3">
					{loading && sortedPending.length === 0 ? (
						<div
							className="flex flex-col items-center justify-center py-12 gap-2 text-xs"
							style={{ color: theme.colors.textDim }}
							data-testid="escalation-drawer-loading"
						>
							<Loader2 className="w-5 h-5 animate-spin" style={{ color: theme.colors.accent }} />
							<span>Loading pending escalations...</span>
						</div>
					) : sortedPending.length === 0 && resolvedList.length === 0 && !susFactorNotice ? (
						<div
							className="rounded-lg border p-6 text-center space-y-2.5"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
							}}
							data-testid="escalation-drawer-empty"
						>
							<CheckCircle2 className="w-7 h-7 mx-auto" style={{ color: theme.colors.success }} />
							<p className="text-xs leading-relaxed" style={{ color: theme.colors.textMain }}>
								No pending escalations. Everything paused has been resolved.
							</p>
							{onOpenAuditTrail && (
								<button
									type="button"
									onClick={() => {
										onClose();
										onOpenAuditTrail();
									}}
									className="text-xs font-medium underline cursor-pointer"
									style={{ color: theme.colors.accent }}
								>
									View Audit Trail
								</button>
							)}
						</div>
					) : (
						<>
							{/* Active Pending Escalation Cards */}
							{sortedPending.map((escalation) => {
								const badge = tierBadgeMeta(escalation.tier, theme);
								const BadgeIcon = badge.Icon;
								const isFocused = focusedEscalationId === escalation.escalationId;
								const isBusy = Boolean(busyIds[escalation.escalationId]);
								const cardError = cardErrors[escalation.escalationId];
								const isChainCap = escalation.policyId === 'cue.guard.chain-depth';
								const cliCmd = escalation.violation.remediation.cliCommand;
								const isElevated = escalation.tier >= 2;
								const ttl = formatRemainingTtl(escalation.expiresAt, nowMs);

								return (
									<div
										key={escalation.escalationId}
										ref={(node) => {
											cardRefs.current[escalation.escalationId] = node;
										}}
										className="rounded-lg border p-3.5 space-y-2.5 transition-colors"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: cardError
												? theme.colors.error
												: isFocused
													? theme.colors.accent
													: badge.border,
											borderStyle: cardError || isFocused ? 'solid' : badge.borderStyle,
										}}
										data-testid={`escalation-card-${escalation.escalationId}`}
										data-focused={isFocused ? 'true' : undefined}
									>
										{/* Card Header */}
										<div className="flex items-start justify-between gap-2">
											<div className="flex items-center gap-1.5 flex-wrap">
												<span
													className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-semibold uppercase tracking-wide"
													style={{
														backgroundColor: badge.bg,
														borderColor: badge.border,
														color: badge.color,
													}}
												>
													<BadgeIcon className="w-3 h-3 shrink-0" />
													{badge.label}
												</span>
												<span
													className="font-mono text-xs-plus font-medium"
													style={{ color: theme.colors.textMain }}
												>
													{escalation.subscriptionName}
												</span>
												{escalation.pipelineName && (
													<span className="text-xs-plus" style={{ color: theme.colors.textDim }}>
														· {escalation.pipelineName}
													</span>
												)}
											</div>
											<span
												className="text-xs-plus font-mono tabular-nums shrink-0"
												style={{ color: theme.colors.textDim }}
												title="Time remaining before escalation expires"
											>
												{ttl}
											</span>
										</div>

										{/* Plain-English Policy Message */}
										<div className="space-y-1">
											<p
												className="text-xs font-medium leading-snug"
												style={{ color: theme.colors.textMain }}
											>
												{escalation.violation.message}
											</p>
											{escalation.violation.remediation.summary && (
												<p className="text-xs-plus" style={{ color: theme.colors.textDim }}>
													{escalation.violation.remediation.summary}
												</p>
											)}
										</div>

										{/* Compact Blast Radius */}
										<CueBlastRadiusCard
											theme={theme}
											blastRadius={escalation.violation.blastRadius}
											compact
										/>

										{/* Web-desktop notice on Tier 2/3 cards */}
										{webDesktop && isElevated && (
											<div
												className="rounded border px-2.5 py-1.5 text-xs-plus font-medium"
												style={{
													backgroundColor: `${theme.colors.warning}15`,
													borderColor: `${theme.colors.warning}60`,
													color: theme.colors.warning,
												}}
												data-testid={`escalation-web-notice-${escalation.escalationId}`}
											>
												Grant on Desktop or via local maestro-cli
											</div>
										)}

										{/* Card Error Banner */}
										{cardError && (
											<div
												role="alert"
												className="rounded border px-2.5 py-1.5 text-xs-plus"
												style={{
													backgroundColor: `${theme.colors.error}15`,
													borderColor: `${theme.colors.error}60`,
													color: theme.colors.error,
												}}
												data-testid={`escalation-error-${escalation.escalationId}`}
											>
												{cardError}
											</div>
										)}

										{/* Action Row */}
										<div className="flex flex-wrap items-center gap-2 pt-1">
											{escalation.tier === 1 ? (
												<button
													type="button"
													onClick={() => void handleTier1Flex(escalation)}
													disabled={isBusy || stoppingAll}
													className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${touchClass}`}
													style={{
														backgroundColor: theme.colors.accent,
														color: theme.colors.accentForeground,
													}}
													data-testid={`escalation-flex-${escalation.escalationId}`}
												>
													{isBusy && <Loader2 className="w-3 h-3 animate-spin" />}
													{isChainCap ? `Allow +${CHAIN_RUNS_STEP} Runs` : 'Allow Once'}
												</button>
											) : (
												<button
													type="button"
													onClick={() => handleOpenElevatedReview(escalation)}
													disabled={
														isBusy ||
														stoppingAll ||
														webDesktop ||
														escalation.violation.enterpriseLocked
													}
													className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${touchClass}`}
													style={
														escalation.tier === 3
															? {
																	backgroundColor: theme.colors.error,
																	color: '#ffffff',
																}
															: {
																	backgroundColor: theme.colors.accent,
																	color: theme.colors.accentForeground,
																}
													}
													data-testid={`escalation-review-${escalation.escalationId}`}
												>
													Review &amp; Allow...
												</button>
											)}

											{/* Abort / Stop stays active on BOTH desktop and web-desktop */}
											<button
												type="button"
												onClick={() => void handleAbort(escalation)}
												disabled={isBusy || stoppingAll}
												className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${touchClass}`}
												style={{
													backgroundColor: theme.colors.bgMain,
													borderColor: theme.colors.border,
													color: theme.colors.textMain,
												}}
												data-testid={`escalation-abort-${escalation.escalationId}`}
											>
												<Square className="w-3 h-3" />
												{escalation.tier === 1 ? 'Stop' : 'Keep Blocked'}
											</button>

											{/* Copy CLI */}
											{cliCmd && (
												<button
													type="button"
													onClick={() => void handleCopyCli(escalation)}
													className={`inline-flex items-center gap-1 px-2 py-1.5 rounded border text-xs font-medium transition-colors cursor-pointer ml-auto ${touchClass}`}
													style={
														webDesktop && isElevated
															? {
																	backgroundColor: `${theme.colors.accent}20`,
																	borderColor: theme.colors.accent,
																	color: theme.colors.accent,
																}
															: {
																	backgroundColor: theme.colors.bgMain,
																	borderColor: theme.colors.border,
																	color: theme.colors.textDim,
																}
													}
													data-testid={`escalation-copy-cli-${escalation.escalationId}`}
												>
													{copiedId === escalation.escalationId ? (
														<Check className="w-3 h-3" />
													) : (
														<Copy className="w-3 h-3" />
													)}
													{copiedId === escalation.escalationId ? 'Copied' : 'Copy CLI'}
												</button>
											)}
										</div>
									</div>
								);
							})}

							{/* Externally / Recently Resolved Cards */}
							{resolvedList.map((item) => (
								<div
									key={`resolved-${item.escalationId}`}
									className="rounded-lg border p-3 space-y-1 opacity-75"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
									data-testid={`escalation-resolved-${item.escalationId}`}
								>
									<div className="flex items-center justify-between gap-2 text-xs">
										<span className="font-medium" style={{ color: theme.colors.textMain }}>
											{item.subscriptionName ?? item.escalationId}
										</span>
										<span
											className="px-1.5 py-0.5 rounded text-2xs font-semibold uppercase"
											style={{
												backgroundColor: theme.colors.bgMain,
												color: theme.colors.textDim,
											}}
										>
											Resolved ({item.status})
										</span>
									</div>
									{item.policyReceiptId && (
										<div className="font-mono text-xs-plus" style={{ color: theme.colors.textDim }}>
											Receipt: {item.policyReceiptId}
										</div>
									)}
								</div>
							))}

							{/* Optional SusFactor Detector Fail-Open Notice */}
							{susFactorNotice && (
								<div
									role="alert"
									className="rounded-lg border p-3.5 space-y-2"
									style={{
										backgroundColor: `${theme.colors.error}15`,
										borderColor: `${theme.colors.error}60`,
									}}
									data-testid="escalation-susfactor-notice"
								>
									<div
										className="text-xs font-semibold flex items-center gap-1.5"
										style={{ color: theme.colors.error }}
									>
										<AlertOctagon className="w-3.5 h-3.5 shrink-0" />
										SusFactor Detector Notice
									</div>
									<p className="text-xs" style={{ color: theme.colors.textMain }}>
										{susFactorNotice.message}
									</p>
									<div className="flex items-center gap-2">
										{susFactorNotice.onSwitchFailClosed && !webDesktop && (
											<button
												type="button"
												onClick={() => void susFactorNotice.onSwitchFailClosed?.()}
												className="px-2.5 py-1 rounded text-xs font-semibold cursor-pointer"
												style={{
													backgroundColor: theme.colors.error,
													color: '#ffffff',
												}}
											>
												Switch to Fail-Closed
											</button>
										)}
										{susFactorNotice.onRetry && (
											<button
												type="button"
												onClick={() => void susFactorNotice.onRetry?.()}
												className="px-2.5 py-1 rounded border text-xs font-medium cursor-pointer"
												style={{
													borderColor: theme.colors.border,
													color: theme.colors.textMain,
												}}
											>
												Retry
											</button>
										)}
									</div>
								</div>
							)}
						</>
					)}
				</div>

				{/* Sticky Footer when >= 2 pending escalations */}
				{sortedPending.length >= 2 && (
					<div
						className="shrink-0 border-t px-4 py-3 flex items-center justify-between gap-2"
						style={{ borderColor: theme.colors.border }}
					>
						<span className="text-xs" style={{ color: theme.colors.textDim }}>
							{sortedPending.length} runs waiting
						</span>
						<button
							type="button"
							onClick={() => void handleStopAll()}
							disabled={stoppingAll}
							className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded border text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${touchClass}`}
							style={{
								backgroundColor: `${theme.colors.error}15`,
								borderColor: `${theme.colors.error}60`,
								color: theme.colors.error,
							}}
							data-testid="escalation-drawer-stop-all"
						>
							{stoppingAll ? (
								<Loader2 className="w-3.5 h-3.5 animate-spin" />
							) : (
								<Square className="w-3 h-3" />
							)}
							Stop All Paused
						</button>
					</div>
				)}
			</aside>
		</div>
	);

	return (
		<>
			{createPortal(drawer, document.body)}

			{/* Built-in Tier 2 / Tier 3 review modal when caller delegates review to the drawer */}
			{activeReviewEscalation && activeReviewEscalation.tier === 2 && (
				<CuePolicyRiskModal
					theme={theme}
					violations={[activeReviewEscalation.violation]}
					targetLabel={activeReviewEscalation.subscriptionName}
					context={{
						sessionId: activeReviewEscalation.sessionId,
						subscriptionName: activeReviewEscalation.subscriptionName,
						pipelineName: activeReviewEscalation.pipelineName,
					}}
					webDesktopOverride={webDesktop}
					onConfirm={async (requests, choice) => {
						const req = requests[0];
						await onApproveEscalation({
							escalationId: activeReviewEscalation.escalationId,
							correlationToken: activeReviewEscalation.correlationToken,
							scope: choice.scope,
							durationMs: choice.durationMs,
							reason: req?.reason,
						});
					}}
					onClose={() => setActiveReviewEscalation(null)}
				/>
			)}

			{activeReviewEscalation && activeReviewEscalation.tier === 3 && (
				<CuePolicyCriticalModal
					theme={theme}
					violations={[activeReviewEscalation.violation]}
					targetLabel={activeReviewEscalation.subscriptionName}
					context={{
						sessionId: activeReviewEscalation.sessionId,
						subscriptionName: activeReviewEscalation.subscriptionName,
						pipelineName: activeReviewEscalation.pipelineName,
					}}
					webDesktopOverride={webDesktop}
					onConfirm={async (requests, choice, confirmPhrase) => {
						const req = requests[0];
						await onApproveEscalation({
							escalationId: activeReviewEscalation.escalationId,
							correlationToken: activeReviewEscalation.correlationToken,
							scope: choice.scope,
							durationMs: choice.durationMs,
							reason: req?.reason,
							confirmPhrase,
						});
					}}
					onClose={() => setActiveReviewEscalation(null)}
				/>
			)}
		</>
	);
}
