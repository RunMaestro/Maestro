/**
 * crewDemoFixtures - Sandboxed Sample Run fixtures for Crew HQ empty-state previews.
 *
 * Extracted from `crewStore.ts` so these ~620 lines of synthetic demo data are
 * dynamically imported ONLY when a user invokes Sample Run preview (`setSampleRunActive(true)`
 * or `startSampleRun()`), leaving zero footprint in the initial renderer bundle.
 */

import type { CrewGraphModel, CrewPersonaProfile, CrewTaskSession } from '../../shared/crew/types';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../shared/crew/constants';

export const SAMPLE_CREW_TASK_ID = 'sample-flashmob-preview';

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
