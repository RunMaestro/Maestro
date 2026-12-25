/**
 * useCuePolicy - Renderer hook subscribing to CuePolicyService & SusFactor IPC snapshots.
 *
 * Wraps `window.maestro.cuePolicy`, `window.maestro.cueSusFactor`, and live
 * `policyEscalation` / `escalationOpened` / `escalationResolved` updates.
 *
 * Runs a 1-second TTL ticker ONLY while active timed waivers or pending
 * escalations exist so idle views burn zero timers.
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import type {
	CueBoundaryPreset,
	CuePendingEscalationSummary,
	CuePolicyAuditEvent,
	CuePolicyEvaluation,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import type { CueScreenStatus } from '../../../shared/cue/screen-status';
import type { ComposedCuePolicyRule } from '../../../main/enterprise/cue-policy';
import type { CueSusFactorBlock } from '../../../main/cue/cue-db';
import type {
	CueAuditQueryOptions,
	CueEvaluateConfigInput,
	CuePresetState,
} from '../../../main/cue/policy/cue-policy-service';
import type {
	CueEscalationResolveResult,
	CueSusFactorActionResult,
} from '../../../main/cue/policy/cue-policy-runtime';
import type {
	CueEscalationResolvedEvent,
	CuePolicyAbortEscalationInput,
	CuePolicyApproveEscalationInput,
	CuePolicyGrantRequest,
	CueSusFactorAllowRequest,
	CueSusFactorDismissRequest,
	CueTier1GrantRequest,
} from '../../../main/preload/cuePolicy';
import { isWebDesktop } from '../../utils/runtimeContext';

export interface UseCuePolicyOptions {
	/** When false, skips initial fetch and live subscriptions. Defaults to true. */
	enabled?: boolean;
	/** Number of audit trail entries to load per page. Defaults to 50. */
	auditLimit?: number;
}

export interface CuePolicyCapabilities {
	webDesktop: boolean;
	canGrantTier1Waiver: boolean;
	canGrantElevatedWaivers: boolean;
	canApproveEscalations: boolean;
	canAbortEscalations: boolean;
	canChangePreset: boolean;
	canManageSusFactor: boolean;
	canRevokeSingleWaiver: boolean;
	canRevokeAllWaivers: boolean;
}

export interface UseCuePolicyReturn {
	presetState: CuePresetState | null;
	/** Which screen outside events go through. Null until it has loaded. */
	screenStatus: CueScreenStatus | null;
	rules: ComposedCuePolicyRule[];
	waivers: CueWaiverRecord[];
	escalations: CuePendingEscalationSummary[];
	resolvedEscalations: Record<string, CueEscalationResolvedEvent>;
	susFactorBlocks: CueSusFactorBlock[];
	auditEvents: CuePolicyAuditEvent[];
	auditNextCursor: string | null;
	loading: boolean;
	error: string | null;
	nowMs: number;
	capabilities: CuePolicyCapabilities;
	refresh: () => Promise<void>;
	loadMoreAudit: (options?: Omit<CueAuditQueryOptions, 'cursor'>) => Promise<void>;
	evaluateConfig: (input: CueEvaluateConfigInput) => Promise<CuePolicyEvaluation>;
	setPreset: (preset: CueBoundaryPreset) => Promise<CuePresetState>;
	grantTier1Waiver: (request: CueTier1GrantRequest) => Promise<CueWaiverRecord>;
	grantWaiver: (request: CuePolicyGrantRequest) => Promise<CueWaiverRecord>;
	batchGrantWaivers: (requests: CuePolicyGrantRequest[]) => Promise<CueWaiverRecord[]>;
	revokeWaiver: (waiverId: string, reason?: string) => Promise<CueWaiverRecord | null>;
	revokeAllWaivers: (options?: {
		projectRoot?: string;
		tier?: 1 | 2 | 3;
		reason?: string;
	}) => Promise<CueWaiverRecord[]>;
	approveEscalation: (
		input: CuePolicyApproveEscalationInput
	) => Promise<CueEscalationResolveResult>;
	abortEscalation: (input: CuePolicyAbortEscalationInput) => Promise<CueEscalationResolveResult>;
	allowSusFactorBlock: (input: CueSusFactorAllowRequest) => Promise<CueSusFactorActionResult>;
	dismissSusFactorBlock: (input: CueSusFactorDismissRequest) => Promise<CueSusFactorActionResult>;
}

const DEFAULT_AUDIT_LIMIT = 50;

function upsertEscalation(
	list: CuePendingEscalationSummary[],
	incoming: CuePendingEscalationSummary
): CuePendingEscalationSummary[] {
	const idx = list.findIndex((item) => item.escalationId === incoming.escalationId);
	if (idx === -1) {
		return [incoming, ...list];
	}
	const next = [...list];
	next[idx] = incoming;
	return next;
}

export function useCuePolicy(options: UseCuePolicyOptions = {}): UseCuePolicyReturn {
	const enabled = options.enabled ?? true;
	const auditLimit = options.auditLimit ?? DEFAULT_AUDIT_LIMIT;

	const [presetState, setPresetState] = useState<CuePresetState | null>(null);
	const [screenStatus, setScreenStatus] = useState<CueScreenStatus | null>(null);
	const [rules, setRules] = useState<ComposedCuePolicyRule[]>([]);
	const [waivers, setWaivers] = useState<CueWaiverRecord[]>([]);
	const [escalations, setEscalations] = useState<CuePendingEscalationSummary[]>([]);
	const [resolvedEscalations, setResolvedEscalations] = useState<
		Record<string, CueEscalationResolvedEvent>
	>({});
	const [susFactorBlocks, setSusFactorBlocks] = useState<CueSusFactorBlock[]>([]);
	const [auditEvents, setAuditEvents] = useState<CuePolicyAuditEvent[]>([]);
	const [auditNextCursor, setAuditNextCursor] = useState<string | null>(null);
	const [loading, setLoading] = useState<boolean>(enabled);
	const [error, setError] = useState<string | null>(null);
	const [nowMs, setNowMs] = useState<number>(() => Date.now());

	const mountedRef = useRef(true);
	const liveSeqRef = useRef(0);
	const refreshSeqRef = useRef(0);
	const liveOpenedRef = useRef<
		Map<string, { seq: number; escalation: CuePendingEscalationSummary }>
	>(new Map());
	const liveResolvedRef = useRef<Map<string, { seq: number; event: CueEscalationResolvedEvent }>>(
		new Map()
	);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const recordLiveOpened = useCallback((escalation: CuePendingEscalationSummary) => {
		const seq = ++liveSeqRef.current;
		liveOpenedRef.current.set(escalation.escalationId, { seq, escalation });
		liveResolvedRef.current.delete(escalation.escalationId);
	}, []);

	const recordLiveResolved = useCallback((event: CueEscalationResolvedEvent) => {
		const seq = ++liveSeqRef.current;
		liveResolvedRef.current.set(event.escalationId, { seq, event });
		liveOpenedRef.current.delete(event.escalationId);
	}, []);

	const webDesktop = isWebDesktop();
	const capabilities = useMemo<CuePolicyCapabilities>(
		() => ({
			webDesktop,
			canGrantTier1Waiver: true,
			canGrantElevatedWaivers: !webDesktop,
			canApproveEscalations: !webDesktop,
			canAbortEscalations: true,
			canChangePreset: !webDesktop,
			canManageSusFactor: !webDesktop,
			canRevokeSingleWaiver: true,
			canRevokeAllWaivers: !webDesktop,
		}),
		[webDesktop]
	);

	const refresh = useCallback(async () => {
		const policyApi = typeof window !== 'undefined' ? window.maestro?.cuePolicy : undefined;
		const susFactorApi = typeof window !== 'undefined' ? window.maestro?.cueSusFactor : undefined;
		if (!policyApi) {
			if (mountedRef.current) {
				setLoading(false);
			}
			return;
		}

		const myRefreshSeq = ++refreshSeqRef.current;
		const startLiveSeq = liveSeqRef.current;

		try {
			setError(null);
			const [
				presetData,
				rulesData,
				waiversData,
				escalationsData,
				auditData,
				blocksData,
				screenData,
			] = await Promise.all([
				policyApi.getPreset(),
				policyApi.listRules(),
				policyApi.listWaivers({ activeOnly: true }),
				policyApi.listEscalations(),
				policyApi.listAudit({ limit: auditLimit }),
				susFactorApi ? susFactorApi.listBlocks({ allowed: false, dismissed: false }) : [],
				window.maestro?.cue?.getScreenStatus?.() ?? null,
			]);
			if (!mountedRef.current || myRefreshSeq !== refreshSeqRef.current) return;

			// Reconcile the fetched escalations snapshot with any live opened/resolved
			// events that arrived while this refresh was in flight so a concurrent
			// refresh never drops a newly opened pending escalation or resurrects a
			// resolved one.
			let mergedEscalations = Array.isArray(escalationsData) ? [...escalationsData] : [];
			for (const [id, entry] of liveResolvedRef.current.entries()) {
				if (entry.seq > startLiveSeq) {
					mergedEscalations = mergedEscalations.map((item) =>
						item.escalationId === id ? { ...item, status: entry.event.status } : item
					);
				} else {
					liveResolvedRef.current.delete(id);
				}
			}
			for (const [id, entry] of liveOpenedRef.current.entries()) {
				if (entry.seq > startLiveSeq) {
					mergedEscalations = upsertEscalation(mergedEscalations, entry.escalation);
				} else {
					liveOpenedRef.current.delete(id);
				}
			}

			setPresetState(presetData);
			setScreenStatus(screenData);
			setRules(Array.isArray(rulesData) ? rulesData : []);
			setWaivers(Array.isArray(waiversData) ? waiversData : []);
			setEscalations(mergedEscalations);
			setAuditEvents(Array.isArray(auditData?.events) ? auditData.events : []);
			setAuditNextCursor(auditData?.nextCursor ?? null);
			setSusFactorBlocks(Array.isArray(blocksData) ? blocksData : []);
			setNowMs(Date.now());
		} catch (err) {
			if (!mountedRef.current || myRefreshSeq !== refreshSeqRef.current) return;
			setError(err instanceof Error ? err.message : 'Failed to load Cue safety policy state');
		} finally {
			if (mountedRef.current && myRefreshSeq === refreshSeqRef.current) {
				setLoading(false);
			}
		}
	}, [auditLimit]);

	// Initial load + live escalation/activity subscriptions
	useEffect(() => {
		if (!enabled) {
			setLoading(false);
			return;
		}
		void refresh();

		const policyApi = typeof window !== 'undefined' ? window.maestro?.cuePolicy : undefined;
		const cueApi = typeof window !== 'undefined' ? window.maestro?.cue : undefined;

		const unsubOpened = policyApi?.onEscalationOpened?.((escalation) => {
			if (!mountedRef.current) return;
			recordLiveOpened(escalation);
			setEscalations((prev) => upsertEscalation(prev, escalation));
			setResolvedEscalations((prev) => {
				if (!(escalation.escalationId in prev)) return prev;
				const next = { ...prev };
				delete next[escalation.escalationId];
				return next;
			});
			setNowMs(Date.now());
		});

		const unsubResolved = policyApi?.onEscalationResolved?.((event) => {
			if (!mountedRef.current) return;
			recordLiveResolved(event);
			setEscalations((prev) =>
				prev.map((item) =>
					item.escalationId === event.escalationId ? { ...item, status: event.status } : item
				)
			);
			setResolvedEscalations((prev) => ({
				...prev,
				[event.escalationId]: event,
			}));
			void refresh();
		});

		const unsubActivity = cueApi?.onActivityUpdate?.((payload) => {
			if (!mountedRef.current || !payload) return;
			if (payload.type === 'policyEscalation') {
				recordLiveOpened(payload.escalation);
				setEscalations((prev) => upsertEscalation(prev, payload.escalation));
				setNowMs(Date.now());
			} else if (
				payload.type === 'policyBlocked' ||
				payload.type === 'injectionBlocked' ||
				payload.type === 'quarantineChanged'
			) {
				void refresh();
			}
		});

		return () => {
			unsubOpened?.();
			unsubResolved?.();
			unsubActivity?.();
		};
	}, [enabled, refresh, recordLiveOpened, recordLiveResolved]);

	// 1-second TTL countdown ticker only while timed waivers or pending escalations exist
	const hasActiveTimedItems = useMemo(() => {
		const hasTimedWaiver = waivers.some((w) => w.expiresAt !== null && w.revokedAt === null);
		const hasPendingEscalation = escalations.some((e) => e.status === 'pending');
		return hasTimedWaiver || hasPendingEscalation;
	}, [waivers, escalations]);

	useEffect(() => {
		if (!enabled || !hasActiveTimedItems) return;
		const timer = setInterval(() => {
			if (mountedRef.current) {
				setNowMs(Date.now());
			}
		}, 1000);
		return () => clearInterval(timer);
	}, [enabled, hasActiveTimedItems]);

	const loadMoreAudit = useCallback(
		async (queryOptions?: Omit<CueAuditQueryOptions, 'cursor'>) => {
			const policyApi = window.maestro?.cuePolicy;
			if (!policyApi || !auditNextCursor) return;
			const result = await policyApi.listAudit({
				limit: auditLimit,
				...queryOptions,
				cursor: auditNextCursor,
			});
			if (!mountedRef.current) return;
			setAuditEvents((prev) => [...prev, ...(result?.events ?? [])]);
			setAuditNextCursor(result?.nextCursor ?? null);
		},
		[auditLimit, auditNextCursor]
	);

	const evaluateConfig = useCallback(async (input: CueEvaluateConfigInput) => {
		return window.maestro.cuePolicy.evaluateConfig(input);
	}, []);

	const setPreset = useCallback(
		async (preset: CueBoundaryPreset) => {
			const next = await window.maestro.cuePolicy.setPreset(preset);
			if (mountedRef.current) {
				setPresetState(next);
			}
			await refresh();
			return next;
		},
		[refresh]
	);

	const grantTier1Waiver = useCallback(
		async (request: CueTier1GrantRequest) => {
			const waiver = await window.maestro.cuePolicy.grantTier1Waiver(request);
			await refresh();
			return waiver;
		},
		[refresh]
	);

	const grantWaiver = useCallback(
		async (request: CuePolicyGrantRequest) => {
			const waiver = await window.maestro.cuePolicy.grantWaiver(request);
			await refresh();
			return waiver;
		},
		[refresh]
	);

	const batchGrantWaivers = useCallback(
		async (requests: CuePolicyGrantRequest[]) => {
			const created = await window.maestro.cuePolicy.batchGrantWaivers(requests);
			await refresh();
			return created;
		},
		[refresh]
	);

	const revokeWaiver = useCallback(
		async (waiverId: string, reason?: string) => {
			const revoked = await window.maestro.cuePolicy.revokeWaiver(waiverId, reason);
			await refresh();
			return revoked;
		},
		[refresh]
	);

	const revokeAllWaivers = useCallback(
		async (revokeOptions?: { projectRoot?: string; tier?: 1 | 2 | 3; reason?: string }) => {
			const revoked = await window.maestro.cuePolicy.revokeAllWaivers(revokeOptions);
			await refresh();
			return revoked;
		},
		[refresh]
	);

	const approveEscalation = useCallback(
		async (input: CuePolicyApproveEscalationInput) => {
			const result = await window.maestro.cuePolicy.approveEscalation(input);
			if (mountedRef.current) {
				const resolvedEvent: CueEscalationResolvedEvent = {
					escalationId: input.escalationId,
					status: 'approved',
					policyReceiptId: result.policyReceiptId,
				};
				recordLiveResolved(resolvedEvent);
				setResolvedEscalations((prev) => ({
					...prev,
					[input.escalationId]: resolvedEvent,
				}));
			}
			await refresh();
			return result;
		},
		[refresh, recordLiveResolved]
	);

	const abortEscalation = useCallback(
		async (input: CuePolicyAbortEscalationInput) => {
			const result = await window.maestro.cuePolicy.abortEscalation(input);
			if (mountedRef.current) {
				const resolvedEvent: CueEscalationResolvedEvent = {
					escalationId: input.escalationId,
					status: 'aborted',
					policyReceiptId: result.policyReceiptId,
				};
				recordLiveResolved(resolvedEvent);
				setResolvedEscalations((prev) => ({
					...prev,
					[input.escalationId]: resolvedEvent,
				}));
			}
			await refresh();
			return result;
		},
		[refresh, recordLiveResolved]
	);

	const allowSusFactorBlock = useCallback(
		async (input: CueSusFactorAllowRequest) => {
			const result = await window.maestro.cueSusFactor.allowBlock(input);
			await refresh();
			return result;
		},
		[refresh]
	);

	const dismissSusFactorBlock = useCallback(
		async (input: CueSusFactorDismissRequest) => {
			const result = await window.maestro.cueSusFactor.dismissBlock(input);
			await refresh();
			return result;
		},
		[refresh]
	);

	return {
		presetState,
		screenStatus,
		rules,
		waivers,
		escalations,
		resolvedEscalations,
		susFactorBlocks,
		auditEvents,
		auditNextCursor,
		loading,
		error,
		nowMs,
		capabilities,
		refresh,
		loadMoreAudit,
		evaluateConfig,
		setPreset,
		grantTier1Waiver,
		grantWaiver,
		batchGrantWaivers,
		revokeWaiver,
		revokeAllWaivers,
		approveEscalation,
		abortEscalation,
		allowSusFactorBlock,
		dismissSusFactorBlock,
	};
}
