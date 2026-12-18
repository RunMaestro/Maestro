/**
 * Split Cue Policy & SusFactor IPC Handlers (`PM-04`, Section 4.1).
 *
 * Security split:
 * - Remote-safe (allowed over web-desktop bridge):
 *   `cuePolicy:listRules`, `cuePolicy:evaluateConfig`, `cuePolicy:listWaivers`,
 *   `cuePolicy:listAudit`, `cuePolicy:queryAudit`, `cuePolicy:getPreset`,
 *   `cuePolicy:grantTier1Waiver`, `cuePolicy:revokeWaiver`,
 *   `cuePolicy:listEscalations`, `cuePolicy:abortEscalation`,
 *   `cueSusFactor:listBlocks`.
 * - Desktop/CLI-only mutating channels (absent from `bridgeDenyList.ts` AND
 *   guarded synchronously by `callingLocalEffectActor()` before the first `await`):
 *   `cuePolicy:grantWaiver`, `cuePolicy:batchGrantWaivers`,
 *   `cuePolicy:revokeAllWaivers`, `cuePolicy:approveEscalation`,
 *   `cuePolicy:setPreset`, `cueSusFactor:allowBlock`, `cueSusFactor:dismissBlock`.
 */

import { ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { markDesktopOnlyChannel } from '../desktop-only-channels';
import {
	assertDesktopActor,
	callingLocalEffectActor,
	type BrowserEffectActor,
} from '../../enterprise/local-effects-policy';
import type { ComposedCuePolicyRule } from '../../enterprise/cue-policy';
import type {
	CueActorSurface,
	CueBoundaryPreset,
	CuePendingEscalationSummary,
	CuePolicyEvaluation,
	CuePolicyTier,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import type { CueSusFactorBlock } from '../../cue/cue-db';
import type { CuePolicyErrorCode } from '../../../shared/cue/policy-contracts';
import type {
	CueAuditQueryOptions,
	CueAuditQueryResult,
	CueEvaluateConfigInput,
	CueGrantWaiverRequest,
	CuePolicyService,
	CuePresetState,
} from '../../cue/policy/cue-policy-service';
import type { CueWaiverListFilter } from '../../cue/policy/cue-waiver-store';
import type {
	CueEscalationAbortInput,
	CueEscalationApproveInput,
	CueEscalationGateAdapter,
	CueEscalationResolveResult,
	CueSusFactorActionResult,
	CueSusFactorAdapter,
	CueSusFactorAllowInput,
	CueSusFactorDismissInput,
	CueSusFactorListFilter,
} from '../../cue/policy/cue-policy-runtime';
import { logger } from '../../utils/logger';
import { serializeError } from '../../../shared/serializeError';

const LOG_CONTEXT = '[CuePolicy]';

type CuePolicyRuntimeModule = typeof import('../../cue/policy/cue-policy-runtime');
type CuePolicyLedgerModule = typeof import('../../cue/policy/cue-policy-receipt-ledger');

let cuePolicyRuntimePromise: Promise<CuePolicyRuntimeModule> | null = null;
function loadCuePolicyRuntime(): Promise<CuePolicyRuntimeModule> {
	if (!cuePolicyRuntimePromise) {
		cuePolicyRuntimePromise = import('../../cue/policy/cue-policy-runtime').catch((err) => {
			cuePolicyRuntimePromise = null;
			throw err;
		});
	}
	return cuePolicyRuntimePromise;
}

let cuePolicyLedgerPromise: Promise<CuePolicyLedgerModule> | null = null;
function loadCuePolicyLedger(): Promise<CuePolicyLedgerModule> {
	if (!cuePolicyLedgerPromise) {
		cuePolicyLedgerPromise = import('../../cue/policy/cue-policy-receipt-ledger').catch((err) => {
			cuePolicyLedgerPromise = null;
			throw err;
		});
	}
	return cuePolicyLedgerPromise;
}

async function createCuePolicyError(code: CuePolicyErrorCode, message: string): Promise<Error> {
	const { CuePolicyError } = await loadCuePolicyLedger();
	return new CuePolicyError(code, message);
}

export interface CuePolicyHandlerDependencies {
	/** Optional pre-created policy service (primarily for tests or explicit boot injection). */
	getPolicyService?: () => Promise<CuePolicyService> | CuePolicyService;
	/** Optional settings store backing `cueBoundaryPreset` persistence. */
	settingsStore?: {
		get(key: string, defaultValue?: unknown): unknown;
		set(key: string, value: unknown): void;
	};
	/** Optional data directory override for the default runtime service. */
	dataDir?: string;
	/** Optional CP5 escalation gate adapter override. */
	getEscalationGate?: () => CueEscalationGateAdapter;
	/** Optional SusFactor quarantine adapter override. */
	getSusFactorAdapter?: () => CueSusFactorAdapter;
	/** Optional callback fired after a boundary preset change commits (e.g. to drain queued Cue runs). */
	onPresetChanged?: (state: CuePresetState) => void;
}

export const CUE_POLICY_REMOTE_SAFE_CHANNELS = [
	'cuePolicy:listRules',
	'cuePolicy:evaluateConfig',
	'cuePolicy:listWaivers',
	'cuePolicy:listAudit',
	'cuePolicy:queryAudit',
	'cuePolicy:getPreset',
	'cuePolicy:grantTier1Waiver',
	'cuePolicy:revokeWaiver',
	'cuePolicy:listEscalations',
	'cuePolicy:abortEscalation',
	'cueSusFactor:listBlocks',
] as const;

export const CUE_POLICY_DESKTOP_ONLY_CHANNELS = [
	'cuePolicy:grantWaiver',
	'cuePolicy:batchGrantWaivers',
	'cuePolicy:revokeAllWaivers',
	'cuePolicy:approveEscalation',
	'cuePolicy:setPreset',
	'cueSusFactor:allowBlock',
	'cueSusFactor:dismissBlock',
] as const;

function actorSurfaceFromEffectActor(actor: BrowserEffectActor): CueActorSurface {
	if (actor.actor === 'desktop') return 'desktop-ui';
	if (actor.actor === 'cli') return 'cli-ws';
	return 'web-desktop';
}

function actorIdFromEffectActor(actor: BrowserEffectActor): string | undefined {
	if (actor.actor === 'browser') return actor.userId ?? actor.clientId;
	if (actor.actor === 'cli') return actor.clientId;
	return undefined;
}

/**
 * Derive acting identity for audit/waiver records: bridge/web/CLI callers ALWAYS
 * use their authenticated transport identity so caller payloads cannot spoof actors.
 */
function resolveAuditActorId(
	actor: BrowserEffectActor,
	payloadActorId?: string
): string | undefined {
	if (actor.actor !== 'desktop') {
		return actorIdFromEffectActor(actor);
	}
	return payloadActorId;
}

function withPolicyIpcLogging<TArgs extends unknown[], TResult>(
	operation: string,
	handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult>
): (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> {
	return async (event: IpcMainInvokeEvent, ...args: TArgs): Promise<TResult> => {
		try {
			return await handler(event, ...args);
		} catch (error) {
			logger.error(`${operation} error`, LOG_CONTEXT, serializeError(error));
			throw error;
		}
	};
}

export function registerCuePolicyHandlers(deps: CuePolicyHandlerDependencies = {}): void {
	const resolveService = async (): Promise<CuePolicyService> => {
		if (deps.getPolicyService) {
			return await deps.getPolicyService();
		}
		const runtime = await loadCuePolicyRuntime();
		return runtime.ensureDesktopCuePolicyService({
			dataDir: deps.dataDir,
			useWorker: true,
			presetStore: deps.settingsStore
				? runtime.createSettingsStorePresetAdapter(deps.settingsStore)
				: undefined,
		});
	};

	const resolveEscalationGate = async (): Promise<CueEscalationGateAdapter> => {
		if (deps.getEscalationGate) return deps.getEscalationGate();
		const runtime = await loadCuePolicyRuntime();
		return runtime.getCueEscalationGateAdapter();
	};

	const resolveSusFactor = async (): Promise<CueSusFactorAdapter> => {
		if (deps.getSusFactorAdapter) return deps.getSusFactorAdapter();
		const runtime = await loadCuePolicyRuntime();
		return runtime.getCueSusFactorAdapter(resolveService);
	};

	// -------------------------------------------------------------------------
	// Remote-safe read & low-risk channels (allowed over web-desktop bridge)
	// -------------------------------------------------------------------------

	ipcMain.handle(
		'cuePolicy:listRules',
		withPolicyIpcLogging(
			'listRules',
			async (_event, options?: { tier?: CuePolicyTier }): Promise<ComposedCuePolicyRule[]> => {
				const service = await resolveService();
				return service.listRules(options?.tier);
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:evaluateConfig',
		withPolicyIpcLogging(
			'evaluateConfig',
			async (event, input: CueEvaluateConfigInput): Promise<CuePolicyEvaluation> => {
				const actor = callingLocalEffectActor(event);
				const service = await resolveService();
				return service.evaluateConfig({
					...input,
					actorSurface: input.actorSurface ?? actorSurfaceFromEffectActor(actor),
				});
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:listWaivers',
		withPolicyIpcLogging(
			'listWaivers',
			async (_event, filter?: CueWaiverListFilter): Promise<CueWaiverRecord[]> => {
				const service = await resolveService();
				return service.listWaivers(filter);
			}
		)
	);

	const handleAuditQuery = withPolicyIpcLogging(
		'listAudit',
		async (_event, options?: CueAuditQueryOptions): Promise<CueAuditQueryResult> => {
			const service = await resolveService();
			return service.listAudit(options);
		}
	);
	ipcMain.handle('cuePolicy:listAudit', handleAuditQuery);
	ipcMain.handle('cuePolicy:queryAudit', handleAuditQuery);

	ipcMain.handle(
		'cuePolicy:getPreset',
		withPolicyIpcLogging('getPreset', async (): Promise<CuePresetState> => {
			const service = await resolveService();
			return service.getPreset();
		})
	);

	ipcMain.handle(
		'cuePolicy:grantTier1Waiver',
		withPolicyIpcLogging(
			'grantTier1Waiver',
			async (
				event,
				request: Omit<CueGrantWaiverRequest, 'actorSurface'> & {
					escalationId?: string;
					correlationToken?: string;
				}
			): Promise<CueWaiverRecord> => {
				const actor = callingLocalEffectActor(event);
				const service = await resolveService();
				const composed = service.listRules().find((r) => r.policyId === request.policyId);
				if (!composed) {
					throw await createCuePolicyError(
						'CUE_WAIVER_INVALID',
						`Unknown policy ID: ${request.policyId}`
					);
				}
				if (composed.tier === 0) {
					throw await createCuePolicyError(
						'CUE_SAFETY_FLOOR_VIOLATION',
						`Tier 0 safety floor "${composed.policyId}" is immutable and cannot be waived.`
					);
				}
				if (composed.tier !== 1) {
					throw await createCuePolicyError(
						'CUE_REMOTE_ACTOR_FORBIDDEN',
						`cuePolicy:grantTier1Waiver only permits Tier 1 guardrails; "${composed.policyId}" is Tier ${composed.tier}.`
					);
				}
				const actorSurface = actorSurfaceFromEffectActor(actor);
				const actorId = resolveAuditActorId(actor, request.actorId);
				if (typeof request.escalationId === 'string' && request.escalationId.trim().length > 0) {
					if (
						typeof request.correlationToken !== 'string' ||
						request.correlationToken.trim().length === 0
					) {
						throw await createCuePolicyError(
							'CUE_WAIVER_INVALID',
							'correlationToken is required when resolving an escalation via cuePolicy:grantTier1Waiver.'
						);
					}
					const gate = await resolveEscalationGate();
					const pending = (await gate.listPending()).find(
						(item) => item.escalationId === request.escalationId
					);
					if (!pending) {
						throw await createCuePolicyError(
							'CUE_WAIVER_INVALID',
							`Pending escalation "${request.escalationId}" not found or already resolved.`
						);
					}
					if (pending.tier !== 1 || pending.policyId !== composed.policyId) {
						throw await createCuePolicyError(
							'CUE_REMOTE_ACTOR_FORBIDDEN',
							`cuePolicy:grantTier1Waiver can only resolve Tier 1 escalations for "${composed.policyId}".`
						);
					}
					const resolved = await gate.approveEscalation({
						escalationId: request.escalationId,
						correlationToken: request.correlationToken,
						scope: request.scope,
						overrideValue: request.overrideValue,
						reason: request.reason,
						actorSurface,
						actorId,
					});
					const matchedWaiver = resolved.waiverId
						? (await service.listWaivers({ activeOnly: false })).find(
								(w) => w.waiverId === resolved.waiverId
							)
						: undefined;
					if (matchedWaiver) return matchedWaiver;
					return {
						waiverId: resolved.waiverId ?? request.escalationId,
						receiptId: resolved.policyReceiptId ?? resolved.waiverId ?? request.escalationId,
						policyId: composed.policyId,
						tier: 1,
						scope: request.scope,
						sessionId: pending.sessionId,
						subscriptionName: pending.subscriptionName,
						overrideValue: request.overrideValue,
						managedPolicyRevision: null,
						actorSurface,
						actorId,
						reason: request.reason ?? 'Allowed Tier 1 escalation once',
						confirmPhraseVerified: false,
						anchorKind: 'local-file',
						createdAt: Date.now(),
						expiresAt: null,
						remainingUses: request.scope === 'once' ? 1 : null,
						revokedAt: null,
					};
				}
				return service.grantWaiver({
					...request,
					actorSurface,
					actorId,
				});
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:revokeWaiver',
		withPolicyIpcLogging(
			'revokeWaiver',
			async (
				event,
				options: { waiverId: string; reason?: string }
			): Promise<CueWaiverRecord | null> => {
				const actor = callingLocalEffectActor(event);
				const service = await resolveService();
				return service.revokeWaiver(options.waiverId, {
					actorSurface: actorSurfaceFromEffectActor(actor),
					actorId: actorIdFromEffectActor(actor),
					reason: options.reason,
				});
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:listEscalations',
		withPolicyIpcLogging('listEscalations', async (): Promise<CuePendingEscalationSummary[]> => {
			return (await resolveEscalationGate()).listPending();
		})
	);

	ipcMain.handle(
		'cuePolicy:abortEscalation',
		withPolicyIpcLogging(
			'abortEscalation',
			async (
				event,
				options: Omit<CueEscalationAbortInput, 'actorSurface'>
			): Promise<CueEscalationResolveResult> => {
				const actor = callingLocalEffectActor(event);
				const gate = await resolveEscalationGate();
				return gate.abortEscalation({
					...options,
					actorSurface: actorSurfaceFromEffectActor(actor),
					actorId: resolveAuditActorId(actor, options.actorId),
				});
			}
		)
	);

	ipcMain.handle(
		'cueSusFactor:listBlocks',
		withPolicyIpcLogging(
			'susFactorListBlocks',
			async (_event, filter?: CueSusFactorListFilter): Promise<CueSusFactorBlock[]> => {
				return (await resolveSusFactor()).listBlocks(filter);
			}
		)
	);

	// -------------------------------------------------------------------------
	// Desktop/CLI-only mutating channels
	// Capture callingLocalEffectActor() synchronously BEFORE the first await!
	// Also mark each channel desktop-only in desktop-only-channels.ts as a
	// defense-in-depth lock alongside bridgeDenyList.ts.
	// -------------------------------------------------------------------------
	for (const channel of CUE_POLICY_DESKTOP_ONLY_CHANNELS) {
		markDesktopOnlyChannel(channel);
	}

	ipcMain.handle(
		'cuePolicy:grantWaiver',
		withPolicyIpcLogging(
			'grantWaiver',
			async (
				event,
				request: Omit<CueGrantWaiverRequest, 'actorSurface'>
			): Promise<CueWaiverRecord> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cuePolicy:grantWaiver');
				const service = await resolveService();
				return service.grantWaiver({
					...request,
					actorSurface: 'desktop-ui',
				});
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:batchGrantWaivers',
		withPolicyIpcLogging(
			'batchGrantWaivers',
			async (
				event,
				options: { requests: Array<Omit<CueGrantWaiverRequest, 'actorSurface'>> }
			): Promise<CueWaiverRecord[]> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cuePolicy:batchGrantWaivers');
				const service = await resolveService();
				const requests = Array.isArray(options?.requests) ? options.requests : [];
				return service.batchGrantWaivers(
					requests.map((req) => ({
						...req,
						actorSurface: 'desktop-ui' as const,
					}))
				);
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:revokeAllWaivers',
		withPolicyIpcLogging(
			'revokeAllWaivers',
			async (
				event,
				options?: { projectRoot?: string; tier?: 1 | 2 | 3; reason?: string }
			): Promise<CueWaiverRecord[]> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cuePolicy:revokeAllWaivers');
				const service = await resolveService();
				return service.revokeAllWaivers({
					actorSurface: 'desktop-ui',
					projectRoot: options?.projectRoot,
					tier: options?.tier,
					reason: options?.reason,
				});
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:approveEscalation',
		withPolicyIpcLogging(
			'approveEscalation',
			async (
				event,
				options: Omit<CueEscalationApproveInput, 'actorSurface'>
			): Promise<CueEscalationResolveResult> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cuePolicy:approveEscalation');
				const gate = await resolveEscalationGate();
				return gate.approveEscalation({
					...options,
					actorSurface: 'desktop-ui',
				});
			}
		)
	);

	ipcMain.handle(
		'cuePolicy:setPreset',
		withPolicyIpcLogging(
			'setPreset',
			async (event, options: { preset: CueBoundaryPreset }): Promise<CuePresetState> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cuePolicy:setPreset');
				const service = await resolveService();
				const nextState = await service.setPreset(options.preset, {
					actorSurface: 'desktop-ui',
				});
				deps.onPresetChanged?.(nextState);
				return nextState;
			}
		)
	);

	ipcMain.handle(
		'cueSusFactor:allowBlock',
		withPolicyIpcLogging(
			'susFactorAllowBlock',
			async (
				event,
				options: Omit<CueSusFactorAllowInput, 'actorSurface'>
			): Promise<CueSusFactorActionResult> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cueSusFactor:allowBlock');
				const susFactor = await resolveSusFactor();
				return susFactor.allowBlock({
					...options,
					actorSurface: 'desktop-ui',
				});
			}
		)
	);

	ipcMain.handle(
		'cueSusFactor:dismissBlock',
		withPolicyIpcLogging(
			'susFactorDismissBlock',
			async (
				event,
				options: Omit<CueSusFactorDismissInput, 'actorSurface'>
			): Promise<CueSusFactorActionResult> => {
				const actor = callingLocalEffectActor(event);
				assertDesktopActor(actor, 'cueSusFactor:dismissBlock');
				const susFactor = await resolveSusFactor();
				return susFactor.dismissBlock({
					...options,
					actorSurface: 'desktop-ui',
				});
			}
		)
	);
}
