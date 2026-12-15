/**
 * Phase 2A: Deterministic Live Progress + Dual-View UML Projection Engine for Maestro Crew.
 *
 * 100% Electron-free (`src/main/crew/`) and pure/deterministic:
 * - Projects `plan.json` + ordered `board.md` posts + live Maestro session tap observations +
 *   `wave-telemetry.sqlite` + workspace sidecars into `CrewGraphModel`.
 * - Supports segmented progress bars, live 3-gate board-audit health pills, Sequence View
 *   (lifelines + chronological wire-envelope handoffs), Activity/Swimlane DAG (parallel
 *   disjoint slices + 1:4 verifier gates + critic-loop bottlenecks for `reviewRounds >= 2`),
 *   and time-travel replay (`atStep`).
 * - Enforces EdgeLord Floor #5 graph cardinality ceilings:
 *   - Ingested cap: `64` nodes / `256` edges
 *   - Expanded visible cap: `32` nodes / `64` edges (`+N omitted` overflow cluster)
 *   - Overview auto-clustering: `<= 9` visible nodes / `<= 12` visible connectors
 * - Safe deterministic exporters: text-only Mermaid `.mmd` and standalone XML-escaped SVG
 *   (zero `<script>`, `<foreignObject>`, `onload`/event attributes, DLP-scrubbed, `--sanitized`).
 */

import {
	CREW_BUILTIN_PERSONA_MAP,
	MAX_INGESTED_GRAPH_EDGES,
	MAX_INGESTED_GRAPH_NODES,
	MAX_SEQUENCE_STEPS,
	MAX_VISIBLE_GRAPH_EDGES,
	MAX_VISIBLE_GRAPH_NODES,
	OVERVIEW_CLUSTER_MAX_EDGES,
	OVERVIEW_CLUSTER_MAX_NODES,
} from '../../shared/crew/constants';
import {
	buildBoardRosterKindMap,
	buildCrewHandleResolverContext,
	findBoardBriefCaseInsensitive,
	isBoardVerifierHandle,
	normalizeCrewHandle,
	resolveCrewHandleToPersonaId,
	type CrewHandleResolverContext,
	type CrewPersonaHandleDescriptor,
} from '../../shared/crew/handleResolver';
import type {
	CrewBoardAuditGates,
	CrewEdgeKind,
	CrewGraphEdge,
	CrewGraphModel,
	CrewGraphNode,
	CrewGraphOverflowCluster,
	CrewNodeStatus,
	CrewProgressSegment,
	CrewSequenceStep,
} from '../../shared/crew/types';
import { escapeXml } from './crew-math-utils';
import {
	CREW_REDACTION_VERIFIED_STAMP,
	getSanitizedProjectCodename,
	redactCrewPayload,
	redactCrewText,
} from './dlp-redactor';
import type { ParsedFlashMobBoard, ParsedFlashMobPlan } from './ingestors/board-parser';
import type { LiveCrewObservation } from './ingestors/maestro-session-tap';
import type { WorkspaceSidecarsSnapshot } from './ingestors/sidecar-reader';
import type { CrewWaveTelemetryEvent } from './ingestors/wave-telemetry-reader';
import { sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Exported Types
// ---------------------------------------------------------------------------

export interface CrewProjectionTaskInput {
	taskId: string;
	workspaceHash?: string;
	workspaceLabel?: string;
	board?: ParsedFlashMobBoard | null;
	plan?: ParsedFlashMobPlan | null;
	waveTelemetry?: readonly CrewWaveTelemetryEvent[];
	liveObservations?: readonly LiveCrewObservation[];
	sidecars?: WorkspaceSidecarsSnapshot | null;
	/** Dynamically loaded registry/roster personas for open-string handle resolution. */
	knownPersonas?: readonly CrewPersonaHandleDescriptor[];
	/** Optional additional known open-string persona IDs. */
	knownPersonaIds?: Iterable<string>;
}

export interface ProjectCrewTaskGraphOptions {
	/** Optional 1-based step index (1..totalSteps) for deterministic time-travel replay. */
	atStep?: number;
	/** View hint (`'sequence' | 'activity'`). Both views populate from the same model. */
	view?: 'sequence' | 'activity';
	/** Auto-cluster into `<= 9` visible nodes / `<= 12` connectors for overview mode. */
	overview?: boolean;
	/** Enable Share Card `--sanitized` mode (codenames + DLP scrubbing). */
	sanitized?: boolean;
	/** Monotonic revision stamp for UI diffing. */
	revision?: number;
	/** Deterministic timestamp override for tests. */
	nowMs?: number;
	/** Dynamically loaded registry/roster personas for open-string handle resolution. */
	knownPersonas?: readonly CrewPersonaHandleDescriptor[];
	/** Optional additional known open-string persona IDs. */
	knownPersonaIds?: Iterable<string>;
}

export interface ExportCrewDiagramOptions {
	view?: 'sequence' | 'activity';
	sanitized?: boolean;
	workspaceHash?: string;
	title?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const STATUS_PROGRESS_PCT: Readonly<Record<CrewNodeStatus, number>> = {
	queued: 0,
	dispatched: 15,
	working: 45,
	in_review: 75,
	changes_requested: 55,
	blocked: 35,
	failed: 25,
	verified: 100,
};

function cleanLabel(raw: string, maxChars = 80): string {
	const cleaned = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars });
	return redactCrewText(cleaned, { preserveNewlines: false }).text.trim();
}

function resolvePersonaId(
	handleOrName: string | null | undefined,
	briefPersonaName?: string | null,
	context?: CrewHandleResolverContext
): string | null {
	return resolveCrewHandleToPersonaId(handleOrName, {
		briefPersonaName,
		context,
	});
}

function classifyEdgeKindFromPost(
	post: {
		from: string;
		to: string;
		wireTags: string[];
		verdict: 'pass' | 'reject' | 'blocked' | 'info';
	},
	roles?: {
		fromIsVerifier?: boolean;
		toIsVerifier?: boolean;
		fromChecksTo?: boolean;
		toChecksFrom?: boolean;
		fromKind?: CrewGraphNode['kind'];
		toKind?: CrewGraphNode['kind'];
	}
): CrewEdgeKind {
	const fromKey = normalizeCrewHandle(post.from);
	const toKey = normalizeCrewHandle(post.to);
	if (fromKey === 'coordinator') return 'brief';
	if (post.wireTags.some((t) => t.includes('PUSHBACK'))) return 'pushback';
	if (toKey === 'coordinator') {
		return fromKey === 'monitor' && post.verdict === 'pass' ? 'review_pass' : 'handoff';
	}
	// A worker sending a deliverable to a verifier is ALWAYS a handoff (never a review verdict
	// on the verifier, even if the worker's message includes "tests PASS").
	if (roles?.fromKind === 'worker' && (roles.toKind === 'verifier' || roles.toIsVerifier)) {
		return 'handoff';
	}
	// Require positive distinct reviewer/verifier evidence before applying a board verdict
	// so worker-to-worker test reports stay handoffs instead of verifying both workers.
	const isDistinctReviewer =
		fromKey !== toKey &&
		toKey !== 'all' &&
		!roles?.toChecksFrom &&
		(Boolean(roles?.fromChecksTo) ||
			(roles?.fromKind !== 'worker' &&
				roles?.fromKind !== 'monitor' &&
				Boolean(roles?.fromIsVerifier || roles?.fromKind === 'verifier') &&
				!(roles?.toKind === 'verifier' || roles?.toIsVerifier)));
	if (isDistinctReviewer) {
		if (post.verdict === 'pass') return 'review_pass';
		if (post.verdict === 'reject' || post.verdict === 'blocked') return 'review_reject';
	}
	if (toKey === 'all') return 'sync';
	return 'handoff';
}

function computeActivePhaseLabel(nodes: readonly CrewGraphNode[]): string {
	if (nodes.length === 0) return 'Idle';
	const workersAndVerifiers = nodes.filter((n) => n.kind !== 'coordinator' && n.kind !== 'monitor');
	const target = workersAndVerifiers.length > 0 ? workersAndVerifiers : nodes;

	if (target.every((n) => n.status === 'verified')) return 'Completed';
	if (target.some((n) => n.status === 'failed' || n.status === 'blocked')) {
		return 'Blocked / Escalated';
	}
	if (target.some((n) => n.status === 'changes_requested')) return 'Critic Loop Revision';
	if (target.some((n) => n.status === 'in_review')) return 'Verifying Gates';
	if (
		target.some(
			(n) => n.status === 'working' || n.status === 'dispatched' || n.status === 'verified'
		)
	) {
		return 'Active Execution';
	}
	return 'Queued';
}

function computeOverallProgressPct(segments: readonly CrewProgressSegment[]): number {
	if (segments.length === 0) return 0;
	let weightSum = 0;
	let weightedProgress = 0;
	let allCompleted = true;
	for (const seg of segments) {
		const w = Math.max(1, seg.weight);
		const pct = Math.max(0, Math.min(100, seg.completionPct));
		weightSum += w;
		weightedProgress += w * pct;
		if (seg.status !== 'verified' || pct < 100) {
			allCompleted = false;
		}
	}
	if (weightSum <= 0) return 0;
	const rounded = Math.round(weightedProgress / weightSum);
	// Never round unfinished progress up to 100%; reserve 100 strictly for full completion.
	return allCompleted ? rounded : Math.min(99, rounded);
}

function safeMermaidId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^_+/, '');
	return cleaned ? `n_${cleaned}` : 'n_node';
}

function createMermaidAliasAllocator(): (rawId: string) => string {
	const aliasById = new Map<string, string>();
	const usedAliases = new Set<string>();
	return (rawId: string): string => {
		const existing = aliasById.get(rawId);
		if (existing) return existing;
		const base = safeMermaidId(rawId);
		let candidate = base;
		let suffix = 2;
		while (usedAliases.has(candidate)) {
			candidate = `${base}_${suffix}`;
			suffix += 1;
		}
		usedAliases.add(candidate);
		aliasById.set(rawId, candidate);
		return candidate;
	};
}

function safeMermaidLabel(raw: string, maxChars = 64): string {
	return cleanLabel(raw, maxChars)
		.replace(/["`<>[\]{}|;]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function sortNodesForDeterministicCap(nodes: CrewGraphNode[]): CrewGraphNode[] {
	const kindRank: Record<CrewGraphNode['kind'], number> = {
		coordinator: 0,
		worker: 1,
		verifier: 2,
		monitor: 3,
	};
	return [...nodes].sort(
		(a, b) =>
			kindRank[a.kind] - kindRank[b.kind] ||
			a.layer - b.layer ||
			a.laneIndex - b.laneIndex ||
			a.id.localeCompare(b.id)
	);
}

// ---------------------------------------------------------------------------
// Core Deterministic Projector
// ---------------------------------------------------------------------------

/**
 * Deterministically project a Crew FlashMob / live session into a `CrewGraphModel`
 * enforcing ingested (`64`/`256`), expanded visible (`32`/`64`), and overview (`9`/`12`) caps.
 */
export function projectCrewTaskGraph(
	task: CrewProjectionTaskInput,
	options: ProjectCrewTaskGraphOptions = {}
): CrewGraphModel {
	const generatedAtMs = options.nowMs ?? Date.now();
	const revision = options.revision ?? 1;
	const board = task.board ?? null;
	const plan = task.plan ?? board?.plan ?? null;
	const waveEvents = task.waveTelemetry ?? [];
	const liveObs = task.liveObservations ?? [];
	const handleResolverCtx = buildCrewHandleResolverContext({
		knownPersonas: [...(task.knownPersonas ?? []), ...(options.knownPersonas ?? [])],
		knownPersonaIds: [
			...(task.knownPersonaIds ? Array.from(task.knownPersonaIds) : []),
			...(options.knownPersonaIds ? Array.from(options.knownPersonaIds) : []),
		],
	});
	const knownPersonaDisplayById = new Map<string, string>();
	for (const p of [...(task.knownPersonas ?? []), ...(options.knownPersonas ?? [])]) {
		const pid = normalizeCrewHandle(p.id);
		if (pid && p.displayName) {
			knownPersonaDisplayById.set(pid, p.displayName);
		}
	}

	const boardAuditGates: CrewBoardAuditGates = board?.auditGates ?? {
		disjointOwnership: 'unknown',
		verified1to4: 'unknown',
		idempotentBoard: 'unknown',
	};

	const nodeMap = new Map<string, CrewGraphNode>();
	const observedWaveNodeIds = new Set<string>();
	const ensureNode = (spec: {
		id: string;
		personaId?: string | null;
		displayName?: string;
		role?: string;
		kind: CrewGraphNode['kind'];
		layer: number;
		waveNumber?: number;
		observedWave?: boolean;
	}): CrewGraphNode => {
		const existing = nodeMap.get(spec.id);
		if (existing) {
			if (!existing.personaId && spec.personaId) existing.personaId = spec.personaId;
			if (
				spec.observedWave &&
				existing.kind !== 'coordinator' &&
				typeof spec.waveNumber === 'number' &&
				Number.isFinite(spec.waveNumber) &&
				spec.waveNumber >= 1
			) {
				const normalizedWave = Math.floor(spec.waveNumber);
				if (!observedWaveNodeIds.has(existing.id)) {
					existing.waveNumber = normalizedWave;
					observedWaveNodeIds.add(existing.id);
				} else {
					existing.waveNumber = Math.max(existing.waveNumber, normalizedWave);
				}
			}
			return existing;
		}
		const personaId = spec.personaId ?? resolvePersonaId(spec.id, null, handleResolverCtx);
		const builtin = personaId ? CREW_BUILTIN_PERSONA_MAP[personaId] : undefined;
		const dynamicDisplay = personaId ? knownPersonaDisplayById.get(personaId) : undefined;
		const initialWave =
			typeof spec.waveNumber === 'number' && Number.isFinite(spec.waveNumber)
				? Math.floor(spec.waveNumber)
				: 1;
		if (spec.observedWave && spec.kind !== 'coordinator' && initialWave >= 1) {
			observedWaveNodeIds.add(spec.id);
		}
		const node: CrewGraphNode = {
			id: spec.id,
			personaId,
			displayName: cleanLabel(
				spec.displayName || dynamicDisplay || builtin?.displayName || spec.id,
				64
			),
			role: cleanLabel(spec.role || builtin?.squad || spec.kind, 48),
			kind: spec.kind,
			status: spec.kind === 'coordinator' ? 'working' : 'queued',
			progressPct: spec.kind === 'coordinator' ? 50 : 0,
			ownedPaths: [],
			checksHandles: [],
			waveNumber: initialWave,
			layer: spec.layer,
			laneIndex: nodeMap.size,
			tokensTotal: 0,
			costUsd: null,
			vvProduced: 0,
			reviewRounds: 0,
			maxReviewRounds: 3,
			lastActivityAtMs: null,
			clusterId: null,
		};
		nodeMap.set(spec.id, node);
		return node;
	};

	// Map plan slice IDs to their worker handle node IDs so wave telemetry joins onto the planned node
	const planNodeIdBySliceId = new Map<string, string>();
	const resolveWaveNodeId = (
		sliceId: string | null | undefined,
		personaId: string | null | undefined
	): string => {
		const trimmedSlice = (sliceId ?? '').trim();
		if (trimmedSlice) {
			const mapped =
				planNodeIdBySliceId.get(trimmedSlice) ??
				planNodeIdBySliceId.get(trimmedSlice.toLowerCase());
			if (mapped) return mapped;
			return trimmedSlice;
		}
		return (personaId ?? '').trim() || 'worker';
	};

	// 1. Seed nodes from plan.json slices
	if (plan) {
		ensureNode({
			id: 'coordinator',
			personaId: 'rainmaker',
			displayName: 'Coordinator',
			role: 'coordinator',
			kind: 'coordinator',
			layer: 0,
			waveNumber: 0,
		});
		for (const slice of plan.slices) {
			const handle = slice.handle || slice.sliceId;
			if (slice.sliceId) {
				planNodeIdBySliceId.set(slice.sliceId, handle);
				planNodeIdBySliceId.set(slice.sliceId.toLowerCase(), handle);
			}
			const node = ensureNode({
				id: handle,
				personaId: slice.personaId ?? resolvePersonaId(handle, null, handleResolverCtx),
				displayName: handle,
				role: 'worker',
				kind: 'worker',
				layer: 1,
				waveNumber: 1,
			});
			for (const owned of slice.ownedPaths) {
				if (!node.ownedPaths.includes(owned)) node.ownedPaths.push(owned);
			}
			if (slice.checkerHandle) {
				const verifier = ensureNode({
					id: slice.checkerHandle,
					personaId: resolvePersonaId(slice.checkerHandle, null, handleResolverCtx),
					displayName: slice.checkerHandle,
					role: 'verifier',
					kind: 'verifier',
					layer: 2,
					waveNumber: 1,
				});
				if (!verifier.checksHandles.includes(handle)) {
					verifier.checksHandles.push(handle);
				}
			}
		}
	}

	// 2. Seed nodes from board roster and briefs
	if (board) {
		ensureNode({
			id: 'coordinator',
			personaId: 'rainmaker',
			displayName: 'Coordinator',
			role: 'coordinator',
			kind: 'coordinator',
			layer: 0,
			waveNumber: 0,
		});

		for (const entry of board.roster) {
			const brief = findBoardBriefCaseInsensitive(board.briefs, entry.handle);
			const personaId = resolvePersonaId(entry.handle, brief?.personaName, handleResolverCtx);
			const layer = entry.kind === 'worker' ? 1 : entry.kind === 'verifier' ? 2 : 3;
			const node = ensureNode({
				id: entry.handle,
				personaId,
				displayName: brief?.personaName ? `${brief.personaName} (${entry.handle})` : entry.handle,
				role: entry.role,
				kind: entry.kind,
				layer,
				waveNumber: 1,
			});
			if (brief) {
				for (const p of brief.ownedPaths) {
					if (!node.ownedPaths.includes(p)) node.ownedPaths.push(p);
				}
				for (const w of brief.checksWorkers) {
					if (!node.checksHandles.includes(w)) node.checksHandles.push(w);
				}
			}
		}

		for (const brief of Object.values(board.briefs)) {
			if (!nodeMap.has(brief.handle)) {
				const kind: CrewGraphNode['kind'] = brief.checksWorkers.length > 0 ? 'verifier' : 'worker';
				const node = ensureNode({
					id: brief.handle,
					personaId: resolvePersonaId(brief.handle, brief.personaName, handleResolverCtx),
					displayName: brief.personaName ? `${brief.personaName} (${brief.handle})` : brief.handle,
					role: kind,
					kind,
					layer: kind === 'verifier' ? 2 : 1,
					waveNumber: 1,
				});
				node.ownedPaths = [...brief.ownedPaths];
				node.checksHandles = [...brief.checksWorkers];
			}
		}
	}

	// 3. Seed nodes from wave telemetry & live observations
	for (const ev of waveEvents) {
		const id = resolveWaveNodeId(ev.sliceId, ev.personaId);
		const node = ensureNode({
			id,
			personaId: resolvePersonaId(ev.personaId, null, handleResolverCtx),
			displayName: ev.personaId || id,
			role: ev.lane || 'worker',
			kind: 'worker',
			layer: 1,
			waveNumber: ev.waveNumber,
			observedWave: true,
		});
		node.tokensTotal += ev.tokensInput + ev.tokensOutput + ev.tokensCacheRead;
		if (ev.estimatedCostUsd !== null) {
			node.costUsd = (node.costUsd ?? 0) + ev.estimatedCostUsd;
		}
		if (ev.recordedAtMs > 0) {
			node.lastActivityAtMs = Math.max(node.lastActivityAtMs ?? 0, ev.recordedAtMs);
		}
		if (ev.checkerHandle) {
			const verifier = ensureNode({
				id: ev.checkerHandle,
				personaId: resolvePersonaId(ev.checkerHandle, null, handleResolverCtx),
				displayName: ev.checkerHandle,
				role: 'verifier',
				kind: 'verifier',
				layer: 2,
				waveNumber: ev.waveNumber,
				observedWave: true,
			});
			if (!verifier.checksHandles.includes(node.id)) {
				verifier.checksHandles.push(node.id);
			}
		}
	}

	for (const obs of liveObs) {
		const resolvedObsPersona =
			resolvePersonaId(obs.personaId, null, handleResolverCtx) ?? obs.personaId;
		const node = ensureNode({
			id: obs.personaId,
			personaId: resolvedObsPersona,
			displayName:
				knownPersonaDisplayById.get(resolvedObsPersona) ??
				CREW_BUILTIN_PERSONA_MAP[resolvedObsPersona]?.displayName ??
				obs.personaId,
			role: CREW_BUILTIN_PERSONA_MAP[resolvedObsPersona]?.squad ?? 'worker',
			kind: 'worker',
			layer: 1,
			waveNumber: 1,
		});
		if (node.status === 'queued') {
			node.status = 'working';
			node.progressPct = STATUS_PROGRESS_PCT.working;
		}
		node.lastActivityAtMs = Math.max(node.lastActivityAtMs ?? 0, obs.timestampMs);
	}

	// Sidecar hints (e.g. `.crew.json` activeSquad) if graph is otherwise empty
	if (nodeMap.size === 0 && task.sidecars?.crewConfig?.activeSquad.length) {
		for (const pid of task.sidecars.crewConfig.activeSquad) {
			ensureNode({
				id: pid,
				personaId: resolvePersonaId(pid, null, handleResolverCtx),
				displayName: pid,
				role: 'worker',
				kind: 'worker',
				layer: 1,
			});
		}
	}

	// 4. Build full ordered chronological sequence steps from board posts + live observations
	const fullSteps: CrewSequenceStep[] = [];
	const edgeMap = new Map<string, CrewGraphEdge>();

	const addEdge = (edge: CrewGraphEdge): void => {
		edgeMap.set(edge.id, edge);
	};

	// Structural edges (briefs / verifier 1:4 assignments)
	for (const node of nodeMap.values()) {
		if (node.kind === 'worker' && nodeMap.has('coordinator')) {
			addEdge({
				id: `owns:coordinator:${node.id}`,
				fromNodeId: 'coordinator',
				toNodeId: node.id,
				kind: 'owns_slice',
				label: node.ownedPaths[0] ? cleanLabel(node.ownedPaths[0], 32) : 'slice',
				active: false,
				postNumber: null,
				timestampMs: null,
			});
		}
		if (node.kind === 'verifier') {
			for (const target of node.checksHandles) {
				if (nodeMap.has(target)) {
					addEdge({
						id: `verifies:${node.id}:${target}`,
						fromNodeId: node.id,
						toNodeId: target,
						kind: 'verifies',
						label: '1:4 gate',
						active: false,
						postNumber: null,
						timestampMs: null,
					});
				}
			}
		}
	}

	// Build raw timeline items (board posts first, then live observations not already represented)
	if (board) {
		const rosterKindMap = buildBoardRosterKindMap(board);
		for (const post of board.posts) {
			const fromId = post.from;
			const toId = post.to;
			if (!nodeMap.has(fromId)) {
				const fromBrief = findBoardBriefCaseInsensitive(board.briefs, fromId);
				ensureNode({
					id: fromId,
					personaId: resolvePersonaId(fromId, fromBrief?.personaName, handleResolverCtx),
					displayName: fromId,
					role: fromId === 'coordinator' ? 'coordinator' : 'worker',
					kind: fromId === 'coordinator' ? 'coordinator' : 'worker',
					layer: fromId === 'coordinator' ? 0 : 1,
				});
			}
			if (toId !== 'all' && !nodeMap.has(toId)) {
				const toBrief = findBoardBriefCaseInsensitive(board.briefs, toId);
				ensureNode({
					id: toId,
					personaId: resolvePersonaId(toId, toBrief?.personaName, handleResolverCtx),
					displayName: toId,
					role: 'worker',
					kind: 'worker',
					layer: 1,
				});
			}

			const fromNodeRef = nodeMap.get(fromId);
			const toNodeRef = toId !== 'all' ? nodeMap.get(toId) : undefined;
			const fromIsVerifier = isBoardVerifierHandle(fromId, board, rosterKindMap);
			const toIsVerifier = toId !== 'all' && isBoardVerifierHandle(toId, board, rosterKindMap);
			const fromNorm = normalizeCrewHandle(fromId);
			const toNorm = normalizeCrewHandle(toId);
			const fromChecksTo =
				toId !== 'all' &&
				Boolean(fromNodeRef?.checksHandles.some((h) => normalizeCrewHandle(h) === toNorm));
			const toChecksFrom =
				toId !== 'all' &&
				Boolean(toNodeRef?.checksHandles.some((h) => normalizeCrewHandle(h) === fromNorm));

			const bodyLines = post.body
				.split('\n')
				.map((l) => l.trim())
				.filter((l) => l.length > 0);
			const firstLine = bodyLines[0] ?? '';
			const goalLine = bodyLines.find((l) => /^Goal:\s*/i.test(l))?.replace(/^Goal:\s*/i, '');
			const summarySource = /^You are\b/i.test(firstLine) && goalLine ? goalLine : firstLine;
			const postTimestampMs =
				typeof post.timestampMs === 'number' &&
				Number.isFinite(post.timestampMs) &&
				post.timestampMs > 0
					? post.timestampMs
					: null;
			fullSteps.push({
				stepIndex: fullSteps.length + 1,
				postNumber: post.postNumber,
				fromNodeId: fromId,
				toNodeId: toId,
				kind: classifyEdgeKindFromPost(post, {
					fromIsVerifier,
					toIsVerifier,
					fromChecksTo,
					toChecksFrom,
					fromKind: fromNodeRef?.kind,
					toKind: toNodeRef?.kind,
				}),
				wireTag: post.wireTags[0] ?? null,
				summary: cleanLabel(summarySource, 140),
				verdict: post.verdict,
				timestampMs: postTimestampMs,
				latencyMs: null,
			});
		}
	}

	for (const obs of liveObs) {
		fullSteps.push({
			stepIndex: fullSteps.length + 1,
			postNumber: null,
			fromNodeId: obs.personaId,
			toNodeId: 'all',
			kind: 'tool_event',
			wireTag: obs.signalKind === 'wire_envelope' ? obs.rawTag : null,
			summary: cleanLabel(`${obs.signalKind}: ${obs.rawTag}`, 140),
			verdict: 'info',
			timestampMs: obs.timestampMs,
			latencyMs: null,
		});
	}

	// Standardize `atStep` strictly on 1-based indexing (`1..totalSteps`) so step 1
	// always replays step #1 cleanly (never empty `slice(0, 0)` on `atStep: 0`).
	const totalSteps = fullSteps.length;
	const requestedAtStep =
		typeof options.atStep === 'number' && Number.isFinite(options.atStep)
			? totalSteps > 0
				? Math.max(1, Math.min(Math.floor(options.atStep), totalSteps))
				: 0
			: null;
	const effectiveStepLimit = requestedAtStep ?? totalSteps;

	// 5. Replay timeline deterministically up to `effectiveStepLimit`
	const replayedSteps = fullSteps.slice(0, effectiveStepLimit);
	const stepsOmitted = Math.max(0, replayedSteps.length - MAX_SEQUENCE_STEPS);
	const visibleSequenceSteps = replayedSteps.slice(-MAX_SEQUENCE_STEPS);

	const updateVerifierProgress = (verifierNode: CrewGraphNode): void => {
		const checkedTargets = verifierNode.checksHandles
			.map((h) => nodeMap.get(h))
			.filter((n): n is CrewGraphNode => Boolean(n));
		const targets =
			checkedTargets.length > 0
				? checkedTargets
				: Array.from(nodeMap.values()).filter((n) => n.kind === 'worker');

		if (targets.length === 0) {
			verifierNode.status = 'verified';
			verifierNode.progressPct = 100;
			return;
		}
		const verifiedCount = targets.filter((n) => n.status === 'verified').length;
		if (verifiedCount >= targets.length) {
			verifierNode.status = 'verified';
			verifierNode.progressPct = 100;
		} else {
			verifierNode.status = 'in_review';
			const ratioPct = Math.round((verifiedCount / targets.length) * 90);
			verifierNode.progressPct = Math.min(90, Math.max(STATUS_PROGRESS_PCT.in_review, ratioPct));
		}
	};

	// Reset dynamic statuses before replay so `atStep` is strictly deterministic
	for (const node of nodeMap.values()) {
		node.status = node.kind === 'coordinator' ? 'working' : 'queued';
		node.progressPct = STATUS_PROGRESS_PCT[node.status];
		node.reviewRounds = 0;
	}

	const latestBoardVerdictByNode = new Map<
		string,
		{ status: CrewNodeStatus; timestampMs: number | null }
	>();

	for (const step of replayedSteps) {
		const fromNode = nodeMap.get(step.fromNodeId);
		const toNode = step.toNodeId !== 'all' ? nodeMap.get(step.toNodeId) : undefined;

		if (step.kind === 'brief' && toNode) {
			if (toNode.status === 'queued') {
				toNode.status = 'dispatched';
				toNode.progressPct = STATUS_PROGRESS_PCT.dispatched;
			}
		} else if (step.kind === 'review_reject' && toNode) {
			if (toNode.kind !== 'coordinator') {
				toNode.reviewRounds += 1;
				toNode.status = step.verdict === 'blocked' ? 'blocked' : 'changes_requested';
				toNode.progressPct = STATUS_PROGRESS_PCT[toNode.status];
				if (step.postNumber !== null) {
					latestBoardVerdictByNode.set(toNode.id, {
						status: toNode.status,
						timestampMs: step.timestampMs,
					});
				}
			}
			if (fromNode && fromNode.kind !== 'coordinator') {
				fromNode.status = 'in_review';
				fromNode.progressPct = STATUS_PROGRESS_PCT.in_review;
			}
		} else if (step.kind === 'review_pass' && toNode) {
			if (toNode.kind !== 'coordinator') {
				toNode.reviewRounds += 1;
			}
			toNode.status = 'verified';
			toNode.progressPct = 100;
			if (step.postNumber !== null && toNode.kind !== 'coordinator') {
				latestBoardVerdictByNode.set(toNode.id, {
					status: 'verified',
					timestampMs: step.timestampMs,
				});
			}
			if (fromNode) {
				if (fromNode.kind === 'verifier') {
					// Prevent verifier nodes from hitting premature 100% completion until
					// every checked worker slice is verified.
					updateVerifierProgress(fromNode);
				} else if (fromNode.kind === 'monitor') {
					const workerAndVerifierNodes = Array.from(nodeMap.values()).filter(
						(n) => n.kind === 'worker' || n.kind === 'verifier'
					);
					if (
						workerAndVerifierNodes.length === 0 ||
						workerAndVerifierNodes.every((n) => n.status === 'verified')
					) {
						fromNode.status = 'verified';
						fromNode.progressPct = 100;
					} else {
						fromNode.status = 'in_review';
						fromNode.progressPct = STATUS_PROGRESS_PCT.in_review;
					}
				} else {
					fromNode.status = 'verified';
					fromNode.progressPct = 100;
				}
			}
		} else if (step.kind === 'pushback') {
			const blockedNode = toNode && toNode.kind !== 'coordinator' ? toNode : fromNode;
			if (toNode) {
				toNode.status = 'blocked';
				toNode.progressPct = STATUS_PROGRESS_PCT.blocked;
			} else if (fromNode) {
				fromNode.status = 'blocked';
				fromNode.progressPct = STATUS_PROGRESS_PCT.blocked;
			}
			// Record the timestamped blocking decision so an older telemetry pass at live head
			// cannot overwrite this board pushback back to `verified` (while preserving usage totals).
			if (step.postNumber !== null && blockedNode && blockedNode.kind !== 'coordinator') {
				latestBoardVerdictByNode.set(blockedNode.id, {
					status: 'blocked',
					timestampMs: step.timestampMs,
				});
			}
		} else if (fromNode && fromNode.kind !== 'coordinator') {
			if (
				step.kind === 'handoff' &&
				(step.toNodeId === 'coordinator' || toNode?.kind === 'verifier')
			) {
				if (
					fromNode.status === 'queued' ||
					fromNode.status === 'dispatched' ||
					fromNode.status === 'working' ||
					fromNode.status === 'changes_requested'
				) {
					fromNode.status = 'in_review';
					fromNode.progressPct = STATUS_PROGRESS_PCT.in_review;
				}
				if (
					toNode?.kind === 'verifier' &&
					(toNode.status === 'queued' ||
						toNode.status === 'dispatched' ||
						toNode.status === 'working')
				) {
					toNode.status = 'in_review';
					toNode.progressPct = STATUS_PROGRESS_PCT.in_review;
				}
			} else if (step.verdict === 'pass' && fromNode.kind !== 'worker') {
				fromNode.status = 'verified';
				fromNode.progressPct = 100;
			} else if (step.verdict === 'blocked') {
				fromNode.status = 'blocked';
				fromNode.progressPct = STATUS_PROGRESS_PCT.blocked;
				if (step.postNumber !== null) {
					latestBoardVerdictByNode.set(fromNode.id, {
						status: 'blocked',
						timestampMs: step.timestampMs,
					});
				}
			} else if (step.verdict === 'reject') {
				fromNode.status = 'changes_requested';
				fromNode.progressPct = STATUS_PROGRESS_PCT.changes_requested;
			} else if (fromNode.status === 'queued' || fromNode.status === 'dispatched') {
				fromNode.status = 'working';
				fromNode.progressPct = STATUS_PROGRESS_PCT.working;
			}
		}

		// Record dynamic interaction edge between distinct nodes
		if (step.toNodeId !== 'all' && step.fromNodeId !== step.toNodeId && fromNode && toNode) {
			const edgeKind: CrewEdgeKind =
				step.kind === 'banter' || step.kind === 'tool_event' ? 'handoff' : step.kind;
			const isBottleneck = edgeKind === 'review_reject' && toNode.reviewRounds >= 2;
			const label = isBottleneck
				? `critic-loop x${toNode.reviewRounds}`
				: step.wireTag || edgeKind.replace(/_/g, ' ');
			addEdge({
				id: `step:${step.stepIndex}:${step.fromNodeId}:${step.toNodeId}`,
				fromNodeId: step.fromNodeId,
				toNodeId: step.toNodeId,
				kind: edgeKind,
				label: cleanLabel(label, 40),
				active: step.stepIndex === effectiveStepLimit,
				postNumber: step.postNumber,
				timestampMs: step.timestampMs,
			});
		}
	}

	// Overlay wave telemetry status ONLY when viewing live head (`requestedAtStep === null`).
	// Sort oldest -> newest (breaking ties in reverse array order because `wave-telemetry-reader`
	// returns newest-first) so a newer reject is never overwritten by an older pass.
	if (requestedAtStep === null) {
		const chronologicalWaveEvents = waveEvents
			.map((ev, idx) => ({ ev, idx }))
			.sort((a, b) => {
				const aTs = Number.isFinite(a.ev.recordedAtMs) ? a.ev.recordedAtMs : 0;
				const bTs = Number.isFinite(b.ev.recordedAtMs) ? b.ev.recordedAtMs : 0;
				if (aTs !== bTs) return aTs - bTs;
				return b.idx - a.idx;
			});
		for (const { ev } of chronologicalWaveEvents) {
			const resolvedId = resolveWaveNodeId(ev.sliceId, ev.personaId);
			const node = nodeMap.get(resolvedId) ?? nodeMap.get(ev.sliceId) ?? nodeMap.get(ev.personaId);
			if (!node) continue;
			node.reviewRounds = Math.max(node.reviewRounds, 1 + ev.retryCount);

			const waveTs =
				Number.isFinite(ev.recordedAtMs) && ev.recordedAtMs > 0 ? ev.recordedAtMs : null;
			const boardDecision = latestBoardVerdictByNode.get(node.id);
			if (boardDecision) {
				// Cross-source precedence:
				// 1. Both timestamped: newer timestamp wins; equal-timestamp ties keep board reject/block over pass.
				// 2. Board timestamped, wave untimestamped: board wins.
				// 3. Board untimestamped, wave timestamped: timestamped wave telemetry wins.
				// 4. Both untimestamped: preserve board verdict.
				const boardIsRejectOrBlock =
					boardDecision.status === 'changes_requested' || boardDecision.status === 'blocked';
				if (boardDecision.timestampMs !== null) {
					if (waveTs === null || waveTs < boardDecision.timestampMs) {
						continue;
					}
					if (
						waveTs === boardDecision.timestampMs &&
						boardIsRejectOrBlock &&
						ev.checkerVerdict === 'pass'
					) {
						continue;
					}
				} else if (waveTs === null) {
					continue;
				}
			}

			if (ev.checkerVerdict === 'pass') {
				node.status = 'verified';
				node.progressPct = 100;
			} else if (ev.checkerVerdict === 'reject') {
				node.status = 'changes_requested';
				node.progressPct = STATUS_PROGRESS_PCT.changes_requested;
			} else if (ev.checkerVerdict === 'error') {
				node.status = 'failed';
				node.progressPct = STATUS_PROGRESS_PCT.failed;
			}
		}
		if (waveEvents.length > 0) {
			for (const node of nodeMap.values()) {
				if (node.kind === 'verifier') {
					updateVerifierProgress(node);
				}
			}
		}
	}

	// Coordinator completion follows all non-coordinator nodes
	const coordinatorNode = nodeMap.get('coordinator');
	const nonCoordinatorNodes = Array.from(nodeMap.values()).filter((n) => n.kind !== 'coordinator');
	if (coordinatorNode && nonCoordinatorNodes.length > 0) {
		if (nonCoordinatorNodes.every((n) => n.status === 'verified')) {
			coordinatorNode.status = 'verified';
			coordinatorNode.progressPct = 100;
		} else if (nonCoordinatorNodes.some((n) => n.status === 'failed' || n.status === 'blocked')) {
			coordinatorNode.status = 'blocked';
			coordinatorNode.progressPct = STATUS_PROGRESS_PCT.blocked;
		} else if (nonCoordinatorNodes.some((n) => n.status === 'in_review')) {
			coordinatorNode.status = 'in_review';
			coordinatorNode.progressPct = STATUS_PROGRESS_PCT.in_review;
		} else {
			coordinatorNode.status = 'working';
			coordinatorNode.progressPct = STATUS_PROGRESS_PCT.working;
		}
	}

	// 6. Derive task progress and phase from the uncapped node set before applying
	// rendered node/edge/segment caps, so 64+ worker plans with unfinished tail slices
	// are never marked Completed / 100%.
	const sortedAllNodes = sortNodesForDeterministicCap(Array.from(nodeMap.values()));
	const uncappedSegmentCandidates = sortedAllNodes.filter((n) => n.kind !== 'coordinator');
	const uncappedSegments: CrewProgressSegment[] = (
		uncappedSegmentCandidates.length > 0 ? uncappedSegmentCandidates : sortedAllNodes
	).map((n) => ({
		nodeId: n.id,
		personaId: n.personaId,
		label: n.displayName,
		status: n.status,
		weight: Math.max(1, n.ownedPaths.length || 1),
		completionPct: n.progressPct,
	}));
	const overallProgressPct = computeOverallProgressPct(uncappedSegments);
	const activePhaseLabel = computeActivePhaseLabel(sortedAllNodes);

	// 7. Enforce Ingested Caps (`64` nodes / `256` edges)
	const ingestedNodes = sortedAllNodes.slice(0, MAX_INGESTED_GRAPH_NODES);
	const ingestedNodeIds = new Set(ingestedNodes.map((n) => n.id));
	const ingestedNodesDropped = Math.max(0, sortedAllNodes.length - ingestedNodes.length);

	const validEdges = Array.from(edgeMap.values()).filter(
		(e) => ingestedNodeIds.has(e.fromNodeId) && ingestedNodeIds.has(e.toNodeId)
	);
	const ingestedEdges = validEdges.slice(0, MAX_INGESTED_GRAPH_EDGES);
	const ingestedEdgesDropped = Math.max(0, validEdges.length - ingestedEdges.length);

	// 7. Enforce Visible Caps (`32`/`64` expanded OR `9`/`12` overview auto-clustering)
	const isOverview = options.overview === true;
	const maxNodes = isOverview ? OVERVIEW_CLUSTER_MAX_NODES : MAX_VISIBLE_GRAPH_NODES;
	const maxEdges = isOverview ? OVERVIEW_CLUSTER_MAX_EDGES : MAX_VISIBLE_GRAPH_EDGES;

	const overflowClusters: CrewGraphOverflowCluster[] = [];
	let visibleNodes = ingestedNodes;
	let visibleEdges = ingestedEdges;
	let visibleNodesOmitted = ingestedNodesDropped;
	let visibleEdgesOmitted = ingestedEdgesDropped;

	if (ingestedNodes.length > maxNodes) {
		// Reserve 1 slot for the cluster summary or track overflow clusters
		const keepCount = Math.max(1, maxNodes);
		visibleNodes = ingestedNodes.slice(0, keepCount);
		const omitted = ingestedNodes.slice(keepCount);
		visibleNodesOmitted += omitted.length;

		// Group omitted nodes by role/phase into overflow cluster(s)
		const byPhase = new Map<string, CrewGraphNode[]>();
		for (const n of omitted) {
			const phase =
				n.kind === 'verifier'
					? 'Verification'
					: n.kind === 'monitor'
						? 'Monitoring'
						: `Wave ${n.waveNumber}`;
			const group = byPhase.get(phase) ?? [];
			group.push(n);
			byPhase.set(phase, group);
		}

		for (const [phase, members] of byPhase.entries()) {
			const clusterId = `cluster:${phase.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
			const clusterStatus: CrewNodeStatus = members.some(
				(m) => m.status === 'failed' || m.status === 'blocked'
			)
				? 'blocked'
				: members.some((m) => m.status === 'changes_requested')
					? 'changes_requested'
					: members.some((m) => m.status === 'in_review')
						? 'in_review'
						: members.some((m) => m.status === 'working' || m.status === 'dispatched')
							? 'working'
							: members.every((m) => m.status === 'verified')
								? 'verified'
								: 'queued';

			overflowClusters.push({
				clusterId,
				label: `${phase} (+${members.length} omitted)`,
				phase,
				memberNodeIds: members.map((m) => m.id),
				memberCount: members.length,
				status: clusterStatus,
				expanded: false,
			});
		}

		const visibleIds = new Set(visibleNodes.map((n) => n.id));
		const filtered = ingestedEdges.filter(
			(e) => visibleIds.has(e.fromNodeId) && visibleIds.has(e.toNodeId)
		);
		visibleEdgesOmitted += ingestedEdges.length - filtered.length;
		visibleEdges = filtered;
	}

	if (visibleEdges.length > maxEdges) {
		visibleEdgesOmitted += visibleEdges.length - maxEdges;
		visibleEdges = visibleEdges.slice(0, maxEdges);
	}

	// Re-index laneIndex deterministically per layer for clean layout
	const laneCounterByLayer = new Map<number, number>();
	for (const node of visibleNodes) {
		const idx = laneCounterByLayer.get(node.layer) ?? 0;
		node.laneIndex = idx;
		laneCounterByLayer.set(node.layer, idx + 1);
	}

	// 8. Build Rendered Segmented Progress Bar (capped to ingestedNodes)
	const segmentCandidates = ingestedNodes.filter((n) => n.kind !== 'coordinator');
	const segments: CrewProgressSegment[] = (
		segmentCandidates.length > 0 ? segmentCandidates : ingestedNodes
	).map((n) => ({
		nodeId: n.id,
		personaId: n.personaId,
		label: n.displayName,
		status: n.status,
		weight: Math.max(1, n.ownedPaths.length || 1),
		completionPct: n.progressPct,
	}));

	const rawModel: CrewGraphModel = {
		taskId: task.taskId,
		revision,
		generatedAtMs,
		overallProgressPct,
		activePhaseLabel,
		atStep: requestedAtStep,
		totalSteps,
		boardAuditGates,
		segments,
		nodes: visibleNodes,
		edges: visibleEdges,
		sequenceSteps: visibleSequenceSteps,
		overflowClusters,
		truncated: {
			nodesOmitted: visibleNodesOmitted,
			edgesOmitted: visibleEdgesOmitted,
			stepsOmitted,
		},
		boardParseWarning: board?.boardParseWarning ?? null,
	};

	// Always pass through DLP scrubber (and codename replacement when `--sanitized` is requested)
	const redacted = redactCrewPayload(rawModel, {
		sanitized: options.sanitized ?? false,
		workspaceHashSeed: task.workspaceHash ?? task.taskId,
		nowMs: generatedAtMs,
	});
	return redacted.data;
}

// ---------------------------------------------------------------------------
// Safe Deterministic Exporters (Text-Only Mermaid `.mmd` & Standalone SVG)
// ---------------------------------------------------------------------------

/**
 * Export a `CrewGraphModel` to safe, text-only Mermaid syntax (`sequenceDiagram` or `flowchart LR`).
 * All labels are DLP-scrubbed and stripped of injection/breaking characters.
 */
export function exportCrewGraphToMermaid(
	model: CrewGraphModel,
	options: ExportCrewDiagramOptions = {}
): string {
	const view = options.view ?? 'activity';
	const sanitized = options.sanitized ?? false;
	const projectLabel = sanitized
		? getSanitizedProjectCodename(options.workspaceHash ?? model.taskId)
		: cleanLabel(options.title ?? model.taskId, 64);

	const lines: string[] = [];
	if (sanitized) {
		lines.push(`%% ${CREW_REDACTION_VERIFIED_STAMP} | ${projectLabel}`);
	} else {
		lines.push(`%% Maestro Crew Diagram | ${safeMermaidLabel(projectLabel, 64)}`);
	}

	const getAlias = createMermaidAliasAllocator();

	if (view === 'sequence') {
		lines.push('sequenceDiagram');
		const declared = new Set<string>();
		for (const node of model.nodes) {
			const id = getAlias(node.id);
			if (!declared.has(id)) {
				declared.add(id);
				lines.push(`    participant ${id} as ${safeMermaidLabel(node.displayName, 40)}`);
			}
		}
		const hasBroadcastAll = model.sequenceSteps.some((s) => s.toNodeId === 'all');
		const allAlias = hasBroadcastAll ? getAlias('all') : null;
		if (allAlias && !declared.has(allAlias)) {
			declared.add(allAlias);
			lines.push(`    participant ${allAlias} as Board`);
		}
		for (const step of model.sequenceSteps) {
			const from = getAlias(step.fromNodeId);
			const to = step.toNodeId === 'all' && allAlias ? allAlias : getAlias(step.toNodeId);
			if (!declared.has(from)) {
				declared.add(from);
				lines.push(`    participant ${from} as ${safeMermaidLabel(step.fromNodeId, 40)}`);
			}
			if (!declared.has(to)) {
				declared.add(to);
				lines.push(`    participant ${to} as ${safeMermaidLabel(step.toNodeId, 40)}`);
			}
			const arrow = step.verdict === 'reject' || step.verdict === 'blocked' ? '--x' : '->>';
			const tagPrefix = step.wireTag ? `${safeMermaidLabel(step.wireTag, 28)} ` : '';
			const msg = safeMermaidLabel(`${tagPrefix}${step.summary || step.kind}`, 72);
			lines.push(`    ${from}${arrow}${to}: ${msg}`);
		}
		return redactCrewText(lines.join('\n'), { preserveNewlines: true }).text;
	}

	// Activity / Swimlane DAG (`flowchart LR`)
	lines.push('flowchart LR');
	for (const node of model.nodes) {
		const id = getAlias(node.id);
		const bottleneck = node.reviewRounds >= 2 ? ` [rounds=${node.reviewRounds}]` : '';
		const label = safeMermaidLabel(`${node.displayName} (${node.status})${bottleneck}`, 64);
		lines.push(`    ${id}["${label}"]`);
	}
	for (const cluster of model.overflowClusters) {
		const cid = getAlias(cluster.clusterId);
		const label = safeMermaidLabel(cluster.label, 48);
		lines.push(`    ${cid}["${label}"]`);
	}
	for (const edge of model.edges) {
		const from = getAlias(edge.fromNodeId);
		const to = getAlias(edge.toNodeId);
		const label = safeMermaidLabel(edge.label || edge.kind, 32);
		const connector = edge.kind === 'review_reject' || edge.kind === 'pushback' ? '-.->' : '-->';
		lines.push(`    ${from} ${connector}|"${label}"| ${to}`);
	}

	return redactCrewText(lines.join('\n'), { preserveNewlines: true }).text;
}

/**
 * Export a `CrewGraphModel` to a standalone, strictly XML-escaped SVG string.
 * Enforces EdgeLord Floor #2: ZERO `<script>`, ZERO `<foreignObject>`, ZERO `on*=` attributes,
 * ZERO external URLs, DLP-scrubbed, and optional `--sanitized` codename + `REDACTION VERIFIED` badge.
 */
export function exportCrewGraphToSvg(
	model: CrewGraphModel,
	options: ExportCrewDiagramOptions = {}
): string {
	const view = options.view ?? 'activity';
	const sanitized = options.sanitized ?? false;
	const headerTitle = sanitized
		? getSanitizedProjectCodename(options.workspaceHash ?? model.taskId)
		: cleanLabel(options.title ?? model.taskId, 64);

	const statusFill: Record<CrewNodeStatus, string> = {
		queued: '#27272A',
		dispatched: '#1E3A8A',
		working: '#1D4ED8',
		in_review: '#B45309',
		changes_requested: '#C2410C',
		verified: '#047857',
		blocked: '#991B1B',
		failed: '#7F1D1D',
	};

	const parts: string[] = [];

	if (view === 'sequence') {
		const participants = model.nodes.slice(0, MAX_VISIBLE_GRAPH_NODES);
		const colWidth = 170;
		const rowHeight = 42;
		const steps = model.sequenceSteps.slice(-MAX_SEQUENCE_STEPS);
		const droppedBySvgCap = Math.max(0, model.sequenceSteps.length - steps.length);
		const earlierOmitted = Math.max(0, model.truncated.stepsOmitted) + droppedBySvgCap;
		const hasOmissionBanner = earlierOmitted > 0;
		const headerHeight = hasOmissionBanner ? 124 : 96;
		const width = Math.max(560, participants.length * colWidth + 80);
		const height = Math.max(240, headerHeight + steps.length * rowHeight + 60);

		parts.push(
			`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(headerTitle)}">`
		);
		parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#09090B" rx="8"/>`);
		parts.push(
			`<text x="20" y="28" fill="#FAFAFA" font-family="system-ui, sans-serif" font-size="14" font-weight="700">${escapeXml(headerTitle)} (${model.overallProgressPct}%)</text>`
		);
		if (sanitized) {
			parts.push(
				`<text x="${width - 20}" y="28" text-anchor="end" fill="#34D399" font-family="monospace" font-size="11">${escapeXml(CREW_REDACTION_VERIFIED_STAMP)}</text>`
			);
		}

		const xByNode = new Map<string, number>();
		participants.forEach((node, idx) => {
			const cx = 60 + idx * colWidth + colWidth / 2 - 20;
			xByNode.set(node.id, cx);
			parts.push(
				`<rect x="${cx - 64}" y="44" width="128" height="32" rx="6" fill="${statusFill[node.status]}" stroke="#52525B"/>`
			);
			parts.push(
				`<text x="${cx}" y="64" text-anchor="middle" fill="#FAFAFA" font-family="system-ui, sans-serif" font-size="11">${escapeXml(cleanLabel(node.displayName, 20))}</text>`
			);
			parts.push(
				`<line x1="${cx}" y1="76" x2="${cx}" y2="${height - 24}" stroke="#3F3F46" stroke-dasharray="4 4"/>`
			);
		});

		if (hasOmissionBanner) {
			const totalCount = steps.length + earlierOmitted;
			const notice = `Showing latest ${steps.length} of ${totalCount} steps (${earlierOmitted} earlier omitted)`;
			parts.push(
				`<rect x="20" y="84" width="${width - 40}" height="24" rx="4" fill="#18181B" stroke="#52525B"/>`
			);
			parts.push(
				`<text x="${Math.round(width / 2)}" y="100" text-anchor="middle" fill="#D4D4D8" font-family="monospace" font-size="10">${escapeXml(notice)}</text>`
			);
		}

		steps.forEach((step, idx) => {
			const y = headerHeight + idx * rowHeight + 20;
			const x1 = xByNode.get(step.fromNodeId) ?? 60;
			const x2 = xByNode.get(step.toNodeId) ?? width - 60;
			const stroke =
				step.verdict === 'reject' || step.verdict === 'blocked'
					? '#F87171'
					: step.verdict === 'pass'
						? '#34D399'
						: '#60A5FA';
			const labelText = cleanLabel(
				`${step.wireTag ? `${step.wireTag} ` : ''}${step.summary || step.kind}`,
				48
			);
			parts.push(
				`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${stroke}" stroke-width="2"/>`
			);
			const midX = Math.round((x1 + x2) / 2);
			parts.push(
				`<text x="${midX}" y="${y - 6}" text-anchor="middle" fill="#E4E4E7" font-family="monospace" font-size="10">${escapeXml(labelText)}</text>`
			);
		});

		parts.push('</svg>');
		return redactCrewText(parts.join('\n'), { preserveNewlines: true }).text;
	}

	// Activity / Swimlane DAG SVG
	const nodes = model.nodes.slice(0, MAX_VISIBLE_GRAPH_NODES);
	const layerGapX = 220;
	const rowGapY = 82;
	const padX = 32;
	const padY = 68;
	const nodeW = 172;
	const nodeH = 52;

	let maxLayer = 0;
	let maxLane = 0;
	for (const n of nodes) {
		if (n.layer > maxLayer) maxLayer = n.layer;
		if (n.laneIndex > maxLane) maxLane = n.laneIndex;
	}

	const clusterOffset = model.overflowClusters.length > 0 ? 1 : 0;
	const width = Math.max(560, padX * 2 + (maxLayer + 1 + clusterOffset) * layerGapX);
	const height = Math.max(
		240,
		padY + (Math.max(maxLane + 1, model.overflowClusters.length) + 1) * rowGapY
	);

	parts.push(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(headerTitle)}">`
	);
	parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#09090B" rx="8"/>`);
	parts.push(
		`<text x="20" y="28" fill="#FAFAFA" font-family="system-ui, sans-serif" font-size="14" font-weight="700">${escapeXml(headerTitle)} | ${escapeXml(model.activePhaseLabel)} (${model.overallProgressPct}%)</text>`
	);
	if (sanitized) {
		parts.push(
			`<text x="${width - 20}" y="28" text-anchor="end" fill="#34D399" font-family="monospace" font-size="11">${escapeXml(CREW_REDACTION_VERIFIED_STAMP)}</text>`
		);
	}

	const posById = new Map<string, { x: number; y: number }>();
	for (const node of nodes) {
		const x = padX + node.layer * layerGapX;
		const y = padY + node.laneIndex * rowGapY;
		posById.set(node.id, { x, y });
	}

	// Render edges first so nodes draw cleanly on top
	for (const edge of model.edges) {
		const from = posById.get(edge.fromNodeId);
		const to = posById.get(edge.toNodeId);
		if (!from || !to) continue;
		const x1 = from.x + nodeW;
		const y1 = from.y + nodeH / 2;
		const x2 = to.x;
		const y2 = to.y + nodeH / 2;
		const stroke =
			edge.kind === 'review_reject' || edge.kind === 'pushback'
				? '#F87171'
				: edge.kind === 'review_pass'
					? '#34D399'
					: '#71717A';
		parts.push(
			`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${edge.active ? 2.5 : 1.5}"/>`
		);
	}

	// Render nodes
	for (const node of nodes) {
		const pos = posById.get(node.id);
		if (!pos) continue;
		const isBottleneck = node.reviewRounds >= 2;
		const borderColor = isBottleneck ? '#F59E0B' : '#52525B';
		parts.push(
			`<rect x="${pos.x}" y="${pos.y}" width="${nodeW}" height="${nodeH}" rx="8" fill="${statusFill[node.status]}" stroke="${borderColor}" stroke-width="${isBottleneck ? 2 : 1}"/>`
		);
		parts.push(
			`<text x="${pos.x + 10}" y="${pos.y + 21}" fill="#FAFAFA" font-family="system-ui, sans-serif" font-size="12" font-weight="600">${escapeXml(cleanLabel(node.displayName, 22))}</text>`
		);
		const sub = isBottleneck
			? `${node.status} | rounds:${node.reviewRounds}`
			: `${node.status} | ${node.progressPct}%`;
		parts.push(
			`<text x="${pos.x + 10}" y="${pos.y + 39}" fill="#D4D4D8" font-family="monospace" font-size="10">${escapeXml(sub)}</text>`
		);
	}

	// Render overflow clusters if any
	model.overflowClusters.forEach((cluster, idx) => {
		const x = padX + (maxLayer + 1) * layerGapX;
		const y = padY + idx * rowGapY;
		parts.push(
			`<rect x="${x}" y="${y}" width="${nodeW}" height="${nodeH}" rx="8" fill="#18181B" stroke="#A1A1AA" stroke-dasharray="4 3"/>`
		);
		parts.push(
			`<text x="${x + 10}" y="${y + 30}" fill="#E4E4E7" font-family="monospace" font-size="11">${escapeXml(cleanLabel(cluster.label, 24))}</text>`
		);
	});

	parts.push('</svg>');
	return redactCrewText(parts.join('\n'), { preserveNewlines: true }).text;
}
