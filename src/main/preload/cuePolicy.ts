/**
 * Preload API for Cue Boundary Policy & SusFactor quarantine operations.
 *
 * Exposes `window.maestro.cuePolicy` and `window.maestro.cueSusFactor`.
 */

import { ipcRenderer } from 'electron';
import { bindInvoke, subscribeIpc } from './ipc-helpers';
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

const invokePolicy = bindInvoke('cuePolicy');
const invokeSusFactor = bindInvoke('cueSusFactor');

export function createCuePolicyApi() {
	return {
		listRules: (tier?: CuePolicyTier): Promise<ComposedCuePolicyRule[]> =>
			ipcRenderer.invoke('cuePolicy:listRules', { tier }),
		evaluateConfig: invokePolicy<[input: CueEvaluateConfigInput], CuePolicyEvaluation>(
			'evaluateConfig'
		),
		listWaivers: invokePolicy<[filter?: CueWaiverListFilter], CueWaiverRecord[]>('listWaivers'),
		listAudit: invokePolicy<[options?: CueAuditQueryOptions], CueAuditQueryResult>('listAudit'),
		queryAudit: invokePolicy<[options?: CueAuditQueryOptions], CueAuditQueryResult>('queryAudit'),
		getPreset: invokePolicy<[], CuePresetState>('getPreset'),
		setPreset: (preset: CueBoundaryPreset): Promise<CuePresetState> =>
			ipcRenderer.invoke('cuePolicy:setPreset', { preset }),
		grantTier1Waiver: invokePolicy<[request: CueTier1GrantRequest], CueWaiverRecord>(
			'grantTier1Waiver'
		),
		grantWaiver: invokePolicy<[request: CuePolicyGrantRequest], CueWaiverRecord>('grantWaiver'),
		batchGrantWaivers: (requests: CuePolicyGrantRequest[]): Promise<CueWaiverRecord[]> =>
			ipcRenderer.invoke('cuePolicy:batchGrantWaivers', { requests }),
		revokeWaiver: (waiverId: string, reason?: string): Promise<CueWaiverRecord | null> =>
			ipcRenderer.invoke('cuePolicy:revokeWaiver', { waiverId, reason }),
		revokeAllWaivers: invokePolicy<
			[options?: { projectRoot?: string; tier?: 1 | 2 | 3; reason?: string }],
			CueWaiverRecord[]
		>('revokeAllWaivers'),
		listEscalations: invokePolicy<[], CuePendingEscalationSummary[]>('listEscalations'),
		approveEscalation: invokePolicy<
			[input: CuePolicyApproveEscalationInput],
			CueEscalationResolveResult
		>('approveEscalation'),
		abortEscalation: invokePolicy<
			[input: CuePolicyAbortEscalationInput],
			CueEscalationResolveResult
		>('abortEscalation'),
		onEscalationOpened: (
			callback: (escalation: CuePendingEscalationSummary) => void
		): (() => void) => subscribeIpc('cuePolicy:escalationOpened', callback),
		onEscalationResolved: (callback: (event: CueEscalationResolvedEvent) => void): (() => void) =>
			subscribeIpc('cuePolicy:escalationResolved', callback),
	};
}

export function createCueSusFactorApi() {
	return {
		listBlocks: invokeSusFactor<[filter?: CueSusFactorListFilter], CueSusFactorBlock[]>(
			'listBlocks'
		),
		allowBlock: invokeSusFactor<[input: CueSusFactorAllowRequest], CueSusFactorActionResult>(
			'allowBlock'
		),
		dismissBlock: invokeSusFactor<[input: CueSusFactorDismissRequest], CueSusFactorActionResult>(
			'dismissBlock'
		),
	};
}

export type CuePolicyApi = ReturnType<typeof createCuePolicyApi>;
export type CueSusFactorApi = ReturnType<typeof createCueSusFactorApi>;
