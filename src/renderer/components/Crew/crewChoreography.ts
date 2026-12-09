/**
 * crewChoreography - Pure telemetry-to-choreography view-model builder for Crew HQ.
 *
 * Converts live Maestro session telemetry (`Session`, `ThoughtBuffer`), Crew roster profiles,
 * active `CrewTaskSession`, and FlashMob `CrewGraphModel` into one unified `CrewChoreographyModel`
 * consumed identically by:
 * - All 4 switchable visual choreography stages (`atelier`, `pneumatic`, `score`, `diorama`),
 * - The interactive stacked Workload Distribution Strip (`CrewWorkDistributionBar`),
 * - The unified color-coded Transactions & Actions feed (`CrewTransactionsFeed`), and
 * - The interactive Step Scrubber / Replay mode (`sliceChoreographyAtBeat`).
 *
 * Hard invariants:
 * - Zero side effects, zero hardcoded hex colors, zero raw HTML.
 * - Never sorts timeless `board.md` steps (`timestampMs: null`) against epoch-ms tool logs
 *   on one mixed timestamp axis.
 * - Never fabricates zeros or fake telemetry for missing cost/token/VV metrics.
 * - Passes every untrusted display string through `sanitizeBoardDisplayText`.
 */

import type { AITab, Session } from '../../types';
import type {
	CrewGraphModel,
	CrewGraphNode,
	CrewPersonaProfile,
	CrewSequenceStep,
	CrewTaskSession,
} from '../../../shared/crew/types';
import { CREW_BUILTIN_PERSONA_CATALOG } from '../../../shared/crew/constants';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import { truncateAtWordBoundary } from '../../../shared/formatters';
import type { ThoughtBuffer } from '../../stores/thoughtStreamStore';
import { getPersonaInitials, getPersonaSubtitle, sanitizeBoardDisplayText } from './crewTheme';
import {
	detectSessionOperatingPersonas,
	extractSessionUnifiedToolInvocations,
	extractTabCurrentTask,
	type SessionUnifiedToolInvocation,
	type ToolAttributionConfidence,
} from './crewLiveActivity';

export type CrewChoreographyMode = 'empty' | 'solo' | 'flashmob';

export type CrewChoreographyAct = 1 | 2 | 3 | 4 | 5 | 6;

export type CrewChoreographyPhase =
	| 'intake'
	| 'discuss'
	| 'slice'
	| 'handoff'
	| 'execute'
	| 'review'
	| 'pushback'
	| 'verified';

export type CrewChoreographyActionType = 'tool' | 'board' | 'huddle' | 'verdict';

export type CrewChoreographySliceStatus =
	| 'unborn'
	| 'cut'
	| 'queued'
	| 'in_flight'
	| 'in_review'
	| 'pushback'
	| 'revising'
	| 'verified'
	| 'shipped';

export type CrewChoreographyBeatStatus =
	| 'running'
	| 'completed'
	| 'verified'
	| 'blocked'
	| 'resolved'
	| 'failed';

export type CrewWorkloadMetric = 'actions' | 'tokens_vv';

export type CrewParticipantStatusKind =
	| 'working'
	| 'verifying'
	| 'blocked'
	| 'error'
	| 'recent'
	| 'standby';

export interface CrewChoreographyParticipant {
	/** Stable canonical key (lowercase personaId, `node:<id>`, `tab:<id>`, or `'shared'`). */
	id: string;
	/** Open-string persona ID, or `null` for an unattributed solo tab / shared bucket. */
	personaId: string | null;
	displayName: string;
	subtitle: string;
	mono: string;
	squad: string;
	roleSummary: string;
	avatarDataUrl: string | null;
	isActive: boolean;
	isCoordinator: boolean;
	isVerifier: boolean;
	statusKind: CrewParticipantStatusKind;
	statusLabel: string;
	actionCount: number;
	effortWeight: number;
	tokensTotal: number;
	vvProduced: number;
	ownedPaths: string[];
	sliceId: string | null;
	latestVerb: string | null;
	gateStamp: string | null;
	reviewRounds: number | null;
	maxReviewRounds: number | null;
	sessionId: string | null;
	tabId: string | null;
}

export interface CrewChoreographySlice {
	id: string;
	label: string;
	ownerPersonaId: string | null;
	ownerParticipantId: string | null;
	ownerNodeId: string | null;
	verifierPersonaId: string | null;
	ownedPaths: string[];
	status: CrewChoreographySliceStatus;
	reviewRounds: number;
}

export interface CrewChoreographyBeat {
	id: string;
	/** 0-based deterministic index across the unified beat list. */
	index: number;
	/** 1-based step number for display (`1..totalBeatsCount`). */
	stepNumber: number;
	act: CrewChoreographyAct;
	phase: CrewChoreographyPhase;
	actionType: CrewChoreographyActionType;
	/** Executing/sender persona ID (`null` for user sponsor, solo tab, or honest `shared_tab`). */
	fromPersonaId: string | null;
	/** Canonical participant ID for sender (`'user'` for sponsor, `'shared'` for shared_tab). */
	fromParticipantId: string | null;
	fromDisplayName: string;
	/** Receiving persona ID when targeting another participant, else `null`. */
	toPersonaId: string | null;
	toParticipantId: string | null;
	toDisplayName: string | null;
	sliceId: string | null;
	wireTag: string | null;
	verb: string;
	detail: string;
	quote: string | null;
	status: CrewChoreographyBeatStatus;
	gateStamp: string | null;
	/** Real epoch-ms timestamp when available, or `null` for timeless board.md posts. */
	timestampMs: number | null;
	/** Real board.md post number when backed by a CrewSequenceStep. */
	postNumber: number | null;
	/** True when this beat represents an explicit transfer between two different participants. */
	isHandoff: boolean;
	/** Attribution confidence when backed by a LiveToolInvocation. */
	attributionConfidence: ToolAttributionConfidence | null;
	/** Preserved tool invocation reference for expandable command/stdout drawers. */
	toolInvocation?: SessionUnifiedToolInvocation;
	/** Preserved board sequence step reference for expandable board drawers. */
	sequenceStep?: CrewSequenceStep;
}

export interface CrewWorkloadShare {
	participantId: string;
	personaId: string | null;
	displayName: string;
	mono: string;
	actionCount: number;
	actionPct: number;
	tokensTotal: number;
	vvProduced: number;
	tokensVvScore: number;
	tokensVvPct: number;
}

export interface CrewChoreographyModel {
	mode: CrewChoreographyMode;
	missionTitle: string;
	missionSubtitle: string;
	currentAct: CrewChoreographyAct;
	currentPhase: CrewChoreographyPhase;
	pushbackCount: number;
	verifiedSliceCount: number;
	totalSliceCount: number;
	/** Foreground participants ordered active-first, capped at `CREW_CHOREOGRAPHY_OVERVIEW_CAP` (9). */
	participants: CrewChoreographyParticipant[];
	/** Complete ordered participant list (uncapped) for expanded views & feed lookups. */
	allParticipants: CrewChoreographyParticipant[];
	/** Overflow participants beyond the 9-slot overview cap. */
	overflowParticipants: CrewChoreographyParticipant[];
	overflowCount: number;
	slices: CrewChoreographySlice[];
	beats: CrewChoreographyBeat[];
	totalBeatsCount: number;
	/** `null` when viewing live head, or `1..totalBeatsCount` during replay slicing. */
	replayBeatCount: number | null;
	activeBeat: CrewChoreographyBeat | null;
	workloadShares: CrewWorkloadShare[];
	hasTokenOrVvMetrics: boolean;
	totalActionCount: number;
	totalTokens: number;
	totalVvProduced: number;
}

export interface BuildCrewChoreographyArgs {
	session: Session | null;
	allSessions?: readonly Session[];
	thoughtBuffers: Record<string, ThoughtBuffer | undefined>;
	roster: readonly CrewPersonaProfile[];
	activeTask: CrewTaskSession | null;
	graph: CrewGraphModel | null;
}

export const CREW_CHOREOGRAPHY_OVERVIEW_CAP = 9;

export const CREW_CHOREOGRAPHY_ACT_LABELS: Readonly<
	Record<CrewChoreographyAct, { roman: string; title: string }>
> = {
	1: { roman: 'I', title: 'Incoming Mission' },
	2: { roman: 'II', title: 'War-Room Huddle' },
	3: { roman: 'III', title: 'Slice Fracture' },
	4: { roman: 'IV', title: 'Handoff Relay' },
	5: { roman: 'V', title: 'Parallel Craft & Pushback' },
	6: { roman: 'VI', title: 'Verified Ship' },
};

const BUILTIN_BY_ID = new Map(
	CREW_BUILTIN_PERSONA_CATALOG.map((entry) => [entry.id.toLowerCase(), entry])
);

const DEFAULT_GATE_STAMPS: Readonly<Record<string, string>> = {
	rainmaker: 'CUTLINE-LOCKED',
	propellerhead: 'DISJOINT-DAG',
	neckbeard: 'SAFE · DONE',
	hipster: 'LIVE-VERIFIED',
	measureup: 'INSTRUMENTED-CLEAN',
	edgelord: 'FAIL-CLOSED',
	headhoncho: 'CHARTER-ALIGNED · SHIPPED',
};

function getInspectableTabs(session: Session): AITab[] {
	const result: AITab[] = [];
	const seen = new Set<string>();
	for (const tab of session.aiTabs ?? []) {
		if (tab.hidden && tab.state !== 'busy') continue;
		if (!seen.has(tab.id)) {
			seen.add(tab.id);
			result.push(tab);
		}
	}
	for (const orphan of session.orphanedThinkingTabs ?? []) {
		if (!seen.has(orphan.id)) {
			seen.add(orphan.id);
			result.push(orphan);
		}
	}
	return result;
}

function mapNodeToParticipantStatus(node: CrewGraphNode): {
	isActive: boolean;
	statusKind: CrewParticipantStatusKind;
	statusLabel: string;
	rank: number;
} {
	switch (node.status) {
		case 'working':
		case 'dispatched':
			return { isActive: true, statusKind: 'working', statusLabel: 'Working', rank: 0 };
		case 'in_review':
			return { isActive: true, statusKind: 'verifying', statusLabel: 'Reviewing Work', rank: 0 };
		case 'blocked':
			return { isActive: true, statusKind: 'blocked', statusLabel: 'Blocked', rank: 1 };
		case 'changes_requested':
			return { isActive: true, statusKind: 'blocked', statusLabel: 'Revising', rank: 1 };
		case 'failed':
			return { isActive: true, statusKind: 'error', statusLabel: 'Failed', rank: 1 };
		case 'verified':
			return { isActive: false, statusKind: 'recent', statusLabel: 'Done · Passed', rank: 2 };
		default:
			return { isActive: false, statusKind: 'standby', statusLabel: 'Queued', rank: 3 };
	}
}

function mapNodeToSliceStatus(
	status: CrewGraphNode['status'],
	runShipped: boolean
): CrewChoreographySliceStatus {
	if (runShipped && status === 'verified') return 'shipped';
	switch (status) {
		case 'verified':
			return 'verified';
		case 'working':
		case 'dispatched':
			return 'in_flight';
		case 'in_review':
			return 'in_review';
		case 'changes_requested':
			return 'revising';
		case 'blocked':
		case 'failed':
			return 'pushback';
		case 'queued':
		default:
			return 'queued';
	}
}

function normalizePathForMatch(raw: string): string {
	return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase();
}

function resolveParticipantRef(
	rawNodeId: string,
	graphNodeById: ReadonlyMap<string, CrewGraphNode>,
	rosterById: ReadonlyMap<string, CrewPersonaProfile>
): {
	participantId: string;
	personaId: string | null;
	displayName: string;
	isUser: boolean;
} {
	const cleaned = sanitizeBoardDisplayText(rawNodeId).trim();
	const lower = cleaned.toLowerCase();
	if (lower === 'user' || lower === 'human' || lower === 'sponsor') {
		return { participantId: 'user', personaId: null, displayName: 'You', isUser: true };
	}

	const node = graphNodeById.get(lower);
	if (node) {
		const personaId = node.personaId?.trim().toLowerCase() ?? null;
		const profile = personaId ? rosterById.get(personaId) : undefined;
		const builtin = personaId ? BUILTIN_BY_ID.get(personaId) : undefined;
		return {
			participantId: personaId ?? `node:${node.id.toLowerCase()}`,
			personaId,
			displayName: sanitizeBoardDisplayText(
				profile?.displayName ?? builtin?.displayName ?? node.displayName
			),
			isUser: false,
		};
	}

	if (lower === 'coordinator') {
		const profile = rosterById.get('headhoncho');
		const builtin = BUILTIN_BY_ID.get('headhoncho');
		return {
			participantId: 'headhoncho',
			personaId: 'headhoncho',
			displayName: sanitizeBoardDisplayText(
				profile?.displayName ?? builtin?.displayName ?? 'HeadHoncho'
			),
			isUser: false,
		};
	}

	const profile = rosterById.get(lower);
	if (profile) {
		return {
			participantId: profile.id.toLowerCase(),
			personaId: profile.id.toLowerCase(),
			displayName: sanitizeBoardDisplayText(profile.displayName),
			isUser: false,
		};
	}

	const builtin = BUILTIN_BY_ID.get(lower);
	if (builtin) {
		return {
			participantId: builtin.id.toLowerCase(),
			personaId: builtin.id.toLowerCase(),
			displayName: sanitizeBoardDisplayText(builtin.displayName),
			isUser: false,
		};
	}

	return {
		participantId: lower || 'shared',
		personaId: lower || null,
		displayName: cleaned || 'Crew',
		isUser: false,
	};
}

function classifySequenceStep(
	step: CrewSequenceStep,
	fromPersonaId: string | null,
	fromIsUser: boolean,
	toIsUser: boolean,
	hasPriorPushback: boolean,
	profileGate: string | null
): {
	phase: CrewChoreographyPhase;
	act: CrewChoreographyAct;
	actionType: CrewChoreographyActionType;
	status: CrewChoreographyBeatStatus;
	verb: string;
	gateStamp: string | null;
} {
	const wire = (step.wireTag ?? '').toUpperCase();
	const summary = sanitizeBoardDisplayText(step.summary);
	const combined = `${wire} ${summary}`;

	// 1. Pushback / rejection / hard-block (never triggered by passing review_pass or final ship summaries)
	if (
		step.kind === 'review_reject' ||
		step.kind === 'pushback' ||
		step.verdict === 'reject' ||
		step.verdict === 'blocked' ||
		(step.verdict !== 'pass' &&
			step.kind !== 'review_pass' &&
			!toIsUser &&
			/\[CREW-PUSHBACK\]|HARD-BLOCK/i.test(combined))
	) {
		return {
			phase: 'pushback',
			act: 5,
			actionType: 'verdict',
			status: 'blocked',
			verb: /HARD-BLOCK/i.test(summary) ? 'Blocked Merge' : 'Requested Changes',
			gateStamp: null,
		};
	}

	// 2. Final Verified Ship (Act VI)
	if (
		toIsUser ||
		(/VERIFIED SHIP|CHARTER-ALIGNED|SHIPPED/i.test(combined) &&
			(fromPersonaId === 'headhoncho' || step.fromNodeId.toLowerCase() === 'coordinator'))
	) {
		return {
			phase: 'verified',
			act: 6,
			actionType: 'verdict',
			status: 'verified',
			verb: 'Verified Ship',
			gateStamp: DEFAULT_GATE_STAMPS.headhoncho,
		};
	}

	// 3. Incoming Mission / Intake (Act I)
	if (fromIsUser || wire.includes('CREW-DRAFT') || /DISPATCHED MISSION/i.test(summary)) {
		return {
			phase: 'intake',
			act: 1,
			actionType: 'board',
			status: 'completed',
			verb: 'Dispatched Mission',
			gateStamp: null,
		};
	}

	// 4. Slice Fracture / Architecture Blueprint (Act III)
	if (
		wire.includes('PROPELLERHEAD-SPEC') ||
		/FRACTURED DAG|DISJOINT SLICE|PARTITIONED DISJOINT/i.test(combined)
	) {
		return {
			phase: 'slice',
			act: 3,
			actionType: 'board',
			status: 'completed',
			verb: 'Fractured DAG',
			gateStamp: DEFAULT_GATE_STAMPS.propellerhead,
		};
	}

	// 5. War-Room Huddle / Scope & Threat Floor (Act II)
	if (
		step.kind === 'brief' ||
		step.kind === 'banter' ||
		wire.includes('RAINMAKER-TASK') ||
		/CUTLINE|THREAT FLOOR|SCOPE/i.test(summary)
	) {
		const isThreatFloor = /THREAT FLOOR/i.test(summary);
		const isCutline = wire.includes('RAINMAKER-TASK') || /CUTLINE/i.test(summary);
		return {
			phase: 'discuss',
			act: 2,
			actionType: 'huddle',
			status: 'completed',
			verb: isThreatFloor ? 'Set Threat Floor' : isCutline ? 'Locked Cutline' : 'War-Room Huddle',
			gateStamp: isCutline && step.verdict === 'pass' ? DEFAULT_GATE_STAMPS.rainmaker : null,
		};
	}

	// 6. Red-Team / Review Gate Cleared (Act V review)
	if (
		step.kind === 'review_pass' ||
		step.kind === 'verifies' ||
		(/CLEARED.*GATE|RED-TEAM|VERIF.*PASS/i.test(summary) && step.verdict === 'pass')
	) {
		const isPatchFix = /PATCH|ROUND 2 FIX|FIXED/i.test(summary) && fromPersonaId !== 'edgelord';
		if (isPatchFix) {
			return {
				phase: 'execute',
				act: 5,
				actionType: 'tool',
				status: 'resolved',
				verb: 'Patched & Hardened',
				gateStamp: (fromPersonaId ? DEFAULT_GATE_STAMPS[fromPersonaId] : null) ?? profileGate,
			};
		}
		return {
			phase: 'review',
			act: 5,
			actionType: 'verdict',
			status: 'verified',
			verb: 'Cleared Verification Gate',
			gateStamp:
				(fromPersonaId ? DEFAULT_GATE_STAMPS[fromPersonaId] : null) ?? profileGate ?? 'VERIFIED',
		};
	}

	// 7. Worker artifact execution (`-DONE`, `-VERIFIED`, `-AUDIT`, or build/patch summaries)
	if (
		/-(?:DONE|VERIFIED|AUDIT)\]/i.test(wire) ||
		/^(?:BUILT|IMPLEMENTED|SHIPPED|WIRED|PATCHED)\b/i.test(summary)
	) {
		const isPatch = hasPriorPushback || /^PATCHED\b/i.test(summary);
		const isVerifiedArtifact =
			/-(?:VERIFIED|AUDIT)\]/i.test(wire) || /^SHIPPED|^WIRED/i.test(summary);
		const stamp =
			isPatch || isVerifiedArtifact
				? ((fromPersonaId ? DEFAULT_GATE_STAMPS[fromPersonaId] : null) ?? profileGate)
				: null;
		return {
			phase: 'execute',
			act: 5,
			actionType: 'tool',
			status: isPatch ? 'resolved' : isVerifiedArtifact ? 'verified' : 'completed',
			verb: isPatch
				? 'Patched & Hardened'
				: /^SHIPPED\b/i.test(summary)
					? 'Shipped Slice'
					: /^WIRED\b/i.test(summary)
						? 'Wired Telemetry'
						: 'Built Artifact',
			gateStamp: stamp,
		};
	}

	// 8. Slice Handoff Relay (Act IV)
	if (
		step.kind === 'owns_slice' ||
		step.kind === 'handoff' ||
		wire.includes('HEADHONCHO-DECISION') ||
		/HANDED OFF|DISPATCHED SLICE/i.test(summary)
	) {
		return {
			phase: 'handoff',
			act: 4,
			actionType: 'board',
			status: 'completed',
			verb: 'Handed Off Slice',
			gateStamp: null,
		};
	}

	return {
		phase: 'execute',
		act: 5,
		actionType: 'board',
		status: step.verdict === 'pass' ? 'verified' : 'completed',
		verb: step.wireTag ? sanitizeBoardDisplayText(step.wireTag) : 'Board Update',
		gateStamp: step.verdict === 'pass' ? profileGate : null,
	};
}

function inferSliceIdFromText(
	text: string,
	slices: readonly CrewChoreographySlice[]
): string | null {
	const match = /\b(S\d+)\b/i.exec(text);
	if (match) {
		const candidate = match[1].toUpperCase();
		if (slices.some((s) => s.id.toUpperCase() === candidate)) {
			return candidate;
		}
	}
	return null;
}

function buildGraphSlices(
	graph: CrewGraphModel | null,
	sortedSteps: readonly CrewSequenceStep[],
	runShipped: boolean
): CrewChoreographySlice[] {
	if (!graph || graph.nodes.length === 0) return [];

	const sliceTargetedNodeIds = new Set<string>();
	for (const step of sortedSteps) {
		if (step.kind === 'owns_slice') {
			sliceTargetedNodeIds.add(step.toNodeId.toLowerCase());
		}
	}
	for (const edge of graph.edges) {
		if (edge.kind === 'owns_slice') {
			sliceTargetedNodeIds.add(edge.toNodeId.toLowerCase());
		}
	}

	const wave2Workers = graph.nodes.filter(
		(n) =>
			n.kind === 'worker' && (n.waveNumber >= 2 || sliceTargetedNodeIds.has(n.id.toLowerCase()))
	);
	const fallbackWorkers =
		wave2Workers.length > 0 ? wave2Workers : graph.nodes.filter((n) => n.kind === 'worker');

	const verifierNodes = graph.nodes.filter(
		(n) => n.kind === 'verifier' || n.checksHandles.length > 0
	);

	return fallbackWorkers.map((node, idx) => {
		const roleClean = sanitizeBoardDisplayText(node.role);
		const explicitSliceMatch = /\b(S\d+)\b/i.exec(roleClean);
		const sliceId = explicitSliceMatch ? explicitSliceMatch[1].toUpperCase() : `S${idx + 1}`;
		const labelWithoutPrefix = roleClean.replace(/^S\d+\s*[:-]?\s*/i, '').trim();
		const label = labelWithoutPrefix || sanitizeBoardDisplayText(node.displayName);

		const ownerPersonaId = node.personaId?.trim().toLowerCase() ?? null;
		const ownerKey = ownerPersonaId ?? node.id.toLowerCase();
		const matchingVerifier = verifierNodes.find((v) =>
			v.checksHandles.some((h) => {
				const hl = h.toLowerCase();
				return hl === ownerKey || hl === node.id.toLowerCase();
			})
		);

		return {
			id: sliceId,
			label,
			ownerPersonaId,
			ownerParticipantId: ownerPersonaId ?? `node:${node.id.toLowerCase()}`,
			ownerNodeId: node.id,
			verifierPersonaId: matchingVerifier?.personaId?.toLowerCase() ?? null,
			ownedPaths: node.ownedPaths.map((p) => sanitizeBoardDisplayText(p)),
			status: mapNodeToSliceStatus(node.status, runShipped),
			reviewRounds: node.reviewRounds,
		};
	});
}

function buildWorkloadShares(
	beats: readonly CrewChoreographyBeat[],
	allParticipants: readonly CrewChoreographyParticipant[],
	participantMetricScale?: ReadonlyMap<string, number>
): {
	workloadShares: CrewWorkloadShare[];
	hasTokenOrVvMetrics: boolean;
	totalActionCount: number;
	totalTokens: number;
	totalVvProduced: number;
} {
	const participantById = new Map(allParticipants.map((p) => [p.id, p]));
	const counts = new Map<
		string,
		{ personaId: string | null; displayName: string; mono: string; count: number }
	>();

	for (const beat of beats) {
		if (!beat.fromParticipantId || beat.fromParticipantId === 'user') continue;
		const pid = beat.fromParticipantId;
		const existing = counts.get(pid);
		if (existing) {
			existing.count += 1;
		} else {
			const p = participantById.get(pid);
			counts.set(pid, {
				personaId: beat.fromPersonaId,
				displayName: p?.displayName ?? beat.fromDisplayName,
				mono: p?.mono ?? getPersonaInitials(beat.fromDisplayName),
				count: 1,
			});
		}
	}

	// Include active/populated participants that have tokens or VV even if 0 recorded beats
	for (const p of allParticipants) {
		if (counts.has(p.id)) continue;
		const scale = participantMetricScale ? (participantMetricScale.get(p.id) ?? 0) : 1;
		const scaledTokens = Math.round(p.tokensTotal * scale);
		const scaledVv = Math.round(p.vvProduced * scale);
		if (scaledTokens > 0 || scaledVv > 0) {
			counts.set(p.id, {
				personaId: p.personaId,
				displayName: p.displayName,
				mono: p.mono,
				count: 0,
			});
		}
	}

	const rawEntries = Array.from(counts.entries()).map(([participantId, info]) => {
		const p = participantById.get(participantId);
		const scale = participantMetricScale ? (participantMetricScale.get(participantId) ?? 0) : 1;
		const tokensTotal = p ? Math.round(p.tokensTotal * scale) : 0;
		const vvProduced = p ? Math.round(p.vvProduced * scale) : 0;
		return {
			participantId,
			personaId: info.personaId,
			displayName: info.displayName,
			mono: info.mono,
			actionCount: info.count,
			tokensTotal,
			vvProduced,
		};
	});

	const totalActionCount = rawEntries.reduce((sum, e) => sum + e.actionCount, 0);
	const totalTokens = rawEntries.reduce((sum, e) => sum + e.tokensTotal, 0);
	const totalVvProduced = rawEntries.reduce((sum, e) => sum + e.vvProduced, 0);
	const hasTokenOrVvMetrics = totalTokens > 0 || totalVvProduced > 0;
	const tokenOrVvDenominator = totalTokens > 0 ? totalTokens : totalVvProduced;

	const shares: CrewWorkloadShare[] = rawEntries
		.map((entry) => {
			const tokensVvScore = totalTokens > 0 ? entry.tokensTotal : entry.vvProduced;
			const actionPct =
				totalActionCount > 0 ? Math.round((entry.actionCount / totalActionCount) * 1000) / 10 : 0;
			const tokensVvPct =
				tokenOrVvDenominator > 0
					? Math.round((tokensVvScore / tokenOrVvDenominator) * 1000) / 10
					: 0;
			return {
				participantId: entry.participantId,
				personaId: entry.personaId,
				displayName: entry.displayName,
				mono: entry.mono,
				actionCount: entry.actionCount,
				actionPct,
				tokensTotal: entry.tokensTotal,
				vvProduced: entry.vvProduced,
				tokensVvScore,
				tokensVvPct,
			};
		})
		.sort(
			(a, b) =>
				b.actionCount - a.actionCount ||
				b.tokensVvScore - a.tokensVvScore ||
				a.displayName.localeCompare(b.displayName)
		);

	return {
		workloadShares: shares,
		hasTokenOrVvMetrics,
		totalActionCount,
		totalTokens,
		totalVvProduced,
	};
}

function orderAndCapParticipants(
	list: readonly CrewChoreographyParticipant[],
	rankById: ReadonlyMap<string, number>
): {
	allParticipants: CrewChoreographyParticipant[];
	participants: CrewChoreographyParticipant[];
	overflowParticipants: CrewChoreographyParticipant[];
	overflowCount: number;
} {
	const sorted = [...list].sort((a, b) => {
		const aActive = a.isActive ? 0 : 1;
		const bActive = b.isActive ? 0 : 1;
		if (aActive !== bActive) return aActive - bActive;
		const aRank = rankById.get(a.id) ?? 3;
		const bRank = rankById.get(b.id) ?? 3;
		if (aRank !== bRank) return aRank - bRank;
		if (b.actionCount !== a.actionCount) return b.actionCount - a.actionCount;
		return a.displayName.localeCompare(b.displayName);
	});

	const participants = sorted.slice(0, CREW_CHOREOGRAPHY_OVERVIEW_CAP);
	const overflowParticipants = sorted.slice(CREW_CHOREOGRAPHY_OVERVIEW_CAP);
	return {
		allParticipants: sorted,
		participants,
		overflowParticipants,
		overflowCount: overflowParticipants.length,
	};
}

/**
 * Pure, zero-side-effect builder converting live Maestro sessions, thought buffers,
 * roster profiles, active task, and FlashMob graph into a unified `CrewChoreographyModel`.
 */
export function buildCrewChoreographyModel(args: BuildCrewChoreographyArgs): CrewChoreographyModel {
	const { session, allSessions, thoughtBuffers, roster, activeTask, graph } = args;
	const targetSessions: readonly Session[] = session ? [session] : (allSessions ?? []);
	const rosterById = new Map(roster.map((p) => [p.id.toLowerCase(), p]));
	const graphNodeById = new Map<string, CrewGraphNode>();
	for (const node of graph?.nodes ?? []) {
		graphNodeById.set(node.id.toLowerCase(), node);
		if (node.personaId) {
			graphNodeById.set(node.personaId.toLowerCase(), node);
		}
	}

	// 1. Deterministically sort FlashMob board.md sequenceSteps strictly by postNumber ?? stepIndex
	//    (NEVER by timestampMs, which is null on timeless board.md posts).
	const sortedBoardSteps: CrewSequenceStep[] = [...(graph?.sequenceSteps ?? [])].sort((a, b) => {
		const aKey = a.postNumber ?? a.stepIndex;
		const bKey = b.postNumber ?? b.stepIndex;
		if (aKey !== bKey) return aKey - bKey;
		return a.stepIndex - b.stepIndex;
	});

	// 2. Collect attributed live tool invocations across target session(s)
	const liveTools = extractSessionUnifiedToolInvocations({
		session,
		allSessions,
		thoughtBuffers,
		roster,
		graph,
		maxItems: 80,
	});

	// 3. Collect operating personas and active tabs across target session(s)
	const participantMap = new Map<string, CrewChoreographyParticipant>();
	const rankById = new Map<string, number>();

	const ensureParticipant = (
		id: string,
		partial: Omit<
			CrewChoreographyParticipant,
			'id' | 'actionCount' | 'effortWeight' | 'latestVerb'
		>,
		rank: number
	) => {
		const existing = participantMap.get(id);
		if (!existing) {
			participantMap.set(id, {
				id,
				...partial,
				actionCount: 0,
				effortWeight: 0,
				latestVerb: null,
			});
			rankById.set(id, rank);
			return;
		}
		const prevRank = rankById.get(id) ?? 4;
		if (rank < prevRank) {
			existing.isActive = partial.isActive;
			existing.statusKind = partial.statusKind;
			existing.statusLabel = partial.statusLabel;
			rankById.set(id, rank);
		}
		existing.isCoordinator = existing.isCoordinator || partial.isCoordinator;
		existing.isVerifier = existing.isVerifier || partial.isVerifier;
		existing.tokensTotal = Math.max(existing.tokensTotal, partial.tokensTotal);
		existing.vvProduced = Math.max(existing.vvProduced, partial.vvProduced);
		if (existing.ownedPaths.length === 0 && partial.ownedPaths.length > 0) {
			existing.ownedPaths = partial.ownedPaths;
		}
		if (!existing.sessionId && partial.sessionId) existing.sessionId = partial.sessionId;
		if (!existing.tabId && partial.tabId) existing.tabId = partial.tabId;
		if (existing.reviewRounds === null && partial.reviewRounds !== null) {
			existing.reviewRounds = partial.reviewRounds;
			existing.maxReviewRounds = partial.maxReviewRounds;
		}
	};

	const coveredTabKeys = new Set<string>();
	let fallbackSoloTask: string | null = null;
	let fallbackSoloSessionName: string | null = null;

	for (const s of targetSessions) {
		const buffer = thoughtBuffers[s.id];
		const tabs = getInspectableTabs(s);
		const tabById = new Map(tabs.map((t) => [t.id, t]));
		const operating = detectSessionOperatingPersonas(s, buffer, roster);

		for (const op of operating) {
			const pid = op.personaId.toLowerCase();
			const tab = tabById.get(op.tabId) ?? tabs[0] ?? null;
			if (tab) {
				coveredTabKeys.add(`${s.id}:${tab.id}`);
				if (!fallbackSoloTask) fallbackSoloTask = extractTabCurrentTask(tab, 180);
			}
			const profile = rosterById.get(pid);
			const builtin = BUILTIN_BY_ID.get(pid);
			const displayName = sanitizeBoardDisplayText(
				profile?.displayName ?? builtin?.displayName ?? op.displayName
			);
			const tabTokens = tab
				? (tab.usageStats?.inputTokens ?? 0) + (tab.usageStats?.outputTokens ?? 0)
				: 0;
			const isBusy = Boolean(op.isWorking || tab?.state === 'busy');
			const hasErr = Boolean(tab?.agentError);

			ensureParticipant(
				pid,
				{
					personaId: pid,
					displayName,
					subtitle: sanitizeBoardDisplayText(
						profile ? getPersonaSubtitle(profile) : op.alterEgoName
					),
					mono: getPersonaInitials(displayName),
					squad: profile?.squad ?? op.squad,
					roleSummary: sanitizeBoardDisplayText(
						profile?.roleSummary ?? builtin?.roleSummary ?? `${op.squad} specialist`
					),
					avatarDataUrl: profile?.avatarDataUrl ?? null,
					isActive: isBusy || hasErr,
					isCoordinator: pid === 'headhoncho',
					isVerifier: pid === 'edgelord',
					statusKind: isBusy ? 'working' : hasErr ? 'error' : 'recent',
					statusLabel: isBusy ? 'Working' : hasErr ? 'Error' : 'Recent',
					tokensTotal: tabTokens,
					vvProduced: 0,
					ownedPaths: [],
					sliceId: null,
					gateStamp: DEFAULT_GATE_STAMPS[pid] ?? profile?.gates?.[0] ?? null,
					reviewRounds: null,
					maxReviewRounds: null,
					sessionId: s.id,
					tabId: tab?.id ?? null,
				},
				isBusy ? 0 : hasErr ? 1 : 2
			);
		}

		// Solo / non-persona live tabs that have tools, a prompt, or are busy
		for (let idx = 0; idx < tabs.length; idx += 1) {
			const tab = tabs[idx];
			if (coveredTabKeys.has(`${s.id}:${tab.id}`)) continue;
			const tabTask = extractTabCurrentTask(tab, 180);
			const hasTools = liveTools.some((t) => t.sessionId === s.id && t.tabId === tab.id);
			const isBusy = tab.state === 'busy';
			const hasErr = Boolean(tab.agentError);
			if (!isBusy && !hasErr && !hasTools && !tabTask) continue;

			if (!fallbackSoloTask && tabTask) fallbackSoloTask = tabTask;
			if (!fallbackSoloSessionName) fallbackSoloSessionName = sanitizeBoardDisplayText(s.name);

			const tabName = sanitizeBoardDisplayText(
				tab.name || (idx === 0 ? s.name || 'Main Agent' : `Agent Tab ${idx + 1}`)
			);
			const providerLabel = getAgentDisplayName(tab.turnProvider ?? s.toolType);
			const modelLabel = tab.turnModel ?? tab.customModel ?? null;
			const tabTokens = (tab.usageStats?.inputTokens ?? 0) + (tab.usageStats?.outputTokens ?? 0);

			ensureParticipant(
				`tab:${tab.id}`,
				{
					personaId: null,
					displayName: tabName,
					subtitle: modelLabel
						? `${providerLabel} · ${sanitizeBoardDisplayText(modelLabel)}`
						: providerLabel,
					mono: getPersonaInitials(tabName),
					squad: 'Session Agent',
					roleSummary: `Live ${providerLabel} agent tab`,
					avatarDataUrl: null,
					isActive: isBusy || hasErr,
					isCoordinator: false,
					isVerifier: false,
					statusKind: isBusy ? 'working' : hasErr ? 'error' : 'recent',
					statusLabel: isBusy ? 'Working' : hasErr ? 'Error' : 'Recent',
					tokensTotal: tabTokens,
					vvProduced: 0,
					ownedPaths: [],
					sliceId: null,
					gateStamp: null,
					reviewRounds: null,
					maxReviewRounds: null,
					sessionId: s.id,
					tabId: tab.id,
				},
				isBusy ? 0 : hasErr ? 1 : 2
			);
		}
	}

	// 4. Merge FlashMob Graph Nodes
	for (const node of graph?.nodes ?? []) {
		const personaId = node.personaId?.trim().toLowerCase() ?? null;
		const id = personaId ?? `node:${node.id.toLowerCase()}`;
		const profile = personaId ? rosterById.get(personaId) : undefined;
		const builtin = personaId ? BUILTIN_BY_ID.get(personaId) : undefined;
		const displayName = sanitizeBoardDisplayText(
			profile?.displayName ?? builtin?.displayName ?? node.displayName
		);
		const st = mapNodeToParticipantStatus(node);

		ensureParticipant(
			id,
			{
				personaId,
				displayName,
				subtitle: sanitizeBoardDisplayText(
					profile ? getPersonaSubtitle(profile) : (builtin?.alterEgos[0]?.name ?? node.role)
				),
				mono: getPersonaInitials(displayName),
				squad: profile?.squad ?? builtin?.squad ?? node.kind,
				roleSummary: sanitizeBoardDisplayText(
					profile?.roleSummary ?? builtin?.roleSummary ?? node.role
				),
				avatarDataUrl: profile?.avatarDataUrl ?? null,
				isActive: st.isActive,
				isCoordinator: node.kind === 'coordinator' || personaId === 'headhoncho',
				isVerifier: node.kind === 'verifier' || node.checksHandles.length > 0,
				statusKind: st.statusKind,
				statusLabel: st.statusLabel,
				tokensTotal: node.tokensTotal,
				vvProduced: node.vvProduced,
				ownedPaths: node.ownedPaths.map((p) => sanitizeBoardDisplayText(p)),
				sliceId: null,
				gateStamp:
					(personaId ? DEFAULT_GATE_STAMPS[personaId] : null) ?? profile?.gates?.[0] ?? null,
				reviewRounds: node.reviewRounds,
				maxReviewRounds: node.maxReviewRounds,
				sessionId: activeTask?.maestroSessionId ?? session?.id ?? null,
				tabId: activeTask?.maestroTabId ?? null,
			},
			st.rank
		);
	}

	// 5. Ensure any persona referenced only in board sequenceSteps or live tool attribution exists
	for (const step of sortedBoardSteps) {
		for (const rawId of [step.fromNodeId, step.toNodeId]) {
			const ref = resolveParticipantRef(rawId, graphNodeById, rosterById);
			if (ref.isUser || participantMap.has(ref.participantId)) continue;
			const profile = ref.personaId ? rosterById.get(ref.personaId) : undefined;
			const builtin = ref.personaId ? BUILTIN_BY_ID.get(ref.personaId) : undefined;
			ensureParticipant(
				ref.participantId,
				{
					personaId: ref.personaId,
					displayName: ref.displayName,
					subtitle: sanitizeBoardDisplayText(
						profile ? getPersonaSubtitle(profile) : (builtin?.alterEgos[0]?.name ?? 'Crew')
					),
					mono: getPersonaInitials(ref.displayName),
					squad: profile?.squad ?? builtin?.squad ?? 'build',
					roleSummary: sanitizeBoardDisplayText(
						profile?.roleSummary ?? builtin?.roleSummary ?? 'Crew specialist'
					),
					avatarDataUrl: profile?.avatarDataUrl ?? null,
					isActive: false,
					isCoordinator: ref.personaId === 'headhoncho',
					isVerifier: ref.personaId === 'edgelord',
					statusKind: 'recent',
					statusLabel: 'Recent',
					tokensTotal: 0,
					vvProduced: 0,
					ownedPaths: [],
					sliceId: null,
					gateStamp:
						(ref.personaId ? DEFAULT_GATE_STAMPS[ref.personaId] : null) ??
						profile?.gates?.[0] ??
						null,
					reviewRounds: null,
					maxReviewRounds: null,
					sessionId: activeTask?.maestroSessionId ?? session?.id ?? null,
					tabId: activeTask?.maestroTabId ?? null,
				},
				2
			);
		}
	}

	for (const inv of liveTools) {
		if (!inv.personaId) continue;
		const pid = inv.personaId.toLowerCase();
		if (participantMap.has(pid)) continue;
		const profile = rosterById.get(pid);
		const builtin = BUILTIN_BY_ID.get(pid);
		const displayName = sanitizeBoardDisplayText(
			profile?.displayName ?? builtin?.displayName ?? inv.personaId
		);
		ensureParticipant(
			pid,
			{
				personaId: pid,
				displayName,
				subtitle: sanitizeBoardDisplayText(
					profile ? getPersonaSubtitle(profile) : (builtin?.alterEgos[0]?.name ?? 'Crew')
				),
				mono: getPersonaInitials(displayName),
				squad: profile?.squad ?? builtin?.squad ?? 'build',
				roleSummary: sanitizeBoardDisplayText(
					profile?.roleSummary ?? builtin?.roleSummary ?? 'Crew specialist'
				),
				avatarDataUrl: profile?.avatarDataUrl ?? null,
				isActive: inv.status === 'running',
				isCoordinator: pid === 'headhoncho',
				isVerifier: pid === 'edgelord',
				statusKind:
					inv.status === 'running' ? 'working' : inv.status === 'failed' ? 'error' : 'recent',
				statusLabel:
					inv.status === 'running' ? 'Working' : inv.status === 'failed' ? 'Error' : 'Recent',
				tokensTotal: 0,
				vvProduced: 0,
				ownedPaths: [],
				sliceId: null,
				gateStamp: DEFAULT_GATE_STAMPS[pid] ?? profile?.gates?.[0] ?? null,
				reviewRounds: null,
				maxReviewRounds: null,
				sessionId: inv.sessionId,
				tabId: inv.tabId,
			},
			inv.status === 'running' ? 0 : 2
		);
	}

	// 6. Determine cardinality mode (`empty`, `solo`, `flashmob`)
	const hasGraphData = Boolean(graph && (graph.nodes.length > 0 || graph.sequenceSteps.length > 0));
	const participantCount = participantMap.size;

	if (!hasGraphData && !activeTask && participantCount === 0 && liveTools.length === 0) {
		return {
			mode: 'empty',
			missionTitle: 'Crew Studio Standby',
			missionSubtitle: 'Send a task or launch Sample Run Preview to watch the Crew work.',
			currentAct: 1,
			currentPhase: 'intake',
			pushbackCount: 0,
			verifiedSliceCount: 0,
			totalSliceCount: 0,
			participants: [],
			allParticipants: [],
			overflowParticipants: [],
			overflowCount: 0,
			slices: [],
			beats: [],
			totalBeatsCount: 0,
			replayBeatCount: null,
			activeBeat: null,
			workloadShares: [],
			hasTokenOrVvMetrics: false,
			totalActionCount: 0,
			totalTokens: 0,
			totalVvProduced: 0,
		};
	}

	const isSolo =
		!hasGraphData &&
		participantCount <= 1 &&
		(!activeTask || (activeTask.engagedPersonaIds?.length ?? 0) <= 1);
	const mode: CrewChoreographyMode = isSolo ? 'solo' : 'flashmob';

	// 7. Build slices
	const hasFinalShipStep = sortedBoardSteps.some(
		(s) =>
			s.toNodeId.toLowerCase() === 'user' ||
			(/VERIFIED SHIP|SHIPPED/i.test(s.summary) &&
				(s.fromNodeId.toLowerCase() === 'coordinator' ||
					s.fromNodeId.toLowerCase() === 'headhoncho'))
	);
	const runShipped = Boolean(activeTask?.status === 'completed' || hasFinalShipStep);

	let slices: CrewChoreographySlice[];
	if (mode === 'solo') {
		const soloParticipant = Array.from(participantMap.values())[0] ?? null;
		const soloStatus: CrewChoreographySliceStatus = soloParticipant?.isActive
			? 'in_flight'
			: liveTools.some((t) => t.status === 'failed')
				? 'pushback'
				: liveTools.length > 0
					? 'verified'
					: 'queued';
		const soloLabel = truncateAtWordBoundary(
			sanitizeBoardDisplayText(
				fallbackSoloTask ?? activeTask?.title ?? soloParticipant?.displayName ?? 'Active Task'
			),
			42
		);
		slices = [
			{
				id: 'S1',
				label: soloLabel,
				ownerPersonaId: soloParticipant?.personaId ?? null,
				ownerParticipantId: soloParticipant?.id ?? null,
				ownerNodeId: null,
				verifierPersonaId: null,
				ownedPaths: [],
				status: soloStatus,
				reviewRounds: 0,
			},
		];
		if (soloParticipant) {
			soloParticipant.sliceId = 'S1';
		}
	} else {
		slices = buildGraphSlices(graph, sortedBoardSteps, runShipped);
		for (const slice of slices) {
			const ownerKey = slice.ownerParticipantId;
			if (ownerKey && participantMap.has(ownerKey)) {
				participantMap.get(ownerKey)!.sliceId = slice.id;
			}
		}
	}

	// 8. Build deterministic board beats
	const boardBeats: CrewChoreographyBeat[] = [];
	const seenPushbackSlices = new Set<string>();

	for (const step of sortedBoardSteps) {
		const fromRef = resolveParticipantRef(step.fromNodeId, graphNodeById, rosterById);
		const toRef = resolveParticipantRef(step.toNodeId, graphNodeById, rosterById);
		const safeSummary = sanitizeBoardDisplayText(step.summary);
		const safeWire = step.wireTag ? sanitizeBoardDisplayText(step.wireTag) : null;
		const profileGate = fromRef.personaId
			? (rosterById.get(fromRef.personaId)?.gates?.[0] ?? null)
			: null;

		let sliceId = inferSliceIdFromText(safeSummary, slices);
		if (!sliceId) {
			const matchByTo = slices.find(
				(s) =>
					(toRef.personaId && s.ownerPersonaId === toRef.personaId) ||
					s.ownerParticipantId === toRef.participantId
			);
			const matchByFrom = slices.find(
				(s) =>
					(fromRef.personaId && s.ownerPersonaId === fromRef.personaId) ||
					s.ownerParticipantId === fromRef.participantId
			);
			if (step.kind === 'owns_slice' || step.kind === 'review_reject' || step.kind === 'pushback') {
				sliceId = matchByTo?.id ?? matchByFrom?.id ?? null;
			} else if (step.kind === 'review_pass') {
				sliceId = matchByFrom?.id ?? matchByTo?.id ?? null;
			} else if (step.kind !== 'brief' && !fromRef.isUser && !toRef.isUser) {
				sliceId = matchByFrom?.id ?? matchByTo?.id ?? null;
			}
		}

		const hadPriorPushback = sliceId ? seenPushbackSlices.has(sliceId) : false;
		const classified = classifySequenceStep(
			step,
			fromRef.personaId,
			fromRef.isUser,
			toRef.isUser,
			hadPriorPushback,
			profileGate
		);
		if (classified.phase === 'pushback' && sliceId) {
			seenPushbackSlices.add(sliceId);
		}

		const isHandoff =
			fromRef.participantId !== toRef.participantId &&
			(classified.phase === 'handoff' ||
				classified.phase === 'pushback' ||
				classified.phase === 'review' ||
				classified.phase === 'intake' ||
				classified.phase === 'verified' ||
				step.kind === 'handoff' ||
				step.kind === 'owns_slice');

		boardBeats.push({
			id: `board-${step.stepIndex}-${step.postNumber ?? 'live'}`,
			index: 0,
			stepNumber: 0,
			act: classified.act,
			phase: classified.phase,
			actionType: classified.actionType,
			fromPersonaId: fromRef.personaId,
			fromParticipantId: fromRef.participantId,
			fromDisplayName: fromRef.displayName,
			toPersonaId: toRef.personaId,
			toParticipantId: toRef.participantId,
			toDisplayName: toRef.displayName,
			sliceId,
			wireTag: safeWire,
			verb: classified.verb,
			detail: safeSummary,
			quote: truncateAtWordBoundary(safeSummary, 110),
			status: classified.status,
			gateStamp: classified.gateStamp,
			timestampMs: step.timestampMs,
			postNumber: step.postNumber,
			isHandoff,
			attributionConfidence: null,
			sequenceStep: step,
		});
	}

	// 9. Build deterministic live tool beats
	const soloParticipant = mode === 'solo' ? (Array.from(participantMap.values())[0] ?? null) : null;
	const toolBeats: CrewChoreographyBeat[] = liveTools.map((inv) => {
		let fromPersonaId = inv.personaId ? inv.personaId.toLowerCase() : null;
		let fromParticipantId: string;
		let fromDisplayName: string;

		const tabParticipant = participantMap.get(`tab:${inv.tabId}`) ?? null;
		if (fromPersonaId) {
			const p = participantMap.get(fromPersonaId);
			fromParticipantId = fromPersonaId;
			fromDisplayName = p?.displayName ?? sanitizeBoardDisplayText(inv.personaId ?? 'Crew');
		} else if (tabParticipant) {
			fromPersonaId = tabParticipant.personaId;
			fromParticipantId = tabParticipant.id;
			fromDisplayName = tabParticipant.displayName;
		} else if (soloParticipant) {
			fromPersonaId = soloParticipant.personaId;
			fromParticipantId = soloParticipant.id;
			fromDisplayName = soloParticipant.displayName;
		} else {
			fromParticipantId = 'shared';
			fromDisplayName = 'Coordinator / Shared';
		}

		// Match slice by owned path or executing persona
		let sliceId: string | null = mode === 'solo' ? 'S1' : null;
		if (!sliceId && slices.length > 0) {
			const candidateNorm = normalizePathForMatch(inv.target || inv.commandOrDetail || '');
			if (candidateNorm) {
				const byPath = slices.find((s) =>
					s.ownedPaths.some((op) => {
						const normOp = normalizePathForMatch(op);
						return (
							normOp.length > 0 &&
							(candidateNorm === normOp ||
								candidateNorm.includes(normOp) ||
								normOp.includes(candidateNorm))
						);
					})
				);
				if (byPath) sliceId = byPath.id;
			}
			if (!sliceId && fromPersonaId) {
				sliceId = slices.find((s) => s.ownerPersonaId === fromPersonaId)?.id ?? null;
			}
		}

		const detail = sanitizeBoardDisplayText(
			inv.target || inv.commandOrDetail || inv.description || inv.toolName
		);
		const beatStatus: CrewChoreographyBeatStatus =
			inv.status === 'failed' ? 'failed' : inv.status === 'running' ? 'running' : 'completed';
		const isVerifierTool = Boolean(fromPersonaId && participantMap.get(fromPersonaId)?.isVerifier);

		return {
			id: `tool-${inv.sessionId}-${inv.tabId}-${inv.id}`,
			index: 0,
			stepNumber: 0,
			act: 5,
			phase: isVerifierTool ? 'review' : 'execute',
			actionType: 'tool',
			fromPersonaId,
			fromParticipantId,
			fromDisplayName,
			toPersonaId: null,
			toParticipantId: null,
			toDisplayName: null,
			sliceId,
			wireTag: null,
			verb: sanitizeBoardDisplayText(inv.verb),
			detail,
			quote: inv.description ? truncateAtWordBoundary(inv.description, 110) : null,
			status: beatStatus,
			gateStamp: null,
			timestampMs: inv.timestamp,
			postNumber: null,
			isHandoff: false,
			attributionConfidence: inv.attributionConfidence,
			toolInvocation: inv,
		};
	});

	// 10. Combine boardBeats and toolBeats WITHOUT sorting board.md (timestampMs: null)
	//     against epoch-ms tool invocations on one mixed timestamp axis.
	let combinedBeats: CrewChoreographyBeat[];
	if (boardBeats.length === 0) {
		combinedBeats = toolBeats;
	} else if (toolBeats.length === 0) {
		combinedBeats = boardBeats;
	} else {
		const lastBoard = boardBeats[boardBeats.length - 1];
		if (lastBoard && lastBoard.phase === 'verified') {
			combinedBeats = [...boardBeats.slice(0, -1), ...toolBeats, lastBoard];
		} else {
			combinedBeats = [...boardBeats, ...toolBeats];
		}
	}

	const beats: CrewChoreographyBeat[] = combinedBeats.map((b, idx) => ({
		...b,
		index: idx,
		stepNumber: idx + 1,
	}));

	// 11. Populate per-participant action counts, effort weight, and latestVerb
	for (const beat of beats) {
		if (!beat.fromParticipantId || beat.fromParticipantId === 'user') continue;
		const p = participantMap.get(beat.fromParticipantId);
		if (!p) continue;
		p.actionCount += 1;
		p.latestVerb = beat.verb;
	}

	const totalCrewActions = beats.filter(
		(b) => b.fromParticipantId !== null && b.fromParticipantId !== 'user'
	).length;
	for (const p of participantMap.values()) {
		p.effortWeight =
			totalCrewActions > 0 ? Math.round((p.actionCount / totalCrewActions) * 1000) / 1000 : 0;
	}

	const { allParticipants, participants, overflowParticipants, overflowCount } =
		orderAndCapParticipants(Array.from(participantMap.values()), rankById);

	const workload = buildWorkloadShares(beats, allParticipants);

	const activeBeat = beats.length > 0 ? beats[beats.length - 1] : null;
	const currentAct: CrewChoreographyAct = activeBeat ? activeBeat.act : 1;
	const currentPhase: CrewChoreographyPhase = activeBeat ? activeBeat.phase : 'intake';
	const pushbackCount = beats.filter((b) => b.phase === 'pushback').length;
	const verifiedSliceCount = slices.filter(
		(s) => s.status === 'verified' || s.status === 'shipped'
	).length;

	const missionTitle = sanitizeBoardDisplayText(
		activeTask?.title ||
			fallbackSoloTask ||
			(session ? session.name : null) ||
			fallbackSoloSessionName ||
			'Crew Session'
	);
	const missionSubtitle = sanitizeBoardDisplayText(
		activeTask?.promptPreview ||
			graph?.activePhaseLabel ||
			(mode === 'solo'
				? `${participants[0]?.displayName ?? 'Agent'} · ${beats.length} action${beats.length === 1 ? '' : 's'}`
				: `${allParticipants.length} personas · ${beats.length} beat${beats.length === 1 ? '' : 's'}`)
	);

	return {
		mode,
		missionTitle,
		missionSubtitle,
		currentAct,
		currentPhase,
		pushbackCount,
		verifiedSliceCount,
		totalSliceCount: slices.length,
		participants,
		allParticipants,
		overflowParticipants,
		overflowCount,
		slices,
		beats,
		totalBeatsCount: beats.length,
		replayBeatCount: null,
		activeBeat,
		workloadShares: workload.workloadShares,
		hasTokenOrVvMetrics: workload.hasTokenOrVvMetrics,
		totalActionCount: workload.totalActionCount,
		totalTokens: workload.totalTokens,
		totalVvProduced: workload.totalVvProduced,
	};
}

/**
 * Pure replay slicer for the interactive Step Scrubber.
 * Given a `CrewChoreographyModel` and a 1-based beat count (`1..beats.length`) or `null`
 * (live head), returns a new sliced model whose beats, current act/phase, slice statuses,
 * participant activity, and workload distribution accurately reflect that exact moment.
 */
export function sliceChoreographyAtBeat(
	model: CrewChoreographyModel,
	beatIndex: number | null
): CrewChoreographyModel {
	if (beatIndex === null || model.beats.length === 0) {
		return model;
	}

	const count = Math.max(1, Math.min(model.beats.length, Math.floor(beatIndex)));
	if (count >= model.beats.length) {
		return {
			...model,
			replayBeatCount: count,
			activeBeat: model.beats[model.beats.length - 1] ?? null,
		};
	}

	const visibleBeats = model.beats.slice(0, count);
	const activeBeat = visibleBeats[visibleBeats.length - 1] ?? null;
	const currentAct: CrewChoreographyAct = activeBeat ? activeBeat.act : 1;
	const currentPhase: CrewChoreographyPhase = activeBeat ? activeBeat.phase : 'intake';
	const pushbackCount = visibleBeats.filter((b) => b.phase === 'pushback').length;

	// Recompute slice statuses purely from visibleBeats
	const hasSliced = visibleBeats.some((b) => b.phase === 'slice' || b.act >= 3);
	const hasShipped = visibleBeats.some((b) => b.phase === 'verified' && b.act === 6);

	const slices: CrewChoreographySlice[] = model.slices.map((slice) => {
		let status: CrewChoreographySliceStatus = hasSliced ? 'cut' : 'unborn';
		let reviewRounds = 0;
		let sawPushback = false;

		for (const beat of visibleBeats) {
			const targetsThisSlice =
				beat.sliceId === slice.id ||
				(beat.sliceId === null &&
					((slice.ownerPersonaId !== null && beat.fromPersonaId === slice.ownerPersonaId) ||
						(slice.ownerParticipantId !== null &&
							beat.fromParticipantId === slice.ownerParticipantId)));

			if (!targetsThisSlice) continue;

			if (beat.phase === 'handoff') {
				status = beat.index === activeBeat?.index ? 'in_flight' : 'queued';
			} else if (beat.phase === 'pushback') {
				sawPushback = true;
				reviewRounds += 1;
				status = 'pushback';
			} else if (beat.phase === 'execute') {
				if (beat.status === 'verified') {
					status = 'verified';
				} else if (sawPushback) {
					status = beat.status === 'resolved' ? 'in_review' : 'revising';
				} else {
					status = 'in_flight';
				}
			} else if (beat.phase === 'review') {
				if (beat.status === 'verified') {
					reviewRounds = Math.max(1, reviewRounds);
					status = 'verified';
				} else {
					status = 'in_review';
				}
			}
		}

		if (hasShipped && (status === 'verified' || status === 'in_review' || status === 'in_flight')) {
			status = 'shipped';
		}

		return {
			...slice,
			status,
			reviewRounds,
		};
	});

	const verifiedSliceCount = slices.filter(
		(s) => s.status === 'verified' || s.status === 'shipped'
	).length;

	// Count total actions per participant in full model vs visibleBeats for honest metric scaling
	const fullCounts = new Map<string, number>();
	for (const b of model.beats) {
		if (!b.fromParticipantId || b.fromParticipantId === 'user') continue;
		fullCounts.set(b.fromParticipantId, (fullCounts.get(b.fromParticipantId) ?? 0) + 1);
	}
	const visibleCounts = new Map<string, number>();
	const latestVerbByParticipant = new Map<string, string>();
	for (const b of visibleBeats) {
		if (!b.fromParticipantId || b.fromParticipantId === 'user') continue;
		visibleCounts.set(b.fromParticipantId, (visibleCounts.get(b.fromParticipantId) ?? 0) + 1);
		latestVerbByParticipant.set(b.fromParticipantId, b.verb);
	}

	const metricScale = new Map<string, number>();
	const visibleTotalCrewActions = Array.from(visibleCounts.values()).reduce((a, b) => a + b, 0);
	const activeParticipantIds = new Set<string>();
	if (activeBeat?.fromParticipantId && activeBeat.fromParticipantId !== 'user') {
		activeParticipantIds.add(activeBeat.fromParticipantId);
	}
	if (activeBeat?.toParticipantId && activeBeat.toParticipantId !== 'user') {
		activeParticipantIds.add(activeBeat.toParticipantId);
	}

	const rankById = new Map<string, number>();
	const updatedAllParticipants: CrewChoreographyParticipant[] = model.allParticipants.map((p) => {
		const soFar = visibleCounts.get(p.id) ?? 0;
		const total = fullCounts.get(p.id) ?? 0;
		const scale = total > 0 ? soFar / total : soFar > 0 ? 1 : 0;
		metricScale.set(p.id, scale);

		const ownedSlice = slices.find((s) => s.ownerParticipantId === p.id) ?? null;
		const isSpotlight = activeParticipantIds.has(p.id);
		const isSliceInFlight =
			ownedSlice !== null &&
			(ownedSlice.status === 'in_flight' ||
				ownedSlice.status === 'revising' ||
				ownedSlice.status === 'pushback');

		let statusKind: CrewParticipantStatusKind = 'standby';
		let statusLabel = 'Queued';
		let isActive = false;
		let rank = 3;

		if (ownedSlice?.status === 'pushback' || (activeBeat?.phase === 'pushback' && isSpotlight)) {
			statusKind = 'blocked';
			statusLabel = activeBeat?.fromParticipantId === p.id ? 'Pushback' : 'Revising';
			isActive = true;
			rank = 0;
		} else if (isSpotlight) {
			statusKind = p.isVerifier && activeBeat?.phase === 'review' ? 'verifying' : 'working';
			statusLabel = statusKind === 'verifying' ? 'Reviewing Work' : 'Working';
			isActive = true;
			rank = 0;
		} else if (isSliceInFlight) {
			statusKind = 'working';
			statusLabel = ownedSlice.status === 'revising' ? 'Revising' : 'Working';
			isActive = true;
			rank = 1;
		} else if (ownedSlice?.status === 'verified' || ownedSlice?.status === 'shipped') {
			statusKind = 'recent';
			statusLabel = 'Done · Passed';
			isActive = false;
			rank = 2;
		} else if (soFar > 0) {
			statusKind = 'recent';
			statusLabel = 'Recent';
			isActive = false;
			rank = 2;
		}

		rankById.set(p.id, rank);

		return {
			...p,
			isActive,
			statusKind,
			statusLabel,
			actionCount: soFar,
			effortWeight:
				visibleTotalCrewActions > 0
					? Math.round((soFar / visibleTotalCrewActions) * 1000) / 1000
					: 0,
			tokensTotal: Math.round(p.tokensTotal * scale),
			vvProduced: Math.round(p.vvProduced * scale),
			latestVerb: latestVerbByParticipant.get(p.id) ?? null,
		};
	});

	const capped = orderAndCapParticipants(updatedAllParticipants, rankById);
	const workload = buildWorkloadShares(visibleBeats, model.allParticipants, metricScale);

	return {
		...model,
		currentAct,
		currentPhase,
		pushbackCount,
		verifiedSliceCount,
		participants: capped.participants,
		allParticipants: capped.allParticipants,
		overflowParticipants: capped.overflowParticipants,
		overflowCount: capped.overflowCount,
		slices,
		beats: visibleBeats,
		replayBeatCount: count,
		activeBeat,
		workloadShares: workload.workloadShares,
		hasTokenOrVvMetrics: workload.hasTokenOrVvMetrics,
		totalActionCount: workload.totalActionCount,
		totalTokens: workload.totalTokens,
		totalVvProduced: workload.totalVvProduced,
	};
}
