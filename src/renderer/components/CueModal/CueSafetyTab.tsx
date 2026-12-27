/**
 * CueSafetyTab - what Cue's safety rules are doing, in the order a person asks:
 *
 * 1. Needs a decision: every paused run, quarantined delivery, and posture
 *    warning, each with what happened, why, and the options (`CueSafetyAttention`).
 * 2. Overrides in effect: the rules you waived, with time left and a Revoke.
 * 3. Limits: the boundary preset and the numbers it sets.
 * 4. History: the policy audit trail, folded away (`CueSafetyAuditTrail`).
 *
 * States: fixed-height loading skeleton (zero layout shift), an error card with
 * Retry (never fakes "0 overrides" on a failed read), enterprise ceiling locks,
 * and `isWebDesktop()` read-only notices that promote `[Copy CLI]`.
 */

import { memo, useCallback, useMemo, useState } from 'react';
import { AlertOctagon, Hash, Lock, RefreshCw, RotateCcw, Settings, Trash2 } from 'lucide-react';
import type {
	CueBoundaryPreset,
	CueConcreteBoundaryPreset,
	CuePendingEscalationSummary,
	CuePolicyAuditEvent,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import {
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	formatCueDailyUsdCap,
	getCueBoundaryPresetConfig,
} from '../../../shared/cue/policy-registry';
import { DEFAULT_CUE_SETTINGS } from '../../../shared/cue/contracts';
import {
	isSusFactorFailOpen,
	summarizeCueScreen,
	type CueScreenStatus,
} from '../../../shared/cue/screen-status';
import type { CueSusFactorBlock } from '../../../main/cue/cue-db';
import type { CuePresetState } from '../../../main/cue/policy/cue-policy-service';
import type {
	CueEscalationResolveResult,
	CueSusFactorActionResult,
} from '../../../main/cue/policy/cue-policy-runtime';
import type {
	CuePolicyAbortEscalationInput,
	CueSusFactorAllowRequest,
	CueSusFactorDismissRequest,
} from '../../../main/preload/cuePolicy';
import type { Theme } from '../../types';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isCoarsePointer } from '../../utils/touch';
import { groupOpenQuarantines } from '../../utils/cueQuarantine';
import { pendingCueEscalations } from '../../utils/cueSafetyAttention';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { SkeletonBox } from '../ui/SkeletonBox';
import { Spinner } from '../ui/Spinner';
import { ConfirmModal } from '../ConfirmModal';
import { formatRemainingTtl, shortHash } from './policy/policyUiHelpers';
import { CueSafetyAttention, cuePolicyTitle } from './safety/CueSafetyAttention';
import { CueSafetyAuditTrail } from './safety/CueSafetyAuditTrail';
import { CopyCliButton, CuePolicyTierBadge, CueStatusBanner } from './shared';

const PRESET_ORDER: Record<CueConcreteBoundaryPreset, number> = {
	strict: 0,
	balanced: 1,
	'power-user': 2,
};

/** One sentence on what each preset means for the user, shown under the picker. */
const PRESET_HINTS: Record<CueConcreteBoundaryPreset, string> = {
	strict:
		'Lowest limits. External events run read-only. With SusFactor on, one with no verdict is blocked.',
	balanced:
		'The default. With SusFactor on, an external event with no verdict pauses and asks you.',
	'power-user': 'Highest limits. With SusFactor on, an external event with no verdict still runs.',
};

/**
 * Custom has no limits of its own: it runs on the highest preset the user may
 * pick (Power User, or a lower organization ceiling), and cue.yaml or Settings
 * values replace any of them.
 */
function customPresetHint(highestPresetLabel: string): string {
	return `Starts from the ${highestPresetLabel} limits, the highest you may use. Set your own in Settings or cue.yaml.`;
}

export interface CueSafetyTabProps {
	theme: Theme;
	presetState: CuePresetState | null;
	/** Which screen outside events go through. Null until it has loaded. */
	screenStatus: CueScreenStatus | null;
	waivers: CueWaiverRecord[];
	/** Every escalation the policy hook holds; the tab lists the pending ones. */
	escalations: CuePendingEscalationSummary[];
	susFactorBlocks: CueSusFactorBlock[];
	auditEvents: CuePolicyAuditEvent[];
	auditNextCursor: string | null;
	loading: boolean;
	error: string | null;
	nowMs: number;
	/** True once the user accepted the SusFactor fail-open posture in this window. */
	failOpenAcknowledged?: boolean;
	onAcknowledgeFailOpen?: () => void;
	onRestoreFailOpenWarning?: () => void;
	onRefresh: () => Promise<void>;
	onSetPreset: (preset: CueBoundaryPreset) => Promise<CuePresetState>;
	onRevokeWaiver: (waiverId: string, reason?: string) => Promise<CueWaiverRecord | null>;
	onRevokeAllWaivers: (options?: {
		projectRoot?: string;
		tier?: 1 | 2 | 3;
		reason?: string;
	}) => Promise<CueWaiverRecord[]>;
	onAbortEscalation: (input: CuePolicyAbortEscalationInput) => Promise<CueEscalationResolveResult>;
	onAllowSusFactorBlock: (input: CueSusFactorAllowRequest) => Promise<CueSusFactorActionResult>;
	onDismissSusFactorBlock: (input: CueSusFactorDismissRequest) => Promise<CueSusFactorActionResult>;
	onLoadMoreAudit: () => Promise<void>;
	/** Open the escalation drawer on one parked run (its Review & Allow flow). */
	onReviewEscalation: (escalationId: string) => void;
	/** Optional deep-link into Settings -> Plugins -> Maestro Cue -> Safety & Boundaries. */
	onOpenSafetySettings?: () => void;
	/** Lifted audit filter state + ref so CueModal's Escape ladder clears the search first. */
	auditSearchQuery?: string;
	setAuditSearchQuery?: (query: string) => void;
	auditSearchInputRef?: React.RefObject<HTMLInputElement>;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

function SectionHeading({ theme, children }: { theme: Theme; children: React.ReactNode }) {
	return (
		<h3
			className="text-xs font-bold uppercase tracking-wider"
			style={{ color: theme.colors.textDim }}
		>
			{children}
		</h3>
	);
}

function LimitCard({
	theme,
	label,
	value,
	note,
	valueColor,
}: {
	theme: Theme;
	label: string;
	value: string;
	note: string;
	valueColor?: string;
}) {
	return (
		<div
			className="rounded-lg border p-3"
			style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
		>
			<div className="text-2xs uppercase tracking-wider" style={{ color: theme.colors.textDim }}>
				{label}
			</div>
			<div
				className="text-sm font-semibold mt-1 tabular-nums"
				style={{ color: valueColor ?? theme.colors.textMain }}
			>
				{value}
			</div>
			<div className="text-2xs mt-0.5 tabular-nums" style={{ color: theme.colors.textDim }}>
				{note}
			</div>
		</div>
	);
}

function CueSafetyTabInner({
	theme,
	presetState,
	screenStatus,
	waivers,
	escalations,
	susFactorBlocks,
	auditEvents,
	auditNextCursor,
	loading,
	error,
	nowMs,
	failOpenAcknowledged = false,
	onAcknowledgeFailOpen,
	onRestoreFailOpenWarning,
	onRefresh,
	onSetPreset,
	onRevokeWaiver,
	onRevokeAllWaivers,
	onAbortEscalation,
	onAllowSusFactorBlock,
	onDismissSusFactorBlock,
	onLoadMoreAudit,
	onReviewEscalation,
	onOpenSafetySettings,
	auditSearchQuery,
	setAuditSearchQuery,
	auditSearchInputRef,
	webDesktopOverride,
}: CueSafetyTabProps) {
	const [confirmRevertAll, setConfirmRevertAll] = useState(false);
	const [strictRevokePrompt, setStrictRevokePrompt] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [mutationError, setMutationError] = useState<string | null>(null);

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const coarse = isCoarsePointer();

	const effectivePreset: CueBoundaryPreset = presetState?.preset ?? 'balanced';
	const presetConfig = presetState?.config ?? getCueBoundaryPresetConfig('balanced');
	const enterpriseMaxPreset = presetState?.enterpriseMaxPreset ?? 'power-user';
	const hasEnterpriseCeiling = presetState?.managedPolicyRevision != null;
	const susFactorFailOpen = isSusFactorFailOpen(screenStatus);
	const screenSummary = summarizeCueScreen(screenStatus);

	const pendingEscalations = useMemo(() => pendingCueEscalations(escalations), [escalations]);

	const activeWaivers = useMemo(
		() =>
			waivers.filter((w) => w.revokedAt === null && (w.expiresAt === null || w.expiresAt > nowMs)),
		[waivers, nowMs]
	);

	const quarantineGroups = useMemo(() => groupOpenQuarantines(susFactorBlocks), [susFactorBlocks]);

	const presetOptions = useMemo<ReadonlyArray<SegmentedOption<CueBoundaryPreset>>>(() => {
		const maxRank = PRESET_ORDER[enterpriseMaxPreset];
		const base: Array<{ value: CueBoundaryPreset; label: string }> = [
			{ value: 'strict', label: 'Strict' },
			{ value: 'balanced', label: 'Balanced' },
			{ value: 'power-user', label: 'Power User' },
			{ value: 'custom', label: 'Custom' },
		];
		return base.map((item) => {
			const isLocked =
				hasEnterpriseCeiling && item.value !== 'custom' && PRESET_ORDER[item.value] > maxRank;
			return {
				value: item.value,
				label: item.label,
				icon: isLocked ? Lock : undefined,
				title: isLocked
					? `Capped by organization policy (max preset: ${enterpriseMaxPreset})`
					: undefined,
			};
		});
	}, [enterpriseMaxPreset, hasEnterpriseCeiling]);

	/** One mutation at a time: marks it busy, and puts a failure where the user sees it. */
	const runAction = useCallback(
		async (key: string, failureMessage: string, action: () => Promise<unknown>) => {
			setBusyKey(key);
			setMutationError(null);
			try {
				await action();
			} catch (err) {
				setMutationError(err instanceof Error ? err.message : failureMessage);
			} finally {
				setBusyKey(null);
			}
		},
		[]
	);

	const handleSelectPreset = useCallback(
		async (nextPreset: CueBoundaryPreset) => {
			if (webDesktop) return;
			if (
				hasEnterpriseCeiling &&
				nextPreset !== 'custom' &&
				PRESET_ORDER[nextPreset] > PRESET_ORDER[enterpriseMaxPreset]
			) {
				setMutationError(
					`Organization policy caps Cue boundary presets at "${enterpriseMaxPreset}".`
				);
				return;
			}
			await runAction(`preset:${nextPreset}`, 'Failed to change safety preset', async () => {
				await onSetPreset(nextPreset);
				setStrictRevokePrompt(nextPreset === 'strict' && activeWaivers.length > 0);
			});
		},
		[
			webDesktop,
			hasEnterpriseCeiling,
			enterpriseMaxPreset,
			runAction,
			onSetPreset,
			activeWaivers.length,
		]
	);

	const handleRevokeOne = useCallback(
		(waiverId: string) =>
			runAction(`revoke:${waiverId}`, 'Failed to revoke override', () =>
				onRevokeWaiver(waiverId, 'Revoked from Cue Safety tab')
			),
		[runAction, onRevokeWaiver]
	);

	const handleRevokeAll = useCallback(async () => {
		if (webDesktop) return;
		await runAction('revoke-all', 'Failed to revoke overrides', async () => {
			await onRevokeAllWaivers({ reason: 'Reverted all overrides from Cue Safety tab' });
			setStrictRevokePrompt(false);
		});
	}, [webDesktop, runAction, onRevokeAllWaivers]);

	const handleDismissQuarantine = useCallback(
		(key: string, blocks: CueSusFactorBlock[]) => {
			if (webDesktop) return;
			const failureMessage = 'Failed to dismiss the quarantined event';
			void runAction(key, failureMessage, async () => {
				for (const block of blocks) {
					const result = await onDismissSusFactorBlock({
						subscriptionId: block.subscriptionId,
						contentHash: block.contentHash,
						reason: 'Dismissed from Cue Safety Quarantine',
					});
					if (!result.ok) throw new Error(result.error ?? failureMessage);
				}
			});
		},
		[webDesktop, runAction, onDismissSusFactorBlock]
	);

	const handleKeepEscalationBlocked = useCallback(
		(escalation: CuePendingEscalationSummary) => {
			void runAction(
				`keep-blocked:${escalation.escalationId}`,
				'Could not stop the paused run',
				() =>
					onAbortEscalation({
						escalationId: escalation.escalationId,
						correlationToken: escalation.correlationToken,
						reason: 'Kept blocked from Cue Safety tab',
					})
			);
		},
		[runAction, onAbortEscalation]
	);

	const btnClass = coarse ? 'min-h-[44px] px-3 py-2 text-xs' : 'px-2.5 py-1 text-xs';

	// Loading state (fixed-height skeletons -> zero CLS)
	if (loading && !presetState && !error) {
		return (
			<div
				className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5"
				data-testid="cue-safety-loading"
			>
				<div className="space-y-3">
					<SkeletonBox theme={theme} className="h-6 w-52" />
					<div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
						{Array.from({ length: 4 }).map((_, i) => (
							<SkeletonBox key={i} theme={theme} className="h-20 w-full rounded-lg" />
						))}
					</div>
				</div>
				<div className="space-y-2">
					<SkeletonBox theme={theme} className="h-5 w-44" />
					<SkeletonBox theme={theme} className="h-24 w-full rounded-lg" />
				</div>
			</div>
		);
	}

	// Error state (never silently shows "0 overrides" when ledger read fails!)
	if (error) {
		return (
			<div className="flex-1 min-h-0 overflow-y-auto px-5 py-4" data-testid="cue-safety-error">
				<div
					role="alert"
					className="rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
					}}
				>
					<div className="flex items-start gap-2.5 min-w-0">
						<AlertOctagon
							className="w-4 h-4 shrink-0 mt-0.5"
							style={{ color: theme.colors.error }}
						/>
						<div className="text-xs space-y-1">
							<div className="font-semibold" style={{ color: theme.colors.error }}>
								Could not read Cue safety policy ledger
							</div>
							<div style={{ color: theme.colors.textMain }}>{error}</div>
						</div>
					</div>
					<button
						type="button"
						onClick={() => void onRefresh()}
						className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium cursor-pointer`}
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="cue-safety-retry-btn"
					>
						<RefreshCw className="w-3.5 h-3.5" />
						Retry
					</button>
				</div>
			</div>
		);
	}

	return (
		<div
			className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-6 select-text"
			data-testid="cue-safety-tab"
		>
			{mutationError && (
				<CueStatusBanner
					theme={theme}
					tone="error"
					role="alert"
					action={
						<button
							type="button"
							onClick={() => setMutationError(null)}
							className="underline cursor-pointer"
						>
							Dismiss
						</button>
					}
				>
					{mutationError}
				</CueStatusBanner>
			)}

			{webDesktop && (
				<CueStatusBanner
					theme={theme}
					tone="warning"
					icon={<Lock className="w-3.5 h-3.5" />}
					testId="cue-safety-web-desktop-banner"
					action={<CopyCliButton command="maestro-cli cue policy list --json" theme={theme} />}
				>
					Remote browser session: Grant on Desktop or via local maestro-cli for preset changes,
					quarantine approvals, and bulk revocations.
				</CueStatusBanner>
			)}

			<CueSafetyAttention
				theme={theme}
				nowMs={nowMs}
				webDesktop={webDesktop}
				buttonClass={btnClass}
				escalations={pendingEscalations}
				quarantineGroups={quarantineGroups}
				showFailOpen={susFactorFailOpen && !failOpenAcknowledged}
				busyKey={busyKey}
				onReviewEscalation={onReviewEscalation}
				onKeepEscalationBlocked={handleKeepEscalationBlocked}
				onAllowSusFactorBlock={onAllowSusFactorBlock}
				onDismissQuarantine={handleDismissQuarantine}
				onSwitchToBalanced={() => void handleSelectPreset('balanced')}
				onAcceptFailOpen={() => onAcknowledgeFailOpen?.()}
				webDesktopOverride={webDesktopOverride}
			/>

			{/* Overrides in effect */}
			<section className="space-y-2.5" aria-label="Overrides in effect">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<SectionHeading theme={theme}>
							Overrides in effect ({activeWaivers.length})
						</SectionHeading>
						<p className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Rules you chose to waive. Each one ends on its own, or when the thing it covers
							changes.
						</p>
					</div>
					{activeWaivers.length > 0 && (
						<div className="flex flex-wrap items-center gap-2 select-none">
							{webDesktop ? (
								<CopyCliButton
									command="maestro-cli cue policy revoke --all"
									theme={theme}
									label="Copy CLI (Revert All)"
									title="Grant on Desktop or via local maestro-cli"
									className={btnClass}
									testId="copy-revoke-all-cli-btn"
								/>
							) : null}
							<button
								type="button"
								disabled={webDesktop || busyKey !== null}
								onClick={() => setConfirmRevertAll(true)}
								className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`}
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: `${theme.colors.warning}60`,
									color: theme.colors.warning,
								}}
								title={
									webDesktop
										? 'Grant on Desktop or via local maestro-cli'
										: 'Revoke all active waivers and return to safe defaults'
								}
								data-testid="revert-all-waivers-btn"
							>
								{busyKey === 'revoke-all' ? (
									<Spinner size={14} decorative />
								) : (
									<RotateCcw className="w-3.5 h-3.5" />
								)}
								Revert All to Safe Defaults
							</button>
						</div>
					)}
				</div>

				{activeWaivers.length === 0 ? (
					<div
						className="rounded-lg border px-4 py-3 text-xs"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						data-testid="cue-safety-waivers-empty"
					>
						None. Every rule is at its {presetConfig.label} default.
					</div>
				) : (
					<div className="space-y-2" data-testid="cue-safety-waivers-list">
						{activeWaivers.map((waiver) => {
							const pinHash = shortHash(
								waiver.subscriptionHash ??
									waiver.configHash ??
									waiver.bundleHash ??
									waiver.contentHash
							);
							const targetText =
								waiver.subscriptionName ??
								waiver.pipelineName ??
								waiver.projectRoot ??
								waiver.scope;
							const revokeCli = `maestro-cli cue policy revoke ${waiver.waiverId}`;
							const isRevoking = busyKey === `revoke:${waiver.waiverId}`;

							return (
								<div
									key={waiver.waiverId}
									className="rounded-lg border px-3.5 py-2.5 space-y-1.5 text-xs"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
									data-testid={`cue-waiver-row-${waiver.waiverId}`}
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex flex-wrap items-center gap-1.5 min-w-0">
											<CuePolicyTierBadge tier={waiver.tier} theme={theme} tier1Color="accent" />
											<span
												className="text-sm font-semibold"
												style={{ color: theme.colors.textMain }}
											>
												{targetText}
											</span>
											<span style={{ color: theme.colors.textDim }}>
												may bypass {cuePolicyTitle(waiver.policyId)}
											</span>
											<span className="font-mono text-2xs" style={{ color: theme.colors.textDim }}>
												({waiver.policyId})
											</span>
										</div>

										<div className="flex items-center gap-1.5 shrink-0 select-none">
											<CopyCliButton
												command={revokeCli}
												theme={theme}
												variant="subtle"
												size="2xs"
												title={revokeCli}
											/>
											<button
												type="button"
												disabled={busyKey !== null}
												onClick={() => void handleRevokeOne(waiver.waiverId)}
												className={`${btnClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer`}
												style={{
													backgroundColor: `${theme.colors.error}15`,
													borderColor: `${theme.colors.error}50`,
													color: theme.colors.error,
												}}
												data-testid={`revoke-waiver-${waiver.waiverId}`}
											>
												{isRevoking ? (
													<Spinner size={12} decorative />
												) : (
													<Trash2 className="w-3 h-3" />
												)}
												Revoke
											</button>
										</div>
									</div>

									<div
										className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs"
										style={{ color: theme.colors.textDim }}
									>
										<span>
											Scope:{' '}
											<strong style={{ color: theme.colors.textMain }}>{waiver.scope}</strong>
										</span>
										<span className="tabular-nums" data-testid={`waiver-ttl-${waiver.waiverId}`}>
											Ends in:{' '}
											<strong style={{ color: theme.colors.textMain }}>
												{formatRemainingTtl(waiver.expiresAt, nowMs)}
											</strong>
										</span>
										{pinHash && (
											<span
												className="inline-flex items-center gap-0.5 font-mono px-1.5 py-0.5 rounded"
												style={{
													backgroundColor: theme.colors.bgMain,
													color: theme.colors.textMain,
												}}
												data-testid={`waiver-hash-${waiver.waiverId}`}
											>
												<Hash className="w-2.5 h-2.5" aria-hidden="true" />
												SHA-256 {pinHash}
											</span>
										)}
										<span className="font-mono">Receipt: {waiver.receiptId}</span>
									</div>

									{waiver.reason && (
										<div className="text-xs italic" style={{ color: theme.colors.textDim }}>
											Reason: &ldquo;{waiver.reason}&rdquo;
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</section>

			{/* Limits */}
			<section className="space-y-3" aria-label="Limits">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<SectionHeading theme={theme}>Limits</SectionHeading>
						<p className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							How much Cue may do before it pauses and asks. Hard floors and the overrides above
							never loosen with a preset.
						</p>
					</div>
					{onOpenSafetySettings && (
						<button
							type="button"
							onClick={onOpenSafetySettings}
							className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium cursor-pointer transition-colors hover:opacity-90 select-none`}
							style={{
								backgroundColor:
									effectivePreset === 'custom' ? `${theme.colors.accent}15` : theme.colors.bgMain,
								borderColor:
									effectivePreset === 'custom' ? `${theme.colors.accent}60` : theme.colors.border,
								color: effectivePreset === 'custom' ? theme.colors.accent : theme.colors.textMain,
							}}
							title="Open Safety & Boundaries settings to customize runtime limits"
							data-testid="cue-safety-configure-limits-btn"
						>
							<Settings className="w-3.5 h-3.5" />
							Configure Limits
						</button>
					)}
				</div>

				{/* Preset picker row */}
				<div
					className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
					}}
				>
					<div className="flex flex-wrap items-center gap-2.5">
						<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
							Preset
						</span>
						<div className={webDesktop ? 'opacity-60 pointer-events-none' : undefined}>
							<SegmentedControl<CueBoundaryPreset>
								value={effectivePreset}
								onChange={(next) => void handleSelectPreset(next)}
								options={presetOptions}
								theme={theme}
								ariaLabel="Cue safety boundary preset"
								testId="cue-safety-preset-control"
							/>
						</div>
					</div>
					{webDesktop && (
						<CopyCliButton
							command={`maestro-cli cue policy preset set ${effectivePreset}`}
							theme={theme}
						/>
					)}
				</div>

				<p
					className="text-xs"
					style={{ color: theme.colors.textDim }}
					data-testid="cue-safety-preset-hint"
				>
					{effectivePreset === 'custom'
						? customPresetHint(presetConfig.label)
						: PRESET_HINTS[effectivePreset]}
				</p>

				{/* Enterprise managed ceiling notice */}
				{hasEnterpriseCeiling && (
					<CueStatusBanner
						theme={theme}
						tone="accent"
						textColor={theme.colors.textMain}
						icon={<Lock className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />}
						testId="cue-safety-enterprise-ceiling"
					>
						Managed organization ceiling active (rev {presetState?.managedPolicyRevision}): max
						preset capped at <span className="font-semibold">{enterpriseMaxPreset}</span>
						{presetState?.clamped
							? ` (requested "${presetState.requestedPreset}" was clamped)`
							: ''}
						.
					</CueStatusBanner>
				)}

				{/* Switching down to Strict prompt */}
				{strictRevokePrompt && activeWaivers.length > 0 && !webDesktop && (
					<CueStatusBanner
						theme={theme}
						tone="warning"
						textColor={theme.colors.textMain}
						testId="strict-also-revoke-banner"
						action={
							<button
								type="button"
								onClick={() => void handleRevokeAll()}
								className="px-2.5 py-1 rounded border text-xs font-medium cursor-pointer"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: `${theme.colors.warning}60`,
									color: theme.colors.warning,
								}}
							>
								Also Revoke {activeWaivers.length} Active{' '}
								{activeWaivers.length === 1 ? 'Override' : 'Overrides'}
							</button>
						}
					>
						Switched to Strict preset, but {activeWaivers.length} active{' '}
						{activeWaivers.length === 1 ? 'override remains' : 'overrides remain'}.
					</CueStatusBanner>
				)}

				{/* The fail-open warning, once accepted, stays reachable here */}
				{susFactorFailOpen && failOpenAcknowledged && onRestoreFailOpenWarning && (
					<div
						className="text-xs flex flex-wrap items-center gap-2"
						style={{ color: theme.colors.textDim }}
						data-testid="cue-safety-failopen-accepted"
					>
						<span>You accepted the fail-open risk, so Cue stopped warning about it.</span>
						<button
							type="button"
							onClick={onRestoreFailOpenWarning}
							className="underline cursor-pointer select-none"
							style={{ color: theme.colors.textMain }}
						>
							Warn me again
						</button>
					</div>
				)}

				<div className="grid grid-cols-2 lg:grid-cols-4 gap-3" data-testid="cue-safety-limit-cards">
					<LimitCard
						theme={theme}
						label="Runs at once"
						value={`${presetConfig.max_global_concurrent} total`}
						note={`Per agent: ${DEFAULT_CUE_SETTINGS.max_concurrent} unless cue.yaml sets max_concurrent (up to ${presetConfig.max_concurrent} without asking)`}
					/>
					<LimitCard
						theme={theme}
						label="Chain length"
						value={`${presetConfig.max_chain_runs} runs · depth ${presetConfig.max_chain_depth}`}
						note="Per triggering event"
					/>
					<LimitCard
						theme={theme}
						label="Rate and spend"
						value={`${presetConfig.max_runs_per_hour}/hr · ${formatCueDailyUsdCap(presetConfig.max_cost_usd_per_day)}`}
						note="Runs per subscription; spend across all of Cue"
					/>
					<LimitCard
						theme={theme}
						label="External events"
						value={screenSummary.value}
						note={`${screenSummary.note} Run as: ${presetConfig.external_trigger_permission_mode} · shell args: ${presetConfig.shell_arg_mode}`}
						valueColor={screenSummary.tone === 'warning' ? theme.colors.warning : undefined}
					/>
				</div>
				<p
					className="text-xs"
					style={{ color: theme.colors.textDim }}
					data-testid="cue-safety-limits-footnote"
				>
					A subscription pauses for {CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS.defaultValue} minutes after{' '}
					{presetConfig.circuit_breaker_failures} failures in a row. Each number above applies
					wherever cue.yaml does not set its own value; a value set in cue.yaml or Settings takes
					its place.
				</p>
			</section>

			<CueSafetyAuditTrail
				theme={theme}
				auditEvents={auditEvents}
				auditNextCursor={auditNextCursor}
				onLoadMoreAudit={onLoadMoreAudit}
				auditSearchQuery={auditSearchQuery}
				setAuditSearchQuery={setAuditSearchQuery}
				auditSearchInputRef={auditSearchInputRef}
			/>

			{/* Confirm Revert All Modal */}
			{confirmRevertAll && (
				<ConfirmModal
					theme={theme}
					title="Revert All Safety Overrides"
					message={`Revoke all ${activeWaivers.length} active Cue safety ${activeWaivers.length === 1 ? 'override' : 'overrides'} and return to safe defaults?`}
					confirmLabel="Revert All"
					destructive
					onConfirm={() => {
						setConfirmRevertAll(false);
						void handleRevokeAll();
					}}
					onClose={() => setConfirmRevertAll(false)}
				/>
			)}
		</div>
	);
}

export const CueSafetyTab = memo(CueSafetyTabInner);
