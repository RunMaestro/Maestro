/**
 * CuePolicyConsentModal - Shared Tier 2 (High-Risk) and Tier 3 (Critical) policy consent modal.
 *
 * Uses Maestro's shared `<Modal>` with:
 * - `role="alertdialog"` and `ariaDescribedBy` pointing to the plain-English summary
 * - `closeOnBackdropClick={false}` and `focusTrap: 'strict'`
 * - Batched multi-policy save support (`cuePolicy:batchGrantWaivers`)
 * - Per-policy override scope selection when batch violations have disjoint allowed scopes
 * - `isWebDesktop()` read-only banner promoting `[Copy CLI]`
 * - Tier 3 mandatory reason + dynamic typed confirmation phrases
 */

import { useId, useMemo, useRef, useState } from 'react';
import {
	AlertOctagon,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Lock,
	ShieldAlert,
	ShieldCheck,
} from 'lucide-react';
import type { CuePolicyViolation, CueWaiverRecord } from '../../../../shared/cue/policy-contracts';
import { CUE_TIER3_MIN_REASON_LENGTH } from '../../../../shared/cue/policy-registry';
import type { CuePolicyGrantRequest } from '../../../../main/preload/cuePolicy';
import type { Theme } from '../../../types';
import { Modal, MODAL_BUTTON_BASE_CLASS, MODAL_BUTTON_SECONDARY_CLASS } from '../../ui/Modal';
import { EscCloseButton } from '../../ui/EscCloseButton';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { Spinner } from '../../ui/Spinner';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { isImeComposing } from '../../../utils/ime';
import { isCoarsePointer } from '../../../utils/touch';
import { CueBlastRadiusCard, type CueBlastRadiusSusFactorInfo } from './CueBlastRadiusCard';
import { buildScopeChoices, copyCliRemediation, type ScopeChoice } from './policyUiHelpers';

export interface CuePolicyModalContext {
	projectRoot?: string;
	sessionId?: string;
	subscriptionName?: string;
	pipelineName?: string;
	targetOrigin?: string;
}

export interface CuePolicyConsentCommonProps {
	theme: Theme;
	/** One or more violations (single review or batched save review). */
	violations: CuePolicyViolation[];
	/** Human target subtitle (never concatenated into title so resizeKey stays stable). */
	targetLabel?: string;
	/** Optional scope target context attached to granted waivers. */
	context?: CuePolicyModalContext;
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
	/** Called after IPC waiver creation succeeds. */
	onGranted?: (waivers: CueWaiverRecord[]) => void;
	onClose: () => void;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

export interface CuePolicyConsentModalProps extends CuePolicyConsentCommonProps {
	tier: 2 | 3;
	accent: 'warning' | 'error';
	testIdPrefix: string;
	modalTestId: string;
	title: string;
	tierBadgeLabel: string;
	cancelLabel: string;
	confirmTestIdSuffix: string;
	priority: number;
	zIndex: number;
	resizeKey: string;
	defaultSize: { width: number; height: number };
	minSize: { width: number; height: number };
	/**
	 * Optional custom confirm handler.
	 * When omitted, invokes `window.maestro.cuePolicy.grantWaiver` (single) or
	 * `window.maestro.cuePolicy.batchGrantWaivers` (batch).
	 */
	onConfirm?: (
		requests: CuePolicyGrantRequest[],
		selectedChoice: ScopeChoice,
		confirmPhrase: string
	) => void | Promise<void>;
}

export function selectPrimaryViolation(
	violations: readonly CuePolicyViolation[],
	tier: 2 | 3
): CuePolicyViolation {
	if (tier === 3) {
		return violations.find((v) => v.tier === 3) ?? violations[0];
	}
	return violations[0];
}

export function CuePolicyConsentModal({
	tier,
	accent,
	testIdPrefix,
	modalTestId,
	title,
	tierBadgeLabel,
	cancelLabel,
	confirmTestIdSuffix,
	priority,
	zIndex,
	resizeKey,
	defaultSize,
	minSize,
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
}: CuePolicyConsentModalProps) {
	const isCritical = tier === 3;
	const accentColor = theme.colors[accent];
	const activeRadioColor = isCritical ? theme.colors.error : theme.colors.accent;
	const TierIcon = isCritical ? AlertOctagon : ShieldAlert;

	const summaryId = useId();
	const reasonInputId = useId();
	const phraseInputId = useId();
	const cancelButtonRef = useRef<HTMLButtonElement>(null);
	const reasonInputRef = useRef<HTMLInputElement>(null);
	const pendingRef = useRef(false);

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const isTouch = isCoarsePointer();
	const primary = selectPrimaryViolation(violations, tier);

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
		if (!isCritical) return [];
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
	}, [isCritical, violations]);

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
	const reasonValid = !isCritical || trimmedReason.length >= minReasonLength;

	const missingExpectedPhrase =
		isCritical &&
		violations.some(
			(v) =>
				v.requireConfirmPhrase && !(v.expectedConfirmPhrase && v.expectedConfirmPhrase.length > 0)
		);
	const allPhrasesMatch =
		!isCritical ||
		(!missingExpectedPhrase &&
			requiredPhraseEntries.every(
				(entry) => (typedPhrases[entry.phrase] ?? '').trim() === entry.phrase
			));

	const cliCommands = violations
		.map((v) => v.remediation.cliCommand)
		.filter((cmd): cmd is string => typeof cmd === 'string' && cmd.trim().length > 0);
	const combinedCliCommand = cliCommands.join('\n');

	const targetSubtitle =
		targetLabel ??
		(violations.length > 1
			? isCritical
				? `${violations.length} policies (includes Tier 3 critical)`
				: `${violations.length} high-risk policies`
			: (context?.subscriptionName ??
				primary.blastRadius.affectedSubscriptions[0] ??
				primary.policyId));

	const confirmDisabled =
		isPending ||
		previewLoading ||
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
			const baseRequest: CuePolicyGrantRequest = {
				policyId: v.policyId,
				scope: effectiveScope,
				durationMs: effectiveDurationMs,
				reason: isCritical ? trimmedReason : trimmedReason.length > 0 ? trimmedReason : undefined,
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
			if (isCritical) {
				const expected = v.expectedConfirmPhrase ?? '';
				baseRequest.confirmPhrase =
					v.requireConfirmPhrase || expected.length > 0
						? (typedPhrases[expected] ?? '').trim()
						: undefined;
			}
			return baseRequest;
		});
	};

	const handleConfirm = async () => {
		if (confirmDisabled || !selectedChoice || pendingRef.current) return;
		pendingRef.current = true;
		setSubmitting(true);
		setErrorMessage(null);
		try {
			const requests = buildRequests();
			const primaryPhrase = primary.expectedConfirmPhrase ?? requiredPhraseEntries[0]?.phrase ?? '';
			const primaryTypedPhrase = isCritical ? (typedPhrases[primaryPhrase] ?? '').trim() : '';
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
			setErrorMessage(
				err instanceof Error
					? err.message
					: isCritical
						? 'Failed to grant critical override.'
						: 'Failed to grant policy waiver.'
			);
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
	const confirmButtonLabel = isCritical
		? submitting
			? 'Granting...'
			: 'Grant Critical Override'
		: submitting
			? 'Granting...'
			: previewLoading
				? 'Checking target...'
				: usesPerViolationScopes
					? 'Allow (Per-Policy Scopes)'
					: selectedCommonChoice
						? `Allow (${selectedCommonChoice.shortLabel ?? selectedCommonChoice.label})`
						: 'Allow';

	const showConfirmSpinner = submitting || (!isCritical && previewLoading);

	const headerActions = (
		<div className="flex items-center gap-2">
			<span
				className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-xs-plus font-semibold uppercase tracking-wide"
				style={{
					backgroundColor: `${accentColor}15`,
					borderColor: `${accentColor}60`,
					color: accentColor,
				}}
				data-testid={`${testIdPrefix}-tier-badge`}
			>
				<TierIcon className="w-3 h-3 shrink-0" />
				{tierBadgeLabel}
			</span>
			{!isCritical && (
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
			)}
			<EscCloseButton
				theme={theme}
				onClose={handleUserClose}
				style={isPending ? { opacity: 0.4, pointerEvents: 'none' } : undefined}
				testId={`${testIdPrefix}-esc-close`}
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
						data-testid={`${testIdPrefix}-copy-cli`}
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
					ref={isCritical ? undefined : cancelButtonRef}
					type="button"
					onClick={handleUserClose}
					disabled={isPending}
					className={`${MODAL_BUTTON_SECONDARY_CLASS} cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${touchClass}`}
					style={{
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
					data-testid={`${testIdPrefix}-cancel`}
				>
					{cancelLabel}
				</button>
				<button
					type="button"
					onClick={handleConfirm}
					disabled={confirmDisabled}
					className={`${MODAL_BUTTON_BASE_CLASS} inline-flex items-center gap-1.5 ${isCritical ? 'font-semibold ' : ''}disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${touchClass}`}
					style={
						isCritical
							? {
									backgroundColor: theme.colors.error,
									color: '#ffffff',
								}
							: {
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}
					}
					data-testid={`${testIdPrefix}-${confirmTestIdSuffix}`}
				>
					{showConfirmSpinner && <Spinner size={14} decorative />}
					{confirmButtonLabel}
				</button>
			</div>
		</div>
	);

	const showSaferAlternative = isCritical
		? Boolean(onApplySaferAlternative)
		: Boolean(primary.safeFix || onApplySaferAlternative);

	const enterpriseLockBanner = anyEnterpriseLocked && (
		<div
			className={`flex items-start gap-2.5 rounded-lg border ${isCritical ? 'p-3.5' : 'p-3'} text-xs`}
			style={{
				backgroundColor: `${theme.colors.error}15`,
				borderColor: `${theme.colors.error}60`,
				color: theme.colors.error,
			}}
			role="alert"
			data-testid={`${testIdPrefix}-enterprise-locked`}
		>
			<Lock className="w-4 h-4 shrink-0 mt-0.5" />
			<div>
				<div className="font-semibold">Blocked by organization policy</div>
				<div className="mt-0.5">
					{enterpriseReason ??
						(isCritical
							? 'Your managed organization policy prohibits granting a Tier 3 critical override for this rule.'
							: 'Your managed organization policy prohibits granting a local override for this rule.')}
				</div>
			</div>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title={title}
			subtitle={targetSubtitle}
			priority={priority}
			zIndex={zIndex}
			role="alertdialog"
			ariaDescribedBy={summaryId}
			portal
			closeOnBackdropClick={false}
			onClose={handleUserClose}
			headerIcon={<TierIcon className="w-4 h-4 shrink-0" style={{ color: accentColor }} />}
			headerActions={headerActions}
			showCloseButton={false}
			initialFocusRef={isCritical ? reasonInputRef : cancelButtonRef}
			layerOptions={{ focusTrap: 'strict' }}
			resizeKey={resizeKey}
			defaultSize={defaultSize}
			minSize={minSize}
			contentClassName="flex-1 min-h-0 flex flex-col overflow-hidden"
			footer={footer}
			testId={modalTestId}
		>
			{isCritical && (
				<div
					className="h-[3px] w-full shrink-0"
					style={{ backgroundColor: theme.colors.error }}
					aria-hidden="true"
				/>
			)}

			{/* Scrollable review body */}
			<div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
				{/* Plain-English Risk / Consequence Summary */}
				<div
					id={summaryId}
					className="rounded-lg border p-3.5 space-y-1.5"
					style={{
						backgroundColor: `${accentColor}15`,
						borderColor: `${accentColor}60`,
					}}
					data-testid={`${testIdPrefix}-summary`}
				>
					{isCritical && (
						<div className="flex items-center justify-between gap-2">
							<span
								className="font-mono text-xs-plus font-semibold"
								style={{ color: theme.colors.error }}
							>
								{primary.policyId}
							</span>
						</div>
					)}
					<p className="text-sm font-medium leading-snug" style={{ color: theme.colors.textMain }}>
						{!isCritical && violations.length > 1
							? `This change introduces ${violations.length} high-risk Cue policies that require explicit consent before saving or running.`
							: primary.message}
					</p>
					{primary.remediation.summary && (
						<p className="text-xs leading-relaxed" style={{ color: theme.colors.textDim }}>
							{primary.remediation.summary}
						</p>
					)}
				</div>

				{/* Enterprise ceiling lock (Tier 2 renders above web-desktop & blast radius) */}
				{!isCritical && enterpriseLockBanner}

				{/* Web-desktop remote restriction banner */}
				{webDesktop && !anyEnterpriseLocked && (
					<div
						className="flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-xs"
						style={{
							backgroundColor: `${theme.colors.warning}15`,
							borderColor: `${theme.colors.warning}60`,
							color: theme.colors.warning,
						}}
						data-testid={`${testIdPrefix}-web-desktop-banner`}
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
					<div className="space-y-2" data-testid={`${testIdPrefix}-batch-list`}>
						{violations.map((violation, index) => {
							const expanded = expandedBatchIndex === index;
							const panelId = `${isCritical ? 'critical' : 'risk'}-batch-panel-${index}`;
							const rowColor =
								isCritical && violation.tier === 3 ? theme.colors.error : theme.colors.warning;
							return (
								<div
									key={`${violation.policyId}-${index}`}
									className="rounded-lg border overflow-hidden"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor:
											isCritical && violation.tier === 3
												? `${theme.colors.error}60`
												: theme.colors.border,
									}}
								>
									<button
										type="button"
										aria-expanded={expanded}
										aria-controls={panelId}
										onClick={() => setExpandedBatchIndex(expanded ? -1 : index)}
										className={`w-full flex items-center justify-between gap-2 px-3 ${isCritical ? 'py-2' : 'py-2.5'} text-left hover:bg-white/5 transition-colors cursor-pointer`}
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
												style={{ color: rowColor }}
											>
												{violation.policyId}
											</span>
										</div>
										{isCritical ? (
											<span
												className="text-xs-plus font-semibold uppercase"
												style={{ color: rowColor }}
											>
												Tier {violation.tier}
											</span>
										) : (
											<span
												className="text-xs truncate max-w-[45%]"
												style={{ color: theme.colors.textDim }}
											>
												{violation.blastRadius.affectedSubscriptions[0] ?? violation.message}
											</span>
										)}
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
				{showSaferAlternative && (
					<div
						className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5"
						style={{
							backgroundColor: `${theme.colors.success}15`,
							borderColor: `${theme.colors.success}50`,
						}}
						data-testid={`${testIdPrefix}-safer-alternative`}
					>
						<div className="flex items-start gap-2 min-w-0 flex-1">
							<ShieldCheck
								className="w-4 h-4 shrink-0 mt-0.5"
								style={{ color: theme.colors.success }}
							/>
							<div className="text-xs">
								<div className="font-semibold" style={{ color: theme.colors.success }}>
									{isCritical ? 'Safer Alternative' : 'Safer Alternative Available'}
								</div>
								<div className="mt-0.5" style={{ color: theme.colors.textMain }}>
									{isCritical
										? (primary.safeFix?.label ?? 'Keep standard permission prompts enabled.')
										: (primary.safeFix?.label ?? primary.remediation.summary)}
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
								data-testid={`${testIdPrefix}-safer-alternative-btn`}
							>
								{applyingSafeFix
									? 'Applying...'
									: (primary.safeFix?.label ??
										(isCritical ? 'Keep Safe Mode' : 'Use Safer Option'))}
							</button>
						)}
					</div>
				)}

				{/* Enterprise Lock Card (Tier 3 renders below blast radius & safer alternative) */}
				{isCritical && enterpriseLockBanner}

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
						data-testid={`${testIdPrefix}-error`}
					>
						{errorMessage}
					</div>
				)}
			</div>

			{/* Sticky Confirmation Controls (Scope + Reason + optional Tier 3 Dynamic Phrase) */}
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
								{isCritical
									? usesPerViolationScopes
										? 'Per-Policy Bounded Scopes'
										: 'Bounded Scope'
									: usesPerViolationScopes
										? 'Per-Policy Override Scopes'
										: 'Override Scope'}
							</label>
							{!isCritical && (
								<span className="text-xs-plus" style={{ color: theme.colors.textDim }}>
									Auto-revokes on drift or expiry
								</span>
							)}
						</div>

						{usesPerViolationScopes ? (
							<div className="space-y-2" data-testid={`${testIdPrefix}-per-policy-scopes`}>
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
											data-testid={`${testIdPrefix}-policy-scope-${idx}`}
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
																				backgroundColor: `${activeRadioColor}20`,
																				borderColor: activeRadioColor,
																				color: activeRadioColor,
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
						) : isCritical && commonScopeChoices.length === 1 ? (
							<div
								className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
								data-testid={`${testIdPrefix}-locked-scope`}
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
								ariaLabel={isCritical ? 'Critical override scope' : 'Override scope'}
								testId={`${testIdPrefix}-scope`}
							/>
						) : (
							<div
								role="radiogroup"
								aria-label={isCritical ? 'Critical override scope' : 'Override scope'}
								className="flex flex-wrap gap-1.5"
								data-testid={`${testIdPrefix}-scope`}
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
															backgroundColor: `${activeRadioColor}20`,
															borderColor: activeRadioColor,
															color: activeRadioColor,
														}
													: {
															backgroundColor: theme.colors.bgActivity,
															borderColor: theme.colors.border,
															color: theme.colors.textDim,
														}
											}
											data-testid={`${testIdPrefix}-scope-${choice.key}`}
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

					{/* Reason Field (Optional for Tier 2, Mandatory >= minReasonLength for Tier 3) */}
					<div className="space-y-1">
						{isCritical ? (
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
									data-testid={`${testIdPrefix}-reason-hint`}
								>
									{reasonValid
										? 'Reason valid'
										: `${trimmedReason.length} / ${minReasonLength} characters minimum`}
								</span>
							</div>
						) : (
							<label
								htmlFor={reasonInputId}
								className="text-xs font-medium"
								style={{ color: theme.colors.textMain }}
							>
								Reason <span style={{ color: theme.colors.textDim }}>(optional)</span>
							</label>
						)}
						<input
							ref={isCritical ? reasonInputRef : undefined}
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
							placeholder={
								isCritical
									? `Required (min ${minReasonLength} chars): recorded in tamper-evident policy receipt`
									: "Optional: why is this needed? (defaults to 'desktop-ui' in audit log)"
							}
							className="w-full px-3 py-1.5 rounded border text-xs outline-none focus:ring-2"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor:
									isCritical && reason.length > 0 && !reasonValid
										? theme.colors.error
										: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid={`${testIdPrefix}-reason`}
						/>
					</div>

					{/* Dynamic Typed Confirmation Phrase(s) (Tier 3 only) */}
					{isCritical && requiredPhraseEntries.length > 0 && (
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
														? `${testIdPrefix}-phrase-status`
														: `${testIdPrefix}-phrase-status-${idx}`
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
													? `${testIdPrefix}-expected-phrase`
													: `${testIdPrefix}-expected-phrase-${idx}`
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
													if (!confirmDisabled) {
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
													? `${testIdPrefix}-phrase-input`
													: `${testIdPrefix}-phrase-input-${idx}`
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
