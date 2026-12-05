/**
 * Preload API for Cue Boundary Policy & SusFactor quarantine operations.
 *
 * Exposes `window.maestro.cuePolicy` and `window.maestro.cueSusFactor`.
 */

import { ipcRenderer } from 'electron';
import type {
	CueBoundaryPreset,
	CuePendingEscalationSummary,
	CuePolicyEvaluation,
	CuePolicyTier,
	CueWaiverRecord,
} from '../../shared/cue/policy-contracts';
import type { ComposedCuePolicyRule } from '../enterprise/cue-policy';
import type { CueSusFactorBlock } from '../cue/cue-db';
import type {
	CueAuditQueryOptions,
	CueAuditQueryResult,
	CueEvaluateConfigInput,
	CueGrantWaiverRequest,
	CuePresetState,
} from '../cue/policy/cue-policy-service';
import type { CueWaiverListFilter } from '../cue/policy/cue-waiver-store';
import type {
	CueEscalationAbortInput,
	CueEscalationApproveInput,
	CueEscalationResolveResult,
	CueSusFactorActionResult,
	CueSusFactorAllowInput,
	CueSusFactorDismissInput,
	CueSusFactorListFilter,
} from '../cue/policy/cue-policy-runtime';

export type CuePolicyGrantRequest = Omit<CueGrantWaiverRequest, 'actorSurface'>;
export type CueTier1GrantRequest = CuePolicyGrantRequest & {
	/** Optional Tier 1 pending escalation ID to resolve atomically via CueEscalationGate. */
	escalationId?: string;
	/** Correlation token binding the approval to the exact pending Tier 1 escalation. */
	correlationToken?: string;
};
export type CuePolicyApproveEscalationInput = Omit<CueEscalationApproveInput, 'actorSurface'>;
export type CuePolicyAbortEscalationInput = Omit<CueEscalationAbortInput, 'actorSurface'>;
export type CueSusFactorAllowRequest = Omit<CueSusFactorAllowInput, 'actorSurface'>;
export type CueSusFactorDismissRequest = Omit<CueSusFactorDismissInput, 'actorSurface'>;

export interface CueEscalationResolvedEvent {
	escalationId: string;
	status: 'approved' | 'aborted' | 'expired';
	policyReceiptId?: string;
}

export function createCuePolicyApi() {
	return {
		listRules: (tier?: CuePolicyTier): Promise<ComposedCuePolicyRule[]> =>
			ipcRenderer.invoke('cuePolicy:listRules', { tier }),

		evaluateConfig: (input: CueEvaluateConfigInput): Promise<CuePolicyEvaluation> =>
			ipcRenderer.invoke('cuePolicy:evaluateConfig', input),

		listWaivers: (filter?: CueWaiverListFilter): Promise<CueWaiverRecord[]> =>
			ipcRenderer.invoke('cuePolicy:listWaivers', filter),

		listAudit: (options?: CueAuditQueryOptions): Promise<CueAuditQueryResult> =>
			ipcRenderer.invoke('cuePolicy:listAudit', options),

		queryAudit: (options?: CueAuditQueryOptions): Promise<CueAuditQueryResult> =>
			ipcRenderer.invoke('cuePolicy:queryAudit', options),

		getPreset: (): Promise<CuePresetState> => ipcRenderer.invoke('cuePolicy:getPreset'),

		setPreset: (preset: CueBoundaryPreset): Promise<CuePresetState> =>
			ipcRenderer.invoke('cuePolicy:setPreset', { preset }),

		grantTier1Waiver: (request: CueTier1GrantRequest): Promise<CueWaiverRecord> =>
			ipcRenderer.invoke('cuePolicy:grantTier1Waiver', request),

		grantWaiver: (request: CuePolicyGrantRequest): Promise<CueWaiverRecord> =>
			ipcRenderer.invoke('cuePolicy:grantWaiver', request),

		batchGrantWaivers: (requests: CuePolicyGrantRequest[]): Promise<CueWaiverRecord[]> =>
			ipcRenderer.invoke('cuePolicy:batchGrantWaivers', { requests }),

		revokeWaiver: (waiverId: string, reason?: string): Promise<CueWaiverRecord | null> =>
			ipcRenderer.invoke('cuePolicy:revokeWaiver', { waiverId, reason }),

		revokeAllWaivers: (options?: {
			projectRoot?: string;
			tier?: 1 | 2 | 3;
			reason?: string;
		}): Promise<CueWaiverRecord[]> => ipcRenderer.invoke('cuePolicy:revokeAllWaivers', options),

		listEscalations: (): Promise<CuePendingEscalationSummary[]> =>
			ipcRenderer.invoke('cuePolicy:listEscalations'),

		approveEscalation: (
			input: CuePolicyApproveEscalationInput
		): Promise<CueEscalationResolveResult> =>
			ipcRenderer.invoke('cuePolicy:approveEscalation', input),

		abortEscalation: (input: CuePolicyAbortEscalationInput): Promise<CueEscalationResolveResult> =>
			ipcRenderer.invoke('cuePolicy:abortEscalation', input),

		onEscalationOpened: (
			callback: (escalation: CuePendingEscalationSummary) => void
		): (() => void) => {
			const handler = (_e: unknown, escalation: CuePendingEscalationSummary) =>
				callback(escalation);
			ipcRenderer.on('cuePolicy:escalationOpened', handler);
			return () => {
				ipcRenderer.removeListener('cuePolicy:escalationOpened', handler);
			};
		},

		onEscalationResolved: (callback: (event: CueEscalationResolvedEvent) => void): (() => void) => {
			const handler = (_e: unknown, payload: CueEscalationResolvedEvent) => callback(payload);
			ipcRenderer.on('cuePolicy:escalationResolved', handler);
			return () => {
				ipcRenderer.removeListener('cuePolicy:escalationResolved', handler);
			};
		},
	};
}

export function createCueSusFactorApi() {
	return {
		listBlocks: (filter?: CueSusFactorListFilter): Promise<CueSusFactorBlock[]> =>
			ipcRenderer.invoke('cueSusFactor:listBlocks', filter),

		allowBlock: (input: CueSusFactorAllowRequest): Promise<CueSusFactorActionResult> =>
			ipcRenderer.invoke('cueSusFactor:allowBlock', input),

		dismissBlock: (input: CueSusFactorDismissRequest): Promise<CueSusFactorActionResult> =>
			ipcRenderer.invoke('cueSusFactor:dismissBlock', input),
	};
}

export type CuePolicyApi = ReturnType<typeof createCuePolicyApi>;
export type CueSusFactorApi = ReturnType<typeof createCueSusFactorApi>;
