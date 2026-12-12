/**
 * CuePolicyCriticalModal - Tier 3 Critical / Irreversible confirmation modal.
 *
 * Uses Maestro's shared `<Modal>` with:
 * - `MODAL_PRIORITIES.CUE_POLICY_CRITICAL_CONFIRM` (1007), `zIndex={10004}`, `portal`
 * - `role="alertdialog"` and `ariaDescribedBy` pointing to the consequence banner
 * - `closeOnBackdropClick={false}` and `focusTrap: 'strict'`
 * - `initialFocusRef` pointed at the Reason input (never focusing inside a body effect)
 * - Mandatory Reason (`>= violation.minReasonLength ?? 8` non-whitespace chars)
 * - Dynamic typed confirmation phrase rendered verbatim from `violation.expectedConfirmPhrase`
 * - Canonical destructive CTA (`#ffffff` on `theme.colors.error` matching `ModalFooter` in `Modal.tsx:571`)
 * - `isWebDesktop()` disabled banner promoting `[Copy CLI]`
 */

import { useId, useMemo, useRef, useState } from 'react';
import {
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Loader2,
	Lock,
	AlertOctagon,
	ShieldCheck,
} from 'lucide-react';
import type { CuePolicyViolation, CueWaiverRecord } from '../../../../shared/cue/policy-contracts';
import { CUE_TIER3_MIN_REASON_LENGTH } from '../../../../shared/cue/policy-registry';
import type { CuePolicyGrantRequest } from '../../../../main/preload/cuePolicy';
import type { Theme } from '../../../types';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import { Modal, MODAL_BUTTON_BASE_CLASS, MODAL_BUTTON_SECONDARY_CLASS } from '../../ui/Modal';
import { EscCloseButton } from '../../ui/EscCloseButton';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { isImeComposing } from '../../../utils/ime';
import { isCoarsePointer } from '../../../utils/touch';
import { CueBlastRadiusCard, type CueBlastRadiusSusFactorInfo } from './CueBlastRadiusCard';
import { buildScopeChoices, copyCliRemediation, type ScopeChoice } from './policyUiHelpers';
import type { CuePolicyRiskModalContext } from './CuePolicyRiskModal';

export interface CuePolicyCriticalModalProps {
	theme: Theme;
	/** Primary Tier 3 violation (or batch containing at least one Tier 3 violation). */
	violations: CuePolicyViolation[];
	/** Human target subtitle (never concatenated into title so resizeKey stays stable). */
	targetLabel?: string;
	/** Optional scope target context attached to granted waivers. */
	context?: CuePolicyRiskModalContext;
	/** Optional SusFactor details if applicable. */
	susFactor?: CueBlastRadiusSusFactorInfo;
	/** Optional resolved IP/origin. */
	resolvedDestination?: string;
	/** Optional impacted workspaces. */
	workspaces?: string[];
	/** Optional impacted SSH hosts. */
	sshHosts?: string[];
	/** Optional 1-click safer alternative handler (e.g. import with standard permission prompts). */
	onApplySaferAlternative?: (violation: CuePolicyViolation) => void | Promise<void>;
	/**
	 * Optional custom confirm handler (e.g. escalation approval or bundle import flow).
	 * When omitted, invokes `window.maestro.cuePolicy.grantWaiver` (single) or
	 * `window.maestro.cuePolicy.batchGrantWaivers` (batch).
	 */
	onConfirm?: (
		requests: CuePolicyGrantRequest[],
		selectedChoice: ScopeChoice,
		confirmPhrase: string
	) => void | Promise<void>;
	/** Called after IPC waiver creation succeeds. */
	onGranted?: (waivers: CueWaiverRecord[]) => void;
	onClose: () => void;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

export function criticalModalPrimary(
	violations: readonly CuePolicyViolation[]
): CuePolicyViolation {
	return violations.find((v) => v.tier === 3) ?? violations[0];
}

export function CuePolicyCriticalModal({
	theme,
	violations,
	targetLabel,
	context,
	susFactor,
	resolvedDestination,
	workspaces,
	sshHosts,
	onApplySaferAlternative,
	onConfirm,
	onGranted,
	onClose,
	webDesktopOverride,
}: CuePolicyCriticalModalProps) {
	const summaryId = useId();
	const reasonInputId = useId();
	const phraseInputId = useId();
	const reasonInputRef = useRef<HTMLInputElement>(null);
	const pendingRef = useRef(false);

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const isTouch = isCoarsePointer();

	const primary = criticalModalPrimary(violations);
	const commonScopeChoices = useMemo(
		() =>
			buildScopeChoices(violations).filter((choice) =>
				violations.every((v) => v.allowedScopes.includes(choice.scope))
			),
		[violations]
	);
	const perViolationScopeChoices = useMemo(
		() =>
			violations.map((v) =>
				buildScopeChoices([v]).filter((choice) => v.allowedScopes.includes(choice.scope))
			),
		[violations]
	);
	const usesPerViolationScopes = violations.length > 1 && commonScopeChoices.length === 0;
	const [selectedScopeKey, setSelectedScopeKey] = useState<string>(
		() => commonScopeChoices[0]?.key ?? 'once'
	);
	const [perViolationScopeKeys, setPerViolationScopeKeys] = useState<Record<number, string>>({});
	const [reason, setReason] = useState('');
	const [typedPhrases, setTypedPhrases] = useState<Record<string, string>>({});
	const [submitting, setSubmitting] = useState(false);
	const [applyingSafeFix, setApplyingSafeFix] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [copiedCli, setCopiedCli] = useState(false);
	const [expandedBatchIndex, setExpandedBatchIndex] = useState<number>(0);

	const requiredPhraseEntries = useMemo(() => {
		const byPhrase = new Map<string, { phrase: string; labels: string[] }>();
		for (const v of violations) {
			const phrase = v.expectedConfirmPhrase ?? '';
			if (!v.requireConfirmPhrase && phrase.length === 0) continue;
			if (phrase.length === 0) continue;
			const target = v.blastRadius.affectedSubscriptions[0] ?? v.policyId;
			const label = target !== v.policyId ? `${v.policyId} (${target})` : v.policyId;
			const existing = byPhrase.get(phrase);
			if (existing) {
				if (!existing.labels.includes(label)) existing.labels.push(label);
			} else {
				byPhrase.set(phrase, { phrase, labels: [label] });
			}
		}
		return Array.from(byPhrase.values());
	}, [violations]);

	if (!primary) return null;

	const isPending = submitting || applyingSafeFix;
	const handleUserClose = () => {
		if (pendingRef.current || submitting || applyingSafeFix) return;
		onClose();
	};

	const selectedCommonChoice =
		commonScopeChoices.find((choice) => choice.key === selectedScopeKey) ?? commonScopeChoices[0];
	const resolvedPerViolationChoices = violations.map((_v, idx) => {
		const options = perViolationScopeChoices[idx] ?? [];
		const pickedKey = perViolationScopeKeys[idx];
		return options.find((choice) => choice.key === pickedKey) ?? options[0];
	});
	const scopesValid = usesPerViolationScopes
		? resolvedPerViolationChoices.every((choice) => Boolean(choice))
		: Boolean(selectedCommonChoice);
	const selectedChoice = usesPerViolationScopes
		? resolvedPerViolationChoices[0]
		: selectedCommonChoice;

	const anyEnterpriseLocked = violations.some((v) => v.enterpriseLocked);
	const enterpriseReason = violations.find((v) => v.enterpriseLocked)?.enterpriseReason;

	const minReasonLength = Math.max(
		CUE_TIER3_MIN_REASON_LENGTH,
		...violations.map((v) => v.minReasonLength ?? 0)
	);
	const trimmedReason = reason.trim();
	const reasonValid = trimmedReason.length >= minReasonLength;

	const missingExpectedPhrase = violations.some(
		(v) =>
			v.requireConfirmPhrase && !(v.expectedConfirmPhrase && v.expectedConfirmPhrase.length > 0)
	);
	const allPhrasesMatch =
		!missingExpectedPhrase &&
		requiredPhraseEntries.every(
			(entry) => (typedPhrases[entry.phrase] ?? '').trim() === entry.phrase
		);

	const cliCommands = violations
		.map((v) => v.remediation.cliCommand)
		.filter((cmd): cmd is string => typeof cmd === 'string' && cmd.trim().length > 0);
	const combinedCliCommand = cliCommands.join('\n');

	const targetSubtitle =
		targetLabel ??
		(violations.length > 1
			? `${violations.length} policies (includes Tier 3 critical)`
			: (context?.subscriptionName ??
				primary.blastRadius.affectedSubscriptions[0] ??
				primary.policyId));

	const grantDisabled =
		isPending ||
		webDesktop ||
		anyEnterpriseLocked ||
		!scopesValid ||
		!selectedChoice ||
		!reasonValid ||
		!allPhrasesMatch;

	const buildRequests = (): CuePolicyGrantRequest[] => {
		return violations.map((v, idx) => {
			const choice = usesPerViolationScopes
				? resolvedPerViolationChoices[idx]
				: selectedCommonChoice;
			if (!choice || !v.allowedScopes.includes(choice.scope)) {
				throw new Error(`No valid override scope selected for ${v.policyId}.`);
			}
			const effectiveScope = choice.scope;
			const effectiveDurationMs =
				effectiveScope === 'duration' || effectiveScope === 'subscription'
					? choice.durationMs
					: undefined;
			const expected = v.expectedConfirmPhrase ?? '';
			const confirmPhrase =
				v.requireConfirmPhrase || expected.length > 0
					? (typedPhrases[expected] ?? '').trim()
					: undefined;
			return {
				policyId: v.policyId,
				scope: effectiveScope,
				durationMs: effectiveDurationMs,
				reason: trimmedReason,
				confirmPhrase,
				projectRoot: context?.projectRoot,
				sessionId: context?.sessionId,
				subscriptionName: context?.subscriptionName ?? v.blastRadius.affectedSubscriptions[0],
				pipelineName: context?.pipelineName,
				targetOrigin: context?.targetOrigin,
				configHash: v.configHash,
				subscriptionHash: v.subscriptionHash,
				bundleHash: v.bundleHash,
				contentHash: v.contentHash,
			};
		});
	};

	const handleConfirm = async () => {
		if (grantDisabled || !selectedChoice || pendingRef.current) return;
		pendingRef.current = true;
		setSubmitting(true);
		setErrorMessage(null);
		try {
			const requests = buildRequests();
			const primaryPhrase = primary.expectedConfirmPhrase ?? requiredPhraseEntries[0]?.phrase ?? '';
			const primaryTypedPhrase = (typedPhrases[primaryPhrase] ?? '').trim();
			if (onConfirm) {
				await onConfirm(requests, selectedChoice, primaryTypedPhrase);
			} else if (requests.length === 1) {
				const waiver = await window.maestro.cuePolicy.grantWaiver(requests[0]);
				onGranted?.([waiver]);
			} else {
				const granted = await window.maestro.cuePolicy.batchGrantWaivers(requests);
				onGranted?.(granted);
			}
			pendingRef.current = false;
			onClose();
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : 'Failed to grant critical override.');
		} finally {
			pendingRef.current = false;
			setSubmitting(false);
		}
	};

	const handleCopyCli = async () => {
		if (!combinedCliCommand) return;
		const ok = await copyCliRemediation(combinedCliCommand);
		if (ok) {
			setCopiedCli(true);
			setTimeout(() => setCopiedCli(false), 2000);
		}
	};

	const handleSafeAlternative = async () => {
		if (!onApplySaferAlternative || isPending || pendingRef.current) return;
		pendingRef.current = true;
		setApplyingSafeFix(true);
		setErrorMessage(null);
		try {
			await onApplySaferAlternative(primary);
			pendingRef.current = false;
			onClose();
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : 'Could not apply safer alternative.');
		} finally {
			pendingRef.current = false;
			setApplyingSafeFix(false);
		}
	};

	const touchClass = isTouch ? 'min-h-[44px]' : '';

	const headerActions = (
		<div className="flex items-center gap-2">
			<span
				className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs-plus font-semibold uppercase tracking-wide"
				style={{
					backgroundColor: `${theme.colors.error}15`,
					borderColor: `${theme.colors.error}60`,
					color: theme.colors.error,
				}}
				data-testid="critical-modal-tier-badge"
			>
				<AlertOctagon className="w-3 h-3 shrink-0" />
				CRITICAL · TIER 3
			</span>
			<EscCloseButton
				theme={theme}
				onClose={handleUserClose}
				style={isPending ? { opacity: 0.4, pointerEvents: 'none' } : undefined}
				testId="critical-modal-esc-close"
			/>
		</div>
	);

	const footer = (
		<div className="w-full flex flex-wrap items-center justify-between gap-2">
			<div className="flex items-center gap-2">
				{combinedCliCommand && (
					<button
						type="button"
						onClick={handleCopyCli}
						className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded border text-xs font-medium transition-colors cursor-pointer ${touchClass}`}
						style={
							webDesktop
								? {
										backgroundColor: `${theme.colors.accent}20`,
										borderColor: theme.colors.accent,
										color: theme.colors.accent,
									}
								: {
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}
						}
						data-testid="critical-modal-copy-cli"
					>
						{copiedCli ? (
							<Check className="w-3.5 h-3.5 shrink-0" />
						) : (
							<Copy className="w-3.5 h-3.5 shrink-0" />
						)}
						{copiedCli ? 'Copied CLI' : 'Copy CLI'}
					</button>
				)}
			</div>

			<div className="flex items-center gap-2">
				<button
					type="button"
					onClick={handleUserClose}
					disabled={isPending}
					className={`${MODAL_BUTTON_SECONDARY_CLASS} cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${touchClass}`}
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					data-testid="critical-modal-cancel"
				>
					Cancel / Keep Safe
				</button>
				<button
					type="button"
					onClick={handleConfirm}
					disabled={grantDisabled}
					className={`${MODAL_BUTTON_BASE_CLASS} inline-flex items-center gap-1.5 font-semibold disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${touchClass}`}
					style={{
						backgroundColor: theme.colors.error,
						color: '#ffffff',
					}}
					data-testid="critical-modal-grant"
				>
					{submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
					{submitting ? 'Granting...' : 'Grant Critical Override'}
				</button>
			</div>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Confirm Critical Override"
			subtitle={targetSubtitle}
			priority={MODAL_PRIORITIES.CUE_POLICY_CRITICAL_CONFIRM}
			zIndex={10004}
			role="alertdialog"
			ariaDescribedBy={summaryId}
			portal
			closeOnBackdropClick={false}
			onClose={handleUserClose}
			headerIcon={
				<AlertOctagon className="w-4 h-4 shrink-0" style={{ color: theme.colors.error }} />
			}
			headerActions={headerActions}
			showCloseButton={false}
			initialFocusRef={reasonInputRef}
			layerOptions={{ focusTrap: 'strict' }}
			resizeKey="cue-policy-critical-confirm"
			defaultSize={{ width: 640, height: 620 }}
			minSize={{ width: 500, height: 460 }}
			contentClassName="flex-1 min-h-0 flex flex-col overflow-hidden"
			footer={footer}
			testId="cue-policy-critical-modal"
		>
			{/* Top 3px critical error accent bar */}
			<div
				className="h-[3px] w-full shrink-0"
				style={{ backgroundColor: theme.colors.error }}
				aria-hidden="true"
			/>

			{/* Scrollable Consequence + Blast Radius Body */}
			<div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
				{/* Consequence Banner */}
				<div
					id={summaryId}
					className="rounded-lg border p-3.5 space-y-1.5"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
					}}
					data-testid="critical-modal-summary"
				>
					<div className="flex items-center justify-between gap-2">
						<span
							className="font-mono text-xs-plus font-semibold"
							style={{ color: theme.colors.error }}
						>
							{primary.policyId}
						</span>
					</div>
					<p className="text-sm font-medium leading-snug" style={{ color: theme.colors.textMain }}>
						{primary.message}
					</p>
					{primary.remediation.summary && (
						<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
							{primary.remediation.summary}
						</p>
					)}
				</div>

				{/* Web-desktop remote restriction banner */}
				{webDesktop && !anyEnterpriseLocked && (
					<div
						className="flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs"
						style={{
							backgroundColor: `${theme.colors.warning}15`,
							borderColor: `${theme.colors.warning}60`,
							color: theme.colors.warning,
						}}
						data-testid="critical-modal-web-desktop-banner"
					>
						<span className="font-medium">Grant on Desktop or via local maestro-cli</span>
						{combinedCliCommand && (
							<button
								type="button"
								onClick={handleCopyCli}
								className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs-plus font-semibold shrink-0 cursor-pointer"
								style={{
									borderColor: theme.colors.warning,
									color: theme.colors.warning,
								}}
							>
								<Copy className="w-3 h-3" />
								Copy CLI
							</button>
						)}
					</div>
				)}

				{/* Blast-Radius Preview */}
				{violations.length === 1 ? (
					<CueBlastRadiusCard
						theme={theme}
						blastRadius={primary.blastRadius}
						susFactor={susFactor}
						resolvedDestination={resolvedDestination}
						workspaces={workspaces}
						sshHosts={sshHosts}
						managedCeiling={
							primary.enterpriseLocked
								? { locked: true, reason: primary.enterpriseReason }
								: undefined
						}
					/>
				) : (
					<div className="space-y-2" data-testid="critical-modal-batch-list">
						{violations.map((violation, index) => {
							const expanded = expandedBatchIndex === index;
							const panelId = `critical-batch-panel-${index}`;
							return (
								<div
									key={`${violation.policyId}-${index}`}
									className="rounded-lg border overflow-hidden"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor:
											violation.tier === 3 ? `${theme.colors.error}60` : theme.colors.border,
									}}
								>
									<button
										type="button"
										aria-expanded={expanded}
										aria-controls={panelId}
										onClick={() => setExpandedBatchIndex(expanded ? -1 : index)}
										className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left hover:bg-white/5 transition-colors cursor-pointer"
									>
										<div className="flex items-center gap-2 min-w-0">
											{expanded ? (
												<ChevronDown
													className="w-4 h-4 shrink-0"
													style={{ color: theme.colors.textDim }}
												/>
											) : (
												<ChevronRight
													className="w-4 h-4 shrink-0"
													style={{ color: theme.colors.textDim }}
												/>
											)}
											<span
												className="font-mono text-xs font-semibold truncate"
												style={{
													color: violation.tier === 3 ? theme.colors.error : theme.colors.warning,
												}}
											>
												{violation.policyId}
											</span>
										</div>
										<span
											className="text-xs-plus font-semibold uppercase"
											style={{
												color: violation.tier === 3 ? theme.colors.error : theme.colors.warning,
											}}
										>
											Tier {violation.tier}
										</span>
									</button>
									{expanded && (
										<div
											id={panelId}
											className="px-3 pb-3 pt-1 space-y-2 border-t"
											style={{ borderColor: theme.colors.border }}
										>
											<p className="text-xs" style={{ color: theme.colors.textMain }}>
												{violation.message}
											</p>
											<CueBlastRadiusCard
												theme={theme}
												blastRadius={violation.blastRadius}
												compact
												managedCeiling={
													violation.enterpriseLocked
														? { locked: true, reason: violation.enterpriseReason }
														: undefined
												}
											/>
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}

				{/* Optional Safer Alternative Banner */}
				{onApplySaferAlternative && (
					<div
						className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
						style={{
							backgroundColor: `${theme.colors.success}15`,
							borderColor: `${theme.colors.success}50`,
						}}
						data-testid="critical-modal-safer-alternative"
					>
						<div className="flex items-start gap-2 min-w-0 flex-1">
							<ShieldCheck
								className="w-4 h-4 shrink-0 mt-0.5"
								style={{ color: theme.colors.success }}
							/>
							<div className="text-xs">
								<div className="font-semibold" style={{ color: theme.colors.success }}>
									Safer Alternative
								</div>
								<div className="mt-0.5" style={{ color: theme.colors.textMain }}>
									{primary.safeFix?.label ?? 'Keep standard permission prompts enabled.'}
								</div>
							</div>
						</div>
						<button
							type="button"
							onClick={handleSafeAlternative}
							disabled={applyingSafeFix || submitting}
							className={`px-3 py-1.5 rounded border text-xs font-semibold shrink-0 transition-colors cursor-pointer disabled:opacity-50 ${touchClass}`}
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.success,
								color: theme.colors.success,
							}}
							data-testid="critical-modal-safer-alternative-btn"
						>
							{applyingSafeFix ? 'Applying...' : (primary.safeFix?.label ?? 'Keep Safe Mode')}
						</button>
					</div>
				)}

				{/* Enterprise Lock Card (replaces interactive confirmation controls) */}
				{anyEnterpriseLocked && (
					<div
						className="flex items-start gap-2.5 rounded-lg border p-3.5 text-xs"
						style={{
							backgroundColor: `${theme.colors.error}15`,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
						role="alert"
						data-testid="critical-modal-enterprise-locked"
					>
						<Lock className="w-4 h-4 shrink-0 mt-0.5" />
						<div>
							<div className="font-semibold">Blocked by organization policy</div>
							<div className="mt-0.5">
								{enterpriseReason ??
									'Your managed organization policy prohibits granting a Tier 3 critical override for this rule.'}
							</div>
						</div>
					</div>
				)}

				{/* Inline IPC Error */}
				{errorMessage && (
					<div
						role="alert"
						className="rounded-lg border px-3 py-2 text-xs"
						style={{
							backgroundColor: `${theme.colors.error}15`,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
						data-testid="critical-modal-error"
					>
						{errorMessage}
					</div>
				)}
			</div>

			{/* Sticky Confirmation Controls (Scope + Mandatory Reason + Dynamic Phrase) */}
			{!anyEnterpriseLocked && (
				<div
					className="shrink-0 border-t px-5 py-3.5 space-y-3"
					style={{
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgMain,
					}}
				>
					{/* Mandatory Scope Selector */}
					<div className="space-y-1.5">
						<label className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
							{usesPerViolationScopes ? 'Per-Policy Bounded Scopes' : 'Bounded Scope'}
						</label>
						{usesPerViolationScopes ? (
							<div className="space-y-2" data-testid="critical-modal-per-policy-scopes">
								<p className="text-xs-plus" style={{ color: theme.colors.textDim }}>
									These policies allow different waiver scopes. Review the exact scope that will be
									granted for each rule:
								</p>
								{violations.map((v, idx) => {
									const choices = perViolationScopeChoices[idx] ?? [];
									const picked = resolvedPerViolationChoices[idx];
									const target = v.blastRadius.affectedSubscriptions[0];
									return (
										<div
											key={`${v.policyId}-scope-${idx}`}
											className="rounded border px-2.5 py-2 space-y-1.5"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: theme.colors.border,
											}}
											data-testid={`critical-modal-policy-scope-${idx}`}
										>
											<div className="flex items-center justify-between gap-2 text-xs-plus">
												<span
													className="font-mono font-semibold"
													style={{ color: theme.colors.textMain }}
												>
													{v.policyId}
												</span>
												{target && (
													<span className="truncate" style={{ color: theme.colors.textDim }}>
														{target}
													</span>
												)}
											</div>
											{choices.length === 0 ? (
												<p className="text-xs-plus" style={{ color: theme.colors.error }}>
													No valid override scope available for this policy.
												</p>
											) : choices.length === 1 ? (
												<div
													className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-xs-plus font-medium"
													style={{
														backgroundColor: theme.colors.bgMain,
														borderColor: theme.colors.border,
														color: theme.colors.textMain,
													}}
												>
													<Lock
														className="w-3 h-3 shrink-0"
														style={{ color: theme.colors.textDim }}
													/>
													{choices[0].label}
												</div>
											) : (
												<div
													role="radiogroup"
													aria-label={`Override scope for ${v.policyId}`}
													className="flex flex-wrap gap-1.5"
												>
													{choices.map((choice) => {
														const active = picked?.key === choice.key;
														return (
															<button
																key={choice.key}
																type="button"
																role="radio"
																aria-checked={active}
																onClick={() =>
																	setPerViolationScopeKeys((prev) => ({
																		...prev,
																		[idx]: choice.key,
																	}))
																}
																className="px-2 py-0.5 rounded border text-xs-plus transition-colors cursor-pointer"
																style={
																	active
																		? {
																				backgroundColor: `${theme.colors.error}20`,
																				borderColor: theme.colors.error,
																				color: theme.colors.error,
																			}
																		: {
																				backgroundColor: theme.colors.bgMain,
																				borderColor: theme.colors.border,
																				color: theme.colors.textDim,
																			}
																}
															>
																{choice.label}
															</button>
														);
													})}
												</div>
											)}
										</div>
									);
								})}
							</div>
						) : commonScopeChoices.length === 1 ? (
							<div
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid="critical-modal-locked-scope"
							>
								<Lock className="w-3 h-3 shrink-0" style={{ color: theme.colors.textDim }} />
								{commonScopeChoices[0].label}
							</div>
						) : commonScopeChoices.length <= 4 ? (
							<SegmentedControl
								value={selectedCommonChoice?.key ?? ''}
								onChange={setSelectedScopeKey}
								options={commonScopeChoices.map((choice) => ({
									value: choice.key,
									label: choice.label,
									shortLabel: choice.shortLabel,
								}))}
								theme={theme}
								ariaLabel="Critical override scope"
								testId="critical-modal-scope"
							/>
						) : (
							<div
								role="radiogroup"
								aria-label="Critical override scope"
								className="flex flex-wrap gap-1.5"
								data-testid="critical-modal-scope"
							>
								{commonScopeChoices.map((choice) => {
									const active = selectedCommonChoice?.key === choice.key;
									return (
										<button
											key={choice.key}
											type="button"
											role="radio"
											aria-checked={active}
											onClick={() => setSelectedScopeKey(choice.key)}
											className="px-2.5 py-1 rounded border text-xs transition-colors cursor-pointer"
											style={
												active
													? {
															backgroundColor: `${theme.colors.error}20`,
															borderColor: theme.colors.error,
															color: theme.colors.error,
														}
													: {
															backgroundColor: theme.colors.bgActivity,
															borderColor: theme.colors.border,
															color: theme.colors.textDim,
														}
											}
											data-testid={`critical-modal-scope-${choice.key}`}
										>
											{choice.label}
										</button>
									);
								})}
							</div>
						)}
						{!usesPerViolationScopes && selectedCommonChoice && (
							<p className="text-xs-plus" style={{ color: theme.colors.textDim }}>
								{selectedCommonChoice.helperNote}
							</p>
						)}
					</div>

					{/* Mandatory Reason Field (>= 8 chars) */}
					<div className="space-y-1">
						<div className="flex items-center justify-between gap-2">
							<label
								htmlFor={reasonInputId}
								className="text-xs font-semibold"
								style={{ color: theme.colors.textMain }}
							>
								Reason <span style={{ color: theme.colors.error }}>*</span>
							</label>
							<span
								className="text-xs-plus tabular-nums"
								style={{
									color: reasonValid ? theme.colors.success : theme.colors.textDim,
								}}
								data-testid="critical-modal-reason-hint"
							>
								{reasonValid
									? 'Reason valid'
									: `${trimmedReason.length} / ${minReasonLength} characters minimum`}
							</span>
						</div>
						<input
							ref={reasonInputRef}
							id={reasonInputId}
							type="text"
							value={reason}
							onChange={(e) => setReason(e.target.value)}
							onKeyDown={(e) => {
								if (isImeComposing(e)) return;
								if (e.key === 'Enter') {
									e.preventDefault();
								}
							}}
							placeholder={`Required (min ${minReasonLength} chars): recorded in tamper-evident policy receipt`}
							className="w-full px-3 py-1.5 rounded border text-xs outline-none focus:ring-2"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor:
									reason.length > 0 && !reasonValid ? theme.colors.error : theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="critical-modal-reason"
						/>
					</div>

					{/* Dynamic Typed Confirmation Phrase(s) */}
					{requiredPhraseEntries.length > 0 && (
						<div className="space-y-2.5">
							{requiredPhraseEntries.map((entry, idx) => {
								const inputId = idx === 0 ? phraseInputId : `${phraseInputId}-${idx}`;
								const value = typedPhrases[entry.phrase] ?? '';
								const matches = value.trim() === entry.phrase;
								return (
									<div key={entry.phrase} className="space-y-1.5">
										<div className="flex items-center justify-between gap-2">
											<label
												htmlFor={inputId}
												className="text-xs font-semibold"
												style={{ color: theme.colors.textMain }}
											>
												{requiredPhraseEntries.length > 1
													? `Type confirmation phrase (${idx + 1} of ${requiredPhraseEntries.length}: ${entry.labels.join(', ')}) `
													: 'Type confirmation phrase to unlock '}
												<span style={{ color: theme.colors.error }}>*</span>
											</label>
											<span
												className="inline-flex items-center gap-1 text-xs-plus font-medium shrink-0"
												style={{
													color: matches ? theme.colors.success : theme.colors.textDim,
												}}
												data-testid={
													idx === 0
														? 'critical-modal-phrase-status'
														: `critical-modal-phrase-status-${idx}`
												}
											>
												{matches && <Check className="w-3 h-3" />}
												{matches ? 'Matches' : 'Type phrase above to unlock'}
											</span>
										</div>
										<div
											className="px-3 py-1.5 rounded border font-mono text-xs select-all"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor: `${theme.colors.error}60`,
												color: theme.colors.textMain,
											}}
											data-testid={
												idx === 0
													? 'critical-modal-expected-phrase'
													: `critical-modal-expected-phrase-${idx}`
											}
										>
											{entry.phrase}
										</div>
										<input
											id={inputId}
											type="text"
											value={value}
											onChange={(e) =>
												setTypedPhrases((prev) => ({
													...prev,
													[entry.phrase]: e.target.value,
												}))
											}
											onKeyDown={(e) => {
												if (isImeComposing(e)) return;
												if (e.key === 'Enter') {
													e.preventDefault();
													if (!grantDisabled) {
														void handleConfirm();
													}
												}
											}}
											placeholder={entry.phrase}
											autoComplete="off"
											spellCheck={false}
											className="w-full px-3 py-1.5 rounded border font-mono text-xs outline-none focus:ring-2"
											style={{
												backgroundColor: theme.colors.bgActivity,
												borderColor:
													value.length > 0
														? matches
															? theme.colors.success
															: theme.colors.error
														: theme.colors.border,
												color: theme.colors.textMain,
											}}
											data-testid={
												idx === 0
													? 'critical-modal-phrase-input'
													: `critical-modal-phrase-input-${idx}`
											}
										/>
									</div>
								);
							})}
							<p className="text-xs-plus" style={{ color: theme.colors.textDim }}>
								Recorded as a tamper-evident audit receipt. Auto-revokes on expiry or YAML/prompt
								change.
							</p>
						</div>
					)}
				</div>
			)}
		</Modal>
	);
}
