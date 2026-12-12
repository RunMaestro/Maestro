/**
 * crewStore - Zustand store for Maestro Crew (`com.maestro.crew`) renderer state.
 *
 * Subscribes to `window.maestro.crew.onStateChanged` and `window.maestro.crew.onSetupProgress`,
 * manages active tab, selected task/persona/node, workspace scope (`current` default vs explicit
 * `all` opt-in), Sanitized Share mode, docked/floating pop-out state, time-travel replay `atStep`,
 * sandboxed Sample Run preview, and visibility pause calls (`window.maestro.crew.setVisibility`).
 */

import { create } from 'zustand';
import type {
	CrewAnalyticsHorizon,
	CrewBanterEvent,
	CrewBanterKind,
	CrewChaosDrillReport,
	CrewContributionHorizon,
	CrewDossier,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewGraphModel,
	CrewLocalInferenceProbeResult,
	CrewMeterSnapshot,
	CrewModelEfficacyLens,
	CrewModelEfficacyReport,
	CrewModelEfficacySubView,
	CrewModelProfileMutationReceipt,
	CrewModelProfilePatchRequest,
	CrewModelProfileResetRequest,
	CrewPersonaProfile,
	CrewPostureConfig,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewRosterAction,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupProgressEvent,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewSquadDraft,
	CrewStateDelta,
	CrewStatusSummary,
	CrewTaskSession,
	CrewWindowMode,
	CrewWorkspaceScope,
} from '../../shared/crew/types';
import type {
	CrewDiagramExportResult,
	CrewDossierExportResult,
	CrewDraftSquadRequest,
	CrewLocalInferenceProbeRequest,
	CrewModelEfficacyRequest,
	CrewPostureSetRequest,
	CrewSettingsPatch,
	CrewSetupUpdateOptions,
	CrewWatchdogAckRequest,
} from '../../shared/crew/ipc';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../shared/crew/constants';
import type { ModalPosition } from '../utils/modalSizing';
import { safeStorageGet, safeStorageSet } from '../utils/safeLocalStorage';

export type CrewModalTab = 'stage' | 'roster' | 'models' | 'watercooler';
export type CrewDiagramView = 'sequence' | 'activity';
export type CrewChoreographyLayout = 'atelier' | 'pneumatic' | 'score' | 'diorama';

export const CREW_CHOREOGRAPHY_LAYOUTS: readonly CrewChoreographyLayout[] = [
	'atelier',
	'pneumatic',
	'score',
	'diorama',
] as const;

export const CREW_TX_VISUAL_LAYOUT_KEY = 'maestro.crew.txVisualLayout';
export const CREW_TX_VISUAL_COLLAPSED_KEY = 'maestro.crew.txVisualCollapsed';

export interface CrewPokeBubble {
	personaId: string;
	displayName: string;
	text: string;
	createdAtMs: number;
}

export type CrewModelEfficacyDrawerState =
	| { kind: 'cell'; modelKey: string; bucketId: string }
	| { kind: 'tuning'; focusModelId?: string };

const CREW_FLOATING_KEY = 'maestro.crew.floating';
const CREW_FLOAT_POS_KEY = 'maestro.crew.floatingPosition';

// Monotonic request sequence counters so out-of-order IPC responses never overwrite newer state.
let snapshotReqSeq = 0;
let statusReqSeq = 0;
let taskGraphReqSeq = 0;
let dossierReqSeq = 0;
let federationPeerReqSeq = 0;
let modelEfficacySeq = 0;
let pushbacksReqSeq = 0;
let postureReqSeq = 0;
let postureSaveReqSeq = 0;
let meterReqSeq = 0;
let draftReqSeq = 0;

/**
 * Deterministic filter signature for a Model Efficacy request/report so UI views can retain
 * same-filter reports during refreshes while never showing a mismatched-filter report under
 * newly selected filters.
 */
export function buildModelEfficacyFilterKey(params: {
	horizon: CrewAnalyticsHorizon;
	lens: CrewModelEfficacyLens;
	groupVersions: boolean;
	workspaceScope: CrewWorkspaceScope;
	workspaceHash?: string;
}): string {
	return [
		params.horizon,
		params.lens,
		params.groupVersions ? 'grouped' : 'split',
		params.workspaceScope,
		params.workspaceScope === 'all' ? '*' : (params.workspaceHash ?? ''),
	].join('::');
}

const modelEfficacyReportFilterKeys = new WeakMap<CrewModelEfficacyReport, string>();

/** Return the recorded filter signature for a report fetched via `loadModelEfficacy`, if any. */
export function getModelEfficacyReportFilterKey(
	report: CrewModelEfficacyReport | null
): string | null {
	if (!report) return null;
	return modelEfficacyReportFilterKeys.get(report) ?? null;
}

function isCrewChoreographyLayout(value: unknown): value is CrewChoreographyLayout {
	return (
		typeof value === 'string' && (CREW_CHOREOGRAPHY_LAYOUTS as readonly string[]).includes(value)
	);
}

function safeReadStorage(key: string): string | null {
	try {
		return safeStorageGet(key);
	} catch {
		return null;
	}
}

export function readStoredTxVisualLayout(): CrewChoreographyLayout {
	const raw = safeReadStorage(CREW_TX_VISUAL_LAYOUT_KEY);
	return isCrewChoreographyLayout(raw) ? raw : 'score';
}

export function readStoredTxVisualCollapsed(): boolean {
	return safeReadStorage(CREW_TX_VISUAL_COLLAPSED_KEY) === 'true';
}

function readStoredFloating(): boolean {
	return safeReadStorage(CREW_FLOATING_KEY) === 'true';
}

function readStoredFloatPosition(): ModalPosition | null {
	const raw = safeReadStorage(CREW_FLOAT_POS_KEY);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<ModalPosition>;
		if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
			return { x: parsed.x, y: parsed.y };
		}
	} catch {
		// Ignore malformed stored coordinates.
	}
	return null;
}

function getCrewBridge() {
	if (typeof window === 'undefined') return null;
	return window.maestro?.crew ?? null;
}

function formatSetupIpcError(err: unknown): string {
	const raw = err instanceof Error ? err.message : String(err);
	return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim() || raw;
}

/** Sandboxed sample roster used strictly in the empty-state Sample Run preview. */
export function buildSampleCrewRoster(
	liveRoster?: readonly CrewPersonaProfile[]
): CrewPersonaProfile[] {
	const sampleIds = [
		'headhoncho',
		'rainmaker',
		'propellerhead',
		'neckbeard',
		'hipster',
		'measureup',
		'edgelord',
	];
	const liveProfileById = new Map<string, CrewPersonaProfile>();
	if (liveRoster) {
		for (const p of liveRoster) {
			liveProfileById.set(p.id.toLowerCase(), p);
		}
	}
	return CREW_BUILTIN_PERSONA_CATALOG.map((entry, idx) => {
		const engaged = sampleIds.includes(entry.id);
		const live = liveProfileById.get(entry.id.toLowerCase());
		const alterEgos =
			live && live.alterEgos.length > 0
				? live.alterEgos.map((a) => ({ ...a }))
				: entry.alterEgos.map((a) => ({ ...a }));
		return {
			id: entry.id,
			handle: entry.handle,
			displayName: entry.displayName,
			version: 'sample',
			kind: entry.kind,
			squad: entry.squad,
			roleSummary: entry.roleSummary,
			wireEnvelope: entry.wireEnvelope,
			storeFile: entry.storeFile,
			skills: [entry.id],
			gates: [...entry.gates],
			pushbackDomain: entry.pushbackDomain,
			alterEgos,
			activeAlterEgoId: live?.activeAlterEgoId ?? alterEgos[0]?.id ?? null,
			avatarDataUrl: live?.avatarDataUrl ?? null,
			accentColor: String(idx),
			installed: engaged,
			hired: engaged,
			engagementStatus:
				entry.id === 'hipster' || entry.id === 'neckbeard' || entry.id === 'measureup'
					? 'engaged'
					: entry.id === 'edgelord'
						? 'verifying'
						: engaged
							? 'hired'
							: 'idle',
			rigorLevel: 'full',
			banterLevel: 'playful',
			nickname: live?.nickname ?? null,
			source: 'builtin_fallback',
		};
	});
}

/** Sandboxed sample task used strictly when the user clicks Preview Sample Run. */
export function buildSampleCrewTask(): CrewTaskSession {
	const now = Date.now();
	return {
		taskId: 'sample-flashmob-preview',
		workspaceHash: 'sample-workspace',
		workspaceLabel: 'sample-workspace (Sample)',
		maestroSessionId: null,
		maestroTabId: null,
		flashmobSlug: 'sample-crew-run',
		effortId: 'sample-effort-1',
		provenance: 'flashmob_telemetry',
		title: 'Sample FlashMob: Ship OAuth2 PKCE + Passkey Login',
		promptPreview:
			'Replace password-only sign-in with RFC 7636 S256 OAuth2 PKCE and discoverable WebAuthn passkeys across desktop and mobile.',
		status: 'completed',
		progressPct: 100,
		engagedPersonaIds: [
			'headhoncho',
			'rainmaker',
			'propellerhead',
			'neckbeard',
			'hipster',
			'measureup',
			'edgelord',
		],
		hiredPersonaIds: [
			'headhoncho',
			'rainmaker',
			'propellerhead',
			'neckbeard',
			'hipster',
			'measureup',
			'edgelord',
		],
		tokensInput: 38_600,
		tokensOutput: 15_400,
		tokensCacheRead: 21_200,
		tokensCacheWrite: 4_800,
		costUsd: 0.41,
		vvProduced: 44,
		startedAtMs: now - 222_000,
		updatedAtMs: now - 2_000,
		endedAtMs: now - 2_000,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		gateLedgerBadge: 'BULLETPROOF',
	};
}

/** Sandboxed sample UML graph used strictly for the empty-state Sample Run preview (1-based `atStep`: `1..14`, `null` = live head). */
export function buildSampleCrewGraph(atStep: number | null = null): CrewGraphModel {
	const now = Date.now();
	const allSteps: CrewGraphModel['sequenceSteps'] = [
		{
			stepIndex: 1,
			postNumber: 1,
			fromNodeId: 'user',
			toNodeId: 'coordinator',
			kind: 'brief',
			wireTag: '[CREW-DRAFT]',
			summary:
				'Dispatched mission: Ship OAuth2 PKCE + Passkey Login across desktop and mobile web with zero active-session regression.',
			verdict: 'info',
			timestampMs: now - 222_000,
			latencyMs: 0,
		},
		{
			stepIndex: 2,
			postNumber: 2,
			fromNodeId: 'rainmaker',
			toNodeId: 'coordinator',
			kind: 'brief',
			wireTag: '[RAINMAKER-TASK]',
			summary:
				'Locked 80% cutline: scoped v1 to PKCE S256 + discoverable WebAuthn passkeys; deferred enterprise SAML linking to v2.',
			verdict: 'pass',
			timestampMs: now - 208_000,
			latencyMs: 14_000,
		},
		{
			stepIndex: 3,
			postNumber: 3,
			fromNodeId: 'edgelord',
			toNodeId: 'propellerhead',
			kind: 'brief',
			wireTag: '[EDGELORD-REPORT]',
			summary:
				'Set threat floor: mandated RFC 7636 S256 only (reject plain), single-use 120s WebAuthn challenges, and strict RP origin verification.',
			verdict: 'info',
			timestampMs: now - 193_000,
			latencyMs: 15_000,
		},
		{
			stepIndex: 4,
			postNumber: 4,
			fromNodeId: 'propellerhead',
			toNodeId: 'coordinator',
			kind: 'handoff',
			wireTag: '[PROPELLERHEAD-SPEC]',
			summary:
				'Fractured DAG into 3 disjoint slices (0 overlapping files): S1 Auth Core (pkce.ts, webauthn.ts), S2 Passkey UX (PasskeyCard.tsx), S3 Auth Funnel (authFunnel.ts).',
			verdict: 'pass',
			timestampMs: now - 174_000,
			latencyMs: 19_000,
		},
		{
			stepIndex: 5,
			postNumber: 5,
			fromNodeId: 'coordinator',
			toNodeId: 'neckbeard',
			kind: 'owns_slice',
			wireTag: '[HEADHONCHO-DECISION]',
			summary:
				'Handed off Slice S1 (src/auth/pkce.ts, src/auth/webauthn.ts, tests/auth.spec.ts) with S256-only and 120s single-use challenge invariants.',
			verdict: 'info',
			timestampMs: now - 160_000,
			latencyMs: 14_000,
		},
		{
			stepIndex: 6,
			postNumber: 6,
			fromNodeId: 'coordinator',
			toNodeId: 'hipster',
			kind: 'owns_slice',
			wireTag: '[HEADHONCHO-DECISION]',
			summary:
				'Handed off Slice S2 (src/web/login/PasskeyCard.tsx, useWebAuthn.ts) with 1-tap primary passkey CTA and calm biometric-cancel recovery.',
			verdict: 'info',
			timestampMs: now - 157_000,
			latencyMs: 3_000,
		},
		{
			stepIndex: 7,
			postNumber: 7,
			fromNodeId: 'coordinator',
			toNodeId: 'measureup',
			kind: 'owns_slice',
			wireTag: '[HEADHONCHO-DECISION]',
			summary:
				'Handed off Slice S3 (src/telemetry/authFunnel.ts) to measure PKCE latency and passkey conversion with strict zero-PII assertions.',
			verdict: 'info',
			timestampMs: now - 154_000,
			latencyMs: 3_000,
		},
		{
			stepIndex: 8,
			postNumber: 8,
			fromNodeId: 'neckbeard',
			toNodeId: 'edgelord',
			kind: 'handoff',
			wireTag: '[NECKBEARD-DONE]',
			summary:
				'Built Slice S1 Auth Core: constant-time S256 PKCE verifier (crypto.timingSafeEqual) and Redis-backed 120s WebAuthn challenges; 18/18 tests green.',
			verdict: 'pass',
			timestampMs: now - 126_000,
			latencyMs: 28_000,
		},
		{
			stepIndex: 9,
			postNumber: 9,
			fromNodeId: 'hipster',
			toNodeId: 'coordinator',
			kind: 'handoff',
			wireTag: '[HIPSTER-VERIFIED]',
			summary:
				'Shipped Slice S2 Passkey UX: PasskeyCard.tsx with conditional-mediation autofill, keyboard focus ring, clear cancel/retry path, and 0.00 CLS.',
			verdict: 'pass',
			timestampMs: now - 111_000,
			latencyMs: 15_000,
		},
		{
			stepIndex: 10,
			postNumber: 10,
			fromNodeId: 'measureup',
			toNodeId: 'rainmaker',
			kind: 'handoff',
			wireTag: '[MEASUREUP-AUDIT]',
			summary:
				'Wired Slice S3 Auth Funnel: auth.pkce.complete, auth.passkey.prompt, and auth.passkey.success with p95 latency buckets and zero-PII scrubber test.',
			verdict: 'pass',
			timestampMs: now - 98_000,
			latencyMs: 13_000,
		},
		{
			stepIndex: 11,
			postNumber: 11,
			fromNodeId: 'edgelord',
			toNodeId: 'neckbeard',
			kind: 'review_reject',
			wireTag: '[CREW-PUSHBACK]',
			summary:
				'HARD-BLOCK on S1: Cross-tab OAuth callback omits SameSite=Lax state cookie binding (CSRF risk) and WebAuthn assertion trusts req.headers.origin without an allowlist.',
			verdict: 'reject',
			timestampMs: now - 76_000,
			latencyMs: 22_000,
		},
		{
			stepIndex: 12,
			postNumber: 12,
			fromNodeId: 'neckbeard',
			toNodeId: 'edgelord',
			kind: 'handoff',
			wireTag: '[NECKBEARD-DONE]',
			summary:
				'Patched Slice S1: bound encrypted __Host-oauth_state cookie (HttpOnly; Secure; SameSite=Lax), pinned WebAuthn RP origin to ALLOWED_ORIGINS, added 4 hostile tests (22/22 green).',
			verdict: 'pass',
			timestampMs: now - 48_000,
			latencyMs: 28_000,
		},
		{
			stepIndex: 13,
			postNumber: 13,
			fromNodeId: 'edgelord',
			toNodeId: 'coordinator',
			kind: 'review_pass',
			wireTag: '[EDGELORD-REPORT]',
			summary:
				'Cleared Red-Team Gate on S1: PKCE plain downgrade -> 400, replayed nonce -> 401, forged RP origin -> 403, telemetry PII scan -> 0 hits.',
			verdict: 'pass',
			timestampMs: now - 24_000,
			latencyMs: 24_000,
		},
		{
			stepIndex: 14,
			postNumber: 14,
			fromNodeId: 'coordinator',
			toNodeId: 'user',
			kind: 'review_pass',
			wireTag: '[HEADHONCHO-DECISION]',
			summary:
				'Verified Ship: 3/3 disjoint slices green, 22/22 tests passing, 1 hard-block pushback resolved pre-merge, all 6 specialist gates signed.',
			verdict: 'pass',
			timestampMs: now - 2_000,
			latencyMs: 22_000,
		},
	];

	const clampedStep =
		atStep === null ? null : Math.max(1, Math.min(allSteps.length, Math.floor(atStep)));
	const visibleSteps = clampedStep === null ? allSteps : allSteps.slice(0, clampedStep);
	const progressPct =
		clampedStep === null ? 100 : Math.round((clampedStep / allSteps.length) * 100);
	const s1Status =
		clampedStep === null || clampedStep >= 13
			? 'verified'
			: clampedStep === 11
				? 'changes_requested'
				: clampedStep === 12
					? 'in_review'
					: clampedStep >= 5
						? 'working'
						: 'queued';
	const s2Status =
		clampedStep === null || clampedStep >= 9 ? 'verified' : clampedStep >= 6 ? 'working' : 'queued';
	const s3Status =
		clampedStep === null || clampedStep >= 10
			? 'verified'
			: clampedStep >= 7
				? 'working'
				: 'queued';
	const edgeStatus =
		clampedStep === null || clampedStep >= 13
			? 'verified'
			: clampedStep >= 11
				? 'in_review'
				: 'working';

	return {
		taskId: 'sample-flashmob-preview',
		revision: 1,
		generatedAtMs: now,
		overallProgressPct: progressPct,
		activePhaseLabel: clampedStep === null ? 'Verified Ship' : `Replay Step ${clampedStep}`,
		atStep: clampedStep,
		totalSteps: allSteps.length,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		segments: [
			{
				nodeId: 'rainmaker',
				personaId: 'rainmaker',
				label: 'Cutline (RainMaker)',
				status: clampedStep !== null && clampedStep < 2 ? 'queued' : 'verified',
				weight: 1,
				completionPct: clampedStep !== null && clampedStep < 2 ? 0 : 100,
			},
			{
				nodeId: 'propellerhead',
				personaId: 'propellerhead',
				label: 'DAG Blueprint (PropellerHead)',
				status: clampedStep !== null && clampedStep < 4 ? 'queued' : 'verified',
				weight: 1,
				completionPct: clampedStep !== null && clampedStep < 4 ? 0 : 100,
			},
			{
				nodeId: 'neckbeard',
				personaId: 'neckbeard',
				label: 'S1 Auth Core (NeckBeard)',
				status: s1Status,
				weight: 2,
				completionPct: s1Status === 'verified' ? 100 : s1Status === 'queued' ? 0 : 75,
			},
			{
				nodeId: 'hipster',
				personaId: 'hipster',
				label: 'S2 Passkey UX (Hipster)',
				status: s2Status,
				weight: 1,
				completionPct: s2Status === 'verified' ? 100 : s2Status === 'queued' ? 0 : 65,
			},
			{
				nodeId: 'measureup',
				personaId: 'measureup',
				label: 'S3 Auth Funnel (MeasureUp)',
				status: s3Status,
				weight: 1,
				completionPct: s3Status === 'verified' ? 100 : s3Status === 'queued' ? 0 : 65,
			},
			{
				nodeId: 'edgelord',
				personaId: 'edgelord',
				label: 'Red-Team Gate (EdgeLord)',
				status: edgeStatus,
				weight: 1,
				completionPct: edgeStatus === 'verified' ? 100 : 60,
			},
		],
		nodes: [
			{
				id: 'coordinator',
				personaId: 'headhoncho',
				displayName: 'HeadHoncho',
				role: 'Coordinator',
				kind: 'coordinator',
				status: 'verified',
				progressPct: 100,
				ownedPaths: ['.crew/flashmob/sample-crew-run/board.md'],
				checksHandles: ['hipster'],
				waveNumber: 1,
				layer: 0,
				laneIndex: 0,
				tokensTotal: 4200,
				costUsd: 0.04,
				vvProduced: 4,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 2_000,
				clusterId: null,
			},
			{
				id: 'rainmaker',
				personaId: 'rainmaker',
				displayName: 'RainMaker',
				role: '80% MVP Cutline',
				kind: 'worker',
				status: clampedStep !== null && clampedStep < 2 ? 'queued' : 'verified',
				progressPct: clampedStep !== null && clampedStep < 2 ? 0 : 100,
				ownedPaths: ['docs/oauth-cutline.md'],
				checksHandles: ['measureup'],
				waveNumber: 1,
				layer: 1,
				laneIndex: 1,
				tokensTotal: 5400,
				costUsd: 0.04,
				vvProduced: 6,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 208_000,
				clusterId: null,
			},
			{
				id: 'propellerhead',
				personaId: 'propellerhead',
				displayName: 'PropellerHead',
				role: 'Disjoint DAG Spec',
				kind: 'worker',
				status: clampedStep !== null && clampedStep < 4 ? 'queued' : 'verified',
				progressPct: clampedStep !== null && clampedStep < 4 ? 0 : 100,
				ownedPaths: ['src/auth/contracts.ts'],
				checksHandles: [],
				waveNumber: 1,
				layer: 1,
				laneIndex: 2,
				tokensTotal: 7200,
				costUsd: 0.06,
				vvProduced: 8,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 174_000,
				clusterId: null,
			},
			{
				id: 'neckbeard',
				personaId: 'neckbeard',
				displayName: 'NeckBeard',
				role: 'S1 Auth Core',
				kind: 'worker',
				status: s1Status,
				progressPct: s1Status === 'verified' ? 100 : s1Status === 'queued' ? 0 : 75,
				ownedPaths: ['src/auth/pkce.ts', 'src/auth/webauthn.ts', 'tests/auth.spec.ts'],
				checksHandles: [],
				waveNumber: 2,
				layer: 2,
				laneIndex: 3,
				tokensTotal: 16_800,
				costUsd: 0.13,
				vvProduced: 14,
				reviewRounds: 2,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 48_000,
				clusterId: null,
			},
			{
				id: 'hipster',
				personaId: 'hipster',
				displayName: 'Hipster',
				role: 'S2 Passkey UX',
				kind: 'worker',
				status: s2Status,
				progressPct: s2Status === 'verified' ? 100 : s2Status === 'queued' ? 0 : 65,
				ownedPaths: ['src/web/login/PasskeyCard.tsx', 'src/web/login/useWebAuthn.ts'],
				checksHandles: [],
				waveNumber: 2,
				layer: 2,
				laneIndex: 4,
				tokensTotal: 8400,
				costUsd: 0.06,
				vvProduced: 6,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 111_000,
				clusterId: null,
			},
			{
				id: 'measureup',
				personaId: 'measureup',
				displayName: 'MeasureUp',
				role: 'S3 Auth Funnel',
				kind: 'worker',
				status: s3Status,
				progressPct: s3Status === 'verified' ? 100 : s3Status === 'queued' ? 0 : 65,
				ownedPaths: ['src/telemetry/authFunnel.ts', 'tests/authFunnel.spec.ts'],
				checksHandles: [],
				waveNumber: 2,
				layer: 2,
				laneIndex: 5,
				tokensTotal: 6200,
				costUsd: 0.04,
				vvProduced: 4,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 98_000,
				clusterId: null,
			},
			{
				id: 'edgelord',
				personaId: 'edgelord',
				displayName: 'EdgeLord',
				role: 'Red-Team Gate',
				kind: 'verifier',
				status: edgeStatus,
				progressPct: edgeStatus === 'verified' ? 100 : 60,
				ownedPaths: [],
				checksHandles: ['neckbeard'],
				waveNumber: 2,
				layer: 3,
				laneIndex: 6,
				tokensTotal: 5800,
				costUsd: 0.04,
				vvProduced: 2,
				reviewRounds: 2,
				maxReviewRounds: 3,
				lastActivityAtMs: now - 24_000,
				clusterId: null,
			},
		],
		edges: [
			{
				id: 'e-1',
				fromNodeId: 'coordinator',
				toNodeId: 'rainmaker',
				kind: 'brief',
				label: '[RAINMAKER-TASK]',
				active: clampedStep === 2,
				postNumber: 2,
				timestampMs: now - 208_000,
			},
			{
				id: 'e-2',
				fromNodeId: 'rainmaker',
				toNodeId: 'propellerhead',
				kind: 'handoff',
				label: '[PROPELLERHEAD-SPEC]',
				active: clampedStep === 4,
				postNumber: 4,
				timestampMs: now - 174_000,
			},
			{
				id: 'e-3',
				fromNodeId: 'propellerhead',
				toNodeId: 'neckbeard',
				kind: 'owns_slice',
				label: 'S1 Auth Core',
				active: clampedStep === 5,
				postNumber: 5,
				timestampMs: now - 160_000,
			},
			{
				id: 'e-4',
				fromNodeId: 'propellerhead',
				toNodeId: 'hipster',
				kind: 'owns_slice',
				label: 'S2 Passkey UX',
				active: clampedStep === 6,
				postNumber: 6,
				timestampMs: now - 157_000,
			},
			{
				id: 'e-5',
				fromNodeId: 'propellerhead',
				toNodeId: 'measureup',
				kind: 'owns_slice',
				label: 'S3 Auth Funnel',
				active: clampedStep === 7,
				postNumber: 7,
				timestampMs: now - 154_000,
			},
			{
				id: 'e-6',
				fromNodeId: 'edgelord',
				toNodeId: 'neckbeard',
				kind: 'review_reject',
				label: 'R1 Hard-Block',
				active: clampedStep === 11,
				postNumber: 11,
				timestampMs: now - 76_000,
			},
			{
				id: 'e-7',
				fromNodeId: 'neckbeard',
				toNodeId: 'edgelord',
				kind: 'review_pass',
				label: 'R2 Fail-Closed',
				active: clampedStep === null || clampedStep >= 13,
				postNumber: 13,
				timestampMs: now - 24_000,
			},
		],
		sequenceSteps: visibleSteps,
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
	};
}

export interface CrewStoreState {
	// UI navigation & selections
	activeTab: CrewModalTab;
	selectedTaskId: string | null;
	selectedLiveSessionId: string | null;
	selectedSessionRosterMemberId: string | null;
	selectedPersonaId: string | null;
	dossierModalPersonaId: string | null;
	standupModalOpen: boolean;
	yearbookModalOpen: boolean;
	selectedNodeId: string | null;
	diagramView: CrewDiagramView;
	atStep: number | null;
	workspaceScope: CrewWorkspaceScope;
	workspaceHash: string | undefined;
	sanitizedShareMode: boolean;
	floating: boolean;
	floatingPosition: ModalPosition | null;
	txVisualLayout: CrewChoreographyLayout;
	txVisualCollapsed: boolean;
	sampleRunActive: boolean;
	visibilityPaused: boolean;

	// Local filter & popover state (wired into CrewModal's 5-rung Escape ladder)
	boardFilterQuery: string;
	boardPersonaFilter: string | null;
	rosterFilterQuery: string;
	rosterSquadFilter: string;
	activePokeBubble: CrewPokeBubble | null;

	// Server-backed Crew state
	status: CrewStatusSummary | null;
	roster: CrewPersonaProfile[];
	tasks: CrewTaskSession[];
	graph: CrewGraphModel | null;
	/** Sanitization mode that produced `graph` (`null` for synthetic sample or unloaded). */
	graphSanitized: boolean | null;
	dossier: CrewDossier | null;
	dossierHorizon: CrewContributionHorizon;
	dossierWindowMode: CrewWindowMode;
	userModifiedWorkspaceScope: boolean;
	userModifiedDossierWindowMode: boolean;
	banterHistory: CrewBanterEvent[];
	settings: CrewSettings | null;
	setupReadiness: CrewSetupReadiness | null;
	setupProgress: CrewSetupProgressEvent | null;
	setupValidation: CrewSetupValidationReceipt | null;
	setupPlan: CrewSetupInstallPlan | null;
	chaosDrillReport: CrewChaosDrillReport | null;
	localInferenceProbe: CrewLocalInferenceProbeResult | null;

	// Loading & error states
	loading: boolean;
	graphLoading: boolean;
	dossierLoading: boolean;
	setupLoading: boolean;
	setupInstalling: boolean;
	localInferenceProbing: boolean;
	error: string | null;
	graphError: string | null;
	dossierError: string | null;
	setupError: string | null;
	setupLastOperation: 'install' | 'update' | null;
	setupLastUpdateOpts: CrewSetupUpdateOptions | null;
	setupBannerDismissed: boolean;
	localInferenceError: string | null;

	// UI state mutations
	setActiveTab: (tab: CrewModalTab) => void;
	setSelectedTaskId: (taskId: string | null) => void;
	setSelectedLiveSessionId: (sessionId: string | null) => void;
	setSelectedSessionRosterMemberId: (memberId: string | null) => void;
	setSelectedPersonaId: (personaId: string | null) => void;
	setDossierModalPersonaId: (personaId: string | null) => void;
	setStandupModalOpen: (open: boolean) => void;
	setYearbookModalOpen: (open: boolean) => void;
	setSelectedNodeId: (nodeId: string | null) => void;
	setDiagramView: (view: CrewDiagramView) => void;
	setAtStep: (step: number | null) => void;
	setWorkspaceScope: (scope: CrewWorkspaceScope) => void;
	setWorkspaceHash: (hash: string | undefined) => void;
	setSanitizedShareMode: (enabled: boolean) => void;
	setFloating: (floating: boolean) => void;
	setFloatingPosition: (position: ModalPosition | null) => void;
	setTxVisualLayout: (layout: CrewChoreographyLayout) => void;
	setTxVisualCollapsed: (collapsed: boolean) => void;
	setSampleRunActive: (active: boolean) => void;
	setBoardFilterQuery: (query: string) => void;
	setBoardPersonaFilter: (personaId: string | null) => void;
	setRosterFilterQuery: (query: string) => void;
	setRosterSquadFilter: (squad: string) => void;
	setActivePokeBubble: (bubble: CrewPokeBubble | null) => void;
	setDossierHorizon: (horizon: CrewContributionHorizon) => void;
	setDossierWindowMode: (mode: CrewWindowMode) => void;
	setSetupBannerDismissed: (dismissed: boolean) => void;

	// IPC actions
	loadSnapshot: (options?: { preserveScope?: boolean }) => Promise<void>;
	loadStatus: () => Promise<CrewStatusSummary | null>;
	loadTaskGraph: (taskId: string, atStep?: number | null) => Promise<void>;
	loadDossier: (
		personaId: string,
		horizon?: CrewContributionHorizon,
		windowMode?: CrewWindowMode
	) => Promise<void>;
	refreshHighlight: (
		personaId: string,
		horizon: CrewContributionHorizon,
		ai?: boolean
	) => Promise<void>;
	applyRosterAction: (action: CrewRosterAction) => Promise<CrewPersonaProfile | null>;
	triggerBanter: (
		kind: CrewBanterKind,
		personaId?: string,
		targetPersonaId?: string,
		ai?: boolean,
		userMessage?: string
	) => Promise<CrewBanterEvent | null>;
	loadBanterHistory: (personaId?: string, limit?: number) => Promise<void>;
	loadSettings: () => Promise<void>;
	updateSettings: (patch: CrewSettingsPatch) => Promise<CrewSettings | null>;
	probeLocalInference: (
		req?: CrewLocalInferenceProbeRequest
	) => Promise<CrewLocalInferenceProbeResult | null>;
	exportDiagram: (
		taskId: string,
		format: 'json' | 'mermaid' | 'svg'
	) => Promise<CrewDiagramExportResult | null>;
	exportDossier: (
		personaId: string,
		format?: 'md' | 'json',
		includeBanter?: boolean
	) => Promise<CrewDossierExportResult | null>;
	runChaosDrill: () => Promise<CrewChaosDrillReport | null>;
	forceRefresh: () => Promise<void>;
	setVisibility: (paused: boolean, options?: { skipRefresh?: boolean }) => Promise<void>;

	// Setup actions
	loadSetupStatus: () => Promise<CrewSetupReadiness | null>;
	previewSetupInstall: (
		opts?: Partial<CrewSetupInstallOptions>
	) => Promise<CrewSetupInstallPlan | null>;
	installCrew: (
		opts?: Partial<CrewSetupInstallOptions>
	) => Promise<CrewSetupValidationReceipt | null>;
	updateCrew: (opts?: CrewSetupUpdateOptions) => Promise<CrewSetupValidationReceipt | null>;
	validateCrewSetup: () => Promise<CrewSetupValidationReceipt | null>;
	cancelSetupInstall: () => Promise<boolean>;

	// Phase 6 Control Loop & Watchdog state (CP-07-04)
	activeDraft: CrewSquadDraft | null;
	draftLoading: boolean;
	draftError: string | null;
	draftIntentSeq: number;
	pushbacks: CrewPushbackItem[];
	pushbacksLoading: boolean;
	resolvingPushbackId: string | null;
	lastPushbackReceipt: CrewPushbackReceipt | null;
	focusedPushbackId: string | null;
	posture: CrewPostureConfig | null;
	postureLoading: boolean;
	postureSaving: boolean;
	postureError: string | null;
	meterSnapshot: CrewMeterSnapshot | null;

	// Phase 9 Cross-Machine Read-Only Federation Crew Mirror (Floor #7, memory-only)
	federationPeers: CrewFederationPeerSummary[];
	selectedPeerId: string | null;
	federationSnapshot: CrewFederationPeerSnapshot | null;
	federationLoading: boolean;

	// Model Efficacy analytics & desktop-only harness profile overrides (CREW-ME-02 / ME-03)
	modelEfficacy: CrewModelEfficacyReport | null;
	modelEfficacyFilterKey: string | null;
	modelEfficacyLoading: boolean;
	modelEfficacyError: string | null;
	modelEfficacyLens: CrewModelEfficacyLens;
	modelEfficacyHorizon: CrewAnalyticsHorizon;
	modelEfficacyGroupVersions: boolean;
	modelEfficacySubView: CrewModelEfficacySubView;
	modelEfficacyBucketFilter: string;
	modelEfficacyDrawer: CrewModelEfficacyDrawerState | null;
	modelProfileSaving: boolean;

	// Phase 6 Control Loop & Watchdog actions
	requestDraftSquad: (req: CrewDraftSquadRequest) => Promise<CrewSquadDraft | null>;
	setActiveDraft: (draft: CrewSquadDraft | null) => void;
	setDraftPreamble: (preamble: string) => void;
	clearActiveDraft: () => void;
	loadPushbacks: (includeResolved?: boolean) => Promise<CrewPushbackItem[]>;
	resolvePushback: (req: CrewPushbackResolveRequest) => Promise<CrewPushbackReceipt | null>;
	setFocusedPushbackId: (pushbackId: string | null) => void;
	loadPosture: (workspaceId?: string) => Promise<CrewPostureConfig | null>;
	setPosture: (req: CrewPostureSetRequest) => Promise<CrewPostureConfig | null>;
	loadMeter: () => Promise<CrewMeterSnapshot | null>;
	acknowledgeWatchdogAlert: (req: CrewWatchdogAckRequest) => Promise<boolean>;

	// Phase 9 Federation mirror read-only actions
	loadFederationPeers: () => Promise<CrewFederationPeerSummary[]>;
	selectFederationPeer: (peerId: string | null) => Promise<CrewFederationPeerSnapshot | null>;

	// Model Efficacy actions (CREW-ME-02 / ME-03)
	setModelEfficacyLens: (lens: CrewModelEfficacyLens) => void;
	setModelEfficacyHorizon: (horizon: CrewAnalyticsHorizon) => void;
	setModelEfficacyGroupVersions: (groupVersions: boolean) => void;
	setModelEfficacySubView: (subView: CrewModelEfficacySubView) => void;
	setModelEfficacyBucketFilter: (bucketId: string) => void;
	setModelEfficacyDrawer: (drawer: CrewModelEfficacyDrawerState | null) => void;
	loadModelEfficacy: (
		overrides?: Partial<CrewModelEfficacyRequest>
	) => Promise<CrewModelEfficacyReport | null>;
	updateModelProfile: (
		req: CrewModelProfilePatchRequest
	) => Promise<CrewModelProfileMutationReceipt>;
	resetModelProfile: (
		req: string | CrewModelProfileResetRequest
	) => Promise<CrewModelProfileMutationReceipt>;

	// Event bridge
	handleStateDelta: (delta: CrewStateDelta) => void;
	handleSetupProgress: (event: CrewSetupProgressEvent) => void;
	subscribeToEvents: () => () => void;
}

export const useCrewStore = create<CrewStoreState>((set, get) => ({
	activeTab: 'stage',
	selectedTaskId: null,
	selectedLiveSessionId: null,
	selectedSessionRosterMemberId: null,
	selectedPersonaId: null,
	dossierModalPersonaId: null,
	standupModalOpen: false,
	yearbookModalOpen: false,
	selectedNodeId: null,
	diagramView: 'sequence',
	atStep: null,
	workspaceScope: 'current',
	workspaceHash: undefined,
	sanitizedShareMode: false,
	floating: readStoredFloating(),
	floatingPosition: readStoredFloatPosition(),
	txVisualLayout: readStoredTxVisualLayout(),
	txVisualCollapsed: readStoredTxVisualCollapsed(),
	sampleRunActive: false,
	visibilityPaused: false,

	boardFilterQuery: '',
	boardPersonaFilter: null,
	rosterFilterQuery: '',
	rosterSquadFilter: 'all',
	activePokeBubble: null,

	status: null,
	roster: [],
	tasks: [],
	graph: null,
	graphSanitized: null,
	dossier: null,
	dossierHorizon: 'week',
	dossierWindowMode: 'rolling',
	userModifiedWorkspaceScope: false,
	userModifiedDossierWindowMode: false,
	banterHistory: [],
	settings: null,
	setupReadiness: null,
	setupProgress: null,
	setupValidation: null,
	setupPlan: null,
	chaosDrillReport: null,
	localInferenceProbe: null,

	loading: false,
	graphLoading: false,
	dossierLoading: false,
	setupLoading: false,
	setupInstalling: false,
	localInferenceProbing: false,
	error: null,
	graphError: null,
	dossierError: null,
	setupError: null,
	setupLastOperation: null,
	setupLastUpdateOpts: null,
	setupBannerDismissed: false,
	localInferenceError: null,

	activeDraft: null,
	draftLoading: false,
	draftError: null,
	draftIntentSeq: 0,
	pushbacks: [],
	pushbacksLoading: false,
	resolvingPushbackId: null,
	lastPushbackReceipt: null,
	focusedPushbackId: null,
	posture: null,
	postureLoading: false,
	postureSaving: false,
	postureError: null,
	meterSnapshot: null,
	federationPeers: [],
	selectedPeerId: null,
	federationSnapshot: null,
	federationLoading: false,

	modelEfficacy: null,
	modelEfficacyFilterKey: null,
	modelEfficacyLoading: false,
	modelEfficacyError: null,
	modelEfficacyLens: 'domain',
	modelEfficacyHorizon: 'all',
	modelEfficacyGroupVersions: true,
	modelEfficacySubView: 'profiles',
	modelEfficacyBucketFilter: 'all',
	modelEfficacyDrawer: null,
	modelProfileSaving: false,

	setActiveTab: (tab) => set({ activeTab: tab }),

	setSelectedLiveSessionId: (sessionId) => set({ selectedLiveSessionId: sessionId }),

	setSelectedSessionRosterMemberId: (memberId) => set({ selectedSessionRosterMemberId: memberId }),

	setSelectedTaskId: (taskId) => {
		set({ selectedTaskId: taskId, selectedNodeId: null, atStep: null });
		if (taskId) {
			void get().loadTaskGraph(taskId, null);
		} else {
			taskGraphReqSeq += 1;
			set({ graph: null, graphSanitized: null, graphLoading: false, graphError: null });
		}
	},

	setSelectedPersonaId: (personaId) => {
		set({ selectedPersonaId: personaId });
		if (personaId) {
			void get().loadDossier(personaId);
		}
	},

	setDossierModalPersonaId: (personaId) => {
		set({ dossierModalPersonaId: personaId });
		if (personaId) {
			void get().loadDossier(personaId);
		}
	},

	setStandupModalOpen: (open) => {
		set({ standupModalOpen: open });
	},

	setYearbookModalOpen: (open) => {
		set({ yearbookModalOpen: open });
	},

	setSelectedNodeId: (nodeId) => set({ selectedNodeId: nodeId }),

	setDiagramView: (view) => set({ diagramView: view }),

	setAtStep: (step) => {
		const state = get();
		set({ atStep: step });
		if (state.sampleRunActive) {
			set({ graph: buildSampleCrewGraph(step) });
			return;
		}
		if (state.selectedTaskId) {
			void get().loadTaskGraph(state.selectedTaskId, step);
		}
	},

	setWorkspaceScope: (scope) => {
		const prev = get();
		snapshotReqSeq += 1;
		statusReqSeq += 1;
		taskGraphReqSeq += 1;
		dossierReqSeq += 1;
		modelEfficacySeq += 1;
		pushbacksReqSeq += 1;
		meterReqSeq += 1;
		set({
			workspaceScope: scope,
			userModifiedWorkspaceScope: true,
			selectedNodeId: null,
			atStep: null,
			graph: prev.sampleRunActive ? prev.graph : null,
			graphSanitized: prev.sampleRunActive ? prev.graphSanitized : null,
			graphLoading: false,
			graphError: null,
			dossier: null,
			dossierLoading: false,
			dossierError: null,
			pushbacks: [],
			pushbacksLoading: false,
			meterSnapshot: null,
			modelEfficacy: prev.activeTab === 'models' ? prev.modelEfficacy : null,
			modelEfficacyFilterKey: prev.activeTab === 'models' ? prev.modelEfficacyFilterKey : null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
		});
		void get().loadSnapshot({ preserveScope: true });
		const state = get();
		const dossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (dossierId) {
			void get().loadDossier(dossierId);
		}
		if (state.activeTab === 'models') {
			void get().loadModelEfficacy();
		}
		void get().loadPushbacks();
		void get().loadMeter();
	},

	setWorkspaceHash: (hash) => {
		if (get().workspaceHash === hash) return;
		const prevState = get();
		const activeTab = prevState.activeTab;
		const isCurrentScope = prevState.workspaceScope === 'current';
		modelEfficacySeq += 1;
		postureReqSeq += 1;
		if (isCurrentScope) {
			snapshotReqSeq += 1;
			statusReqSeq += 1;
			taskGraphReqSeq += 1;
			dossierReqSeq += 1;
			pushbacksReqSeq += 1;
			meterReqSeq += 1;
		}
		set((prev) => ({
			workspaceHash: hash,
			posture: null,
			postureLoading: false,
			postureError: null,
			...(isCurrentScope
				? {
						status: null,
						tasks: [],
						selectedTaskId: prev.sampleRunActive ? prev.selectedTaskId : null,
						selectedNodeId: prev.sampleRunActive ? prev.selectedNodeId : null,
						atStep: prev.sampleRunActive ? prev.atStep : null,
						graph: prev.sampleRunActive ? prev.graph : null,
						graphSanitized: prev.sampleRunActive ? prev.graphSanitized : null,
						graphLoading: false,
						graphError: null,
						dossier: null,
						dossierLoading: false,
						dossierError: null,
						pushbacks: [],
						pushbacksLoading: false,
						meterSnapshot: null,
					}
				: {}),
			modelEfficacy: activeTab === 'models' ? prev.modelEfficacy : null,
			modelEfficacyFilterKey: activeTab === 'models' ? prev.modelEfficacyFilterKey : null,
			modelEfficacyLoading: false,
			modelEfficacyError: null,
		}));
		if (isCurrentScope) {
			const dossierId = get().dossierModalPersonaId ?? get().selectedPersonaId;
			if (dossierId) {
				void get().loadDossier(dossierId);
			}
		}
		if (activeTab === 'models') {
			void get().loadModelEfficacy();
		}
	},

	setSanitizedShareMode: (enabled) => {
		const prev = get();
		const modeChanged = prev.sanitizedShareMode !== enabled;
		const incompatibleDossier = prev.dossier !== null && prev.dossier.sanitized !== enabled;
		const incompatibleGraph =
			!prev.sampleRunActive &&
			prev.graph !== null &&
			(enabled ? prev.graphSanitized !== true : prev.graphSanitized === true);
		if (modeChanged || incompatibleDossier || incompatibleGraph) {
			taskGraphReqSeq += 1;
			dossierReqSeq += 1;
		}
		set({
			sanitizedShareMode: enabled,
			...(modeChanged || incompatibleGraph
				? {
						graph: prev.sampleRunActive ? prev.graph : null,
						graphSanitized: prev.sampleRunActive ? prev.graphSanitized : null,
						graphLoading: false,
						graphError: null,
					}
				: {}),
			...(modeChanged || incompatibleDossier
				? {
						dossier: null,
						dossierLoading: false,
						dossierError: null,
					}
				: {}),
		});
		const state = get();
		if (!state.sampleRunActive && state.selectedTaskId) {
			void get().loadTaskGraph(state.selectedTaskId, state.atStep);
		}
		const dossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (dossierId) {
			void get().loadDossier(dossierId);
		}
	},

	setFloating: (floating) => {
		safeStorageSet(CREW_FLOATING_KEY, String(floating));
		set({ floating });
	},

	setFloatingPosition: (position) => {
		if (position) {
			safeStorageSet(CREW_FLOAT_POS_KEY, JSON.stringify(position));
		}
		set({ floatingPosition: position });
	},

	setTxVisualLayout: (layout) => {
		const validated: CrewChoreographyLayout = isCrewChoreographyLayout(layout) ? layout : 'score';
		safeStorageSet(CREW_TX_VISUAL_LAYOUT_KEY, validated);
		set({ txVisualLayout: validated });
	},

	setTxVisualCollapsed: (collapsed) => {
		safeStorageSet(CREW_TX_VISUAL_COLLAPSED_KEY, String(collapsed));
		set({ txVisualCollapsed: collapsed });
	},

	setSampleRunActive: (active) => {
		if (active) {
			taskGraphReqSeq += 1;
			const sampleTask = buildSampleCrewTask();
			set({
				sampleRunActive: true,
				selectedTaskId: sampleTask.taskId,
				atStep: null,
				selectedNodeId: null,
				graph: buildSampleCrewGraph(null),
				graphSanitized: null,
				graphLoading: false,
				graphError: null,
			});
		} else {
			const tasks = get().tasks;
			const firstRealId = tasks[0]?.taskId ?? null;
			set({
				sampleRunActive: false,
				selectedTaskId: firstRealId,
				atStep: null,
				selectedNodeId: null,
				graph: null,
				graphSanitized: null,
			});
			if (firstRealId) {
				void get().loadTaskGraph(firstRealId, null);
			}
		}
	},

	setBoardFilterQuery: (query) => set({ boardFilterQuery: query }),
	setBoardPersonaFilter: (personaId) => set({ boardPersonaFilter: personaId }),
	setRosterFilterQuery: (query) => set({ rosterFilterQuery: query }),
	setRosterSquadFilter: (squad) => set({ rosterSquadFilter: squad }),
	setActivePokeBubble: (bubble) => set({ activePokeBubble: bubble }),

	setDossierHorizon: (horizon) => {
		set({ dossierHorizon: horizon });
		const state = get();
		const target = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (target) {
			void get().loadDossier(target, horizon, state.dossierWindowMode);
		}
	},

	setDossierWindowMode: (mode) => {
		set({ dossierWindowMode: mode, userModifiedDossierWindowMode: true });
		const state = get();
		const target = state.dossierModalPersonaId ?? state.selectedPersonaId;
		if (target) {
			void get().loadDossier(target, state.dossierHorizon, mode);
		}
	},

	setSetupBannerDismissed: (dismissed) => set({ setupBannerDismissed: dismissed }),

	loadSnapshot: async (options) => {
		const bridge = getCrewBridge();
		if (!bridge) {
			set({ loading: false });
			return;
		}
		const reqSeq = ++snapshotReqSeq;
		const {
			workspaceScope: initialScope,
			workspaceHash,
			selectedTaskId,
			sampleRunActive,
			settings: existingSettings,
		} = get();
		const shouldHydrateSettings = existingSettings === null && options?.preserveScope !== true;
		set({ loading: true, error: null });
		try {
			const [initialStatus, initialRoster, initialTasks, settings, banterHistory] =
				await Promise.all([
					bridge.getStatus({ workspaceScope: initialScope, workspaceHash }),
					bridge.getRoster({ workspaceScope: initialScope, workspaceHash }),
					bridge.listTasks({ workspaceScope: initialScope, workspaceHash, limit: 50 }),
					bridge.getSettings(),
					bridge.getBanterHistory({ limit: 25 }),
				]);
			if (reqSeq !== snapshotReqSeq) return;

			let status = initialStatus;
			let roster = initialRoster;
			let tasks = initialTasks;

			let effectiveScope = initialScope;
			let hydratedScope = false;
			let hydratedWindowMode: CrewWindowMode | undefined;
			if (shouldHydrateSettings && settings) {
				const liveBeforeHydrate = get();
				if (
					!liveBeforeHydrate.userModifiedWorkspaceScope &&
					(settings.workspaceScope === 'all' || settings.workspaceScope === 'current')
				) {
					effectiveScope = settings.workspaceScope;
					hydratedScope = true;
				}
				if (
					!liveBeforeHydrate.userModifiedDossierWindowMode &&
					(settings.defaultWindowMode === 'calendar' || settings.defaultWindowMode === 'rolling')
				) {
					hydratedWindowMode = settings.defaultWindowMode;
				}
				if (effectiveScope !== initialScope) {
					const reScopedHash = get().workspaceHash;
					[status, roster, tasks] = await Promise.all([
						bridge.getStatus({ workspaceScope: effectiveScope, workspaceHash: reScopedHash }),
						bridge.getRoster({ workspaceScope: effectiveScope, workspaceHash: reScopedHash }),
						bridge.listTasks({
							workspaceScope: effectiveScope,
							workspaceHash: reScopedHash,
							limit: 50,
						}),
					]);
					if (reqSeq !== snapshotReqSeq) return;
				}
			}

			const liveState = get();
			statusReqSeq += 1;
			const effectiveSelectedTaskId = liveState.sampleRunActive
				? liveState.selectedTaskId
				: selectedTaskId && tasks.some((t) => t.taskId === selectedTaskId)
					? selectedTaskId
					: (tasks[0]?.taskId ?? null);

			set((prev) => {
				const syncedDossier =
					prev.dossier && !prev.dossier.sanitized && !prev.sanitizedShareMode
						? (() => {
								const refreshed = roster.find(
									(p) => p.id.toLowerCase() === prev.dossier!.profile.id.toLowerCase()
								);
								return refreshed ? { ...prev.dossier, profile: refreshed } : prev.dossier;
							})()
						: prev.dossier;
				return {
					status,
					roster,
					dossier: syncedDossier,
					tasks,
					settings,
					...(hydratedScope && !prev.userModifiedWorkspaceScope
						? { workspaceScope: effectiveScope }
						: {}),
					...(hydratedWindowMode && !prev.userModifiedDossierWindowMode
						? { dossierWindowMode: hydratedWindowMode }
						: {}),
					banterHistory,
					selectedTaskId: effectiveSelectedTaskId,
					loading: false,
					error: null,
				};
			});

			if (!sampleRunActive && !get().sampleRunActive && effectiveSelectedTaskId) {
				await get().loadTaskGraph(effectiveSelectedTaskId, get().atStep);
			} else if (!sampleRunActive && !get().sampleRunActive) {
				taskGraphReqSeq += 1;
				set({ graph: null, graphSanitized: null, graphLoading: false, graphError: null });
			}
		} catch (err) {
			if (reqSeq !== snapshotReqSeq) return;
			set({
				loading: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	},

	loadStatus: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.getStatus) return null;
		const reqSeq = ++statusReqSeq;
		try {
			const status = await bridge.getStatus({
				workspaceScope: get().workspaceScope,
				workspaceHash: get().workspaceHash,
			});
			if (reqSeq !== statusReqSeq) return get().status;
			set({ status });
			return status;
		} catch {
			return get().status;
		}
	},

	loadTaskGraph: async (taskId, atStep) => {
		if (get().sampleRunActive && taskId === 'sample-flashmob-preview') {
			taskGraphReqSeq += 1;
			set({
				graph: buildSampleCrewGraph(atStep ?? null),
				graphSanitized: null,
				graphLoading: false,
				graphError: null,
			});
			return;
		}
		const bridge = getCrewBridge();
		if (!bridge) return;
		const reqSeq = ++taskGraphReqSeq;
		const reqSanitized = get().sanitizedShareMode;
		const effectiveStep = atStep === undefined ? get().atStep : atStep;
		const prev = get();
		const clearIncompatibleGraph =
			!prev.sampleRunActive &&
			prev.graph !== null &&
			(reqSanitized ? prev.graphSanitized !== true : prev.graphSanitized === true);
		set({
			graphLoading: true,
			graphError: null,
			...(clearIncompatibleGraph ? { graph: null, graphSanitized: null } : {}),
		});
		try {
			const graph = await bridge.getTaskGraph({
				taskId,
				atStep: effectiveStep ?? undefined,
				sanitized: reqSanitized,
			});
			if (reqSeq !== taskGraphReqSeq || get().sanitizedShareMode !== reqSanitized) return;
			set({ graph, graphSanitized: reqSanitized, graphLoading: false, graphError: null });
		} catch (err) {
			if (reqSeq !== taskGraphReqSeq) return;
			set({
				graphLoading: false,
				graphError: err instanceof Error ? err.message : String(err),
			});
		}
	},

	loadDossier: async (personaId, horizon, windowMode) => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		const reqSeq = ++dossierReqSeq;
		const state = get();
		const nextHorizon = horizon ?? state.dossierHorizon;
		const nextMode = windowMode ?? state.dossierWindowMode;
		const clearIncompatibleDossier =
			state.dossier !== null &&
			(state.dossier.profile.id !== personaId ||
				state.dossier.sanitized !== state.sanitizedShareMode);
		set({
			dossierLoading: true,
			dossierError: null,
			...(clearIncompatibleDossier ? { dossier: null } : {}),
		});
		try {
			const dossier = await bridge.getDossier({
				personaId,
				horizon: nextHorizon,
				windowMode: nextMode,
				workspaceScope: state.workspaceScope,
				workspaceHash: state.workspaceHash,
				sanitized: state.sanitizedShareMode,
			});
			if (reqSeq !== dossierReqSeq) return;
			set({
				dossier,
				dossierHorizon: nextHorizon,
				dossierWindowMode: nextMode,
				dossierLoading: false,
				dossierError: null,
			});
		} catch (err) {
			if (reqSeq !== dossierReqSeq) return;
			set({
				dossierLoading: false,
				dossierError: err instanceof Error ? err.message : String(err),
			});
		}
	},

	refreshHighlight: async (personaId, horizon, ai = false) => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		const state = get();
		const reqWindowMode = state.dossierWindowMode;
		const reqWorkspaceScope = state.workspaceScope;
		const reqWorkspaceHash = state.workspaceHash;
		const reqSanitized = state.sanitizedShareMode;
		try {
			const updated = await bridge.refreshHighlight({
				personaId,
				horizon,
				windowMode: reqWindowMode,
				ai,
				workspaceScope: reqWorkspaceScope,
				workspaceHash: reqWorkspaceHash,
				sanitized: reqSanitized,
			});
			set((prev) => {
				if (
					!prev.dossier ||
					prev.dossier.profile.id !== personaId ||
					prev.dossierWindowMode !== reqWindowMode ||
					prev.workspaceScope !== reqWorkspaceScope ||
					prev.workspaceHash !== reqWorkspaceHash ||
					prev.sanitizedShareMode !== reqSanitized ||
					(updated.windowMode && updated.windowMode !== prev.dossierWindowMode)
				) {
					return prev;
				}
				return {
					dossier: {
						...prev.dossier,
						highlights: {
							...prev.dossier.highlights,
							[horizon]: updated,
						},
					},
				};
			});
		} catch (err) {
			const curr = get();
			if (
				curr.dossier?.profile.id === personaId &&
				curr.dossierWindowMode === reqWindowMode &&
				curr.workspaceScope === reqWorkspaceScope &&
				curr.workspaceHash === reqWorkspaceHash &&
				curr.sanitizedShareMode === reqSanitized
			) {
				set({ dossierError: err instanceof Error ? err.message : String(err) });
			}
		}
	},

	applyRosterAction: async (action) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const state = get();
			const enrichedAction: CrewRosterAction =
				action.action === 'pinHighlight'
					? {
							...action,
							windowMode: action.windowMode ?? state.dossierWindowMode,
							workspaceScope: action.workspaceScope ?? state.workspaceScope,
							workspaceHash: action.workspaceHash ?? state.workspaceHash,
							workspaceScopeKey:
								action.workspaceScopeKey ??
								(state.workspaceScope === 'all' ? 'all' : (state.workspaceHash ?? 'current')),
						}
					: action;
			const updatedProfile = await bridge.applyRosterAction(enrichedAction);
			let shouldReloadSanitizedDossier = false;
			set((prev) => {
				const matchesOpenDossier =
					prev.dossier !== null && prev.dossier.profile.id === updatedProfile.id;
				const isSanitizedDossier = Boolean(prev.dossier?.sanitized || prev.sanitizedShareMode);
				if (matchesOpenDossier && isSanitizedDossier) {
					shouldReloadSanitizedDossier = true;
				}
				return {
					roster: prev.roster.some((p) => p.id === updatedProfile.id)
						? prev.roster.map((p) => (p.id === updatedProfile.id ? updatedProfile : p))
						: [...prev.roster, updatedProfile],
					dossier:
						matchesOpenDossier && !isSanitizedDossier
							? { ...prev.dossier!, profile: updatedProfile }
							: prev.dossier,
				};
			});
			if (
				action.action === 'kudos' ||
				action.action === 'pinHighlight' ||
				shouldReloadSanitizedDossier
			) {
				const targetId = get().dossierModalPersonaId ?? get().selectedPersonaId;
				if (targetId === action.personaId) {
					void get().loadDossier(targetId);
				}
			}
			return updatedProfile;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	triggerBanter: async (kind, personaId, targetPersonaId, ai = false, userMessage) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const event = await bridge.triggerBanter({
				kind,
				personaId,
				targetPersonaId,
				workspaceHash: get().workspaceHash,
				ai,
				...(userMessage ? { userMessage } : {}),
			});
			set((prev) => ({
				banterHistory: [event, ...prev.banterHistory].slice(0, 50),
			}));
			if (kind === 'poke') {
				const profile = get().roster.find((p) => p.id === event.personaId);
				set({
					activePokeBubble: {
						personaId: event.personaId,
						displayName: profile?.displayName ?? event.personaId,
						text: event.reply,
						createdAtMs: event.createdAtMs,
					},
				});
			}
			return event;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	loadBanterHistory: async (personaId, limit = 25) => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		try {
			const history = await bridge.getBanterHistory({ personaId, limit });
			set({ banterHistory: history });
		} catch {
			// Preserve prior history on transient fetch failure.
		}
	},

	loadSettings: async () => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		try {
			const settings = await bridge.getSettings();
			const prev = get();
			const isInitialHydration = prev.settings === null;
			const shouldHydrateScope =
				isInitialHydration &&
				!prev.userModifiedWorkspaceScope &&
				(settings.workspaceScope === 'all' || settings.workspaceScope === 'current');
			const shouldHydrateWindowMode =
				isInitialHydration &&
				!prev.userModifiedDossierWindowMode &&
				(settings.defaultWindowMode === 'calendar' || settings.defaultWindowMode === 'rolling');
			const nextScope = shouldHydrateScope ? settings.workspaceScope : prev.workspaceScope;
			const nextWindowMode = shouldHydrateWindowMode
				? settings.defaultWindowMode
				: prev.dossierWindowMode;
			const scopeChanged = nextScope !== prev.workspaceScope;
			const windowModeChanged = nextWindowMode !== prev.dossierWindowMode;

			if (scopeChanged) {
				snapshotReqSeq += 1;
				statusReqSeq += 1;
				taskGraphReqSeq += 1;
				dossierReqSeq += 1;
				modelEfficacySeq += 1;
				pushbacksReqSeq += 1;
				meterReqSeq += 1;
			} else if (windowModeChanged) {
				dossierReqSeq += 1;
			}

			set((current) => ({
				settings,
				...(shouldHydrateScope ? { workspaceScope: nextScope } : {}),
				...(shouldHydrateWindowMode ? { dossierWindowMode: nextWindowMode } : {}),
				...(scopeChanged
					? {
							status: null,
							tasks: [],
							selectedTaskId: current.sampleRunActive ? current.selectedTaskId : null,
							selectedNodeId: current.sampleRunActive ? current.selectedNodeId : null,
							atStep: current.sampleRunActive ? current.atStep : null,
							graph: current.sampleRunActive ? current.graph : null,
							graphSanitized: current.sampleRunActive ? current.graphSanitized : null,
							graphLoading: false,
							graphError: null,
							dossier: null,
							dossierLoading: false,
							dossierError: null,
							pushbacks: [],
							pushbacksLoading: false,
							meterSnapshot: null,
							modelEfficacy: current.activeTab === 'models' ? current.modelEfficacy : null,
							modelEfficacyFilterKey:
								current.activeTab === 'models' ? current.modelEfficacyFilterKey : null,
							modelEfficacyLoading: false,
							modelEfficacyError: null,
						}
					: windowModeChanged
						? {
								dossier: null,
								dossierLoading: false,
								dossierError: null,
							}
						: {}),
			}));

			const next = get();
			const dossierId = next.dossierModalPersonaId ?? next.selectedPersonaId;
			if (scopeChanged) {
				void next.loadSnapshot({ preserveScope: true });
				if (dossierId) {
					void next.loadDossier(dossierId);
				}
				if (next.activeTab === 'models') {
					void next.loadModelEfficacy();
				}
				void next.loadPushbacks();
				void next.loadMeter();
			} else if (windowModeChanged && dossierId) {
				void next.loadDossier(dossierId, next.dossierHorizon, nextWindowMode);
			}
		} catch {
			// Keep existing settings if IPC is unavailable.
		}
	},

	updateSettings: async (patch) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const prev = get();
			const updated = await bridge.updateSettings(patch);
			const scopeChanged = updated.workspaceScope !== prev.workspaceScope;
			const windowModeChanged = updated.defaultWindowMode !== prev.dossierWindowMode;
			if (scopeChanged) {
				taskGraphReqSeq += 1;
				dossierReqSeq += 1;
				modelEfficacySeq += 1;
				pushbacksReqSeq += 1;
				meterReqSeq += 1;
			} else if (windowModeChanged) {
				dossierReqSeq += 1;
			}
			set((current) => ({
				settings: updated,
				workspaceScope: updated.workspaceScope,
				dossierWindowMode: updated.defaultWindowMode,
				...(scopeChanged
					? {
							selectedNodeId: null,
							atStep: null,
							graph: current.sampleRunActive ? current.graph : null,
							graphSanitized: current.sampleRunActive ? current.graphSanitized : null,
							graphLoading: false,
							graphError: null,
							dossier: null,
							dossierLoading: false,
							dossierError: null,
							pushbacks: [],
							pushbacksLoading: false,
							meterSnapshot: null,
							modelEfficacy: current.activeTab === 'models' ? current.modelEfficacy : null,
							modelEfficacyFilterKey:
								current.activeTab === 'models' ? current.modelEfficacyFilterKey : null,
							modelEfficacyLoading: false,
							modelEfficacyError: null,
						}
					: windowModeChanged
						? {
								dossier: null,
								dossierLoading: false,
								dossierError: null,
							}
						: {}),
			}));
			const next = get();
			const dossierId = next.dossierModalPersonaId ?? next.selectedPersonaId;
			if (scopeChanged) {
				void next.loadSnapshot({ preserveScope: true });
				if (dossierId) {
					void next.loadDossier(dossierId);
				}
				if (next.activeTab === 'models') {
					void next.loadModelEfficacy();
				}
				void next.loadPushbacks();
				void next.loadMeter();
			} else if (windowModeChanged && dossierId) {
				void next.loadDossier(dossierId, next.dossierHorizon, updated.defaultWindowMode);
			}
			return updated;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	exportDiagram: async (taskId, format) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			return await bridge.exportDiagram({
				taskId,
				view: get().diagramView,
				format,
				atStep: get().atStep ?? undefined,
				sanitized: get().sanitizedShareMode,
			});
		} catch (err) {
			set({ graphError: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	exportDossier: async (personaId, format = 'md', includeBanter = false) => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		const state = get();
		try {
			return await bridge.exportDossier({
				personaId,
				horizon: state.dossierHorizon,
				windowMode: state.dossierWindowMode,
				workspaceScope: state.workspaceScope,
				workspaceHash: state.workspaceHash,
				format,
				includeBanter,
				sanitized: state.sanitizedShareMode,
			});
		} catch (err) {
			set({ dossierError: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	runChaosDrill: async () => {
		const bridge = getCrewBridge();
		if (!bridge) return null;
		try {
			const report = await bridge.runChaosDrill();
			set({ chaosDrillReport: report });
			return report;
		} catch (err) {
			set({ error: err instanceof Error ? err.message : String(err) });
			return null;
		}
	},

	probeLocalInference: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.probeLocalInference) return null;
		set({ localInferenceProbing: true, localInferenceError: null });
		try {
			const result = await bridge.probeLocalInference(req);
			set({
				localInferenceProbe: result,
				localInferenceProbing: false,
				localInferenceError: result.reachable ? null : (result.error ?? null),
			});
			return result;
		} catch (err) {
			set({
				localInferenceProbe: null,
				localInferenceProbing: false,
				localInferenceError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	forceRefresh: async () => {
		const bridge = getCrewBridge();
		if (!bridge) return;
		set({ loading: true, error: null });
		try {
			await bridge.refresh();
			await get().loadSnapshot();
			if (get().activeTab === 'models') {
				await get().loadModelEfficacy();
			}
		} catch (err) {
			set({
				loading: false,
				error: err instanceof Error ? err.message : String(err),
			});
		}
	},

	setVisibility: async (paused, options) => {
		const wasPaused = get().visibilityPaused;
		set({ visibilityPaused: paused });
		const bridge = getCrewBridge();
		if (!bridge?.setVisibility) return;
		try {
			await bridge.setVisibility({ paused });
		} catch {
			// Ignore when Crew is disabled or preload lacks setVisibility.
		}
		if (wasPaused && !paused && !get().visibilityPaused && options?.skipRefresh !== true) {
			// Refresh stale caches upon resuming from hidden/blurred visibility pause.
			const state = get();
			void state.loadSnapshot({ preserveScope: true });
			const dossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
			if (dossierId) {
				void state.loadDossier(dossierId);
			}
			if (state.activeTab === 'models') {
				void state.loadModelEfficacy();
			}
			void state.loadPushbacks();
			void state.loadMeter();
		}
	},

	loadSetupStatus: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.getSetupStatus) return null;
		set({ setupLoading: true, setupError: null });
		try {
			const readiness = await bridge.getSetupStatus();
			set({ setupReadiness: readiness, setupLoading: false, setupError: null });
			return readiness;
		} catch (err) {
			set({
				setupLoading: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	previewSetupInstall: async (opts) => {
		const bridge = getCrewBridge();
		if (!bridge?.previewSetupInstall) return null;
		set({ setupLoading: true, setupError: null });
		try {
			const plan = await bridge.previewSetupInstall(opts);
			set({ setupPlan: plan, setupLoading: false, setupError: null });
			return plan;
		} catch (err) {
			set({
				setupLoading: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	installCrew: async (opts) => {
		const bridge = getCrewBridge();
		if (!bridge?.installCrew) return null;
		set({
			setupInstalling: true,
			setupError: null,
			setupLastOperation: 'install',
			setupLastUpdateOpts: null,
			setupBannerDismissed: false,
		});
		try {
			const receipt = await bridge.installCrew(opts);
			set({
				setupValidation: receipt,
				setupReadiness: receipt.readiness,
				setupInstalling: false,
				setupError: receipt.passed ? null : receipt.summary,
				...(receipt.passed ? { setupLastOperation: null } : {}),
			});
			void get().loadSnapshot();
			return receipt;
		} catch (err) {
			set({
				setupInstalling: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	updateCrew: async (opts) => {
		const bridge = getCrewBridge();
		if (!bridge?.updateCrew) return null;
		set({
			setupInstalling: true,
			setupError: null,
			setupLastOperation: 'update',
			setupLastUpdateOpts: opts ? { ...opts } : null,
			setupBannerDismissed: false,
		});
		try {
			const receipt = await bridge.updateCrew(opts);
			set({
				setupValidation: receipt,
				setupReadiness: receipt.readiness,
				setupInstalling: false,
				setupError: receipt.passed ? null : receipt.summary,
				...(receipt.passed ? { setupLastOperation: null, setupLastUpdateOpts: null } : {}),
			});
			void get().loadSnapshot();
			return receipt;
		} catch (err) {
			set({
				setupInstalling: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	validateCrewSetup: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.validateCrewSetup) return null;
		set({ setupLoading: true, setupError: null });
		try {
			const receipt = await bridge.validateCrewSetup();
			set({
				setupValidation: receipt,
				setupReadiness: receipt.readiness,
				setupLoading: false,
				setupError: receipt.passed ? null : receipt.summary,
			});
			return receipt;
		} catch (err) {
			set({
				setupLoading: false,
				setupError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	cancelSetupInstall: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.cancelSetupInstall) return false;
		try {
			const res = await bridge.cancelSetupInstall();
			if (res.cancelled) {
				set({ setupInstalling: false });
			}
			return res.cancelled;
		} catch {
			return false;
		}
	},

	// Phase 6 Control Loop & Watchdog actions
	requestDraftSquad: async (req) => {
		const reqSeq = ++draftReqSeq;
		const bridge = getCrewBridge();
		if (!bridge?.draftSquad) {
			set({ draftLoading: false, draftError: null, draftIntentSeq: reqSeq });
			return null;
		}
		set({ draftLoading: true, draftError: null, draftIntentSeq: reqSeq });
		try {
			const draft = await bridge.draftSquad({
				workspaceHash: get().workspaceHash,
				...req,
			});
			if (reqSeq !== draftReqSeq) return null;
			set({ activeDraft: draft, draftLoading: false, draftError: null });
			return draft;
		} catch (err) {
			if (reqSeq !== draftReqSeq) return null;
			set({
				activeDraft: null,
				draftLoading: false,
				draftError: err instanceof Error ? err.message : String(err),
			});
			return null;
		}
	},

	setActiveDraft: (draft) => {
		const nextSeq = ++draftReqSeq;
		set({ activeDraft: draft, draftLoading: false, draftError: null, draftIntentSeq: nextSeq });
	},

	setDraftPreamble: (preamble) =>
		set((state) => (state.activeDraft ? { activeDraft: { ...state.activeDraft, preamble } } : {})),

	clearActiveDraft: () => {
		const nextSeq = ++draftReqSeq;
		set({ activeDraft: null, draftLoading: false, draftError: null, draftIntentSeq: nextSeq });
	},

	loadPushbacks: async (includeResolved = false) => {
		const bridge = getCrewBridge();
		if (!bridge?.listPushbacks) return [];
		const reqSeq = ++pushbacksReqSeq;
		set({ pushbacksLoading: true });
		try {
			const items = await bridge.listPushbacks({
				workspaceHash: get().workspaceHash,
				workspaceScope: get().workspaceScope,
				includeResolved,
			});
			if (reqSeq !== pushbacksReqSeq) return get().pushbacks;
			set({ pushbacks: items, pushbacksLoading: false });
			return items;
		} catch {
			if (reqSeq !== pushbacksReqSeq) return get().pushbacks;
			set({ pushbacksLoading: false });
			return get().pushbacks;
		}
	},

	resolvePushback: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.resolvePushback) return null;
		const resolvingKey = `${req.workspaceHash ?? ''}:${req.pushbackId}`;
		set({ resolvingPushbackId: resolvingKey });
		try {
			const receipt = await bridge.resolvePushback(req);
			set((state) => {
				if (!receipt.ok) {
					return { resolvingPushbackId: null, lastPushbackReceipt: receipt };
				}
				const matchesTarget = (pb: CrewPushbackItem): boolean =>
					pb.pushbackId === req.pushbackId &&
					(!req.workspaceHash || !pb.workspaceHash || pb.workspaceHash === req.workspaceHash);
				const nextPushbacks = state.pushbacks.map((pb) =>
					matchesTarget(pb)
						? {
								...pb,
								status: receipt.status,
								resolutionReason: receipt.reasonRedacted,
								resolutionSource: receipt.persistedTo === 'none' ? null : receipt.persistedTo,
								resolvedAtMs: receipt.resolvedAtMs,
							}
						: pb
				);
				// Optimistic live UML node flip from blocked -> verified (approve) or working (override)
				// Strictly limited to the resolved pushback's live task graph (never replay or another task).
				let nextGraph = state.graph;
				const matchedPushback = state.pushbacks.find(matchesTarget);
				const targetTaskId = receipt.item?.taskId ?? matchedPushback?.taskId ?? null;
				const isLiveMatchingGraph =
					Boolean(state.graph) &&
					!state.sampleRunActive &&
					state.atStep === null &&
					targetTaskId !== null &&
					state.graph!.taskId === targetTaskId &&
					(state.selectedTaskId === null || state.selectedTaskId === targetTaskId);
				if (isLiveMatchingGraph && state.graph) {
					const targetPersona =
						receipt.item?.personaId ?? matchedPushback?.personaId ?? req.personaId;
					if (targetPersona) {
						nextGraph = {
							...state.graph,
							nodes: state.graph.nodes.map((node) =>
								node.personaId === targetPersona && node.status === 'blocked'
									? { ...node, status: req.action === 'approve' ? 'verified' : 'working' }
									: node
							),
						};
					}
				}
				return {
					resolvingPushbackId: null,
					lastPushbackReceipt: receipt,
					pushbacks: nextPushbacks,
					graph: nextGraph,
				};
			});
			return receipt;
		} catch (err) {
			set({ resolvingPushbackId: null });
			return {
				ok: false,
				journalId: null,
				pushbackId: req.pushbackId,
				action: req.action,
				status: 'open',
				persistedTo: 'none',
				crewCliSynced: false,
				cliExitCode: null,
				reasonRedacted: null,
				actor: 'human-desktop',
				resolvedAtMs: Date.now(),
				item: null,
				errorCode: 'CLI_ERROR',
				error: err instanceof Error ? err.message : String(err),
			};
		}
	},

	setFocusedPushbackId: (pushbackId) => set({ focusedPushbackId: pushbackId }),

	loadPosture: async (workspaceId) => {
		const bridge = getCrewBridge();
		if (!bridge?.getPosture) return null;
		const reqSeq = ++postureReqSeq;
		const targetWorkspaceId = workspaceId ?? get().workspaceHash;
		set((prev) => ({
			postureLoading: true,
			postureError: null,
			...(prev.posture &&
			targetWorkspaceId !== undefined &&
			prev.posture.workspaceId !== targetWorkspaceId
				? { posture: null }
				: {}),
		}));
		try {
			const posture = await bridge.getPosture({
				workspaceId: targetWorkspaceId,
			});
			if (reqSeq !== postureReqSeq) return get().posture;
			if (workspaceId === undefined && targetWorkspaceId !== get().workspaceHash) {
				return get().posture;
			}
			set({ posture, postureLoading: false, postureError: null });
			return posture;
		} catch (err) {
			if (reqSeq !== postureReqSeq) return get().posture;
			if (workspaceId === undefined && targetWorkspaceId !== get().workspaceHash) {
				return null;
			}
			set({
				postureLoading: false,
				postureError: err instanceof Error ? err.message : String(err),
			});
			return null;
		}
	},

	setPosture: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.setPosture) return null;
		const targetWorkspaceId = req.workspaceId ?? get().workspaceHash;
		const saveSeq = ++postureSaveReqSeq;
		const startReadSeq = postureReqSeq;
		set({ postureSaving: true, postureError: null });
		try {
			const updated = await bridge.setPosture({
				...req,
				workspaceId: targetWorkspaceId,
			});
			const isSameWorkspace = get().workspaceHash === targetWorkspaceId;
			if (isSameWorkspace) {
				// Only invalidate older reads for the same workspace; never cancel a newer read.
				if (postureReqSeq === startReadSeq) {
					postureReqSeq += 1;
				}
				if (saveSeq === postureSaveReqSeq) {
					set({ posture: updated, postureSaving: false, postureError: null });
				}
			} else if (saveSeq === postureSaveReqSeq) {
				set({ postureSaving: false });
			}
			return updated;
		} catch (err) {
			const isSameWorkspace = get().workspaceHash === targetWorkspaceId;
			if (saveSeq === postureSaveReqSeq) {
				set({
					postureSaving: false,
					...(isSameWorkspace
						? { postureError: err instanceof Error ? err.message : String(err) }
						: {}),
				});
			}
			return null;
		}
	},

	loadMeter: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.getMeter) return null;
		const reqSeq = ++meterReqSeq;
		try {
			const snapshot = await bridge.getMeter({
				workspaceId: get().workspaceHash,
				workspaceScope: get().workspaceScope,
			});
			if (reqSeq !== meterReqSeq) return get().meterSnapshot;
			set({ meterSnapshot: snapshot });
			return snapshot;
		} catch {
			return get().meterSnapshot;
		}
	},

	acknowledgeWatchdogAlert: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.acknowledgeWatchdogAlert) return false;
		try {
			const res = await bridge.acknowledgeWatchdogAlert(req);
			if (res.acknowledged) {
				set((state) => ({
					meterSnapshot: state.meterSnapshot
						? {
								...state.meterSnapshot,
								alerts: state.meterSnapshot.alerts.map((a) =>
									a.alertId === req.alertId ? { ...a, acknowledged: true } : a
								),
							}
						: null,
				}));
			}
			return res.acknowledged;
		} catch {
			return false;
		}
	},

	loadFederationPeers: async () => {
		const bridge = getCrewBridge();
		if (!bridge?.listFederationPeers) return [];
		try {
			const peers = await bridge.listFederationPeers();
			set({ federationPeers: peers });
			return peers;
		} catch {
			return get().federationPeers;
		}
	},

	selectFederationPeer: async (peerId) => {
		const reqSeq = ++federationPeerReqSeq;
		if (!peerId) {
			set({ selectedPeerId: null, federationSnapshot: null, federationLoading: false });
			return null;
		}
		const peerChanged = get().selectedPeerId !== peerId;
		set((prev) => ({
			selectedPeerId: peerId,
			federationSnapshot: peerChanged ? null : prev.federationSnapshot,
			federationLoading: true,
		}));
		const bridge = getCrewBridge();
		if (!bridge?.getFederationSnapshot) {
			if (reqSeq === federationPeerReqSeq) {
				set({ federationLoading: false });
			}
			return null;
		}
		try {
			const snapshot = await bridge.getFederationSnapshot({ peerId });
			if (reqSeq !== federationPeerReqSeq) return get().federationSnapshot;
			set({ federationSnapshot: snapshot, federationLoading: false });
			return snapshot;
		} catch {
			if (reqSeq !== federationPeerReqSeq) return get().federationSnapshot;
			set({ federationLoading: false });
			return get().federationSnapshot;
		}
	},

	setModelEfficacyLens: (lens) => {
		set((prev) => ({
			modelEfficacyLens: lens,
			modelEfficacyBucketFilter: 'all',
			modelEfficacyDrawer:
				prev.modelEfficacyDrawer?.kind === 'cell' && prev.modelEfficacyDrawer.bucketId !== 'ALL'
					? null
					: prev.modelEfficacyDrawer,
		}));
		void get().loadModelEfficacy({ lens });
	},

	setModelEfficacyHorizon: (horizon) => {
		set({ modelEfficacyHorizon: horizon });
		void get().loadModelEfficacy({ horizon });
	},

	setModelEfficacyGroupVersions: (groupVersions) => {
		set({ modelEfficacyGroupVersions: groupVersions });
		void get().loadModelEfficacy({ groupVersions });
	},

	setModelEfficacySubView: (subView) => set({ modelEfficacySubView: subView }),

	setModelEfficacyBucketFilter: (bucketId) => set({ modelEfficacyBucketFilter: bucketId || 'all' }),

	setModelEfficacyDrawer: (drawer) => set({ modelEfficacyDrawer: drawer }),

	loadModelEfficacy: async (overrides) => {
		const reqSeq = ++modelEfficacySeq;
		const state = get();
		const lens = overrides?.lens ?? state.modelEfficacyLens;
		const horizon = overrides?.horizon ?? state.modelEfficacyHorizon;
		const groupVersions = overrides?.groupVersions ?? state.modelEfficacyGroupVersions;
		const workspaceScope = overrides?.workspaceScope ?? state.workspaceScope;
		const workspaceHash =
			overrides && 'workspaceHash' in overrides ? overrides.workspaceHash : state.workspaceHash;
		const requestFilterKey = buildModelEfficacyFilterKey({
			horizon,
			lens,
			groupVersions,
			workspaceScope,
			workspaceHash,
		});

		set({
			modelEfficacyLens: lens,
			modelEfficacyHorizon: horizon,
			modelEfficacyGroupVersions: groupVersions,
			modelEfficacyLoading: true,
			modelEfficacyError: null,
		});

		const bridge = getCrewBridge();
		if (!bridge?.getModelEfficacy) {
			if (reqSeq === modelEfficacySeq) {
				set({ modelEfficacyLoading: false });
			}
			return null;
		}

		try {
			const report = await bridge.getModelEfficacy({
				...overrides,
				lens,
				horizon,
				groupVersions,
				workspaceScope,
				workspaceHash,
			});
			if (reqSeq !== modelEfficacySeq) return get().modelEfficacy;
			modelEfficacyReportFilterKeys.set(report, requestFilterKey);
			set({
				modelEfficacy: report,
				modelEfficacyFilterKey: requestFilterKey,
				modelEfficacyLoading: false,
				modelEfficacyError: null,
			});
			return report;
		} catch (err) {
			if (reqSeq !== modelEfficacySeq) return null;
			set({
				modelEfficacyLoading: false,
				modelEfficacyError: formatSetupIpcError(err),
			});
			return null;
		}
	},

	updateModelProfile: async (req) => {
		const bridge = getCrewBridge();
		if (!bridge?.updateModelProfile) {
			const error = 'Model profile updates are only available on desktop.';
			set({ modelProfileSaving: false, modelEfficacyError: error });
			return {
				ok: false,
				action: 'update',
				modelKey: req.modelKey,
				profile: null,
				previousProfile: null,
				updatedAt: new Date().toISOString(),
				error,
			};
		}
		set({ modelProfileSaving: true, modelEfficacyError: null });
		try {
			const receipt = await bridge.updateModelProfile(req);
			if (!receipt.ok) {
				set({ modelEfficacyError: receipt.error ?? null });
				return receipt;
			}
			set({ modelEfficacyError: null });
			await get().loadModelEfficacy();
			return receipt;
		} catch (err) {
			const error = formatSetupIpcError(err);
			set({ modelEfficacyError: error });
			return {
				ok: false,
				action: 'update',
				modelKey: req.modelKey,
				profile: null,
				previousProfile: null,
				updatedAt: new Date().toISOString(),
				error,
			};
		} finally {
			set({ modelProfileSaving: false });
		}
	},

	resetModelProfile: async (req) => {
		const normalizedReq: CrewModelProfileResetRequest =
			typeof req === 'string' ? { modelKey: req } : req;
		const modelKey = normalizedReq.modelKey;
		const bridge = getCrewBridge();
		if (!bridge?.resetModelProfile) {
			const error = 'Model profile resets are only available on desktop.';
			set({ modelProfileSaving: false, modelEfficacyError: error });
			return {
				ok: false,
				action: 'reset',
				modelKey,
				profile: null,
				previousProfile: null,
				removed: false,
				updatedAt: new Date().toISOString(),
				error,
			};
		}
		set({ modelProfileSaving: true, modelEfficacyError: null });
		try {
			const receipt = await bridge.resetModelProfile(normalizedReq);
			if (!receipt.ok) {
				set({ modelEfficacyError: receipt.error ?? null });
				return receipt;
			}
			set({ modelEfficacyError: null });
			await get().loadModelEfficacy();
			return receipt;
		} catch (err) {
			const error = formatSetupIpcError(err);
			set({ modelEfficacyError: error });
			return {
				ok: false,
				action: 'reset',
				modelKey,
				profile: null,
				previousProfile: null,
				removed: false,
				updatedAt: new Date().toISOString(),
				error,
			};
		} finally {
			set({ modelProfileSaving: false });
		}
	},

	handleStateDelta: (delta) => {
		const state = get();
		if (state.visibilityPaused) return;
		if (delta.kind === 'setup_updated') {
			void state.loadSetupStatus();
			return;
		}
		if (delta.kind === 'banter_added') {
			void state.loadBanterHistory();
			return;
		}
		if (delta.kind === 'pushback_updated') {
			void state.loadPushbacks();
			return;
		}
		if (delta.kind === 'posture_updated') {
			void state.loadPosture();
			return;
		}
		if (delta.kind === 'anomaly_alert') {
			void state.loadMeter();
			return;
		}
		if (delta.kind === 'graph_updated') {
			if (!state.sampleRunActive && state.atStep === null) {
				void state.loadSnapshot();
			}
			if (state.activeTab === 'models') {
				void state.loadModelEfficacy();
			}
			return;
		}
		if (delta.kind === 'dossier_invalidated') {
			const activeDossierId = state.dossierModalPersonaId ?? state.selectedPersonaId;
			if (activeDossierId && (!delta.personaId || delta.personaId === activeDossierId)) {
				void state.loadDossier(activeDossierId);
			}
			if (state.activeTab === 'models') {
				void state.loadModelEfficacy();
			}
			return;
		}
		void state.loadSnapshot();
		void state.loadFederationPeers();
		if (state.selectedPeerId) {
			void state.selectFederationPeer(state.selectedPeerId);
		}
		if (state.activeTab === 'models') {
			void state.loadModelEfficacy();
		}
	},

	handleSetupProgress: (event) => {
		set({
			setupProgress: event,
			setupInstalling:
				event.phase !== 'ready' && event.phase !== 'failed' && event.phase !== 'cancelled',
			setupError: event.error ?? null,
		});
	},

	subscribeToEvents: () => {
		const bridge = getCrewBridge();
		if (!bridge) return () => {};
		const unsubState = bridge.onStateChanged((delta) => {
			get().handleStateDelta(delta);
		});
		const unsubSetup = bridge.onSetupProgress((event) => {
			get().handleSetupProgress(event);
		});
		return () => {
			unsubState();
			unsubSetup();
		};
	},
}));
