/**
 * CueRuntimeAlertBanner - Non-blocking sticky alert banner inside CueModal.
 *
 * Mounts directly below `CueModalHeader` so runtime boundary hits and loud
 * SusFactor fail-open warnings remain visible across every Cue tab without
 * stealing focus or interrupting Pipeline Graph edits.
 *
 * - Tier 1 runtime hits (e.g. chain run cap) provide 1-click `[Allow +25]`
 *   and `[Stop Chain]` directly on the banner (zero modal fatigue).
 * - Tier 2/3 runtime hits open `CueEscalationDrawer` for full blast-radius review.
 * - `role="status"` (`aria-live="polite"`) escalates to `role="alert"`
 *   (`aria-live="assertive"`) when a Tier 3 hit or SusFactor fail-open is active.
 * - `onDismiss` adds a close control. The owner decides what a dismissal hides
 *   (see `utils/cueSafetyAttention.ts`); the open items stay on the Safety tab.
 */

import { memo, useMemo, useState } from 'react';
import {
	AlertOctagon,
	AlertTriangle,
	Loader2,
	ShieldAlert,
	SlidersHorizontal,
	Square,
	X,
} from 'lucide-react';
import type { CuePendingEscalationSummary } from '../../../shared/cue/policy-contracts';
import type { CueEscalationResolveResult } from '../../../main/cue/policy/cue-policy-runtime';
import type {
	CuePolicyAbortEscalationInput,
	CuePolicyApproveEscalationInput,
} from '../../../main/preload/cuePolicy';
import type { Theme } from '../../types';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isCoarsePointer } from '../../utils/touch';
import { pendingCueEscalations } from '../../utils/cueSafetyAttention';

const CHAIN_RUNS_STEP = 25;
const MAX_CHAIN_RUNS_OVERRIDE = 250;

function computeNextChainRuns(escalation: CuePendingEscalationSummary): number {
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

export interface CueRuntimeAlertBannerProps {
	theme: Theme;
	escalations: CuePendingEscalationSummary[];
	susFactorFailOpen?: boolean;
	onInspectEscalations: (escalationId?: string) => void;
	onApproveEscalation: (
		input: CuePolicyApproveEscalationInput
	) => Promise<CueEscalationResolveResult>;
	onAbortEscalation: (input: CuePolicyAbortEscalationInput) => Promise<CueEscalationResolveResult>;
	onSwitchFailClosed?: () => void | Promise<void>;
	/** Hide the banner. Omit to render it without a close control. */
	onDismiss?: () => void;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

function CueRuntimeAlertBannerInner({
	theme,
	escalations,
	susFactorFailOpen = false,
	onInspectEscalations,
	onApproveEscalation,
	onAbortEscalation,
	onSwitchFailClosed,
	onDismiss,
	webDesktopOverride,
}: CueRuntimeAlertBannerProps) {
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const coarse = isCoarsePointer();

	const pending = useMemo(() => pendingCueEscalations(escalations), [escalations]);

	if (pending.length === 0 && !susFactorFailOpen) {
		return null;
	}

	const primary = pending[0] ?? null;
	const secondary = pending[1] ?? null;
	const remainingCount = pending.length > 1 ? pending.length - 1 : 0;
	const hasCritical = pending.some((e) => e.tier === 3);
	const isAssertive = hasCritical || susFactorFailOpen;

	const firstTier1Chain = pending.find(
		(e) => e.tier === 1 && e.policyId === 'cue.guard.chain-depth'
	);

	const accentColor =
		hasCritical || (susFactorFailOpen && pending.length === 0)
			? theme.colors.error
			: theme.colors.warning;

	const handleAllowChainPlus25 = async (escalation: CuePendingEscalationSummary) => {
		if (webDesktop) {
			onInspectEscalations(escalation.escalationId);
			return;
		}
		setBusyKey(`allow:${escalation.escalationId}`);
		setActionError(null);
		try {
			const nextLimit = computeNextChainRuns(escalation);
			await onApproveEscalation({
				escalationId: escalation.escalationId,
				correlationToken: escalation.correlationToken,
				scope: 'once',
				overrideValue: { max_chain_runs: nextLimit },
				reason: `Allow +${CHAIN_RUNS_STEP} chain runs from Cue banner`,
			});
		} catch (err) {
			setActionError(err instanceof Error ? err.message : 'Could not resume paused chain');
		} finally {
			setBusyKey(null);
		}
	};

	const handleAbortOne = async (escalation: CuePendingEscalationSummary) => {
		setBusyKey(`abort:${escalation.escalationId}`);
		setActionError(null);
		try {
			await onAbortEscalation({
				escalationId: escalation.escalationId,
				correlationToken: escalation.correlationToken,
				reason: 'Stopped from Cue runtime banner',
			});
		} catch (err) {
			setActionError(err instanceof Error ? err.message : 'Could not stop paused run');
		} finally {
			setBusyKey(null);
		}
	};

	const handleStopAll = async () => {
		setBusyKey('stop-all');
		setActionError(null);
		const failures: string[] = [];
		try {
			for (const item of pending) {
				try {
					await onAbortEscalation({
						escalationId: item.escalationId,
						correlationToken: item.correlationToken,
						reason: 'Stopped all paused escalations from Cue runtime banner',
					});
				} catch (err) {
					const label = item.subscriptionName || item.escalationId;
					const detail = err instanceof Error ? err.message : 'abort failed';
					failures.push(`"${label}" (${detail})`);
				}
			}
			if (failures.length > 0) {
				setActionError(`Could not stop ${failures.join(', ')}`);
			}
		} finally {
			setBusyKey(null);
		}
	};

	const handleSwitchFailClosed = async () => {
		if (!onSwitchFailClosed || webDesktop) return;
		setBusyKey('fail-closed');
		setActionError(null);
		try {
			await onSwitchFailClosed();
		} catch (err) {
			setActionError(err instanceof Error ? err.message : 'Could not switch SusFactor mode');
		} finally {
			setBusyKey(null);
		}
	};

	const buttonSizeClass = coarse ? 'min-h-[44px] px-3 py-2 text-xs' : 'px-2.5 py-1 text-xs';

	return (
		<div
			role={isAssertive ? 'alert' : 'status'}
			aria-live={isAssertive ? 'assertive' : 'polite'}
			className="shrink-0 border-b px-5 py-2.5 flex items-start gap-3"
			style={{
				backgroundColor: `${accentColor}12`,
				borderColor: `${accentColor}50`,
			}}
			data-testid="cue-runtime-alert-banner"
		>
			<div className="min-w-0 flex-1 space-y-2">
				{primary && (
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="flex items-start gap-2 min-w-0 flex-1">
							{primary.tier === 3 ? (
								<AlertOctagon
									className="w-4 h-4 shrink-0 mt-0.5"
									style={{ color: theme.colors.error }}
									aria-hidden="true"
								/>
							) : primary.tier === 2 ? (
								<ShieldAlert
									className="w-4 h-4 shrink-0 mt-0.5"
									style={{ color: theme.colors.warning }}
									aria-hidden="true"
								/>
							) : (
								<SlidersHorizontal
									className="w-4 h-4 shrink-0 mt-0.5"
									style={{ color: theme.colors.warning }}
									aria-hidden="true"
								/>
							)}
							<div className="min-w-0 text-xs">
								<div className="flex flex-wrap items-center gap-1.5">
									<span
										className="font-bold uppercase tracking-wide text-2xs px-1.5 py-0.5 rounded"
										style={{
											backgroundColor: `${accentColor}20`,
											color: accentColor,
										}}
									>
										BOUNDARY HIT
									</span>
									<span className="font-semibold" style={{ color: theme.colors.textMain }}>
										&ldquo;{primary.subscriptionName}&rdquo; paused:
									</span>
									<span className="truncate" style={{ color: theme.colors.textMain }}>
										{primary.violation.message}
									</span>
								</div>
								{secondary && (
									<div className="mt-0.5 text-2xs" style={{ color: theme.colors.textDim }}>
										+{remainingCount} more: &ldquo;{secondary.subscriptionName}&rdquo; (
										{secondary.policyId})
									</div>
								)}
							</div>
						</div>

						<div className="flex flex-wrap items-center gap-1.5 shrink-0">
							{/* Single-click Tier 1 chain flex (zero modal) */}
							{firstTier1Chain && (
								<button
									type="button"
									disabled={busyKey !== null}
									onClick={() => void handleAllowChainPlus25(firstTier1Chain)}
									aria-label={`Allow +${CHAIN_RUNS_STEP} runs for ${firstTier1Chain.subscriptionName}`}
									title={`Allow +${CHAIN_RUNS_STEP} more chain runs for "${firstTier1Chain.subscriptionName}"`}
									className={`${buttonSizeClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer`}
									style={{
										backgroundColor: theme.colors.accent,
										borderColor: theme.colors.accent,
										color: theme.colors.accentForeground,
										fontVariantNumeric: 'tabular-nums',
									}}
									data-testid="banner-allow-plus-25"
								>
									{busyKey === `allow:${firstTier1Chain.escalationId}` && (
										<Loader2 className="w-3 h-3 animate-spin" />
									)}
									{firstTier1Chain.escalationId === primary.escalationId
										? `Allow +${CHAIN_RUNS_STEP}`
										: `Allow +${CHAIN_RUNS_STEP} (${firstTier1Chain.subscriptionName})`}
								</button>
							)}

							{/* Single Tier 1 stop OR multi-escalation inspect + stop all */}
							{pending.length === 1 && primary.tier === 1 ? (
								<button
									type="button"
									disabled={busyKey !== null}
									onClick={() => void handleAbortOne(primary)}
									className={`${buttonSizeClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer`}
									style={{
										backgroundColor: theme.colors.bgMain,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="banner-stop-chain"
								>
									<Square className="w-3 h-3" aria-hidden="true" />
									Stop Chain
								</button>
							) : (
								<>
									<button
										type="button"
										disabled={busyKey !== null}
										onClick={() => onInspectEscalations(primary.escalationId)}
										className={`${buttonSizeClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer`}
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: accentColor,
											color: accentColor,
										}}
										data-testid="banner-inspect-escalations"
									>
										Inspect &amp; Decide ({pending.length})
									</button>
									<button
										type="button"
										disabled={busyKey !== null}
										onClick={() => void handleStopAll()}
										className={`${buttonSizeClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer`}
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textDim,
										}}
										data-testid="banner-stop-all-paused"
									>
										Stop All Paused
									</button>
								</>
							)}
						</div>
					</div>
				)}

				{susFactorFailOpen && (
					<div
						className="flex flex-wrap items-center justify-between gap-2 text-xs"
						data-testid="banner-susfactor-fail-open"
					>
						<div className="flex items-center gap-2 min-w-0">
							<AlertTriangle
								className="w-4 h-4 shrink-0"
								style={{ color: theme.colors.error }}
								aria-hidden="true"
							/>
							<span className="font-semibold" style={{ color: theme.colors.error }}>
								SusFactor Fail-Open Active:
							</span>
							<span style={{ color: theme.colors.textMain }}>
								External triggers proceed unscreened when the prompt-injection detector gives no
								verdict.
							</span>
						</div>
						{onSwitchFailClosed && (
							<button
								type="button"
								disabled={busyKey !== null || webDesktop}
								onClick={() => void handleSwitchFailClosed()}
								className={`${buttonSizeClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer shrink-0`}
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: `${theme.colors.error}60`,
									color: theme.colors.error,
								}}
								title={
									webDesktop
										? 'Grant on Desktop or via local maestro-cli'
										: 'Switch preset to Balanced (escalate/fail-closed)'
								}
								data-testid="banner-switch-fail-closed"
							>
								{busyKey === 'fail-closed' && <Loader2 className="w-3 h-3 animate-spin" />}
								Switch to Fail-Closed
							</button>
						)}
					</div>
				)}

				{actionError && (
					<div className="text-xs font-medium" style={{ color: theme.colors.error }} role="alert">
						{actionError}
					</div>
				)}
			</div>
			{onDismiss && (
				<button
					type="button"
					onClick={onDismiss}
					className={`shrink-0 rounded p-1 transition-colors hover:bg-white/10 cursor-pointer ${coarse ? 'min-h-[44px] min-w-[44px] flex items-center justify-center' : ''}`}
					style={{ color: theme.colors.textDim }}
					aria-label="Dismiss safety banner"
					title="Dismiss. Open items stay on the Safety tab."
					data-testid="banner-dismiss"
				>
					<X className="w-3.5 h-3.5" aria-hidden="true" />
				</button>
			)}
		</div>
	);
}

export const CueRuntimeAlertBanner = memo(CueRuntimeAlertBannerInner);
