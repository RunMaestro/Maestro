/**
 * CuePolicyRiskModal - Tier 2 High-Risk Advisory consent modal.
 *
 * Uses Maestro's shared `<Modal>` with:
 * - `MODAL_PRIORITIES.CUE_POLICY_RISK_REVIEW` (1006), `zIndex={10003}`, `portal`
 * - `role="alertdialog"` and `ariaDescribedBy` pointing to the plain-English summary
 * - `closeOnBackdropClick={false}` and `focusTrap: 'strict'`
 * - `initialFocusRef` aimed at the Cancel / Keep Blocked button (never focusing in body effects)
 * - Batched multi-policy save support (`cuePolicy:batchGrantWaivers`)
 * - `isWebDesktop()` read-only banner promoting `[Copy CLI]`
 */

import { useId, useMemo, useRef, useState } from 'react';
import {
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Loader2,
	Lock,
	ShieldAlert,
	ShieldCheck,
} from 'lucide-react';
import type { CuePolicyViolation, CueWaiverRecord } from '../../../../shared/cue/policy-contracts';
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

export interface CuePolicyRiskModalContext {
	projectRoot?: string;
	sessionId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	targetOrigin?: string;
}

export interface CuePolicyRiskModalProps {
	theme: Theme;
	/** One or more Tier 2 violations (single review or batched save review). */
	violations: CuePolicyViolation[];
	/** Human target subtitle (never concatenated into title so resizeKey stays stable). */
	targetLabel?: string;
	/** Optional scope target context attached to granted waivers. */
	context?: CuePolicyRiskModalContext;
	/** Optional SusFactor score & snippet for `cue.risk.susfactor-bypass`. */
	susFactor?: CueBlastRadiusSusFactorInfo;
	/** Optional resolved IP/origin for outbound webhook / SSRF review. */
	resolvedDestination?: string;
	/** Optional impacted workspace roots. */
	workspaces?: string[];
	/** Optional impacted SSH hosts. */
	sshHosts?: string[];
	/** When true, disables Allow while async preview metadata resolves. */
	previewLoading?: boolean;
	/** Optional 1-click safer alternative handler (e.g. apply `safeFix` or keep safe mode). */
	onApplySaferAlternative?: (violation: CuePolicyViolation) => void | Promise<void>;
	/**
	 * Optional custom confirm handler (e.g. escalation approval or bundle import flow).
	 * When omitted, invokes `window.maestro.cuePolicy.grantWaiver` (single) or
	 * `window.maestro.cuePolicy.batchGrantWaivers` (batch).
	 */
	onConfirm?: (
		requests: CuePolicyGrantRequest[],
		selectedChoice: ScopeChoice
	) => void | Promise<void>;
	/** Called after IPC waiver creation succeeds. */
	onGranted?: (waivers: CueWaiverRecord[]) => void;
	onClose: () => void;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

export function CuePolicyRiskModal({
	theme,
	violations,
	targetLabel,
	context,
	susFactor,
	resolvedDestination,
	workspaces,
	sshHosts,
	previewLoading = false,
	onApplySaferAlternative,
	onConfirm,
	onGranted,
	onClose,
	webDesktopOverride,
}: CuePolicyRiskModalProps) {
	const summaryId = useId();
	const reasonInputId = useId();
	const cancelButtonRef = useRef<HTMLButtonElement>(null);
	const pendingRef = useRef(false);

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const isTouch = isCoarsePointer();
	const primary = violations[0];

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
	const [submitting, setSubmitting] = useState(false);
	const [applyingSafeFix, setApplyingSafeFix] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [copiedCli, setCopiedCli] = useState(false);
	const [expandedBatchIndex, setExpandedBatchIndex] = useState<number>(0);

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

	const cliCommands = violations
		.map((v) => v.remediation.cliCommand)
		.filter((cmd): cmd is string => typeof cmd === 'string' && cmd.trim().length > 0);
	const combinedCliCommand = cliCommands.join('\n');

	const targetSubtitle =
		targetLabel ??
		(violations.length > 1
			? `${violations.length} high-risk policies`
			: (context?.subscriptionName ??
				primary.blastRadius.affectedSubscriptions[0] ??
				primary.policyId));

	const allowDisabled =
		isPending ||
		previewLoading ||
		webDesktop ||
		anyEnterpriseLocked ||
		!scopesValid ||
		!selectedChoice;

	const buildRequests = (): CuePolicyGrantRequest[] => {
		const trimmedReason = reason.trim();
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
			return {
				policyId: v.policyId,
				scope: effectiveScope,
				durationMs: effectiveDurationMs,
				reason: trimmedReason.length > 0 ? trimmedReason : undefined,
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
		if (allowDisabled || !selectedChoice || pendingRef.current) return;
		pendingRef.current = true;
		setSubmitting(true);
		setErrorMessage(null);
		try {
			const requests = buildRequests();
			if (onConfirm) {
				await onConfirm(requests, selectedChoice);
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
			setErrorMessage(err instanceof Error ? err.message : 'Failed to grant policy waiver.');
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
	const allowButtonLabel = submitting
		? 'Granting...'
		: previewLoading
			? 'Checking target...'
			: usesPerViolationScopes
				? 'Allow (Per-Policy Scopes)'
				: selectedCommonChoice
					? `Allow (${selectedCommonChoice.shortLabel ?? selectedCommonChoice.label})`
					: 'Allow';

	const headerActions = (
		<div className="flex items-center gap-2">
			<span
				className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs-plus font-semibold uppercase tracking-wide"
				style={{
					backgroundColor: `${theme.colors.warning}15`,
					borderColor: `${theme.colors.warning}60`,
					color: theme.colors.warning,
				}}
				data-testid="risk-modal-tier-badge"
			>
				<ShieldAlert className="w-3 h-3 shrink-0" />
				HIGH RISK
			</span>
			<span
				className="hidden sm:inline-block font-mono text-xs-plus px-1.5 py-0.5 rounded border truncate max-w-[180px]"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
				title={
					violations.length > 1 ? violations.map((v) => v.policyId).join(', ') : primary.policyId
				}
			>
				{violations.length > 1 ? `${violations.length} policies` : primary.policyId}
			</span>
			<EscCloseButton
				theme={theme}
				onClose={handleUserClose}
				style={isPending ? { opacity: 0.4, pointerEvents: 'none' } : undefined}
				testId="risk-modal-esc-close"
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
						data-testid="risk-modal-copy-cli"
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
					ref={cancelButtonRef}
					type="button"
					onClick={handleUserClose}
					disabled={isPending}
					className={`${MODAL_BUTTON_SECONDARY_CLASS} cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${touchClass}`}
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					data-testid="risk-modal-cancel"
				>
					Cancel / Keep Blocked
				</button>
				<button
					type="button"
					onClick={handleConfirm}
					disabled={allowDisabled}
					className={`${MODAL_BUTTON_BASE_CLASS} inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${touchClass}`}
					style={{
						backgroundColor: theme.colors.accent,
						color: theme.colors.accentForeground,
					}}
					data-testid="risk-modal-allow"
				>
					{(submitting || previewLoading) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
					{allowButtonLabel}
				</button>
			</div>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Review High-Risk Action"
			subtitle={targetSubtitle}
			priority={MODAL_PRIORITIES.CUE_POLICY_RISK_REVIEW}
			zIndex={10003}
			role="alertdialog"
			ariaDescribedBy={summaryId}
			portal
			closeOnBackdropClick={false}
			onClose={handleUserClose}
			headerIcon={
				<ShieldAlert className="w-4 h-4 shrink-0" style={{ color: theme.colors.warning }} />
			}
			headerActions={headerActions}
			showCloseButton={false}
			initialFocusRef={cancelButtonRef}
			layerOptions={{ focusTrap: 'strict' }}
			resizeKey="cue-policy-risk-review"
			defaultSize={{ width: 620, height: 560 }}
			minSize={{ width: 480, height: 400 }}
			contentClassName="flex-1 min-h-0 flex flex-col overflow-hidden"
			footer={footer}
			testId="cue-policy-risk-modal"
		>
			{/* Scrollable review body */}
			<div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
				{/* Plain-English Risk Summary */}
				<div
					id={summaryId}
					className="rounded-lg border p-3.5 space-y-1.5"
					style={{
						backgroundColor: `${theme.colors.warning}15`,
						borderColor: `${theme.colors.warning}60`,
					}}
					data-testid="risk-modal-summary"
				>
					<p className="text-sm font-medium leading-snug" style={{ color: theme.colors.textMain }}>
						{violations.length > 1
							? `This change introduces ${violations.length} high-risk Cue policies that require explicit consent before saving or running.`
							: primary.message}
					</p>
					{primary.remediation.summary && (
						<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
							{primary.remediation.summary}
						</p>
					)}
				</div>

				{/* Enterprise ceiling lock */}
				{anyEnterpriseLocked && (
					<div
						className="flex items-start gap-2.5 rounded-lg border p-3 text-xs"
						style={{
							backgroundColor: `${theme.colors.error}15`,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
						role="alert"
						data-testid="risk-modal-enterprise-locked"
					>
						<Lock className="w-4 h-4 shrink-0 mt-0.5" />
						<div>
							<div className="font-semibold">Blocked by organization policy</div>
							<div className="mt-0.5">
								{enterpriseReason ??
									'Your managed organization policy prohibits granting a local override for this rule.'}
							</div>
						</div>
					</div>
				)}

				{/* Web-desktop remote restriction banner */}
				{webDesktop && !anyEnterpriseLocked && (
					<div
						className="flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs"
						style={{
							backgroundColor: `${theme.colors.warning}15`,
							borderColor: `${theme.colors.warning}60`,
							color: theme.colors.warning,
						}}
						data-testid="risk-modal-web-desktop-banner"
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

				{/* Single Blast-Radius Card OR Multi-Item Batched Accordion */}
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
					<div className="space-y-2" data-testid="risk-modal-batch-list">
						{violations.map((violation, index) => {
							const expanded = expandedBatchIndex === index;
							const panelId = `risk-batch-panel-${index}`;
							return (
								<div
									key={`${violation.policyId}-${index}`}
									className="rounded-lg border overflow-hidden"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
								>
									<button
										type="button"
										aria-expanded={expanded}
										aria-controls={panelId}
										onClick={() => setExpandedBatchIndex(expanded ? -1 : index)}
										className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-white/5 transition-colors cursor-pointer"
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
												style={{ color: theme.colors.warning }}
											>
												{violation.policyId}
											</span>
										</div>
										<span
											className="text-xs truncate max-w-[45%]"
											style={{ color: theme.colors.textDim }}
										>
											{violation.blastRadius.affectedSubscriptions[0] ?? violation.message}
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

				{/* Safer Alternative Banner */}
				{(primary.safeFix || onApplySaferAlternative) && (
					<div
						className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
						style={{
							backgroundColor: `${theme.colors.success}15`,
							borderColor: `${theme.colors.success}50`,
						}}
						data-testid="risk-modal-safer-alternative"
					>
						<div className="flex items-start gap-2 min-w-0 flex-1">
							<ShieldCheck
								className="w-4 h-4 shrink-0 mt-0.5"
								style={{ color: theme.colors.success }}
							/>
							<div className="text-xs">
								<div className="font-semibold" style={{ color: theme.colors.success }}>
									Safer Alternative Available
								</div>
								<div className="mt-0.5" style={{ color: theme.colors.textMain }}>
									{primary.safeFix?.label ?? primary.remediation.summary}
								</div>
							</div>
						</div>
						{onApplySaferAlternative && (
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
								data-testid="risk-modal-safer-alternative-btn"
							>
								{applyingSafeFix ? 'Applying...' : (primary.safeFix?.label ?? 'Use Safer Option')}
							</button>
						)}
					</div>
				)}

				{/* Inline IPC / action error banner */}
				{errorMessage && (
					<div
						role="alert"
						className="rounded-lg border px-3 py-2 text-xs"
						style={{
							backgroundColor: `${theme.colors.error}15`,
							borderColor: `${theme.colors.error}60`,
							color: theme.colors.error,
						}}
						data-testid="risk-modal-error"
					>
						{errorMessage}
					</div>
				)}
			</div>

			{/* Sticky Scope & Optional Reason section so primary controls never scroll off screen */}
			{!anyEnterpriseLocked && (
				<div
					className="shrink-0 border-t px-5 py-3.5 space-y-3"
					style={{
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgMain,
					}}
				>
					{/* Scope Selector */}
					<div className="space-y-1.5">
						<div className="flex items-center justify-between gap-2">
							<label className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
								{usesPerViolationScopes ? 'Per-Policy Override Scopes' : 'Override Scope'}
							</label>
							<span className="text-xs-plus" style={{ color: theme.colors.textDim }}>
								Auto-revokes on drift or expiry
							</span>
						</div>

						{usesPerViolationScopes ? (
							<div className="space-y-2" data-testid="risk-modal-per-policy-scopes">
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
											data-testid={`risk-modal-policy-scope-${idx}`}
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
								ariaLabel="Override scope"
								testId="risk-modal-scope"
							/>
						) : (
							<div
								role="radiogroup"
								aria-label="Override scope"
								className="flex flex-wrap gap-1.5"
								data-testid="risk-modal-scope"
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
															backgroundColor: `${theme.colors.accent}20`,
															borderColor: theme.colors.accent,
															color: theme.colors.accent,
														}
													: {
															backgroundColor: theme.colors.bgActivity,
															borderColor: theme.colors.border,
															color: theme.colors.textDim,
														}
											}
											data-testid={`risk-modal-scope-${choice.key}`}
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

					{/* Optional Reason */}
					<div className="space-y-1">
						<label
							htmlFor={reasonInputId}
							className="text-xs font-medium"
							style={{ color: theme.colors.textMain }}
						>
							Reason <span style={{ color: theme.colors.textDim }}>(optional)</span>
						</label>
						<input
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
							placeholder="Optional: why is this needed? (defaults to 'desktop-ui' in audit log)"
							className="w-full px-3 py-1.5 rounded border text-xs outline-none focus:ring-2"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="risk-modal-reason"
						/>
					</div>
				</div>
			)}
		</Modal>
	);
}
