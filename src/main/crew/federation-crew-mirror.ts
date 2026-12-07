/**
 * Cross-Machine Read-Only Federation Crew Mirror (`src/main/crew/federation-crew-mirror.ts`).
 *
 * 100% Electron-free, 100% memory-only (ZERO writes to `crew-cache.sqlite`, ZERO SSHFS/SMB/
 * remote SQLite mounts, ZERO remote write RPCs).
 *
 * EdgeLord Hard Floor #7 (P0) Enforcements:
 * - Pre-parse `<= 256 KB` frame size rejection BEFORE `JSON.parse` (never RuntimeServer's 32 MB).
 * - Authoritative local `peerId` / `hostLabel` stamping (ignores remote-claimed `peerId`/`hostId`
 *   and recursively strips `workspace_root_canonical` / `workspaceRootCanonical`).
 * - Total graph cardinality clamp: `<= 64` nodes and `<= 256` edges across the snapshot.
 * - Rate limits: `<= 1 Hz/peer`, `<= 4 Hz` aggregate, max `8` mirrored peers.
 * - Double-sided regulated enclave / compliance posture quarantine wall (`enclave_id` non-null or
 *   `compliance_posture !== 'commercial'` dropped on both egress and ingress).
 * - Ingress & egress `dlp-redactor.ts` scrubbing (including `CUI//`, `PHI:`, `ITAR`).
 * - Complete memory wipe and timer cancellation on disconnect or disable.
 */

import {
	CREW_FEDERATION_MAX_EDGES,
	CREW_FEDERATION_MAX_FRAME_BYTES,
	CREW_FEDERATION_MAX_NODES,
	CREW_FEDERATION_MAX_PEERS,
	CREW_FEDERATION_MIN_AGGREGATE_INTERVAL_MS,
	CREW_FEDERATION_MIN_PEER_INTERVAL_MS,
	CREW_FEDERATION_STALE_MS,
	type CrewBurnAnomalyAlert,
	type CrewFederationPeerConnectionState,
	type CrewFederationPeerSnapshot,
	type CrewFederationPeerSummary,
	type CrewGraphEdge,
	type CrewGraphModel,
	type CrewGraphNode,
	type CrewPersonaProfile,
	type CrewTaskSession,
} from '../../shared/crew/types';
import { FORBIDDEN_CREW_DTO_KEYS } from '../../shared/crew/constants';
import { serializedJsonByteLength } from '../../shared/jsonUtils';
import type { MaestroClient } from '../../shared/maestro-lib/client/types';
import type { PeerMirrorConnection } from '../../shared/maestro-lib/client/peer-mirror';
import { redactCrewPayload } from './dlp-redactor';
import { sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CREW_FEDERATION_MAX_TASKS = 32;
export const CREW_FEDERATION_MAX_ROSTER = 64;
export const CREW_FEDERATION_MAX_ALERTS = 32;
export const CREW_FEDERATION_POLL_INTERVAL_MS = 10_000;

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set<string>([
	...FORBIDDEN_CREW_DTO_KEYS,
	'__proto__',
	'constructor',
	'prototype',
]);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FederationPeerClientSource {
	peerId: string;
	hostLabel: string;
	connection: PeerMirrorConnection;
	client: MaestroClient | null;
	error?: string;
}

export type FederationCrewMirrorRejectReason =
	| 'frame_too_large'
	| 'invalid_json'
	| 'invalid_payload'
	| 'throttled_peer'
	| 'throttled_aggregate'
	| 'peer_cap_exceeded';

export type FederationCrewMirrorIngestResult =
	| { accepted: true; snapshot: CrewFederationPeerSnapshot }
	| { accepted: false; reason: FederationCrewMirrorRejectReason; detail: string };

export interface FederationCrewMirrorOptions {
	/** Provider returning connected SSH-forwarded Federation peer clients (read-only). */
	getPeerClients?: () => readonly FederationPeerClientSource[];
	/** Poll interval in ms (defaults to 10s, clamped >= 1000ms). */
	pollIntervalMs?: number;
	/** Optional clock override for deterministic tests. */
	now?: () => number;
	/** Optional listener notified when a mirrored peer snapshot updates or disconnects. */
	onChange?: (peerId: string) => void;
}

export interface LocalCrewMirrorEgressInput {
	tasks: readonly CrewTaskSession[];
	roster?: readonly CrewPersonaProfile[];
	alerts?: readonly CrewBurnAnomalyAlert[];
	graphsByTaskId?: Readonly<Record<string, CrewGraphModel>>;
	maxTasks?: number;
	includeRoster?: boolean;
	nowMs?: number;
}

// ---------------------------------------------------------------------------
// Pre-Parse & Quarantine Helpers
// ---------------------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Compute raw UTF-8 byte length of an incoming frame BEFORE calling `JSON.parse`. */
export function measureRawFrameBytes(raw: string | Buffer | Uint8Array): number {
	if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
	return raw.byteLength;
}

/**
 * Strip forbidden keys (`workspace_root_canonical`, `workspaceRootCanonical`, prototype keys)
 * recursively from any untrusted remote payload.
 */
function stripForbiddenKeysDeep(value: unknown, depth = 0): unknown {
	if (depth > 16 || value === null || typeof value !== 'object') return value;
	if (Array.isArray(value)) {
		return value.map((item) => stripForbiddenKeysDeep(item, depth + 1));
	}
	const out: Record<string, unknown> = {};
	for (const key of Object.getOwnPropertyNames(value)) {
		if (FORBIDDEN_KEY_SET.has(key)) continue;
		out[key] = stripForbiddenKeysDeep((value as Record<string, unknown>)[key], depth + 1);
	}
	return out;
}

/**
 * Floor #7 Enclave & Compliance Posture Wall:
 * Returns `true` if a record carries a non-null `enclave_id` / `enclaveId` or a
 * non-commercial `compliance_posture` / `compliancePosture` (e.g. `itar`, `hipaa`, `cui`,
 * `fedramp`, `airgap`, `govcloud`), and MUST be quarantined.
 */
export function isRegulatedEnclaveRecord(record: unknown): boolean {
	if (!isPlainRecord(record)) return false;
	const rawEnclave = record.enclaveId ?? record.enclave_id;
	if (typeof rawEnclave === 'string' && rawEnclave.trim().length > 0) {
		return true;
	}
	if (rawEnclave !== undefined && rawEnclave !== null && rawEnclave !== '') {
		return true;
	}
	const rawPosture = record.compliancePosture ?? record.compliance_posture;
	if (typeof rawPosture === 'string') {
		const norm = rawPosture.trim().toLowerCase();
		if (norm.length > 0 && norm !== 'commercial') {
			return true;
		}
	}
	return false;
}

function sanitizeLabel(raw: unknown, fallback: string, maxChars = 64): string {
	if (typeof raw !== 'string') return fallback;
	const clean = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars }).trim();
	return clean || fallback;
}

function clampGraphs(
	rawGraphs: unknown,
	allowedTaskIds: ReadonlySet<string>,
	localPeerId: string
): Record<string, CrewGraphModel> {
	const result: Record<string, CrewGraphModel> = {};
	if (!isPlainRecord(rawGraphs)) return result;

	let remainingNodes = CREW_FEDERATION_MAX_NODES;
	let remainingEdges = CREW_FEDERATION_MAX_EDGES;

	for (const [rawTaskId, candidate] of Object.entries(rawGraphs)) {
		if (remainingNodes <= 0) break;
		if (!isPlainRecord(candidate)) continue;
		if (isRegulatedEnclaveRecord(candidate)) continue;

		const namespacedId = rawTaskId.startsWith(`peer:${localPeerId}:`)
			? rawTaskId
			: `peer:${localPeerId}:${sanitizeLabel(rawTaskId, 'task', 80)}`;
		if (allowedTaskIds.size > 0 && !allowedTaskIds.has(namespacedId)) continue;

		const rawNodes = Array.isArray(candidate.nodes) ? candidate.nodes : [];
		const keptNodes: CrewGraphNode[] = [];
		const keptNodeIds = new Set<string>();
		for (const item of rawNodes) {
			if (remainingNodes <= 0) break;
			if (!isPlainRecord(item) || isRegulatedEnclaveRecord(item)) continue;
			const nodeId = sanitizeLabel(item.id, '', 64);
			if (!nodeId || keptNodeIds.has(nodeId)) continue;
			keptNodeIds.add(nodeId);
			keptNodes.push({
				...(stripForbiddenKeysDeep(item) as unknown as CrewGraphNode),
				id: nodeId,
				displayName: sanitizeLabel(item.displayName, nodeId, 64),
				personaId: sanitizeLabel(item.personaId, nodeId, 48),
			});
			remainingNodes -= 1;
		}

		const rawEdges = Array.isArray(candidate.edges) ? candidate.edges : [];
		const keptEdges: CrewGraphEdge[] = [];
		for (const item of rawEdges) {
			if (remainingEdges <= 0) break;
			if (!isPlainRecord(item) || isRegulatedEnclaveRecord(item)) continue;
			const fromNodeId = sanitizeLabel(item.fromNodeId ?? item.from, '', 64);
			const toNodeId = sanitizeLabel(item.toNodeId ?? item.to, '', 64);
			if (!fromNodeId || !toNodeId || !keptNodeIds.has(fromNodeId) || !keptNodeIds.has(toNodeId)) {
				continue;
			}
			keptEdges.push({
				...(stripForbiddenKeysDeep(item) as unknown as CrewGraphEdge),
				id: sanitizeLabel(item.id, `${fromNodeId}->${toNodeId}`, 96),
				fromNodeId,
				toNodeId,
				label: sanitizeLabel(item.label, '', 80),
			});
			remainingEdges -= 1;
		}

		const baseGraph = stripForbiddenKeysDeep(candidate) as unknown as CrewGraphModel;
		result[namespacedId] = {
			...baseGraph,
			taskId: namespacedId,
			nodes: keptNodes,
			edges: keptEdges,
		};
	}

	return result;
}

/**
 * Sanitize and validate a decoded Crew mirror JSON payload under Floor #7 rules.
 * Always stamps `peerId` and `hostLabel` locally, strips forbidden keys, quarantines
 * regulated enclaves, enforces `<= 64` nodes / `<= 256` edges, and runs ingress DLP.
 */
export function sanitizeCrewMirrorPayload(
	localPeerId: string,
	localHostLabel: string,
	rawPayload: unknown,
	options: { latencyMs?: number | null; nowMs?: number } = {}
): CrewFederationPeerSnapshot | null {
	if (!isPlainRecord(rawPayload)) return null;

	const nowMs = options.nowMs ?? Date.now();
	const cleanPeerId = sanitizeLabel(localPeerId, 'peer', 64);
	const cleanHostLabel = sanitizeLabel(localHostLabel, cleanPeerId, 64);

	let quarantinedEnclaveCount = 0;

	// Whole-snapshot enclave quarantine check
	if (isRegulatedEnclaveRecord(rawPayload)) {
		return {
			peerId: cleanPeerId,
			hostLabel: cleanHostLabel,
			connectionState: 'connected',
			stale: false,
			offline: false,
			readOnly: true,
			latencyMs: options.latencyMs ?? null,
			syncedAtMs: nowMs,
			tasks: [],
			roster: [],
			alerts: [],
			graphsByTaskId: {},
			quarantinedEnclaveCount: 1,
		};
	}

	// Sanitize tasks (quarantine non-commercial/enclave tasks, strip forbidden keys, namespace taskId)
	const rawTasks = Array.isArray(rawPayload.tasks) ? rawPayload.tasks : [];
	const tasks: CrewTaskSession[] = [];
	const allowedTaskIds = new Set<string>();
	for (const rawTask of rawTasks) {
		if (tasks.length >= CREW_FEDERATION_MAX_TASKS) break;
		if (!isPlainRecord(rawTask)) continue;
		if (isRegulatedEnclaveRecord(rawTask)) {
			quarantinedEnclaveCount += 1;
			continue;
		}
		const remoteTaskId = sanitizeLabel(rawTask.taskId, '', 80);
		if (!remoteTaskId) continue;
		const stripped = stripForbiddenKeysDeep(rawTask) as unknown as CrewTaskSession;
		const namespacedTaskId = remoteTaskId.startsWith(`peer:${cleanPeerId}:`)
			? remoteTaskId
			: `peer:${cleanPeerId}:${remoteTaskId}`;
		allowedTaskIds.add(namespacedTaskId);
		tasks.push({
			...stripped,
			taskId: namespacedTaskId,
			workspaceLabel: sanitizeLabel(stripped.workspaceLabel, cleanHostLabel, 64),
			title: sanitizeLabel(stripped.title, remoteTaskId, 140),
			promptPreview: sanitizeLabel(stripped.promptPreview, '', 200),
		});
	}

	// Sanitize roster (cap <= 64, quarantine regulated records)
	const rawRoster = Array.isArray(rawPayload.roster) ? rawPayload.roster : [];
	const roster: CrewPersonaProfile[] = [];
	for (const rawPersona of rawRoster) {
		if (roster.length >= CREW_FEDERATION_MAX_ROSTER) break;
		if (!isPlainRecord(rawPersona)) continue;
		if (isRegulatedEnclaveRecord(rawPersona)) {
			quarantinedEnclaveCount += 1;
			continue;
		}
		const personaId = sanitizeLabel(rawPersona.id, '', 48).toLowerCase();
		if (!personaId) continue;
		const stripped = stripForbiddenKeysDeep(rawPersona) as unknown as CrewPersonaProfile;
		roster.push({
			...stripped,
			id: personaId,
			displayName: sanitizeLabel(stripped.displayName, personaId, 64),
			handle: sanitizeLabel(stripped.handle, personaId, 64),
		});
	}

	// Sanitize alerts (cap <= 32, quarantine regulated records)
	const rawAlerts = Array.isArray(rawPayload.alerts) ? rawPayload.alerts : [];
	const alerts: CrewBurnAnomalyAlert[] = [];
	for (const rawAlert of rawAlerts) {
		if (alerts.length >= CREW_FEDERATION_MAX_ALERTS) break;
		if (!isPlainRecord(rawAlert)) continue;
		if (isRegulatedEnclaveRecord(rawAlert)) {
			quarantinedEnclaveCount += 1;
			continue;
		}
		const stripped = stripForbiddenKeysDeep(rawAlert) as unknown as CrewBurnAnomalyAlert;
		alerts.push(stripped);
	}

	// Sanitize and clamp graphs (<= 64 nodes / <= 256 edges TOTAL across the snapshot)
	const graphsByTaskId = clampGraphs(rawPayload.graphsByTaskId, allowedTaskIds, cleanPeerId);

	// Ingress DLP scrubbing (strips secrets, CUI//, PHI:, ITAR markers, paths)
	const scrubbed = redactCrewPayload({
		tasks,
		roster,
		alerts,
		graphsByTaskId,
	}).data;

	return {
		peerId: cleanPeerId,
		hostLabel: cleanHostLabel,
		connectionState: 'connected',
		stale: false,
		offline: false,
		readOnly: true,
		latencyMs: options.latencyMs ?? null,
		syncedAtMs: nowMs,
		tasks: scrubbed.tasks,
		roster: scrubbed.roster,
		alerts: scrubbed.alerts,
		graphsByTaskId: scrubbed.graphsByTaskId,
		quarantinedEnclaveCount,
	};
}

/**
 * Floor #7 P0: Parse and sanitize a raw incoming WS frame string/Buffer, strictly rejecting
 * any frame `> 256 KB` **pre-parse** BEFORE calling `JSON.parse`.
 */
export function parseRawCrewMirrorFrame(
	localPeerId: string,
	localHostLabel: string,
	rawFrame: string | Buffer | Uint8Array,
	options: { latencyMs?: number | null; nowMs?: number } = {}
): FederationCrewMirrorIngestResult {
	const bytes = measureRawFrameBytes(rawFrame);
	if (bytes > CREW_FEDERATION_MAX_FRAME_BYTES) {
		return {
			accepted: false,
			reason: 'frame_too_large',
			detail: `Rejected Crew mirror frame (${bytes} bytes > ${CREW_FEDERATION_MAX_FRAME_BYTES} byte pre-parse ceiling)`,
		};
	}

	let parsed: unknown;
	try {
		const text = typeof rawFrame === 'string' ? rawFrame : Buffer.from(rawFrame).toString('utf8');
		parsed = JSON.parse(text);
	} catch {
		return {
			accepted: false,
			reason: 'invalid_json',
			detail: 'Malformed JSON in Crew mirror frame',
		};
	}

	const payload =
		isPlainRecord(parsed) && isPlainRecord(parsed.snapshot) ? parsed.snapshot : parsed;
	const snapshot = sanitizeCrewMirrorPayload(localPeerId, localHostLabel, payload, options);
	if (!snapshot) {
		return {
			accepted: false,
			reason: 'invalid_payload',
			detail: 'Crew mirror payload failed schema validation',
		};
	}

	return { accepted: true, snapshot };
}

/**
 * Egress builder used by remote `maestro-cli host` / desktop `CrewMirrorProvider`:
 * filters out regulated enclaves, strips forbidden canonical paths, clamps nodes/edges,
 * runs egress `dlp-redactor.ts`, and enforces `<= 256 KB` serialized size.
 */
export function buildLocalCrewMirrorEgressPayload(
	input: LocalCrewMirrorEgressInput
): Record<string, unknown> {
	const maxTasks = Math.max(1, Math.min(CREW_FEDERATION_MAX_TASKS, input.maxTasks ?? 16));
	const commercialTasks = input.tasks
		.filter((task) => !isRegulatedEnclaveRecord(task))
		.slice(0, maxTasks)
		.map((task) => stripForbiddenKeysDeep(task));

	const allowedIds = new Set(
		commercialTasks
			.map((t) => (isPlainRecord(t) && typeof t.taskId === 'string' ? t.taskId : ''))
			.filter(Boolean)
	);

	const commercialRoster =
		input.includeRoster === false
			? []
			: (input.roster ?? [])
					.filter((p) => !isRegulatedEnclaveRecord(p))
					.slice(0, CREW_FEDERATION_MAX_ROSTER)
					.map((p) => stripForbiddenKeysDeep(p));

	const commercialAlerts = (input.alerts ?? [])
		.filter((a) => !isRegulatedEnclaveRecord(a))
		.slice(0, CREW_FEDERATION_MAX_ALERTS)
		.map((a) => stripForbiddenKeysDeep(a));

	// Clamp graphs to <= 64 nodes / <= 256 edges on egress as well
	const graphsByTaskId: Record<string, unknown> = {};
	let remainingNodes = CREW_FEDERATION_MAX_NODES;
	let remainingEdges = CREW_FEDERATION_MAX_EDGES;
	for (const [taskId, graph] of Object.entries(input.graphsByTaskId ?? {})) {
		if (!allowedIds.has(taskId) || remainingNodes <= 0) continue;
		if (isRegulatedEnclaveRecord(graph)) continue;
		const keptNodes = graph.nodes.slice(0, remainingNodes);
		remainingNodes -= keptNodes.length;
		const keptIds = new Set(keptNodes.map((n) => n.id));
		const keptEdges = graph.edges
			.filter((e) => keptIds.has(e.fromNodeId) && keptIds.has(e.toNodeId))
			.slice(0, remainingEdges);
		remainingEdges -= keptEdges.length;
		graphsByTaskId[taskId] = stripForbiddenKeysDeep({
			...graph,
			nodes: keptNodes,
			edges: keptEdges,
		});
	}

	const scrubbed = redactCrewPayload({
		tasks: commercialTasks,
		roster: commercialRoster,
		alerts: commercialAlerts,
		graphsByTaskId,
		generatedAtMs: input.nowMs ?? Date.now(),
	}).data as Record<string, unknown>;

	// Guarantee <= 256 KB on egress by dropping graphs/roster first if oversized
	if ((serializedJsonByteLength(scrubbed) ?? Infinity) > CREW_FEDERATION_MAX_FRAME_BYTES) {
		scrubbed.graphsByTaskId = {};
	}
	if ((serializedJsonByteLength(scrubbed) ?? Infinity) > CREW_FEDERATION_MAX_FRAME_BYTES) {
		scrubbed.roster = [];
	}
	while (
		Array.isArray(scrubbed.tasks) &&
		scrubbed.tasks.length > 0 &&
		(serializedJsonByteLength(scrubbed) ?? Infinity) > CREW_FEDERATION_MAX_FRAME_BYTES
	) {
		scrubbed.tasks.pop();
	}

	return scrubbed;
}

// ---------------------------------------------------------------------------
// Memory-Only FederationCrewMirror Service
// ---------------------------------------------------------------------------

export class FederationCrewMirror {
	private readonly getPeerClients: () => readonly FederationPeerClientSource[];
	private readonly pollIntervalMs: number;
	private readonly now: () => number;
	private readonly onChange?: (peerId: string) => void;

	/** Strictly memory-only store: NEVER persisted to `crew-cache.sqlite`. */
	private readonly snapshots = new Map<string, CrewFederationPeerSnapshot>();
	private readonly lastAcceptedByPeer = new Map<string, number>();
	private lastAggregateAcceptedMs = 0;

	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	private paused = false;

	constructor(options: FederationCrewMirrorOptions = {}) {
		this.getPeerClients = options.getPeerClients ?? (() => []);
		this.pollIntervalMs = Math.max(
			CREW_FEDERATION_MIN_PEER_INTERVAL_MS,
			options.pollIntervalMs ?? CREW_FEDERATION_POLL_INTERVAL_MS
		);
		this.now = options.now ?? (() => Date.now());
		this.onChange = options.onChange;
	}

	/** Start periodic read-only polling of connected federated peers (capped at 8 peers). */
	start(): void {
		if (this.running) return;
		this.running = true;
		if (!this.paused) {
			this.ensurePollTimer();
		}
	}

	/** Pause polling when Crew HQ is hidden/blurred without wiping existing memory. */
	setVisibilityPaused(paused: boolean): void {
		this.paused = paused;
		if (paused) {
			this.clearPollTimer();
		} else if (this.running) {
			this.ensurePollTimer();
		}
	}

	/**
	 * Floor #7 clean teardown on disable or shutdown: cancels all timers and wipes all
	 * in-memory mirrored peer snapshots and throttle state (`0` leaked handles).
	 */
	stop(): void {
		this.running = false;
		this.paused = false;
		this.clearPollTimer();
		this.snapshots.clear();
		this.lastAcceptedByPeer.clear();
		this.lastAggregateAcceptedMs = 0;
	}

	private ensurePollTimer(): void {
		if (this.pollTimer) return;
		this.pollTimer = setInterval(() => {
			void this.pollAllPeers();
		}, this.pollIntervalMs);
		if (typeof this.pollTimer.unref === 'function') {
			this.pollTimer.unref();
		}
	}

	private clearPollTimer(): void {
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}

	private checkThrottleAndPeerCap(
		peerId: string,
		nowMs: number
	): FederationCrewMirrorRejectReason | null {
		if (!this.snapshots.has(peerId) && this.snapshots.size >= CREW_FEDERATION_MAX_PEERS) {
			return 'peer_cap_exceeded';
		}
		const prevPeerMs = this.lastAcceptedByPeer.get(peerId) ?? 0;
		if (prevPeerMs > 0 && nowMs - prevPeerMs < CREW_FEDERATION_MIN_PEER_INTERVAL_MS) {
			return 'throttled_peer';
		}
		if (
			this.lastAggregateAcceptedMs > 0 &&
			nowMs - this.lastAggregateAcceptedMs < CREW_FEDERATION_MIN_AGGREGATE_INTERVAL_MS
		) {
			return 'throttled_aggregate';
		}
		return null;
	}

	/**
	 * Ingest a raw WS JSON frame string/Buffer for an authoritative local `peerId` / `hostLabel`.
	 * Enforces pre-parse `<= 256 KB`, max 8 peers, `<= 1 Hz/peer`, `<= 4 Hz` aggregate,
	 * local `peerId` stamping, enclave quarantine, graph caps, and ingress DLP.
	 */
	ingestRawFrame(
		localPeerId: string,
		localHostLabel: string,
		rawFrame: string | Buffer | Uint8Array,
		latencyMs: number | null = null
	): FederationCrewMirrorIngestResult {
		const nowMs = this.now();
		const cleanPeerId = sanitizeLabel(localPeerId, '', 64);
		if (!cleanPeerId) {
			return { accepted: false, reason: 'invalid_payload', detail: 'Missing local peerId' };
		}

		// Pre-parse size check runs FIRST (before throttle mutation or JSON.parse)
		const rawBytes = measureRawFrameBytes(rawFrame);
		if (rawBytes > CREW_FEDERATION_MAX_FRAME_BYTES) {
			return {
				accepted: false,
				reason: 'frame_too_large',
				detail: `Rejected Crew mirror frame (${rawBytes} bytes > ${CREW_FEDERATION_MAX_FRAME_BYTES} byte pre-parse ceiling)`,
			};
		}

		const gateFailure = this.checkThrottleAndPeerCap(cleanPeerId, nowMs);
		if (gateFailure) {
			return {
				accepted: false,
				reason: gateFailure,
				detail: `Crew mirror frame dropped (${gateFailure})`,
			};
		}

		const parsed = parseRawCrewMirrorFrame(cleanPeerId, localHostLabel, rawFrame, {
			latencyMs,
			nowMs,
		});
		if (!parsed.accepted) return parsed;

		this.snapshots.set(cleanPeerId, parsed.snapshot);
		this.lastAcceptedByPeer.set(cleanPeerId, nowMs);
		this.lastAggregateAcceptedMs = nowMs;
		this.onChange?.(cleanPeerId);
		return parsed;
	}

	/** Poll a single federated peer over its held authenticated SSH-forwarded WS `MaestroClient`. */
	async pollPeer(source: FederationPeerClientSource): Promise<CrewFederationPeerSnapshot | null> {
		const nowMs = this.now();
		const peerId = sanitizeLabel(source.peerId, '', 64);
		const hostLabel = sanitizeLabel(source.hostLabel, peerId, 64);
		if (!peerId) return null;

		if (!this.snapshots.has(peerId) && this.snapshots.size >= CREW_FEDERATION_MAX_PEERS) {
			return null;
		}

		const existing = this.snapshots.get(peerId) ?? null;

		// Handle disconnected / offline / reconnecting states cleanly
		if (!source.client || source.connection !== 'connected') {
			const isReconnecting =
				source.connection === 'connecting' || source.connection === 'reconnecting';
			const state: CrewFederationPeerConnectionState = isReconnecting ? 'stale' : 'offline';
			const next: CrewFederationPeerSnapshot = existing
				? {
						...existing,
						peerId,
						hostLabel,
						connectionState: state,
						stale: true,
						offline: !isReconnecting,
						readOnly: true,
						...(source.error ? { error: source.error } : {}),
					}
				: {
						peerId,
						hostLabel,
						connectionState: state,
						stale: true,
						offline: !isReconnecting,
						readOnly: true,
						latencyMs: null,
						syncedAtMs: null,
						tasks: [],
						roster: [],
						alerts: [],
						graphsByTaskId: {},
						quarantinedEnclaveCount: 0,
						...(source.error ? { error: source.error } : {}),
					};
			this.snapshots.set(peerId, next);
			return next;
		}

		if (!source.client.crewMirror) {
			const unsupported: CrewFederationPeerSnapshot = {
				peerId,
				hostLabel,
				connectionState: 'unsupported',
				stale: false,
				offline: false,
				readOnly: true,
				latencyMs: null,
				syncedAtMs: existing?.syncedAtMs ?? null,
				tasks: [],
				roster: [],
				alerts: [],
				graphsByTaskId: {},
				quarantinedEnclaveCount: 0,
				error: 'Remote host does not support Crew mirroring.',
			};
			this.snapshots.set(peerId, unsupported);
			return unsupported;
		}

		const gateFailure = this.checkThrottleAndPeerCap(peerId, nowMs);
		if (gateFailure) {
			return this.decorateFreshness(existing);
		}

		const startedAt = this.now();
		const result = await source.client.crewMirror.getSnapshot({
			maxTasks: 16,
			includeRoster: true,
			timeoutMs: 5000,
		});
		const finishedAt = this.now();
		const latencyMs = Math.max(0, finishedAt - startedAt);

		if (!result.ok) {
			const isUnsupported = result.error.code === 'unsupported';
			const next: CrewFederationPeerSnapshot = {
				...(existing ?? {
					tasks: [],
					roster: [],
					alerts: [],
					graphsByTaskId: {},
					quarantinedEnclaveCount: 0,
					syncedAtMs: null,
				}),
				peerId,
				hostLabel,
				connectionState: isUnsupported ? 'unsupported' : 'offline',
				stale: true,
				offline: !isUnsupported,
				readOnly: true,
				latencyMs,
				error: result.error.message,
			};
			this.snapshots.set(peerId, next);
			return next;
		}

		if (!result.value.supported || !result.value.snapshot) {
			const next: CrewFederationPeerSnapshot = {
				peerId,
				hostLabel,
				connectionState: 'unsupported',
				stale: false,
				offline: false,
				readOnly: true,
				latencyMs,
				syncedAtMs: existing?.syncedAtMs ?? null,
				tasks: [],
				roster: [],
				alerts: [],
				graphsByTaskId: {},
				quarantinedEnclaveCount: 0,
				error: 'Crew is disabled or unavailable on this host.',
			};
			this.snapshots.set(peerId, next);
			return next;
		}

		// Serialize to verify <= 256 KB bound before accepting
		const byteLen = serializedJsonByteLength(result.value.snapshot);
		if (byteLen === null || byteLen > CREW_FEDERATION_MAX_FRAME_BYTES) {
			return this.decorateFreshness(existing);
		}

		const sanitized = sanitizeCrewMirrorPayload(peerId, hostLabel, result.value.snapshot, {
			latencyMs,
			nowMs: finishedAt,
		});
		if (!sanitized) return this.decorateFreshness(existing);

		this.snapshots.set(peerId, sanitized);
		this.lastAcceptedByPeer.set(peerId, finishedAt);
		this.lastAggregateAcceptedMs = finishedAt;
		this.onChange?.(peerId);
		return sanitized;
	}

	/** Poll up to `CREW_FEDERATION_MAX_PEERS` (8) configured federated peers. */
	async pollAllPeers(): Promise<CrewFederationPeerSummary[]> {
		const sources = this.getPeerClients().slice(0, CREW_FEDERATION_MAX_PEERS);
		const activeIds = new Set(sources.map((s) => s.peerId));
		// Remove snapshots for peers no longer configured
		for (const knownPeerId of [...this.snapshots.keys()]) {
			if (!activeIds.has(knownPeerId) && sources.length > 0) {
				this.snapshots.delete(knownPeerId);
				this.lastAcceptedByPeer.delete(knownPeerId);
			}
		}
		for (const source of sources) {
			await this.pollPeer(source);
		}
		return this.listPeers();
	}

	/** Handle clean disconnect of a single peer without leaking stale active state. */
	handlePeerDisconnected(peerId: string, error?: string): void {
		const existing = this.snapshots.get(peerId);
		if (!existing) return;
		this.snapshots.set(peerId, {
			...existing,
			connectionState: 'offline',
			stale: true,
			offline: true,
			readOnly: true,
			...(error ? { error } : {}),
		});
		this.onChange?.(peerId);
	}

	/** Drop a disconnected or removed peer completely from memory. */
	removePeer(peerId: string): void {
		this.snapshots.delete(peerId);
		this.lastAcceptedByPeer.delete(peerId);
	}

	private decorateFreshness(
		snap: CrewFederationPeerSnapshot | null
	): CrewFederationPeerSnapshot | null {
		if (!snap) return null;
		const nowMs = this.now();
		const isStaleByAge =
			snap.syncedAtMs !== null && nowMs - snap.syncedAtMs > CREW_FEDERATION_STALE_MS;
		const stale = snap.stale || isStaleByAge;
		const connectionState: CrewFederationPeerConnectionState = snap.offline
			? 'offline'
			: snap.connectionState === 'unsupported'
				? 'unsupported'
				: stale
					? 'stale'
					: 'connected';
		return {
			...snap,
			connectionState,
			stale,
			readOnly: true,
		};
	}

	/** List read-only summaries for all known/connected federated peers. */
	listPeers(): CrewFederationPeerSummary[] {
		const byId = new Map<string, CrewFederationPeerSummary>();

		for (const source of this.getPeerClients().slice(0, CREW_FEDERATION_MAX_PEERS)) {
			const snap = this.decorateFreshness(this.snapshots.get(source.peerId) ?? null);
			const offline =
				snap?.offline ??
				(source.connection !== 'connected' &&
					source.connection !== 'connecting' &&
					source.connection !== 'reconnecting');
			const stale =
				snap?.stale ?? (source.connection === 'connecting' || source.connection === 'reconnecting');
			const connectionState: CrewFederationPeerConnectionState =
				snap?.connectionState ?? (offline ? 'offline' : stale ? 'stale' : 'connected');
			byId.set(source.peerId, {
				peerId: source.peerId,
				hostLabel: sanitizeLabel(source.hostLabel, source.peerId, 64),
				connectionState,
				stale,
				offline,
				readOnly: true,
				latencyMs: snap?.latencyMs ?? null,
				lastSyncedAtMs: snap?.syncedAtMs ?? null,
				activeTaskCount:
					snap?.tasks.filter(
						(t) => t.status === 'running' || t.status === 'waiting_review' || t.status === 'queued'
					).length ?? 0,
				alertCount: snap?.alerts.length ?? 0,
				...(snap?.error || source.error ? { error: snap?.error ?? source.error } : {}),
			});
		}

		// Also include peers ingested directly (e.g. pushed frames or test fixtures)
		for (const [peerId, rawSnap] of this.snapshots.entries()) {
			if (byId.has(peerId)) continue;
			const snap = this.decorateFreshness(rawSnap)!;
			byId.set(peerId, {
				peerId: snap.peerId,
				hostLabel: snap.hostLabel,
				connectionState: snap.connectionState,
				stale: snap.stale,
				offline: snap.offline,
				readOnly: true,
				latencyMs: snap.latencyMs,
				lastSyncedAtMs: snap.syncedAtMs,
				activeTaskCount: snap.tasks.filter(
					(t) => t.status === 'running' || t.status === 'waiting_review' || t.status === 'queued'
				).length,
				alertCount: snap.alerts.length,
				...(snap.error ? { error: snap.error } : {}),
			});
		}

		return [...byId.values()].slice(0, CREW_FEDERATION_MAX_PEERS);
	}

	/** Return the bounded, memory-only read-only snapshot for a single peer (or null if unknown). */
	getPeerSnapshot(peerId: string): CrewFederationPeerSnapshot | null {
		const raw = this.snapshots.get(peerId);
		if (!raw) return null;
		return this.decorateFreshness(raw);
	}

	/** Current in-memory peer count (diagnostic / teardown test helper). */
	getInMemoryPeerCount(): number {
		return this.snapshots.size;
	}
}
