/**
 * CuePolicyCriticalModal - Tier 3 Critical / Irreversible confirmation modal.
 *
 * Thin wrapper over `<CuePolicyConsentModal>` preserving Tier 3 props, priority,
 * z-index, resizeKey, `criticalModalPrimary`, and `data-testid`s.
 */

import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { CuePolicyGrantRequest } from '../../../../main/preload/cuePolicy';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import type { ScopeChoice } from './policyUiHelpers';
import {
	CuePolicyConsentModal,
	selectPrimaryViolation,
	type CuePolicyConsentCommonProps,
} from './CuePolicyConsentModal';

export interface CuePolicyCriticalModalProps extends Omit<
	CuePolicyConsentCommonProps,
	'previewLoading'
> {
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
}

export function criticalModalPrimary(
	violations: readonly CuePolicyViolation[]
): CuePolicyViolation {
	return selectPrimaryViolation(violations, 3);
}

export function CuePolicyCriticalModal(props: CuePolicyCriticalModalProps) {
	return (
		<CuePolicyConsentModal
			{...props}
			tier={3}
			accent="error"
			testIdPrefix="critical-modal"
			modalTestId="cue-policy-critical-modal"
			title="Confirm Critical Override"
			tierBadgeLabel="CRITICAL · TIER 3"
			cancelLabel="Cancel / Keep Safe"
			confirmTestIdSuffix="grant"
			priority={MODAL_PRIORITIES.CUE_POLICY_CRITICAL_CONFIRM}
			zIndex={10004}
			resizeKey="cue-policy-critical-confirm"
			defaultSize={{ width: 640, height: 620 }}
			minSize={{ width: 500, height: 460 }}
		/>
	);
}
