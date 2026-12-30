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
import { reportedInputTokens } from '../../../shared/modelUsage';
import { getBasename, truncateAtWordBoundary } from '../../../shared/formatters';
import type { ThoughtBuffer } from '../../stores/thoughtStreamStore';
import { getPersonaInitials, getPersonaSubtitle, sanitizeBoardDisplayText } from './crewTheme';
import {
	detectSessionOperatingPersonas,
	extractSessionUnifiedToolInvocations,
	extractTabCurrentTask,
	type SessionPromptRun,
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
	/** Parent slice ID when this work unit was split out as a sub-slice (e.g. `S1` -> `S1.1`). */
	parentSliceId?: string | null;
	/** True when this slice represents a sub-slice decomposed from a parent work box. */
	isSubSlice?: boolean;
	/** Current holder station (`participantId` or `'pedestal'` once delivered) for end-to-end visual tracking. */
	holderParticipantId?: string | null;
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
	/**
	 * Optional focused prompt run (either the currently processing live prompt OR a
	 * user-selected previous prompt). When provided, the choreography scopes beats,
	 * mission header, and active status strictly to that prompt run instead of showing
	 * an older completed FlashMob board.
	 */
	promptRun?: SessionPromptRun | null;
	/** Optional clock override (epoch ms) for deterministic live-working beat timestamps. */
	nowMs?: number;
}

export interface IsBoardHistoricalArgs {
	graph: CrewGraphModel | null;
	activeTask: CrewTaskSession | null;
	session?: Session | null;
	livePromptRun?: SessionPromptRun | null;
}

/**
 * Determine whether a loaded FlashMob board should be treated as historical relative to
 * the currently viewed Maestro session or live prompt run so stale, failed, unattached,
 * or cross-session boards never hijack an active session's live prompt.
 */
export function isBoardHistorical(args: IsBoardHistoricalArgs): boolean {
	const { graph, activeTask, session, livePromptRun } = args;
	if (!graph || graph.sequenceSteps.length === 0) {
		return false;
	}
	if (!activeTask) {
		return true;
	}
	if (
		activeTask.status === 'completed' ||
		activeTask.status === 'failed' ||
		(typeof activeTask.endedAtMs === 'number' && Number.isFinite(activeTask.endedAtMs))
	) {
		return true;
	}
	if (graph.taskId && activeTask.taskId && graph.taskId !== activeTask.taskId) {
		return true;
	}
	const targetSessionId = livePromptRun?.sessionId ?? session?.id ?? null;
	if (targetSessionId && activeTask.maestroSessionId) {
		if (activeTask.maestroSessionId !== targetSessionId) {
			return true;
		}
	} else if (session && !activeTask.maestroSessionId && activeTask.workspaceLabel) {
		const sessionRoot = session.projectRoot || session.cwd || '';
		const sessionBase = sessionRoot ? getBasename(sessionRoot).trim().toLowerCase() : '';
		const taskLabel = activeTask.workspaceLabel.trim().toLowerCase();
		if (sessionBase && taskLabel && sessionBase !== taskLabel) {
			return true;
		}
	}
	return false;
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

/**
 * Resolve which real team persona wears the FlashMob `monitor` (wave-watchdog) role
 * so `monitor` never spawns a synthetic `"MO"` standalone character.
 * Priority: explicit persona on the monitor node -> PaceMaker (if on team) -> run Coordinator -> HeadHoncho.
 */
export function resolveMonitorRoleOwnerPersonaId(
	graph: CrewGraphModel | null,
	rosterById?: ReadonlyMap<string, CrewPersonaProfile>
): string {
	const nodes = graph?.nodes ?? [];
	const explicitMonitorPersona = nodes
		.find((n) => n.kind === 'monitor' && n.personaId && n.personaId.trim().length > 0)
		?.personaId?.trim()
		.toLowerCase();
	if (explicitMonitorPersona) return explicitMonitorPersona;

	const hasPaceMakerOnTeam = nodes.some((n) => n.personaId?.trim().toLowerCase() === 'pacemaker');
	if (hasPaceMakerOnTeam) return 'pacemaker';

	const coordinatorPersona = nodes
		.find((n) => n.kind === 'coordinator' && n.personaId && n.personaId.trim().length > 0)
		?.personaId?.trim()
		.toLowerCase();
	if (coordinatorPersona) return coordinatorPersona;

	if (rosterById?.has('headhoncho')) return 'headhoncho';
	return 'headhoncho';
}

function resolveParticipantRef(
	rawNodeId: string,
	graphNodeById: ReadonlyMap<string, CrewGraphNode>,
	rosterById: ReadonlyMap<string, CrewPersonaProfile>,
	monitorOwnerPersonaId: string = 'headhoncho'
): {
	participantId: string;
	personaId: string | null;
	displayName: string;
	isUser: boolean;
	isBroadcast: boolean;
} {
	const cleaned = sanitizeBoardDisplayText(rawNodeId).trim();
	const lower = cleaned.toLowerCase();
	if (lower === 'user' || lower === 'human' || lower === 'sponsor') {
		return {
			participantId: 'user',
			personaId: null,
			displayName: 'You',
			isUser: true,
			isBroadcast: false,
		};
	}
	if (
		!lower ||
		lower === 'all' ||
		lower === 'everyone' ||
		lower === 'board' ||
		lower === 'crew' ||
		lower === '*'
	) {
		return {
			participantId: 'all',
			personaId: null,
			displayName: 'All Crew',
			isUser: false,
			isBroadcast: true,
		};
	}

	const node = graphNodeById.get(lower);
	if (node) {
		const rawPersonaId = node.personaId?.trim().toLowerCase() ?? null;
		const personaId =
			rawPersonaId ??
			(node.kind === 'monitor'
				? monitorOwnerPersonaId
				: node.kind === 'coordinator'
					? 'headhoncho'
					: null);
		const profile = personaId ? rosterById.get(personaId) : undefined;
		const builtin = personaId ? BUILTIN_BY_ID.get(personaId) : undefined;
		return {
			participantId: personaId ?? `node:${node.id.toLowerCase()}`,
			personaId,
			displayName: sanitizeBoardDisplayText(
				profile?.displayName ?? builtin?.displayName ?? node.displayName
			),
			isUser: false,
			isBroadcast: false,
		};
	}

	if (lower === 'monitor') {
		const profile = rosterById.get(monitorOwnerPersonaId);
		const builtin = BUILTIN_BY_ID.get(monitorOwnerPersonaId);
		return {
			participantId: monitorOwnerPersonaId,
			personaId: monitorOwnerPersonaId,
			displayName: sanitizeBoardDisplayText(
				profile?.displayName ?? builtin?.displayName ?? 'HeadHoncho'
			),
			isUser: false,
			isBroadcast: false,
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
			isBroadcast: false,
		};
	}

	const profile = rosterById.get(lower);
	if (profile) {
		return {
			participantId: profile.id.toLowerCase(),
			personaId: profile.id.toLowerCase(),
			displayName: sanitizeBoardDisplayText(profile.displayName),
			isUser: false,
			isBroadcast: false,
		};
	}

	const builtin = BUILTIN_BY_ID.get(lower);
	if (builtin) {
		return {
			participantId: builtin.id.toLowerCase(),
			personaId: builtin.id.toLowerCase(),
			displayName: sanitizeBoardDisplayText(builtin.displayName),
			isUser: false,
			isBroadcast: false,
		};
	}

	return {
		participantId: lower || 'shared',
		personaId: lower || null,
		displayName: cleaned || 'Crew',
		isUser: false,
		isBroadcast: false,
	};
}

const SECOND_PERSON_BRIEF_RE =
	/^You are\s+([A-Za-z0-9_-]+)(?:\s*\(([^)]+)\))?(?:\s+in\s+flashmob\s+[^\s.]+)?\.?\s*(.*)$/i;

/**
 * Rewrite second-person FlashMob brief boilerplate ("You are NeckBeard (implement)...")
 * into natural third-person narration ("NeckBeard is working..." / "RainMaker hands work to NeckBeard...").
 */
export function stripSecondPersonBriefPrefix(raw: string): {
	wasSecondPerson: boolean;
	targetName: string | null;
	role: string | null;
	goal: string;
} {
	const cleaned = sanitizeBoardDisplayText(raw).trim();
	const m = cleaned.match(SECOND_PERSON_BRIEF_RE);
	if (!m) {
		const goalOnly = cleaned.replace(/^Goal:\s*/i, '').trim();
		return {
			wasSecondPerson: false,
			targetName: null,
			role: null,
			goal: goalOnly,
		};
	}
	const rest = (m[3] ?? '').replace(/^Goal:\s*/i, '').trim();
	return {
		wasSecondPerson: true,
		targetName: m[1] ?? null,
		role: m[2]?.trim() ?? null,
		goal: rest,
	};
}

function classifySequenceStep(
	step: CrewSequenceStep,
	fromPersonaId: string | null,
	fromIsUser: boolean,
	toIsUser: boolean,
	hasPriorPushback: boolean,
	profileGate: string | null,
	context: {
		fromIsCoordinator?: boolean;
		toIsCoordinator?: boolean;
		sameActor?: boolean;
	} = {}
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

	// 4B. Coordinator handing out a task brief directly to a specialist (or working on own slice)
	if (
		step.kind === 'brief' &&
		context.fromIsCoordinator &&
		!toIsUser &&
		step.toNodeId.toLowerCase() !== 'all'
	) {
		if (context.sameActor) {
			return {
				phase: 'execute',
				act: 4,
				actionType: 'tool',
				status: 'running',
				verb: 'Working',
				gateStamp: null,
			};
		}
		return {
			phase: 'handoff',
			act: 3,
			actionType: 'board',
			status: 'completed',
			verb: 'Handed Off Work',
			gateStamp: null,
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

	// 7B. Specialist returning completed work to Coordinator's desk
	if (
		step.kind === 'handoff' &&
		context.toIsCoordinator &&
		!context.sameActor &&
		!fromIsUser &&
		!toIsUser
	) {
		return {
			phase: 'handoff',
			act: 4,
			actionType: 'board',
			status: step.verdict === 'pass' ? 'verified' : 'completed',
			verb: 'Returned Completed Work',
			gateStamp:
				step.verdict === 'pass'
					? ((fromPersonaId ? DEFAULT_GATE_STAMPS[fromPersonaId] : null) ?? profileGate)
					: null,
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
	const match = /\b(S\d+(?:\.\d+)*(?:[a-z])?)\b/i.exec(text);
	if (match) {
		const candidate = match[1].toUpperCase();
		if (slices.some((s) => s.id.toUpperCase() === candidate)) {
			return candidate;
		}
	}
	return null;
}

function parseExplicitParentSliceId(sliceId: string): string | null {
	const trimmed = sliceId.trim();
	const dotted = /^(S\d+(?:\.\d+)*)\.\d+$/i.exec(trimmed);
	if (dotted) return dotted[1].toUpperCase();
	const letter = /^(S\d+)[A-Z]$/i.exec(trimmed);
	return letter ? letter[1].toUpperCase() : null;
}

function pathIsUnderParent(childPath: string, parentPath: string): boolean {
	const c = normalizePathForMatch(childPath);
	const p = normalizePathForMatch(parentPath);
	if (!c || !p || c === p) return false;
	return c.startsWith(`${p}/`);
}

function computePromptRunSliceStatus(
	participant: CrewChoreographyParticipant,
	pTools: readonly SessionUnifiedToolInvocation[],
	isLive: boolean
): CrewChoreographySliceStatus {
	const hasFailed = pTools.some((t) => t.status === 'failed');
	const hasRunning = pTools.some((t) => t.status === 'running') || isLive;
	const hasDone = pTools.length > 0 && pTools.every((t) => t.status === 'completed') && !isLive;
	if (hasFailed) return 'pushback';
	if (hasDone) return 'verified';
	if (hasRunning) return participant.isVerifier ? 'in_review' : 'in_flight';
	return 'queued';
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

	interface InternalSliceEntry {
		slice: CrewChoreographySlice;
		hasExplicitId: boolean;
		explicitParentId: string | null;
		parentEntry: InternalSliceEntry | null;
	}

	const entries: InternalSliceEntry[] = fallbackWorkers.map((node, idx) => {
		const roleClean = sanitizeBoardDisplayText(node.role);
		const explicitSliceMatch = /\b(S\d+(?:\.\d+)*(?:[a-z])?)\b/i.exec(roleClean);
		const sliceId = explicitSliceMatch ? explicitSliceMatch[1].toUpperCase() : `S${idx + 1}`;
		const explicitParent = parseExplicitParentSliceId(sliceId);
		const labelWithoutPrefix = roleClean
			.replace(/^S\d+(?:\.\d+)*(?:[a-z])?\s*[:-]?\s*/i, '')
			.trim();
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
			slice: {
				id: sliceId,
				label,
				ownerPersonaId,
				ownerParticipantId: ownerPersonaId ?? `node:${node.id.toLowerCase()}`,
				ownerNodeId: node.id,
				verifierPersonaId: matchingVerifier?.personaId?.toLowerCase() ?? null,
				ownedPaths: node.ownedPaths.map((p) => sanitizeBoardDisplayText(p)),
				status: mapNodeToSliceStatus(node.status, runShipped),
				reviewRounds: node.reviewRounds,
				parentSliceId: explicitParent,
				isSubSlice: Boolean(explicitParent),
				holderParticipantId: null,
			},
			hasExplicitId: Boolean(explicitSliceMatch),
			explicitParentId: explicitParent,
			parentEntry: null,
		};
	});

	const entryByOriginalId = new Map<string, InternalSliceEntry>();
	const entryByNodeId = new Map<string, InternalSliceEntry>();
	for (const entry of entries) {
		const upperId = entry.slice.id.toUpperCase();
		if (!entryByOriginalId.has(upperId)) {
			entryByOriginalId.set(upperId, entry);
		}
		if (entry.slice.ownerNodeId && !entryByNodeId.has(entry.slice.ownerNodeId.toLowerCase())) {
			entryByNodeId.set(entry.slice.ownerNodeId.toLowerCase(), entry);
		}
		if (
			entry.slice.ownerParticipantId &&
			!entryByNodeId.has(entry.slice.ownerParticipantId.toLowerCase())
		) {
			entryByNodeId.set(entry.slice.ownerParticipantId.toLowerCase(), entry);
		}
	}

	const wouldCreateEntryCycle = (
		child: InternalSliceEntry,
		candidateParent: InternalSliceEntry
	): boolean => {
		const visited = new Set<InternalSliceEntry>([child]);
		let curr: InternalSliceEntry | null = candidateParent;
		while (curr !== null) {
			if (visited.has(curr)) return true;
			visited.add(curr);
			curr = curr.parentEntry;
		}
		return false;
	};

	// Link explicit parentSliceId references first (cycle-safe across full ancestor chain)
	for (const entry of entries) {
		if (!entry.explicitParentId) continue;
		const parent = entryByOriginalId.get(entry.explicitParentId);
		if (parent && parent !== entry && !wouldCreateEntryCycle(entry, parent)) {
			entry.parentEntry = parent;
		}
	}

	// Detect implicit sub-slices created via specialist-to-specialist sub-delegation
	const nodeById = new Map(graph.nodes.map((n) => [n.id.toLowerCase(), n]));
	for (const step of sortedSteps) {
		if (step.kind !== 'brief' && step.kind !== 'owns_slice' && step.kind !== 'handoff') continue;
		const fromKey = step.fromNodeId.toLowerCase();
		const toKey = step.toNodeId.toLowerCase();
		if (fromKey === 'coordinator' || fromKey === 'headhoncho' || fromKey === toKey) continue;
		const parentEntry = entryByNodeId.get(fromKey);
		const childEntry = entryByNodeId.get(toKey);
		if (
			parentEntry &&
			childEntry &&
			parentEntry !== childEntry &&
			!childEntry.parentEntry &&
			!childEntry.explicitParentId &&
			!wouldCreateEntryCycle(childEntry, parentEntry)
		) {
			childEntry.parentEntry = parentEntry;
		}
	}

	// Also detect child-wave slices whose owned paths are strict sub-paths of an earlier-wave parent slice
	for (const child of entries) {
		if (child.parentEntry || child.explicitParentId || child.slice.ownedPaths.length === 0) {
			continue;
		}
		const childNode = child.slice.ownerNodeId
			? nodeById.get(child.slice.ownerNodeId.toLowerCase())
			: null;
		for (const candidate of entries) {
			if (candidate === child || wouldCreateEntryCycle(child, candidate)) continue;
			if (candidate.slice.ownedPaths.length === 0) continue;
			const parentNode = candidate.slice.ownerNodeId
				? nodeById.get(candidate.slice.ownerNodeId.toLowerCase())
				: null;
			if (childNode && parentNode && childNode.waveNumber <= parentNode.waveNumber) continue;
			const isSubPath = child.slice.ownedPaths.some((cp) =>
				candidate.slice.ownedPaths.some((pp) => pathIsUnderParent(cp, pp))
			);
			if (isSubPath) {
				child.parentEntry = candidate;
				break;
			}
		}
	}

	// Defensive ancestor-chain cycle break pass (guarantees DAG invariant)
	for (const entry of entries) {
		const visited = new Set<InternalSliceEntry>([entry]);
		let curr = entry;
		while (curr.parentEntry !== null) {
			if (visited.has(curr.parentEntry)) {
				curr.parentEntry = null;
				break;
			}
			visited.add(curr.parentEntry);
			curr = curr.parentEntry;
		}
	}

	// Order parents before children so multi-level sub-slice renames always resolve final parent IDs
	const visitState = new Map<InternalSliceEntry, 0 | 1 | 2>();
	const topoOrdered: InternalSliceEntry[] = [];
	const visitTopo = (entry: InternalSliceEntry) => {
		const state = visitState.get(entry) ?? 0;
		if (state === 2) return;
		if (state === 1) {
			entry.parentEntry = null;
			return;
		}
		visitState.set(entry, 1);
		if (entry.parentEntry) {
			visitTopo(entry.parentEntry);
		}
		visitState.set(entry, 2);
		topoOrdered.push(entry);
	};
	for (const entry of entries) {
		visitTopo(entry);
	}

	// Assign unique, collision-free slice and sub-slice IDs
	const usedFinalIds = new Set<string>();
	const subCountByParent = new Map<string, number>();
	let nextRootNum = 1;

	const allocateSubId = (parentId: string): string => {
		let nextNum = (subCountByParent.get(parentId) ?? 0) + 1;
		while (usedFinalIds.has(`${parentId}.${nextNum}`.toUpperCase())) {
			nextNum += 1;
		}
		subCountByParent.set(parentId, nextNum);
		const candidate = `${parentId}.${nextNum}`;
		usedFinalIds.add(candidate.toUpperCase());
		return candidate;
	};

	const allocateRootId = (): string => {
		while (usedFinalIds.has(`S${nextRootNum}`)) {
			nextRootNum += 1;
		}
		const candidate = `S${nextRootNum}`;
		nextRootNum += 1;
		usedFinalIds.add(candidate);
		return candidate;
	};

	// Pass 1: finalize root slices (no internal parentEntry) so explicit top-level IDs claim their slots first
	for (const entry of topoOrdered) {
		if (entry.parentEntry) continue;
		entry.slice.parentSliceId = entry.explicitParentId;
		entry.slice.isSubSlice = Boolean(entry.explicitParentId);
		const upper = entry.slice.id.toUpperCase();
		if (entry.hasExplicitId && !usedFinalIds.has(upper)) {
			usedFinalIds.add(upper);
		} else if (!entry.hasExplicitId && !usedFinalIds.has(upper)) {
			usedFinalIds.add(upper);
		} else if (entry.explicitParentId) {
			entry.slice.id = allocateSubId(entry.explicitParentId);
		} else {
			entry.slice.id = allocateRootId();
		}
	}

	// Pass 2: finalize child slices in topological order (parents already finalized)
	for (const entry of topoOrdered) {
		if (!entry.parentEntry) continue;
		const parentFinalId = entry.parentEntry.slice.id;
		entry.slice.parentSliceId = parentFinalId;
		entry.slice.isSubSlice = true;
		const upper = entry.slice.id.toUpperCase();
		const explicitParentMatches =
			entry.hasExplicitId &&
			parseExplicitParentSliceId(entry.slice.id) === parentFinalId.toUpperCase();
		if (explicitParentMatches && !usedFinalIds.has(upper)) {
			usedFinalIds.add(upper);
		} else {
			entry.slice.id = allocateSubId(parentFinalId);
		}
	}

	return entries.map((e) => e.slice);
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
	const { session, allSessions, thoughtBuffers, roster, activeTask, graph, promptRun, nowMs } =
		args;
	const getNowMs = (): number =>
		typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
	const isFocusedPromptRun = Boolean(promptRun);
	const effectiveGraph = isFocusedPromptRun ? null : graph;
	const targetSessions: readonly Session[] = session ? [session] : (allSessions ?? []);
	const rosterById = new Map(roster.map((p) => [p.id.toLowerCase(), p]));
	const graphNodeById = new Map<string, CrewGraphNode>();
	for (const node of effectiveGraph?.nodes ?? []) {
		graphNodeById.set(node.id.toLowerCase(), node);
		if (node.personaId) {
			graphNodeById.set(node.personaId.toLowerCase(), node);
		}
	}

	// 1. Deterministically sort FlashMob board.md sequenceSteps strictly by postNumber ?? stepIndex
	//    (NEVER by timestampMs, which is null on timeless board.md posts).
	const sortedBoardSteps: CrewSequenceStep[] = [...(effectiveGraph?.sequenceSteps ?? [])].sort(
		(a, b) => {
			const aKey = a.postNumber ?? a.stepIndex;
			const bKey = b.postNumber ?? b.stepIndex;
			if (aKey !== bKey) return aKey - bKey;
			return a.stepIndex - b.stepIndex;
		}
	);

	// 2. Collect attributed live tool invocations across target session(s) (or focused prompt run)
	const liveTools = promptRun
		? promptRun.toolInvocations
		: extractSessionUnifiedToolInvocations({
				session,
				allSessions,
				thoughtBuffers,
				roster,
				graph: effectiveGraph,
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
	let fallbackSoloTask: string | null = promptRun?.promptText ?? null;
	let fallbackSoloSessionName: string | null = promptRun?.sessionName ?? null;
	const hasGraphData = Boolean(
		effectiveGraph && (effectiveGraph.nodes.length > 0 || effectiveGraph.sequenceSteps.length > 0)
	);
	const hasCrewWorkspaceContext = Boolean(
		hasGraphData ||
		(graph?.nodes.length ?? 0) > 0 ||
		(activeTask?.engagedPersonaIds?.length ?? 0) > 0
	);
	const liveVerifierPersonaIds = new Set<string>(
		(promptRun?.verifierPersonaIds ?? []).map((id) => id.toLowerCase())
	);
	for (const inv of liveTools) {
		if (inv.isVerifierRole && inv.personaId) {
			liveVerifierPersonaIds.add(inv.personaId.toLowerCase());
		}
	}
	const monitorOwnerPersonaId = resolveMonitorRoleOwnerPersonaId(effectiveGraph, rosterById);
	const promptRunPersonaSet = new Set<string>();
	if (promptRun) {
		for (const rawPid of promptRun.personaIds) {
			promptRunPersonaSet.add(rawPid.toLowerCase());
		}
		for (const inv of liveTools) {
			if (inv.personaId) promptRunPersonaSet.add(inv.personaId.toLowerCase());
			if (inv.subagentTargetPersonaId) {
				promptRunPersonaSet.add(inv.subagentTargetPersonaId.toLowerCase());
			}
		}
	}

	for (const s of targetSessions) {
		if (promptRun && s.id !== promptRun.sessionId) continue;
		const buffer = thoughtBuffers[s.id];
		const allTabs = getInspectableTabs(s);
		const tabs = promptRun ? allTabs.filter((t) => t.id === promptRun.tabId) : allTabs;
		const tabById = new Map(tabs.map((t) => [t.id, t]));
		const operating = detectSessionOperatingPersonas(s, buffer, roster).filter((op) => {
			if (!promptRun) return true;
			if (op.tabId !== promptRun.tabId) return false;
			return promptRun.isLive || promptRunPersonaSet.has(op.personaId.toLowerCase());
		});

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
				? reportedInputTokens(tab.turnProvider ?? s.toolType, tab.usageStats) +
					(tab.usageStats?.outputTokens ?? 0)
				: 0;
			const isBusy = promptRun
				? promptRun.isLive && Boolean(op.isWorking || tab?.state === 'busy')
				: Boolean(op.isWorking || tab?.state === 'busy');
			const hasErr = promptRun
				? promptRun.isLive && Boolean(tab?.agentError)
				: Boolean(tab?.agentError);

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
					isVerifier: pid === 'edgelord' || liveVerifierPersonaIds.has(pid),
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
		// Only materialize `tab:<id>` as a standalone character in solo mode (no FlashMob graph);
		// during a FlashMob run, the host chat tab (e.g. "Analyze Crew Flashmob") is NOT a separate agent.
		for (let idx = 0; idx < tabs.length; idx += 1) {
			const tab = tabs[idx];
			if (coveredTabKeys.has(`${s.id}:${tab.id}`)) continue;
			const tabTask = extractTabCurrentTask(tab, 180);
			const hasTools = liveTools.some((t) => t.sessionId === s.id && t.tabId === tab.id);
			const isBusy = promptRun ? promptRun.isLive : tab.state === 'busy';
			const hasErr = promptRun
				? promptRun.isLive && Boolean(tab.agentError)
				: Boolean(tab.agentError);
			if (!isBusy && !hasErr && !hasTools && !tabTask) continue;

			if (!fallbackSoloTask && tabTask) fallbackSoloTask = tabTask;
			if (!fallbackSoloSessionName) fallbackSoloSessionName = sanitizeBoardDisplayText(s.name);
			if (
				hasGraphData ||
				hasCrewWorkspaceContext ||
				Array.from(participantMap.values()).some((p) => p.personaId !== null)
			) {
				continue;
			}

			const tabName = sanitizeBoardDisplayText(
				tab.name || (idx === 0 ? s.name || 'Main Agent' : `Agent Tab ${idx + 1}`)
			);
			const providerLabel = getAgentDisplayName(tab.turnProvider ?? s.toolType);
			const modelLabel = tab.turnModel ?? tab.customModel ?? null;
			const tabTokens =
				reportedInputTokens(tab.turnProvider ?? s.toolType, tab.usageStats) +
				(tab.usageStats?.outputTokens ?? 0);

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

	// 4. Merge FlashMob Graph Nodes (folding monitor watchdog role onto a real team persona)
	for (const node of effectiveGraph?.nodes ?? []) {
		const rawPersonaId = node.personaId?.trim().toLowerCase() ?? null;
		const isUnboundMonitor = node.kind === 'monitor' && !rawPersonaId;
		const personaId =
			rawPersonaId ??
			(isUnboundMonitor
				? monitorOwnerPersonaId
				: node.kind === 'coordinator'
					? 'headhoncho'
					: null);
		const id = personaId ?? `node:${node.id.toLowerCase()}`;
		const profile = personaId ? rosterById.get(personaId) : undefined;
		const builtin = personaId ? BUILTIN_BY_ID.get(personaId) : undefined;
		const displayName = sanitizeBoardDisplayText(
			profile?.displayName ?? builtin?.displayName ?? node.displayName
		);
		const st = mapNodeToParticipantStatus(node);
		const baseSubtitle = sanitizeBoardDisplayText(
			profile ? getPersonaSubtitle(profile) : (builtin?.alterEgos[0]?.name ?? node.role)
		);

		ensureParticipant(
			id,
			{
				personaId,
				displayName,
				subtitle: isUnboundMonitor ? `${baseSubtitle} · Monitor` : baseSubtitle,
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
			isUnboundMonitor ? 3 : st.rank
		);
		if (isUnboundMonitor) {
			const assigned = participantMap.get(id);
			if (assigned && !assigned.subtitle.toLowerCase().includes('monitor')) {
				assigned.subtitle = `${assigned.subtitle} · Monitor`;
			}
		}
	}

	// 5. Ensure any persona referenced only in board sequenceSteps or live tool attribution exists
	for (const step of sortedBoardSteps) {
		for (const rawId of [step.fromNodeId, step.toNodeId]) {
			const ref = resolveParticipantRef(rawId, graphNodeById, rosterById, monitorOwnerPersonaId);
			if (ref.isUser || ref.isBroadcast || participantMap.has(ref.participantId)) continue;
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
				isVerifier: pid === 'edgelord' || liveVerifierPersonaIds.has(pid),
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

	// 5b. When focusing a specific prompt run (live processing prompt or previous prompt),
	// ensure every persona mentioned in that prompt turn is seated on the stage.
	if (promptRun) {
		for (const rawPid of promptRun.personaIds) {
			const pid = rawPid.toLowerCase();
			if (participantMap.has(pid)) continue;
			const profile = rosterById.get(pid);
			const builtin = BUILTIN_BY_ID.get(pid);
			const displayName = sanitizeBoardDisplayText(
				profile?.displayName ?? builtin?.displayName ?? rawPid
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
					isActive: promptRun.isLive,
					isCoordinator: pid === 'headhoncho',
					isVerifier: pid === 'edgelord' || liveVerifierPersonaIds.has(pid),
					statusKind: promptRun.isLive ? 'working' : 'recent',
					statusLabel: promptRun.isLive ? 'Working' : 'Recent',
					tokensTotal: 0,
					vvProduced: 0,
					ownedPaths: [],
					sliceId: null,
					gateStamp: DEFAULT_GATE_STAMPS[pid] ?? profile?.gates?.[0] ?? null,
					reviewRounds: null,
					maxReviewRounds: null,
					sessionId: promptRun.sessionId,
					tabId: promptRun.tabId,
				},
				promptRun.isLive ? 0 : 2
			);
		}
		// If no persona or tab was materialized yet, seat HeadHoncho on Crew workspaces
		// (never a fake agent named after a chat tab like "Analyze Crew Flashmob") or the
		// active provider agent in pure non-Crew solo sessions.
		if (participantMap.size === 0) {
			if (hasCrewWorkspaceContext) {
				const hhProfile = rosterById.get('headhoncho');
				const hhBuiltin = BUILTIN_BY_ID.get('headhoncho');
				const hhDisplay = sanitizeBoardDisplayText(
					hhProfile?.displayName ?? hhBuiltin?.displayName ?? 'HeadHoncho'
				);
				ensureParticipant(
					'headhoncho',
					{
						personaId: 'headhoncho',
						displayName: hhDisplay,
						subtitle: sanitizeBoardDisplayText(
							hhProfile
								? getPersonaSubtitle(hhProfile)
								: (hhBuiltin?.alterEgos[0]?.name ?? 'Chief of Staff')
						),
						mono: getPersonaInitials(hhDisplay),
						squad: hhProfile?.squad ?? hhBuiltin?.squad ?? 'governance',
						roleSummary: sanitizeBoardDisplayText(
							hhProfile?.roleSummary ??
								hhBuiltin?.roleSummary ??
								'Coordinates Crew work and delegates tasks to specialists'
						),
						avatarDataUrl: hhProfile?.avatarDataUrl ?? null,
						isActive: promptRun.isLive,
						isCoordinator: true,
						isVerifier: false,
						statusKind: promptRun.isLive ? 'working' : 'recent',
						statusLabel: promptRun.isLive ? 'Working' : 'Recent',
						tokensTotal: 0,
						vvProduced: 0,
						ownedPaths: [],
						sliceId: null,
						gateStamp: DEFAULT_GATE_STAMPS.headhoncho ?? hhProfile?.gates?.[0] ?? null,
						reviewRounds: null,
						maxReviewRounds: null,
						sessionId: promptRun.sessionId,
						tabId: promptRun.tabId,
					},
					promptRun.isLive ? 0 : 2
				);
			} else {
				const sourceSession =
					targetSessions.find((s) => s.id === promptRun.sessionId) ?? session ?? null;
				const sourceTab = sourceSession?.aiTabs?.find((t) => t.id === promptRun.tabId) ?? null;
				const providerDisplay = sourceSession
					? getAgentDisplayName(sourceTab?.turnProvider ?? sourceSession.toolType)
					: sanitizeBoardDisplayText(promptRun.sessionName || 'Session Agent');
				ensureParticipant(
					`tab:${promptRun.tabId}`,
					{
						personaId: null,
						displayName: providerDisplay,
						subtitle: promptRun.isLive ? 'Processing live prompt' : 'Previous prompt',
						mono: getPersonaInitials(providerDisplay),
						squad: 'Session Agent',
						roleSummary: `Live session agent (${promptRun.sessionName})`,
						avatarDataUrl: null,
						isActive: promptRun.isLive,
						isCoordinator: false,
						isVerifier: false,
						statusKind: promptRun.isLive ? 'working' : 'recent',
						statusLabel: promptRun.isLive ? 'Working' : 'Recent',
						tokensTotal: 0,
						vvProduced: 0,
						ownedPaths: [],
						sliceId: null,
						gateStamp: null,
						reviewRounds: null,
						maxReviewRounds: null,
						sessionId: promptRun.sessionId,
						tabId: promptRun.tabId,
					},
					promptRun.isLive ? 0 : 2
				);
			}
		}
	}

	// 5c. Remove any synthetic `tab:<id>` placeholder for a tab that now has a detected Crew persona,
	// and ensure HeadHoncho holds the Coordinator/Conductor seat during focused Crew prompt runs or
	// Crew workspace runs whenever specialists/verifiers are orchestrated without an explicit Coordinator.
	const crewTabIds = new Set<string>();
	for (const p of participantMap.values()) {
		if (p.personaId !== null && p.tabId) {
			crewTabIds.add(p.tabId);
		}
	}
	for (const [id, p] of Array.from(participantMap.entries())) {
		if (id.startsWith('tab:') && p.personaId === null && p.tabId && crewTabIds.has(p.tabId)) {
			participantMap.delete(id);
			rankById.delete(id);
		}
	}

	const crewParticipantsSoFar = Array.from(participantMap.values()).filter(
		(p) => p.personaId !== null
	);
	const hasCoordinatorAlready = Array.from(participantMap.values()).some((p) => p.isCoordinator);
	const hasHostOrchestration =
		liveTools.some((t) => !t.personaId) ||
		liveTools.some((t) => Boolean(t.isSubagentSpawn || t.parentToolUseId)) ||
		liveVerifierPersonaIds.size > 0 ||
		crewParticipantsSoFar.length >= 2;
	if (
		(isFocusedPromptRun || hasCrewWorkspaceContext) &&
		crewParticipantsSoFar.length > 0 &&
		!hasCoordinatorAlready &&
		hasHostOrchestration
	) {
		const hhProfile = rosterById.get('headhoncho');
		const hhBuiltin = BUILTIN_BY_ID.get('headhoncho');
		const hhDisplay = sanitizeBoardDisplayText(
			hhProfile?.displayName ?? hhBuiltin?.displayName ?? 'HeadHoncho'
		);
		const hhBusy = Boolean(
			promptRun?.isLive || liveTools.some((t) => !t.personaId && t.status === 'running')
		);
		ensureParticipant(
			'headhoncho',
			{
				personaId: 'headhoncho',
				displayName: hhDisplay,
				subtitle: sanitizeBoardDisplayText(
					hhProfile
						? getPersonaSubtitle(hhProfile)
						: (hhBuiltin?.alterEgos[0]?.name ?? 'Chief of Staff')
				),
				mono: getPersonaInitials(hhDisplay),
				squad: hhProfile?.squad ?? hhBuiltin?.squad ?? 'governance',
				roleSummary: sanitizeBoardDisplayText(
					hhProfile?.roleSummary ??
						hhBuiltin?.roleSummary ??
						'Coordinates Crew work, delegates slices, and integrates verified findings'
				),
				avatarDataUrl: hhProfile?.avatarDataUrl ?? null,
				isActive: hhBusy,
				isCoordinator: true,
				isVerifier: false,
				statusKind: hhBusy ? 'working' : 'recent',
				statusLabel: hhBusy ? 'Working' : 'Recent',
				tokensTotal: 0,
				vvProduced: 0,
				ownedPaths: [],
				sliceId: null,
				gateStamp: DEFAULT_GATE_STAMPS.headhoncho ?? hhProfile?.gates?.[0] ?? null,
				reviewRounds: null,
				maxReviewRounds: null,
				sessionId: promptRun?.sessionId ?? session?.id ?? null,
				tabId: promptRun?.tabId ?? null,
			},
			hhBusy ? 0 : 1
		);
	}

	// 6. Determine cardinality mode (`empty`, `solo`, `flashmob`)
	const participantCount = participantMap.size;

	if (
		!isFocusedPromptRun &&
		!hasGraphData &&
		!activeTask &&
		participantCount === 0 &&
		liveTools.length === 0
	) {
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
		(isFocusedPromptRun || !activeTask || (activeTask.engagedPersonaIds?.length ?? 0) <= 1);
	const mode: CrewChoreographyMode = isSolo ? 'solo' : 'flashmob';

	// 7. Build slices
	const hasFinalShipStep = sortedBoardSteps.some(
		(s) =>
			s.toNodeId.toLowerCase() === 'user' ||
			(/VERIFIED SHIP|SHIPPED/i.test(s.summary) &&
				(s.fromNodeId.toLowerCase() === 'coordinator' ||
					s.fromNodeId.toLowerCase() === 'headhoncho'))
	);
	const runShipped = Boolean(
		!promptRun?.isLive && (activeTask?.status === 'completed' || hasFinalShipStep)
	);

	// Track nested subagent spawn parent map once so both prompt-run slice synthesis and toolBeats share it
	const coordinatorParticipantForSpawn =
		Array.from(participantMap.values()).find((p) => p.isCoordinator) ?? null;
	const spawnParentByTarget = new Map<string, string>();
	const wouldCreateSpawnCycle = (childId: string, candidateParentId: string): boolean => {
		const visited = new Set<string>([childId]);
		let curr: string | undefined = candidateParentId;
		while (curr !== undefined) {
			if (visited.has(curr)) return true;
			visited.add(curr);
			curr = spawnParentByTarget.get(curr);
		}
		return false;
	};
	for (const inv of liveTools) {
		if (!inv.isSubagentSpawn || !inv.subagentTargetPersonaId || !inv.parentToolUseId) continue;
		const normParentId = inv.parentToolUseId.replace(/^tool-/, '');
		const parentTool = liveTools.find(
			(candidate) => candidate.id.replace(/^tool-/, '') === normParentId
		);
		const targetPid = inv.subagentTargetPersonaId.toLowerCase();
		const parentPid =
			parentTool?.subagentTargetPersonaId?.toLowerCase() ??
			parentTool?.personaId?.toLowerCase() ??
			(inv.personaId && inv.personaId.toLowerCase() !== targetPid
				? inv.personaId.toLowerCase()
				: null);
		if (
			parentPid &&
			parentPid !== targetPid &&
			parentPid !== 'headhoncho' &&
			parentPid !== coordinatorParticipantForSpawn?.id &&
			!spawnParentByTarget.has(targetPid) &&
			!wouldCreateSpawnCycle(targetPid, parentPid)
		) {
			spawnParentByTarget.set(targetPid, parentPid);
		}
	}

	let slices: CrewChoreographySlice[];
	if (mode === 'solo') {
		const soloParticipant = Array.from(participantMap.values())[0] ?? null;
		const soloStatus: CrewChoreographySliceStatus =
			promptRun?.isLive || soloParticipant?.isActive
				? 'in_flight'
				: liveTools.some((t) => t.status === 'failed')
					? 'pushback'
					: liveTools.length > 0 || Boolean(promptRun?.latestAssistant)
						? 'verified'
						: 'queued';
		const soloLabel = truncateAtWordBoundary(
			sanitizeBoardDisplayText(
				promptRun?.promptText ??
					fallbackSoloTask ??
					activeTask?.title ??
					soloParticipant?.displayName ??
					'Active Task'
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
				holderParticipantId: soloStatus === 'verified' ? 'pedestal' : (soloParticipant?.id ?? null),
			},
		];
		if (soloParticipant) {
			soloParticipant.sliceId = 'S1';
		}
	} else {
		slices = buildGraphSlices(effectiveGraph, sortedBoardSteps, runShipped);
		// When focusing a live/previous prompt run with 2+ Crew personas (no FlashMob board graph),
		// synthesize honest tracked work slices from the dispatched specialists & nested subagents
		// so the Idea Cloud -> Slice Boxes -> Handoff -> Delivery visual works end-to-end.
		if (slices.length === 0) {
			const nonCoordinators = Array.from(participantMap.values()).filter((p) => !p.isCoordinator);
			const nonCoordById = new Map(nonCoordinators.map((p) => [p.id, p]));

			// Order non-coordinators topologically (parents before children) with cycle-safe visit states
			const visitState = new Map<string, 0 | 1 | 2>();
			const topoNonCoords: CrewChoreographyParticipant[] = [];
			const visitParticipant = (p: CrewChoreographyParticipant) => {
				const st = visitState.get(p.id) ?? 0;
				if (st === 2) return;
				if (st === 1) {
					spawnParentByTarget.delete(p.id);
					return;
				}
				visitState.set(p.id, 1);
				const parentOwnerId = spawnParentByTarget.get(p.id);
				const parentParticipant = parentOwnerId ? nonCoordById.get(parentOwnerId) : undefined;
				if (parentParticipant) {
					visitParticipant(parentParticipant);
				}
				visitState.set(p.id, 2);
				topoNonCoords.push(p);
			};
			for (const p of nonCoordinators) {
				visitParticipant(p);
			}

			const sliceIdByOwner = new Map<string, string>();
			const usedSliceIds = new Set<string>();
			const subCountByParent = new Map<string, number>();
			let topIdx = 0;

			for (const p of topoNonCoords) {
				const parentOwnerId = spawnParentByTarget.get(p.id) ?? null;
				const parentSliceId = parentOwnerId ? (sliceIdByOwner.get(parentOwnerId) ?? null) : null;

				let sid: string;
				if (parentSliceId) {
					let nextSub = (subCountByParent.get(parentSliceId) ?? 0) + 1;
					while (usedSliceIds.has(`${parentSliceId}.${nextSub}`.toUpperCase())) {
						nextSub += 1;
					}
					subCountByParent.set(parentSliceId, nextSub);
					sid = `${parentSliceId}.${nextSub}`;
				} else {
					topIdx += 1;
					while (usedSliceIds.has(`S${topIdx}`)) {
						topIdx += 1;
					}
					sid = `S${topIdx}`;
				}
				usedSliceIds.add(sid.toUpperCase());
				sliceIdByOwner.set(p.id, sid);

				const pTools = liveTools.filter(
					(t) =>
						t.personaId?.toLowerCase() === p.id || t.subagentTargetPersonaId?.toLowerCase() === p.id
				);
				const slStatus = computePromptRunSliceStatus(p, pTools, Boolean(promptRun?.isLive));
				const labelSource =
					pTools.find((t) => t.description)?.description ??
					pTools.find((t) => t.target)?.target ??
					p.roleSummary;

				slices.push({
					id: sid,
					label: truncateAtWordBoundary(sanitizeBoardDisplayText(labelSource), 42),
					ownerPersonaId: p.personaId,
					ownerParticipantId: p.id,
					ownerNodeId: null,
					verifierPersonaId: p.isVerifier ? p.personaId : null,
					ownedPaths: [],
					status: slStatus,
					reviewRounds: p.isVerifier ? 1 : 0,
					parentSliceId,
					isSubSlice: Boolean(parentSliceId),
					holderParticipantId: slStatus === 'verified' ? 'pedestal' : p.id,
				});
			}
		}

		for (const slice of slices) {
			const ownerKey = slice.ownerParticipantId;
			if (ownerKey && participantMap.has(ownerKey) && !participantMap.get(ownerKey)!.sliceId) {
				participantMap.get(ownerKey)!.sliceId = slice.id;
			}
		}
	}

	// 8. Build deterministic board beats
	const boardBeats: CrewChoreographyBeat[] = [];
	const seenPushbackSlices = new Set<string>();

	for (const step of sortedBoardSteps) {
		const fromRef = resolveParticipantRef(
			step.fromNodeId,
			graphNodeById,
			rosterById,
			monitorOwnerPersonaId
		);
		const toRef = resolveParticipantRef(
			step.toNodeId,
			graphNodeById,
			rosterById,
			monitorOwnerPersonaId
		);
		const rawSafeSummary = sanitizeBoardDisplayText(step.summary);
		const parsedBrief = stripSecondPersonBriefPrefix(rawSafeSummary);
		const safeWire = step.wireTag ? sanitizeBoardDisplayText(step.wireTag) : null;
		const profileGate = fromRef.personaId
			? (rosterById.get(fromRef.personaId)?.gates?.[0] ?? null)
			: null;

		const fromIsCoordinator =
			step.fromNodeId.toLowerCase() === 'coordinator' ||
			Boolean(participantMap.get(fromRef.participantId)?.isCoordinator);
		const toIsCoordinator =
			step.toNodeId.toLowerCase() === 'coordinator' ||
			Boolean(participantMap.get(toRef.participantId)?.isCoordinator);
		const sameActor = fromRef.participantId === toRef.participantId;
		const isCoordinatorWorkerBrief =
			step.kind === 'brief' &&
			step.fromNodeId.toLowerCase() === 'coordinator' &&
			step.toNodeId.toLowerCase() !== 'all' &&
			!toRef.isUser;
		const isReturnToCoordinator =
			step.kind === 'handoff' && toIsCoordinator && !sameActor && !fromRef.isUser && !toRef.isUser;

		let safeSummary = rawSafeSummary;
		if (isCoordinatorWorkerBrief) {
			const taskGoal = parsedBrief.goal;
			if (sameActor) {
				safeSummary = taskGoal
					? `${fromRef.displayName} is working: ${taskGoal}`
					: `${fromRef.displayName} is working on ${sanitizeBoardDisplayText(step.toNodeId)}`;
			} else {
				safeSummary = taskGoal
					? `${fromRef.displayName} hands work to ${toRef.displayName}: ${taskGoal}`
					: `${fromRef.displayName} hands work to ${toRef.displayName} (${parsedBrief.role || sanitizeBoardDisplayText(step.toNodeId)})`;
			}
		} else if (parsedBrief.wasSecondPerson) {
			const actorName = parsedBrief.targetName ?? toRef.displayName;
			safeSummary = parsedBrief.goal
				? `${actorName} is working: ${parsedBrief.goal}`
				: `${actorName} is working`;
		} else if (isReturnToCoordinator) {
			safeSummary = rawSafeSummary
				? `${fromRef.displayName} returns completed work to ${toRef.displayName}: ${rawSafeSummary}`
				: `${fromRef.displayName} returns completed work to ${toRef.displayName}`;
		}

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
			if (
				step.kind === 'owns_slice' ||
				step.kind === 'review_reject' ||
				step.kind === 'pushback' ||
				isCoordinatorWorkerBrief
			) {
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
			profileGate,
			{
				fromIsCoordinator,
				toIsCoordinator,
				sameActor,
			}
		);
		if (classified.phase === 'pushback' && sliceId) {
			seenPushbackSlices.add(sliceId);
		}

		const isHandoff =
			!toRef.isBroadcast &&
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
			fromPersonaId: fromRef.isBroadcast ? null : fromRef.personaId,
			fromParticipantId: fromRef.isBroadcast ? 'shared' : fromRef.participantId,
			fromDisplayName: fromRef.displayName,
			toPersonaId: toRef.isBroadcast ? null : toRef.personaId,
			toParticipantId: toRef.isBroadcast ? null : toRef.participantId,
			toDisplayName: toRef.isBroadcast ? null : toRef.displayName,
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

		// Right after Coordinator hands out a brief to a specialist on a real board.md,
		// show that specialist actively working at their desk ("$AgentName is working")
		// before Coordinator hands out the next task or the specialist returns completed work.
		if (isCoordinatorWorkerBrief && !sameActor) {
			const workDetail = parsedBrief.goal
				? `${toRef.displayName} is working: ${parsedBrief.goal}`
				: `${toRef.displayName} is working on ${sanitizeBoardDisplayText(step.toNodeId)}`;
			boardBeats.push({
				id: `board-${step.stepIndex}-work-${toRef.participantId}`,
				index: 0,
				stepNumber: 0,
				act: 4,
				phase: 'execute',
				actionType: 'tool',
				fromPersonaId: toRef.personaId,
				fromParticipantId: toRef.participantId,
				fromDisplayName: toRef.displayName,
				toPersonaId: toRef.personaId,
				toParticipantId: toRef.participantId,
				toDisplayName: toRef.displayName,
				sliceId,
				wireTag: null,
				verb: 'Working',
				detail: workDetail,
				quote: truncateAtWordBoundary(workDetail, 110),
				status: 'running',
				gateStamp: null,
				timestampMs: step.timestampMs,
				postNumber: step.postNumber,
				isHandoff: false,
				attributionConfidence: null,
				sequenceStep: undefined,
			});
		}
	}

	// 9. Build deterministic live tool beats
	const soloParticipant = mode === 'solo' ? (Array.from(participantMap.values())[0] ?? null) : null;
	const coordinatorParticipant =
		Array.from(participantMap.values()).find((p) => p.isCoordinator) ?? null;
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
		} else if (coordinatorParticipant) {
			fromPersonaId = coordinatorParticipant.personaId;
			fromParticipantId = coordinatorParticipant.id;
			fromDisplayName = coordinatorParticipant.displayName;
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
			if (!sliceId && inv.isSubagentSpawn && inv.subagentTargetPersonaId) {
				const spawnTargetLower = inv.subagentTargetPersonaId.toLowerCase();
				sliceId =
					slices.find(
						(s) =>
							s.ownerPersonaId === spawnTargetLower || s.ownerParticipantId === spawnTargetLower
					)?.id ?? null;
			}
			if (!sliceId && fromPersonaId) {
				sliceId = slices.find((s) => s.ownerPersonaId === fromPersonaId)?.id ?? null;
			}
			if (!sliceId && inv.subagentTargetPersonaId) {
				const spawnTargetLower = inv.subagentTargetPersonaId.toLowerCase();
				sliceId =
					slices.find(
						(s) =>
							s.ownerPersonaId === spawnTargetLower || s.ownerParticipantId === spawnTargetLower
					)?.id ?? null;
			}
		}

		const detail = sanitizeBoardDisplayText(
			inv.target || inv.commandOrDetail || inv.description || inv.toolName
		);
		const beatStatus: CrewChoreographyBeatStatus =
			inv.status === 'failed' ? 'failed' : inv.status === 'running' ? 'running' : 'completed';
		const isVerifierTool = Boolean(
			inv.isVerifierRole || (fromPersonaId && participantMap.get(fromPersonaId)?.isVerifier)
		);
		const spawnTargetPersonaId =
			inv.subagentTargetPersonaId?.toLowerCase() ?? (inv.isSubagentSpawn ? fromPersonaId : null);
		const spawnTargetParticipant = spawnTargetPersonaId
			? (participantMap.get(spawnTargetPersonaId) ?? null)
			: null;
		// Resolve the real spawner for subagent dispatches (preserving nested specialist spawners
		// rather than unconditionally overwriting them with HeadHoncho / coordinator).
		const spawnerParticipant = (() => {
			if (!inv.isSubagentSpawn || !spawnTargetPersonaId) return null;
			if (inv.parentToolUseId) {
				const normParentId = inv.parentToolUseId.replace(/^tool-/, '');
				const parentTool = liveTools.find(
					(candidate) => candidate.id.replace(/^tool-/, '') === normParentId
				);
				const nestedSpawnerPid =
					(fromPersonaId && fromPersonaId !== spawnTargetPersonaId ? fromPersonaId : null) ??
					parentTool?.subagentTargetPersonaId?.toLowerCase() ??
					parentTool?.personaId?.toLowerCase() ??
					null;
				if (nestedSpawnerPid && nestedSpawnerPid !== spawnTargetPersonaId) {
					return participantMap.get(nestedSpawnerPid) ?? null;
				}
			}
			if (fromPersonaId && fromPersonaId !== spawnTargetPersonaId) {
				return participantMap.get(fromPersonaId) ?? null;
			}
			if (coordinatorParticipant && spawnTargetPersonaId !== coordinatorParticipant.id) {
				return coordinatorParticipant;
			}
			return null;
		})();
		const isSpawnHandoff = Boolean(
			inv.isSubagentSpawn &&
			spawnTargetPersonaId &&
			spawnerParticipant &&
			spawnTargetPersonaId !== spawnerParticipant.id
		);
		const findingsReturnTarget = (() => {
			if (inv.toolName.toLowerCase() !== 'reportfindings' || !fromPersonaId) return null;
			const nestedParentId = spawnParentByTarget.get(fromPersonaId);
			if (nestedParentId && nestedParentId !== fromPersonaId) {
				const nestedTarget = participantMap.get(nestedParentId);
				if (nestedTarget) return nestedTarget;
			}
			if (coordinatorParticipant && fromPersonaId !== coordinatorParticipant.id) {
				return coordinatorParticipant;
			}
			return null;
		})();
		const isFindingsReturn = Boolean(findingsReturnTarget);

		const beatFromPersonaId = isSpawnHandoff ? spawnerParticipant!.personaId : fromPersonaId;
		const beatFromParticipantId = isSpawnHandoff ? spawnerParticipant!.id : fromParticipantId;
		const beatFromDisplayName = isSpawnHandoff ? spawnerParticipant!.displayName : fromDisplayName;
		const beatToPersonaId = isSpawnHandoff
			? spawnTargetPersonaId
			: isFindingsReturn
				? findingsReturnTarget!.personaId
				: null;
		const beatToParticipantId = isSpawnHandoff
			? (spawnTargetParticipant?.id ?? spawnTargetPersonaId)
			: isFindingsReturn
				? findingsReturnTarget!.id
				: null;
		const beatToDisplayName = isSpawnHandoff
			? (spawnTargetParticipant?.displayName ??
				sanitizeBoardDisplayText(spawnTargetPersonaId ?? 'Crew'))
			: isFindingsReturn
				? findingsReturnTarget!.displayName
				: null;

		return {
			id: `tool-${inv.sessionId}-${inv.tabId}-${inv.id}`,
			index: 0,
			stepNumber: 0,
			act: isSpawnHandoff ? 3 : 5,
			phase: isSpawnHandoff ? 'handoff' : isVerifierTool ? 'review' : 'execute',
			actionType: 'tool',
			fromPersonaId: beatFromPersonaId,
			fromParticipantId: beatFromParticipantId,
			fromDisplayName: beatFromDisplayName,
			toPersonaId: beatToPersonaId,
			toParticipantId: beatToParticipantId,
			toDisplayName: beatToDisplayName,
			sliceId,
			wireTag: null,
			verb: isSpawnHandoff
				? 'Dispatched'
				: isFindingsReturn
					? 'Reported findings'
					: sanitizeBoardDisplayText(inv.verb),
			detail,
			quote: inv.description ? truncateAtWordBoundary(inv.description, 110) : null,
			status: beatStatus,
			gateStamp: null,
			timestampMs: inv.timestamp,
			postNumber: null,
			isHandoff: isSpawnHandoff || isFindingsReturn,
			attributionConfidence: inv.attributionConfidence,
			toolInvocation: inv,
		};
	});

	// 10. Combine boardBeats and toolBeats WITHOUT sorting board.md (timestampMs: null)
	//     against epoch-ms tool invocations on one mixed timestamp axis.
	//     Also synthesize live intake/working beats when focusing a prompt run so the Diorama
	//     immediately illustrates the live prompt as it processes (even before the first tool call).
	const hasRunningToolBeat = toolBeats.some((b) => b.status === 'running');
	const hasAnyBusySession = targetSessions.some(
		(s) => s.state === 'busy' || (s.aiTabs ?? []).some((t) => t.state === 'busy')
	);
	let combinedBeats: CrewChoreographyBeat[];
	if (promptRun) {
		const leadParticipant =
			Array.from(participantMap.values()).find((p) => p.isActive) ??
			coordinatorParticipant ??
			soloParticipant ??
			Array.from(participantMap.values())[0] ??
			null;
		const leadPersonaId = leadParticipant?.personaId ?? null;
		const leadParticipantId = leadParticipant?.id ?? 'shared';
		const leadDisplayName = leadParticipant?.displayName ?? promptRun.tabName;
		const leadSliceId = leadParticipant?.sliceId ?? (mode === 'solo' ? 'S1' : null);

		if (toolBeats.length > 0) {
			combinedBeats = [...toolBeats];
			if (promptRun.isLive && !hasRunningToolBeat) {
				const liveDetail = promptRun.latestReasoning
					? `${leadDisplayName} is working: ${promptRun.latestReasoning}`
					: `${leadDisplayName} is working: ${promptRun.promptText}`;
				combinedBeats.push({
					id: `${promptRun.id}-live-working`,
					index: 0,
					stepNumber: 0,
					act: 5,
					phase: 'execute',
					actionType: 'tool',
					fromPersonaId: leadPersonaId,
					fromParticipantId: leadParticipantId,
					fromDisplayName: leadDisplayName,
					toPersonaId: leadPersonaId,
					toParticipantId: leadParticipantId,
					toDisplayName: leadDisplayName,
					sliceId: leadSliceId,
					wireTag: null,
					verb: 'Working',
					detail: liveDetail,
					quote: truncateAtWordBoundary(liveDetail, 110),
					status: 'running',
					gateStamp: null,
					timestampMs: getNowMs(),
					postNumber: null,
					isHandoff: false,
					attributionConfidence: null,
				});
			} else if (!promptRun.isLive && promptRun.latestAssistant) {
				combinedBeats.push({
					id: `${promptRun.id}-completed`,
					index: 0,
					stepNumber: 0,
					act: 6,
					phase: 'verified',
					actionType: 'verdict',
					fromPersonaId: leadPersonaId,
					fromParticipantId: leadParticipantId,
					fromDisplayName: leadDisplayName,
					toPersonaId: null,
					toParticipantId: 'user',
					toDisplayName: 'You',
					sliceId: leadSliceId,
					wireTag: null,
					verb: 'Completed',
					detail: promptRun.latestAssistant,
					quote: truncateAtWordBoundary(promptRun.latestAssistant, 110),
					status: 'completed',
					gateStamp: null,
					timestampMs: promptRun.endedAtMs ?? promptRun.startedAtMs ?? null,
					postNumber: null,
					isHandoff: true,
					attributionConfidence: null,
				});
			}
		} else {
			combinedBeats = [
				{
					id: `${promptRun.id}-intake`,
					index: 0,
					stepNumber: 0,
					act: 1,
					phase: 'intake',
					actionType: 'board',
					fromPersonaId: null,
					fromParticipantId: 'user',
					fromDisplayName: 'You',
					toPersonaId: leadPersonaId,
					toParticipantId: leadParticipantId,
					toDisplayName: leadDisplayName,
					sliceId: leadSliceId,
					wireTag: null,
					verb: 'Prompt',
					detail: promptRun.promptText,
					quote: truncateAtWordBoundary(promptRun.promptText, 110),
					status: promptRun.isLive ? 'running' : 'completed',
					gateStamp: null,
					timestampMs:
						typeof promptRun.startedAtMs === 'number' && Number.isFinite(promptRun.startedAtMs)
							? promptRun.startedAtMs
							: null,
					postNumber: null,
					isHandoff: true,
					attributionConfidence: null,
				},
			];
			if (promptRun.isLive) {
				const liveDetail = promptRun.latestReasoning
					? `${leadDisplayName} is working: ${promptRun.latestReasoning}`
					: `${leadDisplayName} is working on your prompt: ${promptRun.promptText}`;
				combinedBeats.push({
					id: `${promptRun.id}-live-working`,
					index: 0,
					stepNumber: 0,
					act: 4,
					phase: 'execute',
					actionType: 'tool',
					fromPersonaId: leadPersonaId,
					fromParticipantId: leadParticipantId,
					fromDisplayName: leadDisplayName,
					toPersonaId: leadPersonaId,
					toParticipantId: leadParticipantId,
					toDisplayName: leadDisplayName,
					sliceId: leadSliceId,
					wireTag: null,
					verb: 'Working',
					detail: liveDetail,
					quote: truncateAtWordBoundary(liveDetail, 110),
					status: 'running',
					gateStamp: null,
					timestampMs: getNowMs(),
					postNumber: null,
					isHandoff: false,
					attributionConfidence: null,
				});
			} else if (promptRun.latestAssistant) {
				combinedBeats.push({
					id: `${promptRun.id}-completed`,
					index: 0,
					stepNumber: 0,
					act: 6,
					phase: 'verified',
					actionType: 'verdict',
					fromPersonaId: leadPersonaId,
					fromParticipantId: leadParticipantId,
					fromDisplayName: leadDisplayName,
					toPersonaId: null,
					toParticipantId: 'user',
					toDisplayName: 'You',
					sliceId: leadSliceId,
					wireTag: null,
					verb: 'Completed',
					detail: promptRun.latestAssistant,
					quote: truncateAtWordBoundary(promptRun.latestAssistant, 110),
					status: 'completed',
					gateStamp: null,
					timestampMs: promptRun.endedAtMs ?? promptRun.startedAtMs ?? null,
					postNumber: null,
					isHandoff: true,
					attributionConfidence: null,
				});
			}
		}
	} else if (boardBeats.length === 0) {
		combinedBeats = toolBeats;
	} else if (toolBeats.length === 0) {
		combinedBeats = boardBeats;
	} else {
		const lastBoard = boardBeats[boardBeats.length - 1];
		// Never bury actively running live tools behind an older completed board's final verified beat
		if (lastBoard && lastBoard.phase === 'verified' && !hasRunningToolBeat && !hasAnyBusySession) {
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
		promptRun?.promptText ||
			activeTask?.title ||
			fallbackSoloTask ||
			(session ? session.name : null) ||
			fallbackSoloSessionName ||
			'Crew Session'
	);
	const missionSubtitle = sanitizeBoardDisplayText(
		promptRun
			? promptRun.isLive
				? `Live prompt · Processing now · ${beats.length} beat${beats.length === 1 ? '' : 's'}`
				: `Previous prompt #${promptRun.turnIndex} · ${beats.length} beat${beats.length === 1 ? '' : 's'}`
			: activeTask?.promptPreview ||
					effectiveGraph?.activePhaseLabel ||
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

function resolveFallbackSliceHolder(
	slice: CrewChoreographySlice,
	coordinatorId: string | null,
	defaultVerifierId: string | null
): string | null {
	if (slice.status === 'shipped' || slice.status === 'verified') {
		return 'pedestal';
	}
	if (slice.status === 'unborn' || slice.status === 'cut') {
		return coordinatorId;
	}
	if (slice.status === 'in_review') {
		return (
			slice.verifierPersonaId ?? defaultVerifierId ?? slice.ownerParticipantId ?? coordinatorId
		);
	}
	return slice.ownerParticipantId ?? coordinatorId;
}

function computeReplaySlices(
	model: CrewChoreographyModel,
	visibleBeats: readonly CrewChoreographyBeat[],
	activeBeat: CrewChoreographyBeat | null
): {
	slices: CrewChoreographySlice[];
	touchedFlags: boolean[];
	coordinatorId: string | null;
	defaultVerifierId: string | null;
} {
	const hasSliced = visibleBeats.some((b) => b.phase === 'slice' || b.act >= 3);
	const hasShipped = visibleBeats.some((b) => b.phase === 'verified' && b.act === 6);
	const coordinatorId =
		model.allParticipants.find((p) => p.isCoordinator)?.id ??
		model.allParticipants.find((p) => p.personaId === 'headhoncho')?.id ??
		null;
	const defaultVerifierId =
		model.allParticipants.find((p) => p.isVerifier && p.id !== coordinatorId)?.id ?? null;

	const touchedFlags: boolean[] = [];
	const slices: CrewChoreographySlice[] = model.slices.map((slice) => {
		let status: CrewChoreographySliceStatus = hasSliced ? 'cut' : 'unborn';
		let reviewRounds = 0;
		let sawPushback = false;
		let holderParticipantId: string | null = coordinatorId;
		let touched = false;

		for (const beat of visibleBeats) {
			const targetsThisSlice =
				beat.sliceId === slice.id ||
				(beat.sliceId === null &&
					((slice.ownerPersonaId !== null && beat.fromPersonaId === slice.ownerPersonaId) ||
						(slice.ownerParticipantId !== null &&
							beat.fromParticipantId === slice.ownerParticipantId)));

			if (!targetsThisSlice) continue;
			touched = true;

			if (beat.phase === 'handoff') {
				const isReturnToCoord = Boolean(
					coordinatorId &&
					beat.toParticipantId === coordinatorId &&
					beat.fromParticipantId !== coordinatorId
				);
				if (isReturnToCoord) {
					status = beat.status === 'verified' ? 'verified' : 'in_review';
					holderParticipantId = beat.status === 'verified' ? 'pedestal' : coordinatorId;
				} else {
					status = beat.index === activeBeat?.index ? 'in_flight' : 'queued';
					holderParticipantId = beat.toParticipantId ?? slice.ownerParticipantId ?? coordinatorId;
				}
			} else if (beat.phase === 'pushback') {
				sawPushback = true;
				reviewRounds += 1;
				status = 'pushback';
				holderParticipantId = slice.ownerParticipantId ?? beat.toParticipantId ?? coordinatorId;
			} else if (beat.phase === 'execute') {
				if (beat.status === 'verified') {
					status = 'verified';
					holderParticipantId = 'pedestal';
				} else if (sawPushback) {
					status = beat.status === 'resolved' ? 'in_review' : 'revising';
					holderParticipantId =
						beat.status === 'resolved'
							? (slice.verifierPersonaId ?? defaultVerifierId ?? slice.ownerParticipantId)
							: slice.ownerParticipantId;
				} else {
					status = 'in_flight';
					holderParticipantId = slice.ownerParticipantId ?? beat.fromParticipantId;
				}
			} else if (beat.phase === 'review') {
				if (beat.status === 'verified') {
					reviewRounds = Math.max(1, reviewRounds);
					status = 'verified';
					holderParticipantId = 'pedestal';
				} else {
					status = 'in_review';
					holderParticipantId =
						slice.verifierPersonaId ?? defaultVerifierId ?? beat.fromParticipantId;
				}
			}
		}

		if (hasShipped && (status === 'verified' || status === 'in_review' || status === 'in_flight')) {
			status = 'shipped';
			holderParticipantId = 'pedestal';
		} else if (status === 'verified') {
			holderParticipantId = 'pedestal';
		} else if (status === 'unborn' || status === 'cut') {
			holderParticipantId = coordinatorId;
		}

		touchedFlags.push(touched);
		return {
			...slice,
			status,
			reviewRounds,
			holderParticipantId,
		};
	});

	return { slices, touchedFlags, coordinatorId, defaultVerifierId };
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

	const rawBeatIndex = Number.isNaN(beatIndex)
		? model.beats.length
		: beatIndex === Number.POSITIVE_INFINITY
			? model.beats.length
			: beatIndex === Number.NEGATIVE_INFINITY
				? 1
				: Math.floor(beatIndex);
	const count = Math.max(1, Math.min(model.beats.length, rawBeatIndex));
	if (count >= model.beats.length) {
		const headBeat = model.beats[model.beats.length - 1] ?? null;
		const {
			slices: replayed,
			touchedFlags,
			coordinatorId,
			defaultVerifierId,
		} = computeReplaySlices(model, model.beats, headBeat);
		const slices = model.slices.map((orig, idx) => {
			let resolvedHolder: string | null;
			if (orig.status === 'shipped' || orig.status === 'verified') {
				resolvedHolder = 'pedestal';
			} else if (orig.holderParticipantId) {
				resolvedHolder = orig.holderParticipantId;
			} else if (touchedFlags[idx]) {
				resolvedHolder =
					replayed[idx]?.holderParticipantId ??
					resolveFallbackSliceHolder(orig, coordinatorId, defaultVerifierId);
			} else {
				resolvedHolder = resolveFallbackSliceHolder(orig, coordinatorId, defaultVerifierId);
			}
			return resolvedHolder === orig.holderParticipantId
				? orig
				: { ...orig, holderParticipantId: resolvedHolder };
		});
		return {
			...model,
			slices,
			replayBeatCount: count,
			activeBeat: headBeat,
		};
	}

	const visibleBeats = model.beats.slice(0, count);
	const activeBeat = visibleBeats[visibleBeats.length - 1] ?? null;
	const currentAct: CrewChoreographyAct = activeBeat ? activeBeat.act : 1;
	const currentPhase: CrewChoreographyPhase = activeBeat ? activeBeat.phase : 'intake';
	const pushbackCount = visibleBeats.filter((b) => b.phase === 'pushback').length;

	// Recompute slice statuses and current box holder purely from visibleBeats
	const { slices } = computeReplaySlices(model, visibleBeats, activeBeat);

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
