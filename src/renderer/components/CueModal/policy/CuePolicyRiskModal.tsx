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

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const isTouch = isCoarsePointer();
	const primary = violations[0];

	const scopeChoices = useMemo(() => buildScopeChoices(violations), [violations]);
	const [selectedScopeKey, setSelectedScopeKey] = useState<string>(
		() => scopeChoices[0]?.key ?? 'once'
	);
	const [reason, setReason] = useState('');
	const [submitting, setSubmitting] = useState(false);
	const [applyingSafeFix, setApplyingSafeFix] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string | null>(null);
	const [copiedCli, setCopiedCli] = useState(false);
	const [expandedBatchIndex, setExpandedBatchIndex] = useState<number>(0);

	if (!primary) return null;

	const selectedChoice =
		scopeChoices.find((choice) => choice.key === selectedScopeKey) ?? scopeChoices[0];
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
		submitting ||
		applyingSafeFix ||
		previewLoading ||
		webDesktop ||
		anyEnterpriseLocked ||
		!selectedChoice;

	const buildRequests = (): CuePolicyGrantRequest[] => {
		const trimmedReason = reason.trim();
		const choice = selectedChoice;
		return violations.map((v) => {
			// Ensure each violation in a batch uses a scope allowed by that rule
			const effectiveScope =
				choice && v.allowedScopes.includes(choice.scope)
					? choice.scope
					: (v.allowedScopes[0] ?? 'once');
			const effectiveDurationMs =
				effectiveScope === 'duration' || effectiveScope === 'subscription'
					? choice?.durationMs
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
		if (allowDisabled || !selectedChoice) return;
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
			onClose();
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : 'Failed to grant policy waiver.');
		} finally {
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
		if (!onApplySaferAlternative || applyingSafeFix) return;
		setApplyingSafeFix(true);
		setErrorMessage(null);
		try {
			await onApplySaferAlternative(primary);
			onClose();
		} catch (err) {
			setErrorMessage(err instanceof Error ? err.message : 'Could not apply safer alternative.');
		} finally {
			setApplyingSafeFix(false);
		}
	};

	const touchClass = isTouch ? 'min-h-[44px]' : '';
	const allowButtonLabel = submitting
		? 'Granting...'
		: previewLoading
			? 'Checking target...'
			: selectedChoice
				? `Allow (${selectedChoice.shortLabel ?? selectedChoice.label})`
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
			<EscCloseButton theme={theme} onClose={onClose} />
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
					onClick={onClose}
					className={`${MODAL_BUTTON_SECONDARY_CLASS} cursor-pointer ${touchClass}`}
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
			onClose={onClose}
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
								Override Scope
							</label>
							<span className="text-xs-plus" style={{ color: theme.colors.textDim }}>
								Auto-revokes on drift or expiry
							</span>
						</div>

						{scopeChoices.length <= 4 ? (
							<SegmentedControl
								value={selectedChoice?.key ?? ''}
								onChange={setSelectedScopeKey}
								options={scopeChoices.map((choice) => ({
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
								{scopeChoices.map((choice) => {
									const active = selectedChoice?.key === choice.key;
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

						{selectedChoice && (
							<p className="text-xs-plus" style={{ color: theme.colors.textDim }}>
								{selectedChoice.helperNote}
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
