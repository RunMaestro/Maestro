/**
 * CuePolicyRiskModal - Tier 2 High-Risk Advisory consent modal.
 *
 * Thin wrapper over `<CuePolicyConsentModal>` preserving Tier 2 props, priority,
 * z-index, resizeKey, and `data-testid`s.
 */

import type { CuePolicyGrantRequest } from '../../../../main/preload/cuePolicy';
import { MODAL_PRIORITIES } from '../../../constants/modalPriorities';
import type { ScopeChoice } from './policyUiHelpers';
import {
	CuePolicyConsentModal,
	type CuePolicyConsentCommonProps,
	type CuePolicyModalContext,
} from './CuePolicyConsentModal';

export type CuePolicyRiskModalContext = CuePolicyModalContext;

export interface CuePolicyRiskModalProps extends CuePolicyConsentCommonProps {
	/**
	 * Optional custom confirm handler (e.g. escalation approval or bundle import flow).
	 * When omitted, invokes `window.maestro.cuePolicy.grantWaiver` (single) or
	 * `window.maestro.cuePolicy.batchGrantWaivers` (batch).
	 */
	onConfirm?: (
		requests: CuePolicyGrantRequest[],
		selectedChoice: ScopeChoice
	) => void | Promise<void>;
}

export function CuePolicyRiskModal(props: CuePolicyRiskModalProps) {
	return (
		<CuePolicyConsentModal
			{...props}
			tier={2}
			accent="warning"
			testIdPrefix="risk-modal"
			modalTestId="cue-policy-risk-modal"
			title="Review High-Risk Action"
			tierBadgeLabel="HIGH RISK"
			cancelLabel="Cancel / Keep Blocked"
			confirmTestIdSuffix="allow"
			priority={MODAL_PRIORITIES.CUE_POLICY_RISK_REVIEW}
			zIndex={10003}
			resizeKey="cue-policy-risk-review"
			defaultSize={{ width: 620, height: 560 }}
			minSize={{ width: 480, height: 400 }}
		/>
	);
}
