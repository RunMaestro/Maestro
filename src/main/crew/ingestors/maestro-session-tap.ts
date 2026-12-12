/**
 * Source C Ingestor: Electron-free live Maestro session, history, and StatsDB observer.
 *
 * Detects live Crew usage even when Crew Desktop is not installed by tapping
 * injected Maestro process/history callbacks and reading Maestro's `stats.db`
 * strictly read-only.
 *
 * Hard Invariants:
 * - Zero `electron` imports (shared by Electron main and `maestro-cli`).
 * - Strictly read-only `stats.db` queries (`readonly: true`, `PRAGMA query_only = ON`,
 *   `PRAGMA temp_store = MEMORY`, `LIMIT <= 1000`, immediate close).
 * - INV-14: ALL Tier C turns carry `verifiedValueVv = 0.0` and status `'Unverified / Pending Gate'`.
 * - Anti-retroactive-guessing: historical `query_events` without an explicit session/tab
 *   attribution remain `unattributed_direct_harness` (100% token & cost conservation).
 * - Zero double-counting: `auto_run_sessions` / `auto_run_tasks` are excluded from turn/run
 *   counts whenever `query_events(source = 'auto')` already captures those turns.
 * - INV-13: Never leaks raw `project_path`, `document_path`, or `workspace_root_canonical`.
 */

import Database from 'better-sqlite3';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	isValidCrewPersonaId,
	SQLITE_BUSY_TIMEOUT_MS,
	SQLITE_MAX_QUERY_ROWS,
} from '../../../shared/crew/constants';
import { isSqliteBusyError } from '../../../shared/sqliteErrors';
import type { CrewSessionAttributionRow } from '../crew-cache-db';
import { sanitizeUntrustedText, validateSqliteDatabasePath } from '../path-safety';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Rolling scan buffer cap per active tab (64 KiB). Never persists raw transcripts. */
export const MAX_TAP_CHUNK_WINDOW_BYTES = 64 * 1024;

/** Canonical INV-14 label applied to every Tier C unverified Maestro turn. */
export const TIER_C_UNVERIFIED_LABEL = 'Unverified / Pending Gate' as const;

/** Canonical conservation bucket for unattributed historical Maestro query_events. */
export const UNATTRIBUTED_DIRECT_HARNESS_BUCKET = 'unattributed_direct_harness' as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CrewTapPersonaDescriptor {
	id: string;
	handle?: string;
	wireEnvelope?: string | null;
	alterEgos?: ReadonlyArray<{ id: string; name: string }>;
}

export type CrewSignalKind = 'slash_command' | 'wire_envelope' | 'git_trailer' | 'subagent_role';

export interface DetectedCrewSignal {
	kind: CrewSignalKind;
	personaId: string | null;
	rawTag: string;
	isFlashMobCommand: boolean;
}

export interface MaestroProcessChunkEvent {
	sessionId: string;
	tabId?: string | null;
	projectPath?: string | null;
	chunk: string;
	timestampMs?: number;
}

export interface MaestroToolExecutionEvent {
	sessionId: string;
	tabId?: string | null;
	projectPath?: string | null;
	toolName: string;
	inputText?: string;
	timestampMs?: number;
}

export interface MaestroUsageEvent {
	sessionId: string;
	tabId?: string | null;
	projectPath?: string | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	cacheReadTokens?: number | null;
	cacheCreationTokens?: number | null;
	costUsd?: number | null;
	durationMs?: number;
	timestampMs?: number;
}

export interface MaestroHistoryEntryEvent {
	entryId?: string;
	sessionId: string;
	tabId?: string | null;
	projectPath?: string | null;
	summary?: string;
	fullResponse?: string;
	commitMessage?: string;
	inputTokens?: number | null;
	outputTokens?: number | null;
	cacheReadTokens?: number | null;
	cacheCreationTokens?: number | null;
	costUsd?: number | null;
	durationMs?: number;
	timestampMs?: number;
}

export interface MaestroSessionExitEvent {
	sessionId: string;
	tabId?: string | null;
	exitCode?: number | null;
	timestampMs?: number;
}

/** Injectable Electron-free subscription hooks for live Maestro observation. */
export interface MaestroTapCallbacks {
	subscribeProcessChunk?: (listener: (event: MaestroProcessChunkEvent) => void) => () => void;
	subscribeToolExecution?: (listener: (event: MaestroToolExecutionEvent) => void) => () => void;
	subscribeUsage?: (listener: (event: MaestroUsageEvent) => void) => () => void;
	subscribeHistoryAdded?: (listener: (event: MaestroHistoryEntryEvent) => void) => () => void;
	subscribeSessionExit?: (listener: (event: MaestroSessionExitEvent) => void) => () => void;
}

export interface LiveCrewObservation {
	observationId: string;
	sessionId: string;
	tabId: string | null;
	workspaceHash: string;
	workspaceLabel: string;
	personaId: string;
	signalKind: CrewSignalKind;
	rawTag: string;
	sourceTier: 'C';
	vvLabel: typeof TIER_C_UNVERIFIED_LABEL;
	verifiedValueVv: 0;
	gatePassed: false;
	acceptedBy: null;
	timestampMs: number;
}

export interface TierCAttributedTurn {
	maestroTurnKey: string;
	queryEventId: string;
	sessionId: string;
	tabId: string | null;
	workspaceHash: string;
	workspaceLabel: string;
	agentType: string;
	source: 'user' | 'auto';
	personaId: string;
	attributionId: string;
	attributionSource: CrewSessionAttributionRow['source'];
	sourceTier: 'C';
	vvLabel: typeof TIER_C_UNVERIFIED_LABEL;
	verifiedValueVv: 0;
	gatePassed: false;
	acceptedBy: null;
	startTimeMs: number;
	durationMs: number;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	isPriced: boolean;
}

export interface TierCUnattributedSummary {
	bucket: typeof UNATTRIBUTED_DIRECT_HARNESS_BUCKET;
	turnsCount: number;
	pricedTurnsCount: number;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	totalTokens: number;
	totalCostUsd: number;
}

export interface TierCStatsSnapshot {
	status: 'ok' | 'missing' | 'busy' | 'unsafe_path' | 'error';
	errorDetail?: string;
	attributedTurns: TierCAttributedTurn[];
	unattributed: TierCUnattributedSummary;
	/** Auto-run tasks excluded because `query_events(source='auto')` already covered those turns. */
	excludedAutoRunTasksCount: number;
	/** Uncovered auto-run tasks (only when `query_events(source='auto')` has zero coverage for that session). */
	uncoveredAutoRunTasksCount: number;
	/** Conservation totals: attributed + unattributed MUST equal total query_events read. */
	conservation: {
		totalQueryEventsRead: number;
		attributedTurnsCount: number;
		unattributedTurnsCount: number;
		totalTokens: number;
		attributedTokens: number;
		unattributedTokens: number;
		totalCostUsd: number;
		attributedCostUsd: number;
		unattributedCostUsd: number;
	};
}

export interface MaestroSessionTapOptions {
	/** Optional path to Maestro's `stats.db` (opened strictly read-only when queried). */
	statsDbPath?: string;
	/** Explicit allowed root directory (Maestro `userDataDir`) containing `stats.db`. */
	statsDbAllowedRoot?: string;
	/** Optional extra persona descriptors (dynamic registry / DomainCraft). */
	personas?: readonly CrewTapPersonaDescriptor[];
	/** Optional callback invoked whenever a new live persona attribution is observed. */
	onAttribution?: (attribution: CrewSessionAttributionRow, signal: LiveCrewObservation) => void;
	/** Optional injectable live callbacks from ProcessManager / HistoryManager. */
	callbacks?: MaestroTapCallbacks;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Compute a deterministic non-reversible workspace hash from a local project path. */
export function hashWorkspacePath(projectPath: string | null | undefined): string {
	const normalized = (projectPath ?? '').trim();
	if (!normalized) return 'unknown-workspace';
	const resolved = path.resolve(normalized);
	let canonical = resolved;
	try {
		canonical = fs.realpathSync(resolved);
	} catch {
		canonical = resolved;
	}
	// Fold Windows drive-letter casing (`C:\...` vs `c:\...`) so identical folders produce one hash
	const folded = /^[A-Z]:[\\/]/.test(canonical)
		? `${canonical[0].toLowerCase()}${canonical.slice(1)}`
		: canonical;
	return crypto.createHash('sha256').update(folded, 'utf8').digest('hex').slice(0, 16);
}

/** Extract safe INV-13 basename label from a local project path (never returns raw host path). */
export function safeWorkspaceLabel(projectPath: string | null | undefined): string {
	const normalized = (projectPath ?? '').trim();
	if (!normalized) return 'Unknown Workspace';
	const base = path.basename(normalized.replace(/[\\/]+$/, ''));
	return sanitizeUntrustedText(base || 'Workspace', { preserveNewlines: false, maxChars: 120 });
}

interface PersonaMatcherIndex {
	knownIds: Set<string>;
	aliasToId: Map<string, string>;
	envelopePrefixToId: Map<string, string>;
}

function buildPersonaMatcherIndex(
	extraPersonas: readonly CrewTapPersonaDescriptor[] = []
): PersonaMatcherIndex {
	const knownIds = new Set<string>();
	const aliasToId = new Map<string, string>();
	const envelopePrefixToId = new Map<string, string>();

	const register = (entry: CrewTapPersonaDescriptor): void => {
		const id = entry.id.toLowerCase();
		if (!isValidCrewPersonaId(id)) return;
		knownIds.add(id);
		aliasToId.set(id, id);
		if (entry.handle) {
			aliasToId.set(entry.handle.toLowerCase(), id);
		}
		if (entry.wireEnvelope) {
			const cleaned = entry.wireEnvelope.replace(/^\[|\]$/g, '').toUpperCase();
			if (cleaned) {
				envelopePrefixToId.set(cleaned, id);
				const stem = cleaned.split('-')[0];
				if (stem && stem !== 'CREW') {
					envelopePrefixToId.set(stem, id);
				}
			}
		}
		if (entry.alterEgos) {
			for (const ego of entry.alterEgos) {
				if (ego.id) aliasToId.set(ego.id.toLowerCase(), id);
				if (ego.name) aliasToId.set(ego.name.toLowerCase().replace(/\s+/g, '-'), id);
			}
		}
	};

	for (const builtin of CREW_BUILTIN_PERSONA_CATALOG) {
		register(builtin);
	}
	for (const extra of extraPersonas) {
		register(extra);
	}

	return { knownIds, aliasToId, envelopePrefixToId };
}

// ---------------------------------------------------------------------------
// Deterministic Crew Signal Extraction (Slash, Wire Envelopes, Git Trailers)
// ---------------------------------------------------------------------------

/** Matches `/crew-flashmob`, `/crew`, or `/<persona>` slash/skill invocations. */
const SLASH_INVOCATION_RE = /(?:^|[\s(`"'])\/(crew-flashmob|crew|[a-z][a-z0-9_-]{1,47})\b/gi;

/** Matches Crew wire envelopes such as `[RAINMAKER-TASK]`, `[NECKBEARD-DONE]`, `[CREW-PUSHBACK]`. */
const WIRE_ENVELOPE_RE = /\[([A-Z][A-Z0-9_]{2,31}-[A-Z][A-Z0-9_-]{1,31})\]/g;

/** Matches `Crew: <Handle/Persona> [(<skill>)] [<url>]` git commit trailers (horizontal whitespace only to avoid /m newline backtracking). */
const GIT_CREW_TRAILER_RE =
	/^[ \t]*Crew:[ \t]*([A-Za-z0-9_-]{2,48})(?:[ \t]*\(([a-z0-9_-]{2,48})\))?/gim;

/** Maximum combined characters scanned per history entry (32 KiB head + 32 KiB tail). */
const MAX_HISTORY_SCAN_CHARS = 64 * 1024;

function boundHistoryScanText(text: string, maxChars: number = MAX_HISTORY_SCAN_CHARS): string {
	if (text.length <= maxChars) return text;
	const half = Math.floor(maxChars / 2);
	return `${text.slice(0, half)}\n${text.slice(-half)}`;
}

/** Matches host-templated `[CREW-DRAFT ...]` preambles attached seamlessly at dispatch time. */
const CREW_DRAFT_PREAMBLE_RE = /\[CREW-DRAFT\s+([^\]]{1,512})\]/gi;

/** Matches Crew persona skill or disabled-agent file paths read during lazy skill loading. */
const CREW_SKILL_PATH_RE =
	/(?:plugins|skills|agents(?:\.disabled)?)[\\/]([a-z0-9_-]{2,48})(?:[\\/](?:skills[\\/][a-z0-9_-]{2,48}[\\/])?SKILL\.md|\.md)\b/gi;

/** Matches subagent role declarations (`You are RainMaker`, `Read the edgelord skill`). */
const SUBAGENT_ROLE_RE =
	/\b(?:You are|Read the|Act as|Persona:)\s+([A-Za-z][A-Za-z0-9_-]{1,47})(?:\s+(?:skill|\())?/gi;

/**
 * Extract deterministic Crew signals (slash commands, wire envelopes, git `Crew:`
 * trailers, and subagent role hints) from untrusted text.
 */
export function detectCrewSignals(
	rawText: string,
	extraPersonas: readonly CrewTapPersonaDescriptor[] = []
): DetectedCrewSignal[] {
	if (!rawText) return [];
	const text = sanitizeUntrustedText(rawText, { preserveNewlines: true });
	const index = buildPersonaMatcherIndex(extraPersonas);
	const signals: DetectedCrewSignal[] = [];
	const dedupe = new Set<string>();

	const pushSignal = (signal: DetectedCrewSignal): void => {
		const key = `${signal.kind}:${signal.personaId ?? 'none'}:${signal.rawTag}`;
		if (dedupe.has(key)) return;
		dedupe.add(key);
		signals.push(signal);
	};

	// 1. Slash / skill invocations
	for (const match of text.matchAll(SLASH_INVOCATION_RE)) {
		const token = match[1].toLowerCase();
		if (token === 'crew-flashmob' || token === 'crew') {
			pushSignal({
				kind: 'slash_command',
				personaId: null,
				rawTag: `/${token}`,
				isFlashMobCommand: token === 'crew-flashmob',
			});
			continue;
		}
		const mapped =
			index.aliasToId.get(token) ??
			index.aliasToId.get(token.replace(/-redteam$|-verify$|-postmortem$/, ''));
		if (mapped) {
			pushSignal({
				kind: 'slash_command',
				personaId: mapped,
				rawTag: `/${token}`,
				isFlashMobCommand: false,
			});
		}
	}

	// 2. Crew wire envelopes (`[RAINMAKER-TASK]`, `[NECKBEARD-DONE]`, `[CREW-PUSHBACK]`, etc.)
	for (const match of text.matchAll(WIRE_ENVELOPE_RE)) {
		const fullTag = match[1].toUpperCase();
		const stem = fullTag.split('-')[0];
		if (stem === 'CREW') {
			pushSignal({
				kind: 'wire_envelope',
				personaId: null,
				rawTag: `[${fullTag}]`,
				isFlashMobCommand: false,
			});
			continue;
		}
		const mapped =
			index.envelopePrefixToId.get(fullTag) ??
			index.envelopePrefixToId.get(stem) ??
			index.aliasToId.get(stem.toLowerCase());
		if (mapped) {
			pushSignal({
				kind: 'wire_envelope',
				personaId: mapped,
				rawTag: `[${fullTag}]`,
				isFlashMobCommand: false,
			});
		}
	}

	// 3. `Crew:` git commit trailers
	for (const match of text.matchAll(GIT_CREW_TRAILER_RE)) {
		const handleToken = match[1].toLowerCase();
		const skillToken = (match[2] ?? '').toLowerCase();
		const skillBase = skillToken.replace(/-redteam$|-verify$|-postmortem$/, '');
		const mapped =
			index.aliasToId.get(handleToken) ??
			(skillToken ? index.aliasToId.get(skillToken) : undefined) ??
			(skillBase ? index.aliasToId.get(skillBase) : undefined) ??
			(isValidCrewPersonaId(handleToken) ? handleToken : null);
		if (mapped) {
			pushSignal({
				kind: 'git_trailer',
				personaId: mapped,
				rawTag: `Crew: ${match[1]}${match[2] ? ` (${match[2]})` : ''}`,
				isFlashMobCommand: false,
			});
		}
	}

	// 4. Host-templated `[CREW-DRAFT preset=... personas=...]` preambles
	for (const match of text.matchAll(CREW_DRAFT_PREAMBLE_RE)) {
		const attrs = match[1];
		const personasMatch = /\bpersonas=([a-z0-9_,-]+)/i.exec(attrs);
		if (!personasMatch) continue;
		const rawCsv = personasMatch[1].toLowerCase();
		if (rawCsv === 'auto') {
			pushSignal({
				kind: 'wire_envelope',
				personaId: null,
				rawTag: '[CREW-DRAFT preset=auto]',
				isFlashMobCommand: false,
			});
			continue;
		}
		for (const slug of rawCsv.split(',').filter(Boolean)) {
			const mapped = index.aliasToId.get(slug) ?? (isValidCrewPersonaId(slug) ? slug : null);
			if (mapped) {
				pushSignal({
					kind: 'wire_envelope',
					personaId: mapped,
					rawTag: `[CREW-DRAFT ${mapped}]`,
					isFlashMobCommand: false,
				});
			}
		}
	}

	// 5. Crew skill / persona file path reads (`plugins/rainmaker/skills/rainmaker/SKILL.md`, etc.)
	for (const match of text.matchAll(CREW_SKILL_PATH_RE)) {
		const candidate = match[1].toLowerCase().replace(/-redteam$|-verify$|-postmortem$/, '');
		const mapped = index.aliasToId.get(candidate);
		if (mapped) {
			pushSignal({
				kind: 'subagent_role',
				personaId: mapped,
				rawTag: match[0].trim(),
				isFlashMobCommand: false,
			});
		}
	}

	// 6. Subagent / skill prompt markers (`You are NeckBeard`, `Read the edgelord skill`)
	for (const match of text.matchAll(SUBAGENT_ROLE_RE)) {
		const candidate = match[1].toLowerCase().replace(/-redteam$|-verify$|-postmortem$/, '');
		const mapped = index.aliasToId.get(candidate);
		if (mapped) {
			pushSignal({
				kind: 'subagent_role',
				personaId: mapped,
				rawTag: match[0].trim(),
				isFlashMobCommand: false,
			});
		}
	}

	return signals;
}

// ---------------------------------------------------------------------------
// MaestroSessionTap (Source C Ingestor)
// ---------------------------------------------------------------------------

interface StatsQueryEventRow {
	id: string;
	session_id: string;
	agent_type: string;
	source: string;
	start_time: number;
	duration: number;
	project_path: string | null;
	tab_id: string | null;
	input_tokens: number | null;
	output_tokens: number | null;
	cache_read_tokens: number | null;
	cache_creation_tokens: number | null;
	cost_usd: number | null;
}

export class MaestroSessionTap {
	private readonly statsDbPath?: string;
	private readonly statsDbAllowedRoot?: string;
	private readonly extraPersonas: readonly CrewTapPersonaDescriptor[];
	private readonly onAttribution?: (
		attribution: CrewSessionAttributionRow,
		signal: LiveCrewObservation
	) => void;
	private readonly callbacks?: MaestroTapCallbacks;

	private unsubscribers: Array<() => void> = [];
	private attached = false;

	/** Bounded rolling text window per `sessionId:tabId` (never persisted to disk). */
	private readonly tabChunkWindows = new Map<string, string>();
	/** Live explicit attributions observed during this tap's lifetime. */
	private readonly liveAttributions = new Map<string, CrewSessionAttributionRow>();
	/** Recent live observations (bounded to 500 entries). */
	private readonly observations: LiveCrewObservation[] = [];

	constructor(options: MaestroSessionTapOptions = {}) {
		this.statsDbPath = options.statsDbPath;
		this.statsDbAllowedRoot = options.statsDbAllowedRoot;
		this.extraPersonas = options.personas ?? [];
		this.onAttribution = options.onAttribution;
		this.callbacks = options.callbacks;
	}

	isAttached(): boolean {
		return this.attached;
	}

	/** Attach to injected ProcessManager / HistoryManager callbacks. Idempotent. */
	attach(): void {
		if (this.attached) return;
		this.attached = true;
		const cb = this.callbacks;
		if (!cb) return;

		if (cb.subscribeProcessChunk) {
			this.unsubscribers.push(cb.subscribeProcessChunk((ev) => this.handleProcessChunk(ev)));
		}
		if (cb.subscribeToolExecution) {
			this.unsubscribers.push(cb.subscribeToolExecution((ev) => this.handleToolExecution(ev)));
		}
		if (cb.subscribeHistoryAdded) {
			this.unsubscribers.push(cb.subscribeHistoryAdded((ev) => this.handleHistoryEntry(ev)));
		}
		if (cb.subscribeSessionExit) {
			this.unsubscribers.push(cb.subscribeSessionExit((ev) => this.handleSessionExit(ev)));
		}
	}

	/** Detach all callbacks and clear rolling chunk buffers synchronously. */
	stopAll(): void {
		for (const unsub of this.unsubscribers) {
			try {
				unsub();
			} catch {
				// Best-effort cleanup
			}
		}
		this.unsubscribers = [];
		this.tabChunkWindows.clear();
		this.attached = false;
	}

	getLiveAttributions(): CrewSessionAttributionRow[] {
		return Array.from(this.liveAttributions.values());
	}

	getRecentObservations(limit = 100): LiveCrewObservation[] {
		const capped = Math.max(1, Math.min(limit, 500));
		return this.observations.slice(-capped);
	}

	/** Process a streaming chunk from a Maestro tab using a bounded 64 KiB rolling window. */
	handleProcessChunk(event: MaestroProcessChunkEvent): LiveCrewObservation[] {
		const key = `${event.sessionId}:${event.tabId ?? 'default'}`;
		const prev = this.tabChunkWindows.get(key) ?? '';
		const combined = prev + event.chunk;
		const bounded =
			Buffer.byteLength(combined, 'utf8') > MAX_TAP_CHUNK_WINDOW_BYTES
				? combined.slice(-MAX_TAP_CHUNK_WINDOW_BYTES)
				: combined;
		this.tabChunkWindows.set(key, bounded);

		// Scan only the newly arrived chunk plus a short 256-char overlap for split tags
		const overlap = prev.slice(-256);
		return this.recordSignalsFromText(overlap + event.chunk, {
			sessionId: event.sessionId,
			tabId: event.tabId ?? null,
			projectPath: event.projectPath ?? null,
			timestampMs: event.timestampMs ?? Date.now(),
		});
	}

	handleToolExecution(event: MaestroToolExecutionEvent): LiveCrewObservation[] {
		const combined = `${event.toolName}\n${event.inputText ?? ''}`;
		return this.recordSignalsFromText(combined, {
			sessionId: event.sessionId,
			tabId: event.tabId ?? null,
			projectPath: event.projectPath ?? null,
			timestampMs: event.timestampMs ?? Date.now(),
		});
	}

	handleHistoryEntry(event: MaestroHistoryEntryEvent): LiveCrewObservation[] {
		const parts = [event.summary ?? '', event.fullResponse ?? '', event.commitMessage ?? ''].filter(
			Boolean
		);
		if (parts.length === 0) return [];
		const bounded = boundHistoryScanText(parts.join('\n'));
		return this.recordSignalsFromText(bounded, {
			sessionId: event.sessionId,
			tabId: event.tabId ?? null,
			projectPath: event.projectPath ?? null,
			timestampMs: event.timestampMs ?? Date.now(),
		});
	}

	handleSessionExit(event: MaestroSessionExitEvent): void {
		const keyPrefix = `${event.sessionId}:${event.tabId ?? ''}`;
		for (const key of Array.from(this.tabChunkWindows.keys())) {
			if (event.tabId ? key === `${event.sessionId}:${event.tabId}` : key.startsWith(keyPrefix)) {
				this.tabChunkWindows.delete(key);
			}
		}
		const endedAt = event.timestampMs ?? Date.now();
		for (const attr of this.liveAttributions.values()) {
			if (
				attr.sessionId === event.sessionId &&
				(event.tabId === undefined || event.tabId === null || attr.tabId === event.tabId) &&
				attr.effectiveToMs === null
			) {
				attr.effectiveToMs = endedAt;
			}
		}
	}

	private recordSignalsFromText(
		text: string,
		meta: {
			sessionId: string;
			tabId: string | null;
			projectPath: string | null;
			timestampMs: number;
		}
	): LiveCrewObservation[] {
		const signals = detectCrewSignals(text, this.extraPersonas);
		if (signals.length === 0) return [];

		const workspaceHash = hashWorkspacePath(meta.projectPath);
		const workspaceLabel = safeWorkspaceLabel(meta.projectPath);
		const emitted: LiveCrewObservation[] = [];

		for (const signal of signals) {
			if (!signal.personaId) continue;

			const sourceMap: Record<CrewSignalKind, CrewSessionAttributionRow['source']> = {
				slash_command: 'slash_command',
				wire_envelope: 'wire_envelope',
				git_trailer: 'git_trailer',
				subagent_role: 'flashmob',
			};
			const attrSource = sourceMap[signal.kind];
			const attrKey = `${meta.sessionId}:${meta.tabId ?? 'default'}:${signal.personaId}`;
			const existing = this.liveAttributions.get(attrKey);

			const attribution: CrewSessionAttributionRow = existing ?? {
				attributionId: `tap:${attrKey}:${meta.timestampMs}`,
				sessionId: meta.sessionId,
				tabId: meta.tabId,
				workspaceHash,
				personaId: signal.personaId,
				source: attrSource,
				effectiveFromMs: meta.timestampMs,
				effectiveToMs: null,
				createdAtMs: meta.timestampMs,
			};
			if (!existing) {
				this.liveAttributions.set(attrKey, attribution);
			}

			const observation: LiveCrewObservation = {
				observationId: `obs:${meta.sessionId}:${signal.personaId}:${meta.timestampMs}:${emitted.length}`,
				sessionId: meta.sessionId,
				tabId: meta.tabId,
				workspaceHash,
				workspaceLabel,
				personaId: signal.personaId,
				signalKind: signal.kind,
				rawTag: signal.rawTag,
				sourceTier: 'C',
				vvLabel: TIER_C_UNVERIFIED_LABEL,
				verifiedValueVv: 0,
				gatePassed: false,
				acceptedBy: null,
				timestampMs: meta.timestampMs,
			};

			this.observations.push(observation);
			if (this.observations.length > 500) {
				this.observations.splice(0, this.observations.length - 500);
			}
			emitted.push(observation);
			this.onAttribution?.(attribution, observation);
		}

		return emitted;
	}

	/**
	 * Read Maestro's `stats.db` strictly read-only to attach token/cost telemetry ONLY
	 * to explicitly attributed sessions/turns.
	 *
	 * - Unattributed historical `query_events` are conserved in `unattributed_direct_harness`.
	 * - Every attributed Tier C turn carries `verifiedValueVv = 0` and `'Unverified / Pending Gate'`.
	 * - `auto_run_tasks` / `auto_run_sessions` are excluded whenever `query_events(source='auto')`
	 *   already covers those turns (zero double-counting).
	 */
	readStatsTelemetrySnapshot(
		options: {
			explicitAttributions?: readonly CrewSessionAttributionRow[];
			sinceMs?: number;
			untilMs?: number;
			limit?: number;
			statsDbPath?: string;
		} = {}
	): TierCStatsSnapshot {
		const targetPath = options.statsDbPath ?? this.statsDbPath;
		const emptyResult = (
			status: TierCStatsSnapshot['status'],
			errorDetail?: string
		): TierCStatsSnapshot => ({
			status,
			errorDetail,
			attributedTurns: [],
			unattributed: {
				bucket: UNATTRIBUTED_DIRECT_HARNESS_BUCKET,
				turnsCount: 0,
				pricedTurnsCount: 0,
				tokensInput: 0,
				tokensOutput: 0,
				tokensCacheRead: 0,
				tokensCacheWrite: 0,
				totalTokens: 0,
				totalCostUsd: 0,
			},
			excludedAutoRunTasksCount: 0,
			uncoveredAutoRunTasksCount: 0,
			conservation: {
				totalQueryEventsRead: 0,
				attributedTurnsCount: 0,
				unattributedTurnsCount: 0,
				totalTokens: 0,
				attributedTokens: 0,
				unattributedTokens: 0,
				totalCostUsd: 0,
				attributedCostUsd: 0,
				unattributedCostUsd: 0,
			},
		});

		if (!targetPath) {
			return emptyResult('missing', 'No statsDbPath configured');
		}

		const allowedRoot = this.statsDbAllowedRoot ?? path.dirname(path.resolve(targetPath));
		const pathCheck = validateSqliteDatabasePath(targetPath, {
			allowedRoot,
			mustExist: true,
		});
		if (!pathCheck.ok) {
			return emptyResult(
				pathCheck.reason === 'missing' ? 'missing' : 'unsafe_path',
				pathCheck.detail
			);
		}

		let db: Database.Database | null = null;
		try {
			db = new Database(pathCheck.resolvedPath, {
				readonly: true,
				fileMustExist: true,
				timeout: SQLITE_BUSY_TIMEOUT_MS,
			});
			db.pragma('query_only = ON');
			db.pragma('temp_store = MEMORY');

			const tableRows = db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
				.all() as Array<{ name: string }>;
			const tables = new Set(tableRows.map((t) => t.name));

			if (!tables.has('query_events')) {
				return emptyResult('ok');
			}

			// Probe columns so legacy stats.db files without Migration v8 token columns work cleanly
			const colRows = db.prepare('PRAGMA table_info(query_events)').all() as Array<{
				name: string;
			}>;
			const cols = new Set(colRows.map((c) => c.name));
			const hasTokens =
				cols.has('input_tokens') &&
				cols.has('output_tokens') &&
				cols.has('cache_read_tokens') &&
				cols.has('cache_creation_tokens') &&
				cols.has('cost_usd');

			const selectCols = hasTokens
				? 'id, session_id, agent_type, source, start_time, duration, project_path, tab_id, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd'
				: 'id, session_id, agent_type, source, start_time, duration, project_path, tab_id, NULL as input_tokens, NULL as output_tokens, NULL as cache_read_tokens, NULL as cache_creation_tokens, NULL as cost_usd';

			const whereParts: string[] = [];
			const params: unknown[] = [];
			if (typeof options.sinceMs === 'number') {
				whereParts.push('start_time >= ?');
				params.push(options.sinceMs);
			}
			if (typeof options.untilMs === 'number') {
				whereParts.push('start_time <= ?');
				params.push(options.untilMs);
			}
			const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
			const rowLimit = Math.max(
				1,
				Math.min(options.limit ?? SQLITE_MAX_QUERY_ROWS, SQLITE_MAX_QUERY_ROWS)
			);
			params.push(rowLimit);

			const queryEvents = db
				.prepare(
					`SELECT ${selectCols} FROM query_events ${whereSql} ORDER BY start_time DESC LIMIT ?`
				)
				.all(...params) as StatsQueryEventRow[];

			// Combine persisted explicit attributions + live-observed attributions
			const allAttributions: CrewSessionAttributionRow[] = [
				...(options.explicitAttributions ?? []),
				...this.liveAttributions.values(),
			];
			const attrBySession = new Map<string, CrewSessionAttributionRow[]>();
			for (const attr of allAttributions) {
				const list = attrBySession.get(attr.sessionId) ?? [];
				list.push(attr);
				attrBySession.set(attr.sessionId, list);
			}

			const attributedTurns: TierCAttributedTurn[] = [];
			const unattributed: TierCUnattributedSummary = {
				bucket: UNATTRIBUTED_DIRECT_HARNESS_BUCKET,
				turnsCount: 0,
				pricedTurnsCount: 0,
				tokensInput: 0,
				tokensOutput: 0,
				tokensCacheRead: 0,
				tokensCacheWrite: 0,
				totalTokens: 0,
				totalCostUsd: 0,
			};

			// Track sessions covered by `query_events(source='auto')` to avoid double-counting `auto_run_tasks`
			const autoCoveredSessions = new Set<string>();
			let attributedTokensTotal = 0;
			let attributedCostTotal = 0;

			for (const ev of queryEvents) {
				if (ev.source === 'auto') {
					autoCoveredSessions.add(ev.session_id);
				}

				const inputTok =
					typeof ev.input_tokens === 'number' && Number.isFinite(ev.input_tokens)
						? ev.input_tokens
						: 0;
				const outputTok =
					typeof ev.output_tokens === 'number' && Number.isFinite(ev.output_tokens)
						? ev.output_tokens
						: 0;
				const cacheReadTok =
					typeof ev.cache_read_tokens === 'number' && Number.isFinite(ev.cache_read_tokens)
						? ev.cache_read_tokens
						: 0;
				const cacheWriteTok =
					typeof ev.cache_creation_tokens === 'number' && Number.isFinite(ev.cache_creation_tokens)
						? ev.cache_creation_tokens
						: 0;
				const costUsd =
					typeof ev.cost_usd === 'number' && Number.isFinite(ev.cost_usd) ? ev.cost_usd : null;
				const isPriced = ev.input_tokens !== null || costUsd !== null;
				const eventTokens = inputTok + outputTok + cacheReadTok + cacheWriteTok;

				const matchedAttr = matchExplicitAttribution(attrBySession.get(ev.session_id), ev);
				if (!matchedAttr) {
					unattributed.turnsCount += 1;
					if (isPriced) unattributed.pricedTurnsCount += 1;
					unattributed.tokensInput += inputTok;
					unattributed.tokensOutput += outputTok;
					unattributed.tokensCacheRead += cacheReadTok;
					unattributed.tokensCacheWrite += cacheWriteTok;
					unattributed.totalTokens += eventTokens;
					unattributed.totalCostUsd += costUsd ?? 0;
					continue;
				}

				attributedTokensTotal += eventTokens;
				attributedCostTotal += costUsd ?? 0;

				attributedTurns.push({
					maestroTurnKey: `maestro::${ev.session_id}::${ev.id}`,
					queryEventId: ev.id,
					sessionId: ev.session_id,
					tabId: ev.tab_id,
					workspaceHash: hashWorkspacePath(ev.project_path),
					workspaceLabel: safeWorkspaceLabel(ev.project_path),
					agentType: ev.agent_type,
					source: ev.source === 'auto' ? 'auto' : 'user',
					personaId: matchedAttr.personaId,
					attributionId: matchedAttr.attributionId,
					attributionSource: matchedAttr.source,
					sourceTier: 'C',
					vvLabel: TIER_C_UNVERIFIED_LABEL,
					verifiedValueVv: 0,
					gatePassed: false,
					acceptedBy: null,
					startTimeMs: ev.start_time,
					durationMs: ev.duration,
					tokensInput: inputTok,
					tokensOutput: outputTok,
					tokensCacheRead: cacheReadTok,
					tokensCacheWrite: cacheWriteTok,
					costUsd,
					isPriced,
				});
			}

			// Check `auto_run_tasks` strictly for deduplication accounting:
			// exclude any `auto_run_tasks` row whose session is already covered by `query_events(source='auto')`.
			let excludedAutoRunTasksCount = 0;
			let uncoveredAutoRunTasksCount = 0;
			if (tables.has('auto_run_tasks')) {
				const autoWhere: string[] = [];
				const autoParams: unknown[] = [];
				if (typeof options.sinceMs === 'number') {
					autoWhere.push('start_time >= ?');
					autoParams.push(options.sinceMs);
				}
				if (typeof options.untilMs === 'number') {
					autoWhere.push('start_time <= ?');
					autoParams.push(options.untilMs);
				}
				const autoWhereSql = autoWhere.length > 0 ? `WHERE ${autoWhere.join(' AND ')}` : '';
				autoParams.push(SQLITE_MAX_QUERY_ROWS);
				const autoTasks = db
					.prepare(
						`SELECT id, session_id, start_time FROM auto_run_tasks ${autoWhereSql} ORDER BY start_time DESC LIMIT ?`
					)
					.all(...autoParams) as Array<{ id: string; session_id: string; start_time: number }>;

				for (const task of autoTasks) {
					if (autoCoveredSessions.has(task.session_id)) {
						excludedAutoRunTasksCount += 1;
					} else {
						uncoveredAutoRunTasksCount += 1;
					}
				}
			}

			return {
				status: 'ok',
				attributedTurns,
				unattributed,
				excludedAutoRunTasksCount,
				uncoveredAutoRunTasksCount,
				conservation: {
					totalQueryEventsRead: queryEvents.length,
					attributedTurnsCount: attributedTurns.length,
					unattributedTurnsCount: unattributed.turnsCount,
					totalTokens: attributedTokensTotal + unattributed.totalTokens,
					attributedTokens: attributedTokensTotal,
					unattributedTokens: unattributed.totalTokens,
					totalCostUsd: attributedCostTotal + unattributed.totalCostUsd,
					attributedCostUsd: attributedCostTotal,
					unattributedCostUsd: unattributed.totalCostUsd,
				},
			};
		} catch (err) {
			if (isSqliteBusyError(err)) {
				return emptyResult('busy', 'Maestro stats.db is currently busy');
			}
			return emptyResult('error', err instanceof Error ? err.message : String(err));
		} finally {
			if (db) {
				try {
					db.close();
				} catch {
					// Best-effort close
				}
			}
		}
	}
}

/**
 * Find the most specific explicit attribution covering a `query_events` row.
 * Never guesses from project path or unattributed history.
 */
function matchExplicitAttribution(
	candidates: readonly CrewSessionAttributionRow[] | undefined,
	event: StatsQueryEventRow
): CrewSessionAttributionRow | null {
	if (!candidates || candidates.length === 0) return null;

	// Prefer exact tabId match first, then session-wide attribution, matching active time window
	const matching = candidates.filter((attr) => {
		if (attr.tabId !== null && event.tab_id !== null && attr.tabId !== event.tab_id) {
			return false;
		}
		if (attr.tabId !== null && event.tab_id === null) {
			return false;
		}
		if (event.start_time < attr.effectiveFromMs) {
			return false;
		}
		if (attr.effectiveToMs !== null && event.start_time > attr.effectiveToMs) {
			return false;
		}
		return true;
	});

	if (matching.length === 0) return null;

	matching.sort((a, b) => {
		const aTabExact = a.tabId !== null && a.tabId === event.tab_id ? 1 : 0;
		const bTabExact = b.tabId !== null && b.tabId === event.tab_id ? 1 : 0;
		if (bTabExact !== aTabExact) return bTabExact - aTabExact;
		return b.effectiveFromMs - a.effectiveFromMs;
	});

	return matching[0];
}
