/**
 * CuePolicyReviewModal - unified dispatcher choosing `CuePolicyCriticalModal`
 * when any violation is Tier 3, or `CuePolicyRiskModal` otherwise.
 *
 * Eliminates duplicated Tier 3 vs Tier 1/2 modal branching in
 * `CuePipelineEditor` and `CueEscalationDrawer`.
 */

import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { CuePolicyGrantRequest } from '../../../../main/preload/cuePolicy';
import type { CuePolicyConsentCommonProps } from './CuePolicyConsentModal';
import { CuePolicyCriticalModal, criticalModalPrimary } from './CuePolicyCriticalModal';
import { CuePolicyRiskModal } from './CuePolicyRiskModal';
import type { ScopeChoice } from './policyUiHelpers';

export interface CuePolicyReviewModalProps extends Omit<
	CuePolicyConsentCommonProps,
	'onApplySaferAlternative'
> {
	/**
	 * Optional custom confirm handler. `confirmPhrase` is populated for Tier 3
	 * confirmations and `undefined` for Tier 1/2 reviews.
	 */
	onConfirm?: (
		requests: CuePolicyGrantRequest[],
		selectedChoice: ScopeChoice,
		confirmPhrase?: string
	) => void | Promise<void>;
	/**
	 * Optional factory producing the safer-alternative callback for the primary
	 * violation (automatically selects `criticalModalPrimary(violations)` for
	 * Tier 3 and `violations[0]` for Tier 1/2).
	 */
	resolveSaferAlternative?: (
		primary: CuePolicyViolation
	) => CuePolicyConsentCommonProps['onApplySaferAlternative'];
	onApplySaferAlternative?: CuePolicyConsentCommonProps['onApplySaferAlternative'];
}

export function CuePolicyReviewModal({
	violations,
	onConfirm,
	resolveSaferAlternative,
	onApplySaferAlternative,
	previewLoading,
	...rest
}: CuePolicyReviewModalProps) {
	if (violations.length === 0) return null;

	const isCritical = violations.some((v) => v.tier === 3);
	const primary = isCritical ? criticalModalPrimary(violations) : violations[0];
	const resolvedSaferAlternative = resolveSaferAlternative
		? resolveSaferAlternative(primary)
		: onApplySaferAlternative;

	if (isCritical) {
		return (
			<CuePolicyCriticalModal
				{...rest}
				violations={violations}
				onApplySaferAlternative={resolvedSaferAlternative}
				onConfirm={
					onConfirm
						? (requests, choice, confirmPhrase) => onConfirm(requests, choice, confirmPhrase)
						: undefined
				}
			/>
		);
	}

	return (
		<CuePolicyRiskModal
			{...rest}
			violations={violations}
			previewLoading={previewLoading}
			onApplySaferAlternative={resolvedSaferAlternative}
			onConfirm={onConfirm ? (requests, choice) => onConfirm(requests, choice) : undefined}
		/>
	);
}
