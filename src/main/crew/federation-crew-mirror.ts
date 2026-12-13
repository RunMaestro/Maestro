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

import * as crypto from 'crypto';
import {
	CREW_FEDERATION_MAX_EDGES,
	CREW_FEDERATION_MAX_FRAME_BYTES,
	CREW_FEDERATION_MAX_NODES,
	CREW_FEDERATION_MAX_PEERS,
	CREW_FEDERATION_MIN_AGGREGATE_INTERVAL_MS,
	CREW_FEDERATION_MIN_PEER_INTERVAL_MS,
	CREW_FEDERATION_STALE_MS,
	CREW_MIRROR_REQUEST_TYPE,
	CREW_MIRROR_RESULT_TYPE,
	type CrewAlterEgo,
	type CrewBanterLevel,
	type CrewBoardAuditGates,
	type CrewBurnAnomalyAlert,
	type CrewDataProvenance,
	type CrewEdgeKind,
	type CrewEngagementStatus,
	type CrewFederationPeerConnectionState,
	type CrewFederationPeerSnapshot,
	type CrewFederationPeerSummary,
	type CrewGateAuditState,
	type CrewGateLedgerBadge,
	type CrewGraphEdge,
	type CrewGraphModel,
	type CrewGraphNode,
	type CrewGraphOverflowCluster,
	type CrewLiveMeter,
	type CrewMeterPricingStatus,
	type CrewNodeStatus,
	type CrewPersonaKind,
	type CrewPersonaPackTrustStatus,
	type CrewPersonaProfile,
	type CrewPersonaVvuStats,
	type CrewProgressSegment,
	type CrewRigorLevel,
	type CrewSequenceStep,
	type CrewTaskSession,
	type CrewWatchdogRuleId,
} from '../../shared/crew/types';
import { FORBIDDEN_CREW_DTO_KEYS, isRegulatedEnclaveValues } from '../../shared/crew/constants';
import { mediaSubtype, parseBase64DataUrl } from '../../shared/dataUrl';
import { serializedJsonByteLength } from '../../shared/jsonUtils';
import type { CrewMirrorProvider } from '../../shared/maestro-lib/host';
import type { MaestroClient } from '../../shared/maestro-lib/client/types';
import type { PeerMirrorConnection } from '../../shared/maestro-lib/client/peer-mirror';
import { redactCrewPayload, redactCrewText } from './dlp-redactor';
import {
	MAX_WALK_DEPTH,
	parseSafeJson,
	PROTO_POLLUTION_KEYS,
	sanitizeUntrustedText,
} from './path-safety';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CREW_FEDERATION_MAX_TASKS = 32;
export const CREW_FEDERATION_MAX_ROSTER = 64;
export const CREW_FEDERATION_MAX_ALERTS = 32;
export const CREW_FEDERATION_POLL_INTERVAL_MS = 10_000;

const FORBIDDEN_KEY_SET: ReadonlySet<string> = new Set<string>([
	...FORBIDDEN_CREW_DTO_KEYS,
	...PROTO_POLLUTION_KEYS,
]);

const STRIP_MAX_DEPTH = 16;
const MAX_REMOTE_AVATAR_BYTES = 64 * 1024;

function isSafeRemoteRasterAvatar(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > MAX_REMOTE_AVATAR_BYTES) return false;
	const parsed = parseBase64DataUrl(value);
	if (!parsed) return false;
	const subtype = mediaSubtype(parsed.mediaType.toLowerCase(), 'image');
	if (subtype !== 'png' && subtype !== 'webp') return false;
	const { base64 } = parsed;
	for (let i = 0; i < base64.length; i++) {
		const code = base64.charCodeAt(i);
		const ok =
			(code >= 0x41 && code <= 0x5a) ||
			(code >= 0x61 && code <= 0x7a) ||
			(code >= 0x30 && code <= 0x39) ||
			code === 0x2b ||
			code === 0x2f ||
			code === 0x3d;
		if (!ok) return false;
	}
	return true;
}

const ALLOWED_PROVENANCE = new Set<CrewDataProvenance>([
	'crew_ledger',
	'flashmob_telemetry',
	'maestro_live',
	'merged',
]);
const ALLOWED_TASK_STATUS = new Set<CrewTaskSession['status']>([
	'queued',
	'running',
	'waiting_review',
	'completed',
	'blocked',
	'failed',
]);
const ALLOWED_GATE_AUDIT = new Set<CrewGateAuditState>(['pass', 'fail', 'unknown']);
const ALLOWED_GATE_BADGE = new Set<CrewGateLedgerBadge>(['BULLETPROOF', 'FAULT', 'UNVERIFIED']);
const ALLOWED_PERSONA_KIND = new Set<CrewPersonaKind>([
	'core',
	'specialist',
	'domaincraft',
	'session_ephemeral',
	'plugin_pack',
]);
const ALLOWED_ENGAGEMENT_STATUS = new Set<CrewEngagementStatus>([
	'idle',
	'hired',
	'engaged',
	'verifying',
	'blocked',
	'benched',
]);
const ALLOWED_RIGOR_LEVEL = new Set<CrewRigorLevel>(['lite', 'full', 'paranoid', 'off']);
const ALLOWED_BANTER_LEVEL = new Set<CrewBanterLevel>(['off', 'playful', 'unhinged-lite']);
const ALLOWED_PERSONA_SOURCE = new Set<CrewPersonaProfile['source']>([
	'crew_registry',
	'workspace_manifest',
	'plugin_pack',
	'builtin_fallback',
	'ephemeral',
]);
const ALLOWED_TRUST_STATUS = new Set<CrewPersonaPackTrustStatus>([
	'trusted',
	'unsigned',
	'untrusted',
	'invalid',
]);
const ALLOWED_NODE_KIND = new Set<CrewGraphNode['kind']>([
	'coordinator',
	'worker',
	'verifier',
	'monitor',
]);
const ALLOWED_NODE_STATUS = new Set<CrewNodeStatus>([
	'queued',
	'dispatched',
	'working',
	'in_review',
	'changes_requested',
	'verified',
	'blocked',
	'failed',
]);
const ALLOWED_EDGE_KIND = new Set<CrewEdgeKind>([
	'brief',
	'owns_slice',
	'verifies',
	'depends_on',
	'handoff',
	'review_pass',
	'review_reject',
	'pushback',
	'sync',
]);
const ALLOWED_STEP_KIND = new Set<CrewSequenceStep['kind']>([
	...ALLOWED_EDGE_KIND,
	'banter',
	'tool_event',
]);
const ALLOWED_STEP_VERDICT = new Set<CrewSequenceStep['verdict']>([
	'pass',
	'reject',
	'info',
	'blocked',
]);
const ALLOWED_WATCHDOG_RULE = new Set<CrewWatchdogRuleId>([
	'iqr_outlier',
	'p95_tail_spike',
	'inv_llm_07_retry_loop',
	'inv_llm_07_slice_stall',
]);
const ALLOWED_PRICING_STATUS = new Set<CrewMeterPricingStatus>(['priced', 'unpriced_model']);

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
 * recursively from any untrusted remote payload. Fails closed once nesting reaches
 * `STRIP_MAX_DEPTH` (16), dropping deeper subtrees instead of returning raw untrusted objects.
 */
function stripForbiddenKeysDeep(value: unknown, depth = 0): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (depth >= STRIP_MAX_DEPTH) {
		return Array.isArray(value) ? [] : {};
	}
	if (Array.isArray(value)) {
		return value.map((item) => stripForbiddenKeysDeep(item, depth + 1));
	}
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>)) {
		if (FORBIDDEN_KEY_SET.has(key)) continue;
		Object.defineProperty(out, key, {
			value: stripForbiddenKeysDeep((value as Record<string, unknown>)[key], depth + 1),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return out;
}

const ENVELOPE_COLLECTION_KEYS: ReadonlySet<string> = new Set([
	'tasks',
	'roster',
	'alerts',
	'graphsByTaskId',
]);

/**
 * Floor #7 Enclave & Compliance Posture Wall (SEC-08):
 * Recursively inspects a record and all nested objects/arrays up to `MAX_WALK_DEPTH`.
 * Returns `true` (quarantined) if ANY level carries a non-empty `enclave_id` / `enclaveId`,
 * any `compliance_posture` / `compliancePosture` not strictly equal to `'commercial'`
 * (failing closed on unknown or non-string values), or exceeds `MAX_WALK_DEPTH`.
 */
export function isRegulatedEnclaveRecord(
	record: unknown,
	depth = 0,
	seen: WeakSet<object> = new WeakSet(),
	skipTopLevelKeys?: ReadonlySet<string>
): boolean {
	if (record === null || typeof record !== 'object') return false;
	if (depth >= MAX_WALK_DEPTH) return true;
	if (seen.has(record)) return false;
	seen.add(record);

	if (Array.isArray(record)) {
		for (const item of record) {
			if (isRegulatedEnclaveRecord(item, depth + 1, seen)) return true;
		}
		return false;
	}

	const rec = record as Record<string, unknown>;
	const hasEnclaveCamel = Object.prototype.hasOwnProperty.call(rec, 'enclaveId');
	const hasEnclaveSnake = Object.prototype.hasOwnProperty.call(rec, 'enclave_id');
	const hasPostureCamel = Object.prototype.hasOwnProperty.call(rec, 'compliancePosture');
	const hasPostureSnake = Object.prototype.hasOwnProperty.call(rec, 'compliance_posture');

	if (
		hasEnclaveCamel &&
		isRegulatedEnclaveValues(undefined, rec.enclaveId, { posturePresent: false })
	) {
		return true;
	}
	if (
		hasEnclaveSnake &&
		isRegulatedEnclaveValues(undefined, rec.enclave_id, { posturePresent: false })
	) {
		return true;
	}
	if (
		hasPostureCamel &&
		rec.compliancePosture !== undefined &&
		isRegulatedEnclaveValues(rec.compliancePosture, undefined, { posturePresent: true })
	) {
		return true;
	}
	if (
		hasPostureSnake &&
		rec.compliance_posture !== undefined &&
		isRegulatedEnclaveValues(rec.compliance_posture, undefined, { posturePresent: true })
	) {
		return true;
	}

	for (const key of Object.keys(rec)) {
		if (depth === 0 && skipTopLevelKeys?.has(key)) continue;
		const child = rec[key];
		if (child !== null && typeof child === 'object') {
			if (isRegulatedEnclaveRecord(child, depth + 1, seen)) return true;
		}
	}
	return false;
}

const MAX_LOSSLESS_REMOTE_TASK_ID_CHARS = 320;

function sanitizeLabel(raw: unknown, fallback: string, maxChars = 64): string {
	if (typeof raw !== 'string') return fallback;
	const clean = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars }).trim();
	return clean || fallback;
}

/**
 * Lossless peer identity sanitization (strips bidi/control chars without truncating at 64 chars)
 * so enrollment, polling, snapshot storage, reads, and removal always share the exact same key.
 */
function sanitizePeerId(raw: unknown, fallback = ''): string {
	if (typeof raw !== 'string') return fallback;
	const clean = sanitizeUntrustedText(raw, { preserveNewlines: false }).trim();
	return clean || fallback;
}

/**
 * Collision-resistant remote task ID sanitizer shared by task sanitization and graph key mapping.
 * Preserves full FlashMob task IDs up to 320 chars and appends a deterministic SHA-256 suffix
 * if an extraordinarily long key exceeds the bound so distinct slugs never collide.
 */
function sanitizeRemoteTaskId(raw: unknown): string {
	if (typeof raw !== 'string') return '';
	const clean = sanitizeUntrustedText(raw, { preserveNewlines: false }).trim();
	if (!clean) return '';
	if (clean.length <= MAX_LOSSLESS_REMOTE_TASK_ID_CHARS) {
		return clean;
	}
	const digest = crypto.createHash('sha256').update(clean).digest('hex').slice(0, 12);
	return `${clean.slice(0, MAX_LOSSLESS_REMOTE_TASK_ID_CHARS - 13)}-${digest}`;
}

function sanitizeNullableLabel(raw: unknown, maxChars = 64): string | null {
	if (typeof raw !== 'string') return null;
	const clean = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars }).trim();
	return clean || null;
}

function sanitizeRemoteError(raw: unknown): string {
	if (typeof raw !== 'string') return 'Remote peer error.';
	const clean = sanitizeUntrustedText(raw, { preserveNewlines: false, maxChars: 240 }).trim();
	if (!clean) return 'Remote peer error.';
	return redactCrewText(clean, { preserveNewlines: false }).text;
}

function finiteNumber(raw: unknown, fallback = 0): number {
	return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
}

function nullableFiniteNumber(raw: unknown): number | null {
	return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

function enumValue<T extends string>(raw: unknown, allowed: ReadonlySet<T>, fallback: T): T {
	return typeof raw === 'string' && allowed.has(raw as T) ? (raw as T) : fallback;
}

function sanitizeStringArray(raw: unknown, maxItems: number, maxChars: number): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const item of raw) {
		if (out.length >= maxItems) break;
		const clean = sanitizeLabel(item, '', maxChars);
		if (clean) out.push(clean);
	}
	return out;
}

function sanitizeBoardAuditGates(raw: unknown): CrewBoardAuditGates {
	const rec = isPlainRecord(raw) ? raw : {};
	return {
		disjointOwnership: enumValue(rec.disjointOwnership, ALLOWED_GATE_AUDIT, 'unknown'),
		verified1to4: enumValue(rec.verified1to4, ALLOWED_GATE_AUDIT, 'unknown'),
		idempotentBoard: enumValue(rec.idempotentBoard, ALLOWED_GATE_AUDIT, 'unknown'),
	};
}

/**
 * Build a per-snapshot task-ID mapper so distinct raw task IDs that contain redactable data
 * (e.g. different home paths `/Users/alice/app` vs `/Users/bob/app`) map to distinct opaque
 * public IDs BEFORE building the DTO, keeping `task.taskId`, `graphsByTaskId` keys, and
 * `graph.taskId` aligned without key-collision overwrites during DLP redaction.
 */
function createPublicTaskIdMapper(prefix: string): {
	map: (rawCleanId: string) => string;
	get: (rawCleanId: string) => string | undefined;
} {
	const rawToPublic = new Map<string, string>();
	const usedPublicIds = new Set<string>();

	const map = (rawCleanId: string): string => {
		const existing = rawToPublic.get(rawCleanId);
		if (existing !== undefined) return existing;

		const dlpCheck = redactCrewText(rawCleanId, { preserveNewlines: false });
		let basePublic: string;
		if (dlpCheck.redacted) {
			const digest = crypto.createHash('sha256').update(rawCleanId).digest('hex').slice(0, 16);
			basePublic = `${prefix}redacted-${digest}`;
		} else {
			basePublic = `${prefix}${rawCleanId}`;
		}

		let candidate = basePublic;
		let suffix = 2;
		while (usedPublicIds.has(candidate)) {
			candidate = `${basePublic}-${suffix}`;
			suffix += 1;
		}
		rawToPublic.set(rawCleanId, candidate);
		usedPublicIds.add(candidate);
		return candidate;
	};

	return {
		map,
		get: (rawCleanId: string) => rawToPublic.get(rawCleanId),
	};
}

function sanitizeRemoteTask(
	rawTask: Record<string, unknown>,
	cleanPeerId: string,
	cleanHostLabel: string,
	nowMs: number,
	mapTaskId: (rawCleanId: string) => string
): CrewTaskSession | null {
	const strippedPrefix =
		typeof rawTask.taskId === 'string' && rawTask.taskId.startsWith(`peer:${cleanPeerId}:`)
			? rawTask.taskId.slice(`peer:${cleanPeerId}:`.length)
			: rawTask.taskId;
	const remoteTaskId = sanitizeRemoteTaskId(strippedPrefix);
	if (!remoteTaskId) return null;
	const namespacedTaskId = mapTaskId(remoteTaskId);

	return {
		taskId: namespacedTaskId,
		workspaceHash: sanitizeLabel(rawTask.workspaceHash, cleanPeerId, 64),
		workspaceLabel: sanitizeLabel(rawTask.workspaceLabel, cleanHostLabel, 64),
		maestroSessionId: sanitizeNullableLabel(rawTask.maestroSessionId, 80),
		maestroTabId: sanitizeNullableLabel(rawTask.maestroTabId, 80),
		flashmobSlug: sanitizeNullableLabel(rawTask.flashmobSlug, 80),
		effortId: sanitizeNullableLabel(rawTask.effortId, 80),
		provenance: enumValue(rawTask.provenance, ALLOWED_PROVENANCE, 'maestro_live'),
		title: sanitizeLabel(rawTask.title, remoteTaskId, 140),
		promptPreview: sanitizeLabel(rawTask.promptPreview, '', 200),
		status: enumValue(rawTask.status, ALLOWED_TASK_STATUS, 'running'),
		progressPct: Math.max(0, Math.min(100, finiteNumber(rawTask.progressPct, 0))),
		engagedPersonaIds: sanitizeStringArray(rawTask.engagedPersonaIds, 32, 48),
		hiredPersonaIds: sanitizeStringArray(rawTask.hiredPersonaIds, 32, 48),
		tokensInput: Math.max(0, finiteNumber(rawTask.tokensInput, 0)),
		tokensOutput: Math.max(0, finiteNumber(rawTask.tokensOutput, 0)),
		tokensCacheRead: Math.max(0, finiteNumber(rawTask.tokensCacheRead, 0)),
		tokensCacheWrite: Math.max(0, finiteNumber(rawTask.tokensCacheWrite, 0)),
		costUsd: nullableFiniteNumber(rawTask.costUsd),
		vvProduced: Math.max(0, finiteNumber(rawTask.vvProduced, 0)),
		startedAtMs: finiteNumber(rawTask.startedAtMs, nowMs),
		updatedAtMs: finiteNumber(rawTask.updatedAtMs, nowMs),
		endedAtMs: nullableFiniteNumber(rawTask.endedAtMs),
		boardAuditGates: sanitizeBoardAuditGates(rawTask.boardAuditGates),
		gateLedgerBadge: enumValue(rawTask.gateLedgerBadge, ALLOWED_GATE_BADGE, 'UNVERIFIED'),
	};
}

function sanitizeRemoteAlterEgos(raw: unknown): CrewAlterEgo[] {
	if (!Array.isArray(raw)) return [];
	const out: CrewAlterEgo[] = [];
	for (const item of raw) {
		if (out.length >= 16) break;
		if (!isPlainRecord(item)) continue;
		const id = sanitizeLabel(item.id, '', 48);
		const name = sanitizeLabel(item.name, id, 64);
		if (id) out.push({ id, name });
	}
	return out;
}

function sanitizeRemoteVvuStats(raw: unknown): CrewPersonaVvuStats | undefined {
	if (!isPlainRecord(raw)) return undefined;
	const sparkline = Array.isArray(raw.sparkline)
		? raw.sparkline
				.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
				.slice(0, 12)
		: [];
	return {
		totalVvu: Math.max(0, finiteNumber(raw.totalVvu, 0)),
		runsCount: Math.max(0, Math.floor(finiteNumber(raw.runsCount, 0))),
		projectsCount: Math.max(0, Math.floor(finiteNumber(raw.projectsCount, 0))),
		sparkline,
		lastRunAtMs: nullableFiniteNumber(raw.lastRunAtMs),
	};
}

function sanitizeRemotePersona(rawPersona: Record<string, unknown>): CrewPersonaProfile | null {
	const personaId = sanitizeLabel(rawPersona.id, '', 48).toLowerCase();
	if (!personaId) return null;

	const rawProv = isPlainRecord(rawPersona.packProvenance) ? rawPersona.packProvenance : null;
	const packProvenance =
		rawProv && typeof rawProv.pluginId === 'string' && typeof rawProv.packId === 'string'
			? {
					pluginId: sanitizeLabel(rawProv.pluginId, '', 80),
					packId: sanitizeLabel(rawProv.packId, '', 80),
					trustStatus: enumValue(rawProv.trustStatus, ALLOWED_TRUST_STATUS, 'untrusted'),
					badge:
						rawProv.badge === 'Verified Plugin'
							? ('Verified Plugin' as const)
							: ('Community / Unverified' as const),
				}
			: undefined;

	const vvuStats = sanitizeRemoteVvuStats(rawPersona.vvuStats);

	return {
		id: personaId,
		handle: sanitizeLabel(rawPersona.handle, personaId, 64),
		displayName: sanitizeLabel(rawPersona.displayName, personaId, 64),
		version: sanitizeLabel(rawPersona.version, '0.0.0', 32),
		kind: enumValue(rawPersona.kind, ALLOWED_PERSONA_KIND, 'specialist'),
		squad: sanitizeLabel(rawPersona.squad, 'core', 48),
		roleSummary: sanitizeLabel(rawPersona.roleSummary, '', 200),
		wireEnvelope: sanitizeNullableLabel(rawPersona.wireEnvelope, 64),
		storeFile: sanitizeNullableLabel(rawPersona.storeFile, 64),
		skills: sanitizeStringArray(rawPersona.skills, 32, 64),
		gates: sanitizeStringArray(rawPersona.gates, 32, 64),
		pushbackDomain: sanitizeLabel(rawPersona.pushbackDomain, '', 64),
		alterEgos: sanitizeRemoteAlterEgos(rawPersona.alterEgos),
		activeAlterEgoId: sanitizeNullableLabel(rawPersona.activeAlterEgoId, 48),
		avatarDataUrl: isSafeRemoteRasterAvatar(rawPersona.avatarDataUrl)
			? rawPersona.avatarDataUrl
			: null,
		accentColor: sanitizeLabel(rawPersona.accentColor, '', 32),
		installed: rawPersona.installed === true,
		hired: rawPersona.hired === true,
		engagementStatus: enumValue(rawPersona.engagementStatus, ALLOWED_ENGAGEMENT_STATUS, 'idle'),
		rigorLevel: enumValue(rawPersona.rigorLevel, ALLOWED_RIGOR_LEVEL, 'full'),
		banterLevel: enumValue(rawPersona.banterLevel, ALLOWED_BANTER_LEVEL, 'playful'),
		nickname: sanitizeNullableLabel(rawPersona.nickname, 64),
		source: enumValue(rawPersona.source, ALLOWED_PERSONA_SOURCE, 'crew_registry'),
		...(packProvenance ? { packProvenance } : {}),
		...(vvuStats ? { vvuStats } : {}),
	};
}

function sanitizeRemoteMeter(raw: unknown, fallbackKey: string, nowMs: number): CrewLiveMeter {
	const rec = isPlainRecord(raw) ? raw : {};
	return {
		runOrSliceKey: sanitizeLabel(rec.runOrSliceKey, fallbackKey, 96),
		personaId: sanitizeLabel(rec.personaId, '', 48),
		workspaceId: sanitizeLabel(rec.workspaceId, '', 64),
		kTurns: Math.max(0, Math.floor(finiteNumber(rec.kTurns, 0))),
		elapsedActiveMs: Math.max(0, finiteNumber(rec.elapsedActiveMs, 0)),
		observedBillableTokens: Math.max(0, finiteNumber(rec.observedBillableTokens, 0)),
		billableTokensPerMin: nullableFiniteNumber(rec.billableTokensPerMin),
		projectedNext3TurnsBillable: Math.max(0, finiteNumber(rec.projectedNext3TurnsBillable, 0)),
		pricingStatus: enumValue(rec.pricingStatus, ALLOWED_PRICING_STATUS, 'unpriced_model'),
		estimatedCostUsd: nullableFiniteNumber(rec.estimatedCostUsd),
		observedCostUsd: nullableFiniteNumber(rec.observedCostUsd),
		costBurnRateUsdPerHr: nullableFiniteNumber(rec.costBurnRateUsdPerHr),
		projectedNext3TurnsCostUsd: nullableFiniteNumber(rec.projectedNext3TurnsCostUsd),
		updatedAtMs: finiteNumber(rec.updatedAtMs, nowMs),
	};
}

function sanitizeRemoteAlert(
	rawAlert: Record<string, unknown>,
	nowMs: number
): CrewBurnAnomalyAlert | null {
	const alertId = sanitizeLabel(rawAlert.alertId, '', 80);
	if (!alertId) return null;
	const runOrSliceKey = sanitizeLabel(rawAlert.runOrSliceKey, alertId, 96);
	const triggeredRules: CrewWatchdogRuleId[] = Array.isArray(rawAlert.triggeredRules)
		? rawAlert.triggeredRules
				.filter(
					(r): r is CrewWatchdogRuleId =>
						typeof r === 'string' && ALLOWED_WATCHDOG_RULE.has(r as CrewWatchdogRuleId)
				)
				.slice(0, 8)
		: [];

	return {
		alertId,
		runOrSliceKey,
		personaId: sanitizeLabel(rawAlert.personaId, '', 48),
		workspaceId: sanitizeLabel(rawAlert.workspaceId, '', 64),
		severity: rawAlert.severity === 'critical' ? 'critical' : 'warning',
		triggeredRules,
		invLlm07Reason: sanitizeNullableLabel(rawAlert.invLlm07Reason, 160),
		baselineN: Math.max(0, Math.floor(finiteNumber(rawAlert.baselineN, 0))),
		baselineP50Billable: nullableFiniteNumber(rawAlert.baselineP50Billable),
		baselineEffectiveIqr: nullableFiniteNumber(rawAlert.baselineEffectiveIqr),
		iqrThresholdBillable: nullableFiniteNumber(rawAlert.iqrThresholdBillable),
		p95ThresholdBillable: nullableFiniteNumber(rawAlert.p95ThresholdBillable),
		observedTurnBillable: Math.max(0, finiteNumber(rawAlert.observedTurnBillable, 0)),
		attemptCount: Math.max(0, Math.floor(finiteNumber(rawAlert.attemptCount, 0))),
		stallDurationMs: nullableFiniteNumber(rawAlert.stallDurationMs),
		meter: sanitizeRemoteMeter(rawAlert.meter, runOrSliceKey, nowMs),
		acknowledged: rawAlert.acknowledged === true,
		emittedAtMs: finiteNumber(rawAlert.emittedAtMs, nowMs),
	};
}

function clampGraphs(
	rawGraphs: unknown,
	allowedTaskIds: ReadonlySet<string>,
	resolveMappedTaskId: (rawCleanId: string) => string | undefined,
	localPeerId: string,
	nowMs: number
): Record<string, CrewGraphModel> {
	const result: Record<string, CrewGraphModel> = {};
	if (!isPlainRecord(rawGraphs) || allowedTaskIds.size === 0) return result;

	let remainingNodes = CREW_FEDERATION_MAX_NODES;
	let remainingEdges = CREW_FEDERATION_MAX_EDGES;
	const peerPrefix = `peer:${localPeerId}:`;

	for (const [rawTaskId, candidate] of Object.entries(rawGraphs)) {
		if (remainingNodes <= 0) break;
		if (!isPlainRecord(candidate)) continue;
		if (isRegulatedEnclaveRecord(candidate)) continue;

		const unprefixed = rawTaskId.startsWith(peerPrefix)
			? rawTaskId.slice(peerPrefix.length)
			: rawTaskId;
		const cleanTaskId = sanitizeRemoteTaskId(unprefixed);
		if (!cleanTaskId) continue;
		const namespacedId = resolveMappedTaskId(cleanTaskId) ?? `${peerPrefix}${cleanTaskId}`;
		if (!allowedTaskIds.has(namespacedId)) continue;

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
				id: nodeId,
				personaId: sanitizeNullableLabel(item.personaId, 48),
				displayName: sanitizeLabel(item.displayName, nodeId, 64),
				role: sanitizeLabel(item.role, 'worker', 48),
				kind: enumValue(item.kind, ALLOWED_NODE_KIND, 'worker'),
				status: enumValue(item.status, ALLOWED_NODE_STATUS, 'working'),
				progressPct: Math.max(0, Math.min(100, finiteNumber(item.progressPct, 0))),
				ownedPaths: sanitizeStringArray(item.ownedPaths, 32, 160),
				checksHandles: sanitizeStringArray(item.checksHandles, 16, 48),
				waveNumber: Math.max(0, Math.floor(finiteNumber(item.waveNumber, 0))),
				layer: Math.max(0, Math.floor(finiteNumber(item.layer, 0))),
				laneIndex: Math.max(0, Math.floor(finiteNumber(item.laneIndex, 0))),
				tokensTotal: Math.max(0, finiteNumber(item.tokensTotal, 0)),
				costUsd: nullableFiniteNumber(item.costUsd),
				vvProduced: Math.max(0, finiteNumber(item.vvProduced, 0)),
				reviewRounds: Math.max(0, Math.floor(finiteNumber(item.reviewRounds, 0))),
				maxReviewRounds: Math.max(0, Math.floor(finiteNumber(item.maxReviewRounds, 3))),
				lastActivityAtMs: nullableFiniteNumber(item.lastActivityAtMs),
				clusterId: sanitizeNullableLabel(item.clusterId, 64),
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
				id: sanitizeLabel(item.id, `${fromNodeId}->${toNodeId}`, 96),
				fromNodeId,
				toNodeId,
				kind: enumValue(item.kind, ALLOWED_EDGE_KIND, 'handoff'),
				label: sanitizeLabel(item.label, '', 80),
				active: item.active === true,
				postNumber: nullableFiniteNumber(item.postNumber),
				timestampMs: nullableFiniteNumber(item.timestampMs),
			});
			remainingEdges -= 1;
		}

		const rawSegments = Array.isArray(candidate.segments) ? candidate.segments : [];
		const keptSegments: CrewProgressSegment[] = [];
		for (const seg of rawSegments) {
			if (keptSegments.length >= CREW_FEDERATION_MAX_NODES) break;
			if (!isPlainRecord(seg) || isRegulatedEnclaveRecord(seg)) continue;
			const nodeId = sanitizeLabel(seg.nodeId, '', 64);
			if (!nodeId) continue;
			keptSegments.push({
				nodeId,
				personaId: sanitizeNullableLabel(seg.personaId, 48),
				label: sanitizeLabel(seg.label, nodeId, 64),
				status: enumValue(seg.status, ALLOWED_NODE_STATUS, 'working'),
				weight: Math.max(0, finiteNumber(seg.weight, 1)),
				completionPct: Math.max(0, Math.min(100, finiteNumber(seg.completionPct, 0))),
			});
		}

		const rawSteps = Array.isArray(candidate.sequenceSteps) ? candidate.sequenceSteps : [];
		const keptSteps: CrewSequenceStep[] = [];
		for (const step of rawSteps) {
			if (keptSteps.length >= CREW_FEDERATION_MAX_EDGES) break;
			if (!isPlainRecord(step) || isRegulatedEnclaveRecord(step)) continue;
			const fromNodeId = sanitizeLabel(step.fromNodeId, '', 64);
			const toNodeId = sanitizeLabel(step.toNodeId, '', 64);
			if (!fromNodeId || !toNodeId) continue;
			keptSteps.push({
				stepIndex: Math.max(1, Math.floor(finiteNumber(step.stepIndex, keptSteps.length + 1))),
				postNumber: nullableFiniteNumber(step.postNumber),
				fromNodeId,
				toNodeId,
				kind: enumValue(step.kind, ALLOWED_STEP_KIND, 'handoff'),
				wireTag: sanitizeNullableLabel(step.wireTag, 48),
				summary: sanitizeLabel(step.summary, '', 160),
				verdict: enumValue(step.verdict, ALLOWED_STEP_VERDICT, 'info'),
				timestampMs: nullableFiniteNumber(step.timestampMs),
				latencyMs: nullableFiniteNumber(step.latencyMs),
			});
		}

		const rawClusters = Array.isArray(candidate.overflowClusters) ? candidate.overflowClusters : [];
		const keptClusters: CrewGraphOverflowCluster[] = [];
		for (const cluster of rawClusters) {
			if (keptClusters.length >= 32) break;
			if (!isPlainRecord(cluster) || isRegulatedEnclaveRecord(cluster)) continue;
			const clusterId = sanitizeLabel(cluster.clusterId, '', 64);
			if (!clusterId) continue;
			keptClusters.push({
				clusterId,
				label: sanitizeLabel(cluster.label, clusterId, 64),
				phase: sanitizeLabel(cluster.phase, '', 48),
				memberNodeIds: sanitizeStringArray(cluster.memberNodeIds, 32, 64),
				memberCount: Math.max(0, Math.floor(finiteNumber(cluster.memberCount, 0))),
				status: enumValue(cluster.status, ALLOWED_NODE_STATUS, 'working'),
				expanded: cluster.expanded === true,
			});
		}

		const rawTruncated = isPlainRecord(candidate.truncated) ? candidate.truncated : {};
		result[namespacedId] = {
			taskId: namespacedId,
			revision: Math.max(0, Math.floor(finiteNumber(candidate.revision, 0))),
			generatedAtMs: finiteNumber(candidate.generatedAtMs, nowMs),
			overallProgressPct: Math.max(0, Math.min(100, finiteNumber(candidate.overallProgressPct, 0))),
			activePhaseLabel: sanitizeLabel(candidate.activePhaseLabel, '', 64),
			atStep: nullableFiniteNumber(candidate.atStep),
			totalSteps: Math.max(0, Math.floor(finiteNumber(candidate.totalSteps, keptSteps.length))),
			boardAuditGates: sanitizeBoardAuditGates(candidate.boardAuditGates),
			segments: keptSegments,
			nodes: keptNodes,
			edges: keptEdges,
			sequenceSteps: keptSteps,
			overflowClusters: keptClusters,
			truncated: {
				nodesOmitted: Math.max(0, Math.floor(finiteNumber(rawTruncated.nodesOmitted, 0))),
				edgesOmitted: Math.max(0, Math.floor(finiteNumber(rawTruncated.edgesOmitted, 0))),
				stepsOmitted: Math.max(0, Math.floor(finiteNumber(rawTruncated.stepsOmitted, 0))),
			},
			boardParseWarning: sanitizeNullableLabel(candidate.boardParseWarning, 160),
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
	const cleanPeerId = sanitizePeerId(localPeerId, 'peer');
	const cleanHostLabel = sanitizeLabel(localHostLabel, cleanPeerId, 64);

	let quarantinedEnclaveCount = 0;

	// Whole-snapshot enclave quarantine check (inspect top-level envelope metadata recursively;
	// per-item collections `tasks`/`roster`/`alerts`/`graphsByTaskId` are filtered individually below)
	if (isRegulatedEnclaveRecord(rawPayload, 0, new WeakSet(), ENVELOPE_COLLECTION_KEYS)) {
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

	// Sanitize tasks (quarantine non-commercial/enclave tasks, whitelist schema fields, namespace taskId)
	const rawTasks = Array.isArray(rawPayload.tasks) ? rawPayload.tasks : [];
	const tasks: CrewTaskSession[] = [];
	const allowedTaskIds = new Set<string>();
	const taskIdMapper = createPublicTaskIdMapper(`peer:${cleanPeerId}:`);
	for (const rawTask of rawTasks) {
		if (tasks.length >= CREW_FEDERATION_MAX_TASKS) break;
		if (!isPlainRecord(rawTask)) continue;
		if (isRegulatedEnclaveRecord(rawTask)) {
			quarantinedEnclaveCount += 1;
			continue;
		}
		const cleanTask = sanitizeRemoteTask(
			rawTask,
			cleanPeerId,
			cleanHostLabel,
			nowMs,
			taskIdMapper.map
		);
		if (!cleanTask) continue;
		allowedTaskIds.add(cleanTask.taskId);
		tasks.push(cleanTask);
	}

	// Sanitize roster (cap <= 64, quarantine regulated records, whitelist schema fields)
	const rawRoster = Array.isArray(rawPayload.roster) ? rawPayload.roster : [];
	const roster: CrewPersonaProfile[] = [];
	for (const rawPersona of rawRoster) {
		if (roster.length >= CREW_FEDERATION_MAX_ROSTER) break;
		if (!isPlainRecord(rawPersona)) continue;
		if (isRegulatedEnclaveRecord(rawPersona)) {
			quarantinedEnclaveCount += 1;
			continue;
		}
		const cleanPersona = sanitizeRemotePersona(rawPersona);
		if (!cleanPersona) continue;
		roster.push(cleanPersona);
	}

	// Sanitize alerts (cap <= 32, quarantine regulated records, whitelist schema fields)
	const rawAlerts = Array.isArray(rawPayload.alerts) ? rawPayload.alerts : [];
	const alerts: CrewBurnAnomalyAlert[] = [];
	for (const rawAlert of rawAlerts) {
		if (alerts.length >= CREW_FEDERATION_MAX_ALERTS) break;
		if (!isPlainRecord(rawAlert)) continue;
		if (isRegulatedEnclaveRecord(rawAlert)) {
			quarantinedEnclaveCount += 1;
			continue;
		}
		const cleanAlert = sanitizeRemoteAlert(rawAlert, nowMs);
		if (!cleanAlert) continue;
		alerts.push(cleanAlert);
	}

	// Sanitize and clamp graphs (<= 64 nodes / <= 256 edges TOTAL across the snapshot)
	const graphsByTaskId = clampGraphs(
		rawPayload.graphsByTaskId,
		allowedTaskIds,
		taskIdMapper.get,
		cleanPeerId,
		nowMs
	);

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
		parsed = parseSafeJson(text);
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
	const egressTaskIdMapper = createPublicTaskIdMapper('');
	const rawToPublicTaskId = new Map<string, string>();
	const commercialTasks = input.tasks
		.filter((task) => !isRegulatedEnclaveRecord(task))
		.slice(0, maxTasks)
		.map((task) => {
			const stripped = stripForbiddenKeysDeep(task);
			if (isPlainRecord(stripped) && typeof stripped.taskId === 'string' && stripped.taskId) {
				const cleanRawId = sanitizeRemoteTaskId(stripped.taskId) || stripped.taskId;
				const publicId = egressTaskIdMapper.map(cleanRawId);
				rawToPublicTaskId.set(stripped.taskId, publicId);
				stripped.taskId = publicId;
			}
			return stripped;
		});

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
		const mappedTaskId = rawToPublicTaskId.get(taskId);
		if (!mappedTaskId || remainingNodes <= 0) continue;
		if (isRegulatedEnclaveRecord(graph)) continue;
		const keptNodes = graph.nodes.slice(0, remainingNodes);
		remainingNodes -= keptNodes.length;
		const keptIds = new Set(keptNodes.map((n) => n.id));
		const keptEdges = graph.edges
			.filter((e) => keptIds.has(e.fromNodeId) && keptIds.has(e.toNodeId))
			.slice(0, remainingEdges);
		remainingEdges -= keptEdges.length;
		graphsByTaskId[mappedTaskId] = stripForbiddenKeysDeep({
			...graph,
			taskId: mappedTaskId,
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
// Bounded Host Answer Handler (RuntimeServerOptions.answer & Desktop WS)
// ---------------------------------------------------------------------------

export interface CrewMirrorWireFrame extends Record<string, unknown> {
	type: typeof CREW_MIRROR_RESULT_TYPE;
	success: boolean;
	supported: boolean;
	snapshot?: Record<string, unknown>;
	error?: string;
}

/**
 * Shared Floor #7 handler for `crew_mirror_request` frames used by both
 * headless `maestro-cli host` (`RuntimeServerOptions.answer`) and desktop
 * `WebSocketMessageHandler`. Keeps `maestro-lib` core transport untouched for
 * non-Crew traffic while strictly enforcing Crew's `<= 256 KB` frame ceiling.
 */
export async function answerCrewMirrorMessage(
	message: Record<string, unknown>,
	provider: CrewMirrorProvider
): Promise<CrewMirrorWireFrame | undefined> {
	if (message.type !== CREW_MIRROR_REQUEST_TYPE) {
		return undefined;
	}

	const maxTasksRaw =
		typeof message.maxTasks === 'number' && Number.isFinite(message.maxTasks)
			? message.maxTasks
			: undefined;
	const maxTasks =
		maxTasksRaw !== undefined ? Math.max(1, Math.min(32, Math.floor(maxTasksRaw))) : undefined;
	const includeRoster =
		typeof message.includeRoster === 'boolean' ? message.includeRoster : undefined;

	try {
		const res = await provider({ maxTasks, includeRoster });
		if (!res.supported || !res.snapshot) {
			return {
				type: CREW_MIRROR_RESULT_TYPE,
				success: false,
				supported: false,
				error: res.error ?? 'Crew mirror is not enabled on this host.',
			};
		}
		const payloadBytes = serializedJsonByteLength(res.snapshot);
		const frame: CrewMirrorWireFrame = {
			type: CREW_MIRROR_RESULT_TYPE,
			success: true,
			supported: true,
			snapshot: res.snapshot,
		};
		const frameBytes = serializedJsonByteLength(frame);
		if (
			payloadBytes === null ||
			payloadBytes > CREW_FEDERATION_MAX_FRAME_BYTES ||
			frameBytes === null ||
			frameBytes > CREW_FEDERATION_MAX_FRAME_BYTES
		) {
			return {
				type: CREW_MIRROR_RESULT_TYPE,
				success: false,
				supported: true,
				error: `Crew mirror snapshot exceeds ${CREW_FEDERATION_MAX_FRAME_BYTES} byte limit.`,
			};
		}
		return frame;
	} catch (error) {
		return {
			type: CREW_MIRROR_RESULT_TYPE,
			success: false,
			supported: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

// ---------------------------------------------------------------------------
// Memory-Only FederationCrewMirror Service
// ---------------------------------------------------------------------------

function hasPeerAvailabilityChanged(
	prev: CrewFederationPeerSnapshot | null,
	next: CrewFederationPeerSnapshot
): boolean {
	if (!prev) return true;
	return (
		prev.connectionState !== next.connectionState ||
		prev.stale !== next.stale ||
		prev.offline !== next.offline ||
		prev.hostLabel !== next.hostLabel ||
		(prev.error ?? null) !== (next.error ?? null) ||
		prev.tasks.length !== next.tasks.length ||
		prev.roster.length !== next.roster.length ||
		prev.alerts.length !== next.alerts.length
	);
}

export class FederationCrewMirror {
	private readonly getPeerClients: () => readonly FederationPeerClientSource[];
	private readonly hasPeerClientProvider: boolean;
	private readonly pollIntervalMs: number;
	private readonly now: () => number;
	private readonly onChange?: (peerId: string) => void;

	/** Strictly memory-only store: NEVER persisted to `crew-cache.sqlite`. */
	private readonly snapshots = new Map<string, CrewFederationPeerSnapshot>();
	private readonly lastReceivedByPeer = new Map<string, number>();
	/** Per-peer monotonic epoch incremented on removal so in-flight polls cannot repopulate removed peers. */
	private readonly peerGenerations = new Map<string, number>();
	private lastAggregateReceivedMs = 0;

	private pollTimer: ReturnType<typeof setInterval> | null = null;
	private running = false;
	private paused = false;
	/** Monotonic counter incremented on `stop()` so in-flight RPCs cannot repopulate wiped state. */
	private generation = 0;

	constructor(options: FederationCrewMirrorOptions = {}) {
		this.hasPeerClientProvider = typeof options.getPeerClients === 'function';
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
		this.generation += 1;
		this.clearPollTimer();
		this.snapshots.clear();
		this.lastReceivedByPeer.clear();
		this.peerGenerations.clear();
		this.lastAggregateReceivedMs = 0;
	}

	private isPeerCurrentlyEnrolled(peerId: string): boolean {
		if (!this.hasPeerClientProvider) return true;
		const sources = this.getPeerClients().slice(0, CREW_FEDERATION_MAX_PEERS);
		return sources.some((s) => sanitizePeerId(s.peerId) === peerId);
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
		nowMs: number,
		options?: { skipAggregateThrottle?: boolean }
	): FederationCrewMirrorRejectReason | null {
		if (!this.snapshots.has(peerId) && this.snapshots.size >= CREW_FEDERATION_MAX_PEERS) {
			return 'peer_cap_exceeded';
		}
		const prevPeerMs = this.lastReceivedByPeer.get(peerId) ?? 0;
		if (prevPeerMs > 0 && nowMs - prevPeerMs < CREW_FEDERATION_MIN_PEER_INTERVAL_MS) {
			return 'throttled_peer';
		}
		if (
			!options?.skipAggregateThrottle &&
			this.lastAggregateReceivedMs > 0 &&
			nowMs - this.lastAggregateReceivedMs < CREW_FEDERATION_MIN_AGGREGATE_INTERVAL_MS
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
		const cleanPeerId = sanitizePeerId(localPeerId);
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

		// Record throttle timestamps on RECEIVED frames BEFORE JSON.parse so malformed or
		// schema-invalid floods cannot bypass the 1 Hz/peer and 4 Hz aggregate ceilings.
		this.lastReceivedByPeer.set(cleanPeerId, nowMs);
		this.lastAggregateReceivedMs = nowMs;

		const parsed = parseRawCrewMirrorFrame(cleanPeerId, localHostLabel, rawFrame, {
			latencyMs,
			nowMs,
		});
		if (!parsed.accepted) return parsed;

		this.snapshots.set(cleanPeerId, parsed.snapshot);
		this.onChange?.(cleanPeerId);
		return parsed;
	}

	/** Poll a single federated peer over its held authenticated SSH-forwarded WS `MaestroClient`. */
	async pollPeer(source: FederationPeerClientSource): Promise<CrewFederationPeerSnapshot | null> {
		return this.pollPeerInternal(source, { skipAggregateThrottle: false });
	}

	private async pollPeerInternal(
		source: FederationPeerClientSource,
		options: { skipAggregateThrottle: boolean; checkEnrollment?: boolean }
	): Promise<CrewFederationPeerSnapshot | null> {
		const pollGen = this.generation;
		const wasRunning = this.running;
		const nowMs = this.now();
		const peerId = sanitizePeerId(source.peerId);
		const hostLabel = sanitizeLabel(source.hostLabel, peerId, 64);
		if (!peerId) return null;

		const peerGen = this.peerGenerations.get(peerId) ?? 0;
		const checkMembership = options.checkEnrollment === true || this.hasPeerClientProvider;
		const canCommit = (): boolean => {
			if (this.generation !== pollGen || (wasRunning && !this.running)) {
				return false;
			}
			if ((this.peerGenerations.get(peerId) ?? 0) !== peerGen) {
				return false;
			}
			if (checkMembership && !this.isPeerCurrentlyEnrolled(peerId)) {
				return false;
			}
			return true;
		};

		if (!canCommit()) return null;

		if (!this.snapshots.has(peerId) && this.snapshots.size >= CREW_FEDERATION_MAX_PEERS) {
			return null;
		}

		const existing = this.snapshots.get(peerId) ?? null;

		// Handle disconnected / offline / reconnecting states cleanly
		if (!source.client || source.connection !== 'connected') {
			if (!canCommit()) return null;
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
						...(source.error ? { error: sanitizeRemoteError(source.error) } : {}),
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
						...(source.error ? { error: sanitizeRemoteError(source.error) } : {}),
					};
			const changed = hasPeerAvailabilityChanged(existing, next);
			this.snapshots.set(peerId, next);
			if (changed) {
				this.onChange?.(peerId);
			}
			return next;
		}

		if (!source.client.crewMirror) {
			if (!canCommit()) return null;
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
			const changed = hasPeerAvailabilityChanged(existing, unsupported);
			this.snapshots.set(peerId, unsupported);
			if (changed) {
				this.onChange?.(peerId);
			}
			return unsupported;
		}

		const gateFailure = this.checkThrottleAndPeerCap(peerId, nowMs, {
			skipAggregateThrottle: options.skipAggregateThrottle,
		});
		if (gateFailure) {
			return this.decorateFreshness(existing);
		}
		this.lastReceivedByPeer.set(peerId, nowMs);
		this.lastAggregateReceivedMs = nowMs;

		const startedAt = this.now();
		const result = await source.client.crewMirror.getSnapshot({
			maxTasks: 16,
			includeRoster: true,
			timeoutMs: 5000,
		});
		// Guard against `stop()` or peer removal while this RPC was in flight so wiped/removed peers
		// are never repopulated with stale or offline placeholder snapshots.
		if (!canCommit()) {
			return null;
		}
		const finishedAt = this.now();
		const latencyMs = Math.max(0, finishedAt - startedAt);

		if (!result.ok) {
			if (!canCommit()) return null;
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
				error: sanitizeRemoteError(result.error.message),
			};
			const changed = hasPeerAvailabilityChanged(existing, next);
			this.snapshots.set(peerId, next);
			if (changed) {
				this.onChange?.(peerId);
			}
			return next;
		}

		if (!result.value.supported || !result.value.snapshot) {
			if (!canCommit()) return null;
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
			const changed = hasPeerAvailabilityChanged(existing, next);
			this.snapshots.set(peerId, next);
			if (changed) {
				this.onChange?.(peerId);
			}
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
		if (!canCommit()) return null;

		this.snapshots.set(peerId, sanitized);
		this.lastReceivedByPeer.set(peerId, finishedAt);
		this.lastAggregateReceivedMs = finishedAt;
		this.onChange?.(peerId);
		return sanitized;
	}

	/** Poll up to `CREW_FEDERATION_MAX_PEERS` (8) configured federated peers. */
	async pollAllPeers(): Promise<CrewFederationPeerSummary[]> {
		const sweepGen = this.generation;
		const wasRunning = this.running;
		const sources = this.getPeerClients().slice(0, CREW_FEDERATION_MAX_PEERS);
		const activeIds = new Set(
			sources.map((s) => sanitizePeerId(s.peerId)).filter((id) => id.length > 0)
		);
		// Remove snapshots for peers no longer configured (including when all peers are removed).
		for (const knownPeerId of [...this.snapshots.keys()]) {
			if (!activeIds.has(knownPeerId)) {
				this.peerGenerations.set(knownPeerId, (this.peerGenerations.get(knownPeerId) ?? 0) + 1);
				this.snapshots.delete(knownPeerId);
				this.lastReceivedByPeer.delete(knownPeerId);
				this.onChange?.(knownPeerId);
			}
		}
		if (sources.length === 0) {
			return this.listPeers();
		}
		// Enforce the aggregate 4 Hz cadence per sweep so sibling peers 2..8 within a single
		// scheduled sweep do not starve each other, while every individual peer remains capped
		// at 1 Hz/peer and max 8 mirrored peers.
		const sweepStartMs = this.now();
		if (
			this.lastAggregateReceivedMs > 0 &&
			sweepStartMs - this.lastAggregateReceivedMs < CREW_FEDERATION_MIN_AGGREGATE_INTERVAL_MS
		) {
			return this.listPeers();
		}
		for (const source of sources) {
			if (this.generation !== sweepGen || (wasRunning && !this.running)) break;
			const sourcePeerId = sanitizePeerId(source.peerId);
			if (!sourcePeerId || !this.isPeerCurrentlyEnrolled(sourcePeerId)) continue;
			await this.pollPeerInternal(source, { skipAggregateThrottle: true, checkEnrollment: true });
		}
		if (this.generation !== sweepGen || (wasRunning && !this.running)) {
			return [];
		}
		return this.listPeers();
	}

	/**
	 * Immediately invalidate cached and pending snapshots for a removed peer so in-flight polls
	 * cannot repopulate it with stale or offline placeholder data.
	 */
	handlePeerRemoved(peerId: string): void {
		const cleanPeerId = sanitizePeerId(peerId);
		if (!cleanPeerId) return;
		this.peerGenerations.set(cleanPeerId, (this.peerGenerations.get(cleanPeerId) ?? 0) + 1);
		const removed = this.snapshots.delete(cleanPeerId);
		this.lastReceivedByPeer.delete(cleanPeerId);
		if (removed) {
			this.onChange?.(cleanPeerId);
		}
	}

	/** Handle clean disconnect of a single peer without leaking stale active state. */
	handlePeerDisconnected(peerId: string, error?: string): void {
		const cleanPeerId = sanitizePeerId(peerId);
		if (!cleanPeerId) return;
		const existing = this.snapshots.get(cleanPeerId);
		if (!existing) return;
		this.snapshots.set(cleanPeerId, {
			...existing,
			connectionState: 'offline',
			stale: true,
			offline: true,
			readOnly: true,
			...(error ? { error: sanitizeRemoteError(error) } : {}),
		});
		this.onChange?.(cleanPeerId);
	}

	/** Drop a disconnected or removed peer completely from memory. */
	removePeer(peerId: string): void {
		const cleanPeerId = sanitizePeerId(peerId);
		if (!cleanPeerId) return;
		this.snapshots.delete(cleanPeerId);
		this.lastReceivedByPeer.delete(cleanPeerId);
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
			const cleanPeerId = sanitizePeerId(source.peerId);
			if (!cleanPeerId) continue;
			const snap = this.decorateFreshness(this.snapshots.get(cleanPeerId) ?? null);
			const offline =
				snap?.offline ??
				(source.connection !== 'connected' &&
					source.connection !== 'connecting' &&
					source.connection !== 'reconnecting');
			const stale =
				snap?.stale ?? (source.connection === 'connecting' || source.connection === 'reconnecting');
			const connectionState: CrewFederationPeerConnectionState =
				snap?.connectionState ?? (offline ? 'offline' : stale ? 'stale' : 'connected');
			byId.set(cleanPeerId, {
				peerId: cleanPeerId,
				hostLabel: sanitizeLabel(source.hostLabel, cleanPeerId, 64),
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
				...(snap?.error || source.error
					? { error: snap?.error ?? sanitizeRemoteError(source.error) }
					: {}),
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
		const cleanPeerId = sanitizePeerId(peerId);
		if (!cleanPeerId) return null;
		const raw = this.snapshots.get(cleanPeerId);
		if (!raw) return null;
		return this.decorateFreshness(raw);
	}

	/** Current in-memory peer count (diagnostic / teardown test helper). */
	getInMemoryPeerCount(): number {
		return this.snapshots.size;
	}
}
