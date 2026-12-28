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

import * as path from 'path';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	isValidCrewPersonaId,
	SQLITE_MAX_QUERY_ROWS,
} from '../../../shared/crew/constants';
import { parseCrewMeterLine, type WatchdogLiveTurnSample } from '../anomaly-watchdog';
import type { CrewSessionAttributionRow } from '../crew-cache-db';
import { hashWorkspacePath, sanitizeUntrustedText } from '../path-safety';
import { withSafeReadOnlySqlite } from '../sqlite-reader-helpers';

export { hashWorkspacePath };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum closed live attribution intervals retained in memory before FIFO eviction. */
const MAX_CLOSED_LIVE_ATTRIBUTIONS = 500;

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
	/**
	 * Whether `costUsd` is a running cumulative total across events in the current process
	 * (e.g. Claude `totalCostUsd`) rather than a per-event increment. When `true`, the tap
	 * converts monotonic cumulative values into non-negative deltas per tab.
	 */
	costIsCumulative?: boolean;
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

export interface MaestroWatchdogTurnEvent {
	runOrSliceKey: string;
	personaId: string;
	workspaceHash: string;
	workspaceLabel: string;
	sessionId: string;
	tabId: string | null;
	turnIndexInRun: number;
	observedTurnBillable: number;
	costUsd: number | null;
	modelUnpriced?: boolean;
	attemptCount?: number;
	retryCount?: number;
	verifiedValueVv?: number;
	runTurns: WatchdogLiveTurnSample[];
	timestampMs: number;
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
	/** Optional callback invoked whenever an active attribution interval ends (e.g. on process exit). */
	onAttributionEnded?: (attribution: CrewSessionAttributionRow) => void;
	/** Optional callback invoked whenever live usage or `[crew-meter ...]` telemetry arrives for an attributed run. */
	onTurnTelemetry?: (event: MaestroWatchdogTurnEvent) => void;
	/** Optional injectable live callbacks from ProcessManager / HistoryManager. */
	callbacks?: MaestroTapCallbacks;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

/** Global `[crew-meter ...]` scanner for chunk overlap extraction. */
const CREW_METER_TAG_GLOBAL_RE = /\[crew-meter\s+[^\]]{1,240}\]/gi;

/**
 * Extract deterministic Crew signals (slash commands, wire envelopes, git `Crew:`
 * trailers, and subagent role hints) from untrusted text.
 */
export function detectCrewSignals(
	rawText: string,
	extraPersonas: readonly CrewTapPersonaDescriptor[] = [],
	options: { minMatchEndIndex?: number; alreadySanitized?: boolean } = {}
): DetectedCrewSignal[] {
	if (!rawText) return [];
	const text = options.alreadySanitized
		? rawText
		: sanitizeUntrustedText(rawText, { preserveNewlines: true });
	const minEnd =
		typeof options.minMatchEndIndex === 'number' && options.minMatchEndIndex > 0
			? options.minMatchEndIndex
			: 0;
	const index = buildPersonaMatcherIndex(extraPersonas);
	const signals: DetectedCrewSignal[] = [];
	const dedupe = new Set<string>();

	const isWithinConsumedPrefix = (match: RegExpMatchArray, explicitEnd?: number): boolean => {
		if (minEnd <= 0) return false;
		const end = explicitEnd ?? (match.index ?? 0) + match[0].length;
		return end <= minEnd;
	};

	const pushSignal = (signal: DetectedCrewSignal): void => {
		const key = `${signal.kind}:${signal.personaId ?? 'none'}:${signal.rawTag}`;
		if (dedupe.has(key)) return;
		dedupe.add(key);
		signals.push(signal);
	};

	// 1. Slash / skill invocations
	for (const match of text.matchAll(SLASH_INVOCATION_RE)) {
		if (isWithinConsumedPrefix(match)) continue;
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
		if (isWithinConsumedPrefix(match)) continue;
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
		if (isWithinConsumedPrefix(match)) continue;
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
		if (isWithinConsumedPrefix(match)) continue;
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
		if (isWithinConsumedPrefix(match)) continue;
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
		const tokenOffset = match[0].indexOf(match[1]);
		const tokenEnd =
			(match.index ?? 0) + (tokenOffset >= 0 ? tokenOffset + match[1].length : match[0].length);
		if (isWithinConsumedPrefix(match, tokenEnd)) continue;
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

interface TabStreamState {
	windowText: string;
	totalLength: number;
	consumedOffset: number;
}

interface ActiveRunTelemetryState {
	sessionId: string;
	tabId: string | null;
	turns: WatchdogLiveTurnSample[];
}

interface PendingTurnUsageState {
	tabKey: string;
	sessionId: string;
	tabId: string | null;
	personaId: string;
	workspaceHash: string;
	workspaceLabel: string;
	billableTokens: number;
	costUsd: number | null;
	timestampMs: number;
}

export class MaestroSessionTap {
	private readonly statsDbPath?: string;
	private readonly statsDbAllowedRoot?: string;
	private readonly extraPersonas: readonly CrewTapPersonaDescriptor[];
	private readonly onAttribution?: (
		attribution: CrewSessionAttributionRow,
		signal: LiveCrewObservation
	) => void;
	private readonly onAttributionEnded?: (attribution: CrewSessionAttributionRow) => void;
	private readonly onTurnTelemetry?: (event: MaestroWatchdogTurnEvent) => void;
	private readonly callbacks?: MaestroTapCallbacks;

	private unsubscribers: Array<() => void> = [];
	private attached = false;
	private attributionSeq = 0;

	/** Bounded rolling text window + consumed stream offset per `sessionId:tabId` (never persisted to disk). */
	private readonly tabStreamStates = new Map<string, TabStreamState>();
	/** All explicit attributions observed during this tap's lifetime (keyed by unique `attributionId`, preserving closed intervals). */
	private readonly liveAttributions = new Map<string, CrewSessionAttributionRow>();
	/** Monotonic creation sequence per `attributionId` for deterministic tie-breaking on equal timestamps. */
	private readonly attributionOrder = new Map<string, number>();
	/** Currently open attributions keyed by `sessionId:tabId:personaId` (cleared on exit so later turns open new intervals). */
	private readonly activeAttributions = new Map<string, CrewSessionAttributionRow>();
	/** In-memory bounded live turn samples per active run/slice for Watchdog metering. */
	private readonly activeRunTelemetry = new Map<string, ActiveRunTelemetryState>();
	/** Accumulated streaming usage deltas for the currently active turn, keyed by `sessionId:tabId`. */
	private readonly pendingTurnUsage = new Map<string, PendingTurnUsageState>();
	/** Last observed cumulative cost total per `sessionId:tabId` for converting running totals (e.g. Claude) to per-event deltas. */
	private readonly lastCumulativeCostByTab = new Map<string, number>();
	/** Tracks tabs (`sessionId:tabId` -> `personaId`) that already emitted an explicit `[crew-meter ...]` line in the current turn so trailing usage/history/exit hooks do not double-count. */
	private readonly tabHadExplicitCrewMeter = new Map<string, string>();
	/** Recent live observations (bounded to 500 entries). */
	private readonly observations: LiveCrewObservation[] = [];

	constructor(options: MaestroSessionTapOptions = {}) {
		this.statsDbPath = options.statsDbPath;
		this.statsDbAllowedRoot = options.statsDbAllowedRoot;
		this.extraPersonas = options.personas ?? [];
		this.onAttribution = options.onAttribution;
		this.onAttributionEnded = options.onAttributionEnded;
		this.onTurnTelemetry = options.onTurnTelemetry;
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
		if (cb.subscribeUsage) {
			this.unsubscribers.push(cb.subscribeUsage((ev) => this.handleUsageEvent(ev)));
		}
		if (cb.subscribeHistoryAdded) {
			this.unsubscribers.push(cb.subscribeHistoryAdded((ev) => this.handleHistoryEntry(ev)));
		}
		if (cb.subscribeSessionExit) {
			this.unsubscribers.push(cb.subscribeSessionExit((ev) => this.handleSessionExit(ev)));
		}
	}

	/** Detach all callbacks, close open live persona attributions, and clear rolling buffers synchronously. */
	stopAll(): void {
		const endedAt = Date.now();
		for (const unsub of this.unsubscribers) {
			try {
				unsub();
			} catch {
				// Best-effort cleanup
			}
		}
		this.unsubscribers = [];
		for (const [attrKey, attr] of Array.from(this.activeAttributions.entries())) {
			if (attr.effectiveToMs === null) {
				attr.effectiveToMs = Math.max(endedAt, attr.effectiveFromMs);
				this.onAttributionEnded?.(attr);
			}
			this.activeAttributions.delete(attrKey);
		}
		this.liveAttributions.clear();
		this.attributionOrder.clear();
		this.tabStreamStates.clear();
		this.activeRunTelemetry.clear();
		this.pendingTurnUsage.clear();
		this.lastCumulativeCostByTab.clear();
		this.tabHadExplicitCrewMeter.clear();
		this.attached = false;
	}

	/**
	 * Prune oldest closed attribution intervals so long-running sessions never accumulate
	 * unbounded `liveAttributions` / `attributionOrder` entries in memory.
	 */
	private pruneClosedLiveAttributions(): void {
		let closedCount = 0;
		for (const attr of this.liveAttributions.values()) {
			if (attr.effectiveToMs !== null) {
				closedCount += 1;
			}
		}
		if (closedCount <= MAX_CLOSED_LIVE_ATTRIBUTIONS) return;
		let excess = closedCount - MAX_CLOSED_LIVE_ATTRIBUTIONS;
		for (const [attrId, attr] of this.liveAttributions.entries()) {
			if (excess <= 0) break;
			if (attr.effectiveToMs !== null) {
				this.liveAttributions.delete(attrId);
				this.attributionOrder.delete(attrId);
				excess -= 1;
			}
		}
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
		const sanitizedChunk = sanitizeUntrustedText(event.chunk, { preserveNewlines: true });
		if (!sanitizedChunk) return [];

		const key = `${event.sessionId}:${event.tabId ?? 'default'}`;
		const prevState = this.tabStreamStates.get(key) ?? {
			windowText: '',
			totalLength: 0,
			consumedOffset: 0,
		};
		const prevWindow = prevState.windowText;
		const overlap = prevWindow.slice(-256);
		const scanText = overlap + sanitizedChunk;
		const scanStartOffset = prevState.totalLength - overlap.length;
		const minMatchEndIndex = Math.max(0, prevState.consumedOffset - scanStartOffset);

		const combined = prevWindow + sanitizedChunk;
		const bounded =
			Buffer.byteLength(combined, 'utf8') > MAX_TAP_CHUNK_WINDOW_BYTES
				? combined.slice(-MAX_TAP_CHUNK_WINDOW_BYTES)
				: combined;
		const nextTotalLength = prevState.totalLength + sanitizedChunk.length;
		this.tabStreamStates.set(key, {
			windowText: bounded,
			totalLength: nextTotalLength,
			consumedOffset: nextTotalLength,
		});

		const timestampMs = event.timestampMs ?? Date.now();
		const observations = this.recordSignalsFromText(
			scanText,
			{
				sessionId: event.sessionId,
				tabId: event.tabId ?? null,
				projectPath: event.projectPath ?? null,
				timestampMs,
			},
			{ minMatchEndIndex, alreadySanitized: true }
		);

		this.extractAndEmitCrewMeterLines(scanText, {
			sessionId: event.sessionId,
			tabId: event.tabId ?? null,
			projectPath: event.projectPath ?? null,
			timestampMs,
			minMatchEndIndex,
		});

		return observations;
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

	/** Accumulate streaming token/cost usage deltas for the active turn; flush on turn boundary. */
	handleUsageEvent(event: MaestroUsageEvent): void {
		const timestampMs = event.timestampMs ?? Date.now();
		const tabId = event.tabId ?? null;
		const tabKey = `${event.sessionId}:${tabId ?? 'default'}`;

		// Convert cumulative cost reports (e.g. Claude's running `totalCostUsd`) to per-event deltas
		// BEFORE attribution/meter early returns so later turns in the same process never carry
		// prior-turn cumulative totals forward.
		const rawCostUsd =
			typeof event.costUsd === 'number' && Number.isFinite(event.costUsd) && event.costUsd > 0
				? event.costUsd
				: null;
		let costUsd: number | null = null;
		if (rawCostUsd !== null) {
			if (event.costIsCumulative === true) {
				const prevCumulative = this.lastCumulativeCostByTab.get(tabKey);
				const delta =
					prevCumulative !== undefined && rawCostUsd >= prevCumulative
						? rawCostUsd - prevCumulative
						: rawCostUsd;
				this.lastCumulativeCostByTab.set(tabKey, rawCostUsd);
				costUsd = delta > 0 ? delta : null;
			} else if (event.costIsCumulative === false) {
				this.lastCumulativeCostByTab.delete(tabKey);
				costUsd = rawCostUsd;
			} else {
				// First event before ProcessManager establishes cumulative vs delta mode: record as
				// baseline in case the next event arrives with `costIsCumulative: true`, while
				// preserving direct delta behavior when callers omit `costIsCumulative`.
				this.lastCumulativeCostByTab.set(tabKey, rawCostUsd);
				costUsd = rawCostUsd;
			}
		}

		const workspaceHash = hashWorkspacePath(event.projectPath);
		const activeAttr = this.findActiveAttribution(event.sessionId, tabId, workspaceHash);
		if (!activeAttr) return;

		const billableTokens = this.computeBillableTokens(
			event.inputTokens,
			event.outputTokens,
			event.cacheCreationTokens
		);
		if (billableTokens <= 0 && costUsd === null) return;

		const meteredPersonaId = this.tabHadExplicitCrewMeter.get(tabKey);
		if (meteredPersonaId !== undefined) {
			if (meteredPersonaId === activeAttr.personaId) {
				// Final usage for a turn that already emitted an explicit `[crew-meter ...]` line
				// settles against that metered turn without queuing a duplicate fallback sample.
				return;
			}
			// Attribution switched to a different persona on the same tab without an intervening
			// turn-boundary hook: allow the new persona's usage to accumulate cleanly.
			this.tabHadExplicitCrewMeter.delete(tabKey);
		}

		const resolvedWorkspaceHash =
			workspaceHash !== 'unknown-workspace' ? workspaceHash : activeAttr.workspaceHash;
		const resolvedWorkspaceLabel = event.projectPath
			? safeWorkspaceLabel(event.projectPath)
			: 'Unknown Workspace';

		const existing = this.pendingTurnUsage.get(tabKey);
		if (existing && existing.personaId !== activeAttr.personaId) {
			this.flushPendingTurnUsage(existing);
		}

		const current = this.pendingTurnUsage.get(tabKey);
		if (current) {
			current.billableTokens += billableTokens;
			if (costUsd !== null) {
				current.costUsd = (current.costUsd ?? 0) + costUsd;
			}
			current.timestampMs = Math.max(current.timestampMs, timestampMs);
			if (resolvedWorkspaceHash !== 'unknown-workspace') {
				current.workspaceHash = resolvedWorkspaceHash;
			}
			if (event.projectPath) {
				current.workspaceLabel = resolvedWorkspaceLabel;
			}
		} else {
			this.pendingTurnUsage.set(tabKey, {
				tabKey,
				sessionId: event.sessionId,
				tabId,
				personaId: activeAttr.personaId,
				workspaceHash: resolvedWorkspaceHash,
				workspaceLabel: resolvedWorkspaceLabel,
				billableTokens,
				costUsd,
				timestampMs,
			});
		}
	}

	private flushPendingTurnUsage(
		pending: PendingTurnUsageState,
		overrides?: {
			billableTokens?: number;
			costUsd?: number | null;
			timestampMs?: number;
			workspaceLabel?: string;
		}
	): void {
		this.pendingTurnUsage.delete(pending.tabKey);
		const billableTokens = Math.max(pending.billableTokens, overrides?.billableTokens ?? 0);
		const costUsd =
			pending.costUsd !== null && overrides?.costUsd !== null && overrides?.costUsd !== undefined
				? Math.max(pending.costUsd, overrides.costUsd)
				: (pending.costUsd ?? overrides?.costUsd ?? null);
		const timestampMs =
			overrides?.timestampMs !== undefined
				? Math.max(pending.timestampMs, overrides.timestampMs)
				: pending.timestampMs;
		const workspaceLabel =
			overrides?.workspaceLabel && overrides.workspaceLabel !== 'Unknown Workspace'
				? overrides.workspaceLabel
				: pending.workspaceLabel;
		if (billableTokens <= 0 && costUsd === null) return;

		const runOrSliceKey = `${pending.sessionId}:${pending.tabId ?? 'default'}:${pending.personaId}`;
		this.emitWatchdogTurn({
			runOrSliceKey,
			personaId: pending.personaId,
			workspaceHash: pending.workspaceHash,
			workspaceLabel,
			sessionId: pending.sessionId,
			tabId: pending.tabId,
			observedTurnBillable: billableTokens,
			costUsd,
			modelUnpriced: costUsd === null,
			timestampMs,
		});
	}

	handleHistoryEntry(event: MaestroHistoryEntryEvent): LiveCrewObservation[] {
		const parts = [event.summary ?? '', event.fullResponse ?? '', event.commitMessage ?? ''].filter(
			Boolean
		);
		const timestampMs = event.timestampMs ?? Date.now();
		const tabId = event.tabId ?? null;
		const emitted =
			parts.length > 0
				? this.recordSignalsFromText(boundHistoryScanText(parts.join('\n')), {
						sessionId: event.sessionId,
						tabId,
						projectPath: event.projectPath ?? null,
						timestampMs,
					})
				: [];

		const workspaceHash = hashWorkspacePath(event.projectPath);
		const workspaceLabel = safeWorkspaceLabel(event.projectPath);
		const historyBillableTokens = this.computeBillableTokens(
			event.inputTokens,
			event.outputTokens,
			event.cacheCreationTokens
		);
		const historyCostUsd =
			typeof event.costUsd === 'number' && Number.isFinite(event.costUsd) && event.costUsd > 0
				? event.costUsd
				: null;

		const tabKey = `${event.sessionId}:${tabId ?? 'default'}`;
		const matchedPending: PendingTurnUsageState[] = [];
		if (tabId !== null) {
			const exact = this.pendingTurnUsage.get(tabKey);
			if (exact) matchedPending.push(exact);
		} else {
			const hasKnownWs = workspaceHash !== 'unknown-workspace';
			for (const pending of this.pendingTurnUsage.values()) {
				if (pending.sessionId !== event.sessionId) continue;
				const pendingHasKnownWs = pending.workspaceHash !== 'unknown-workspace';
				if (hasKnownWs && pendingHasKnownWs && pending.workspaceHash !== workspaceHash) continue;
				matchedPending.push(pending);
			}
		}

		// When tabId is omitted and multiple tabs have pending usage in this session/workspace,
		// the history entry is ambiguous: never settle sibling tabs prematurely or emit a duplicate.
		const isAmbiguousMultiTab = tabId === null && matchedPending.length > 1;
		if (isAmbiguousMultiTab) {
			return emitted;
		}

		let hadExplicitCrewMeter = false;
		if (tabId !== null) {
			hadExplicitCrewMeter = this.tabHadExplicitCrewMeter.delete(tabKey);
		} else if (matchedPending.length === 1) {
			const singleKey = `${matchedPending[0].sessionId}:${matchedPending[0].tabId ?? 'default'}`;
			hadExplicitCrewMeter = this.tabHadExplicitCrewMeter.delete(singleKey);
		} else {
			const prefix = `${event.sessionId}:`;
			const matchingMeterKeys = Array.from(this.tabHadExplicitCrewMeter.keys()).filter((key) =>
				key.startsWith(prefix)
			);
			if (matchingMeterKeys.length === 1) {
				this.tabHadExplicitCrewMeter.delete(matchingMeterKeys[0]);
				hadExplicitCrewMeter = true;
			} else if (matchingMeterKeys.length > 1) {
				// Multiple tabs have explicit Crew meters and tabId is unknown: avoid wiping sibling flags
				// or emitting a duplicate fallback turn.
				hadExplicitCrewMeter = true;
			}
		}

		if (matchedPending.length === 1) {
			this.flushPendingTurnUsage(matchedPending[0], {
				billableTokens: historyBillableTokens,
				costUsd: historyCostUsd,
				timestampMs,
				workspaceLabel,
			});
		} else if (!hadExplicitCrewMeter) {
			const activeAttr = this.findActiveAttribution(event.sessionId, tabId, workspaceHash);
			if (activeAttr && (historyBillableTokens > 0 || historyCostUsd !== null)) {
				const resolvedWorkspaceHash =
					workspaceHash !== 'unknown-workspace' ? workspaceHash : activeAttr.workspaceHash;
				const runOrSliceKey = `${event.sessionId}:${tabId ?? 'default'}:${activeAttr.personaId}`;
				this.emitWatchdogTurn({
					runOrSliceKey,
					personaId: activeAttr.personaId,
					workspaceHash: resolvedWorkspaceHash,
					workspaceLabel,
					sessionId: event.sessionId,
					tabId,
					observedTurnBillable: historyBillableTokens,
					costUsd: historyCostUsd,
					modelUnpriced: historyCostUsd === null,
					timestampMs,
				});
			}
		}

		return emitted;
	}

	handleSessionExit(event: MaestroSessionExitEvent): void {
		const endedAt = event.timestampMs ?? Date.now();
		// Flush any buffered streaming usage for the exiting session/tab as one turn before cleanup.
		for (const pending of Array.from(this.pendingTurnUsage.values())) {
			if (
				pending.sessionId === event.sessionId &&
				(event.tabId === undefined || event.tabId === null || pending.tabId === event.tabId)
			) {
				this.flushPendingTurnUsage(pending, { timestampMs: endedAt });
			}
		}

		const keyPrefix = `${event.sessionId}:${event.tabId ?? ''}`;
		const exactTabKey = event.tabId ? `${event.sessionId}:${event.tabId}` : null;
		for (const key of Array.from(this.tabStreamStates.keys())) {
			if (exactTabKey ? key === exactTabKey : key.startsWith(keyPrefix)) {
				this.tabStreamStates.delete(key);
			}
		}
		for (const key of Array.from(this.tabHadExplicitCrewMeter.keys())) {
			if (exactTabKey ? key === exactTabKey : key.startsWith(keyPrefix)) {
				this.tabHadExplicitCrewMeter.delete(key);
			}
		}
		for (const key of Array.from(this.lastCumulativeCostByTab.keys())) {
			if (exactTabKey ? key === exactTabKey : key.startsWith(keyPrefix)) {
				this.lastCumulativeCostByTab.delete(key);
			}
		}
		for (const [runKey, runState] of Array.from(this.activeRunTelemetry.entries())) {
			if (
				runState.sessionId === event.sessionId &&
				(event.tabId === undefined || event.tabId === null || runState.tabId === event.tabId)
			) {
				this.activeRunTelemetry.delete(runKey);
			}
		}
		for (const [attrKey, attr] of Array.from(this.activeAttributions.entries())) {
			if (
				attr.sessionId === event.sessionId &&
				(event.tabId === undefined || event.tabId === null || attr.tabId === event.tabId) &&
				attr.effectiveToMs === null
			) {
				attr.effectiveToMs = endedAt;
				this.activeAttributions.delete(attrKey);
				this.attributionOrder.delete(attr.attributionId);
				this.onAttributionEnded?.(attr);
			}
		}
		this.pruneClosedLiveAttributions();
	}

	private computeBillableTokens(
		inputTokens?: number | null,
		outputTokens?: number | null,
		cacheCreationTokens?: number | null
	): number {
		const inp =
			typeof inputTokens === 'number' && Number.isFinite(inputTokens) && inputTokens > 0
				? inputTokens
				: 0;
		const out =
			typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens > 0
				? outputTokens
				: 0;
		const cw =
			typeof cacheCreationTokens === 'number' &&
			Number.isFinite(cacheCreationTokens) &&
			cacheCreationTokens > 0
				? cacheCreationTokens
				: 0;
		return inp + out + cw;
	}

	private findActiveAttribution(
		sessionId: string,
		tabId: string | null,
		workspaceHash: string
	): CrewSessionAttributionRow | null {
		const hasKnownWs = workspaceHash !== 'unknown-workspace';
		const candidates: CrewSessionAttributionRow[] = [];
		for (const attr of this.activeAttributions.values()) {
			if (attr.sessionId !== sessionId || attr.effectiveToMs !== null) continue;
			if (attr.tabId !== null && tabId !== null && attr.tabId !== tabId) continue;
			if (attr.tabId !== null && tabId === null) continue;
			const attrHasKnownWs = attr.workspaceHash !== 'unknown-workspace';
			if (hasKnownWs && attrHasKnownWs && attr.workspaceHash !== workspaceHash) continue;
			candidates.push(attr);
		}
		if (candidates.length === 0) return null;
		candidates.sort((a, b) => {
			const aTabExact = a.tabId !== null && a.tabId === tabId ? 1 : 0;
			const bTabExact = b.tabId !== null && b.tabId === tabId ? 1 : 0;
			if (bTabExact !== aTabExact) return bTabExact - aTabExact;
			if (b.effectiveFromMs !== a.effectiveFromMs) {
				return b.effectiveFromMs - a.effectiveFromMs;
			}
			return (
				(this.attributionOrder.get(b.attributionId) ?? 0) -
				(this.attributionOrder.get(a.attributionId) ?? 0)
			);
		});
		return candidates[0];
	}

	private extractAndEmitCrewMeterLines(
		scanText: string,
		meta: {
			sessionId: string;
			tabId: string | null;
			projectPath: string | null;
			timestampMs: number;
			minMatchEndIndex: number;
		}
	): void {
		const workspaceHash = hashWorkspacePath(meta.projectPath);
		const workspaceLabel = safeWorkspaceLabel(meta.projectPath);
		for (const match of scanText.matchAll(CREW_METER_TAG_GLOBAL_RE)) {
			const matchEnd = (match.index ?? 0) + match[0].length;
			if (meta.minMatchEndIndex > 0 && matchEnd <= meta.minMatchEndIndex) continue;
			const parsed = parseCrewMeterLine(match[0]);
			if (!parsed) continue;
			const activeAttr = this.findActiveAttribution(meta.sessionId, meta.tabId, workspaceHash);
			if (!activeAttr) continue;
			const tabKey = `${meta.sessionId}:${meta.tabId ?? 'default'}`;
			this.pendingTurnUsage.delete(tabKey);
			this.tabHadExplicitCrewMeter.set(tabKey, activeAttr.personaId);
			const resolvedWorkspaceHash =
				workspaceHash !== 'unknown-workspace' ? workspaceHash : activeAttr.workspaceHash;
			const runOrSliceKey = parsed.sliceId
				? `${meta.sessionId}:${meta.tabId ?? 'default'}:${parsed.sliceId}`
				: `${meta.sessionId}:${meta.tabId ?? 'default'}:${activeAttr.personaId}`;
			this.emitWatchdogTurn({
				runOrSliceKey,
				personaId: activeAttr.personaId,
				workspaceHash: resolvedWorkspaceHash,
				workspaceLabel,
				sessionId: meta.sessionId,
				tabId: meta.tabId,
				observedTurnBillable: parsed.tokens,
				costUsd: parsed.costUsd,
				modelUnpriced: parsed.costUsd === null,
				attemptCount: parsed.round !== null ? parsed.round : undefined,
				verifiedValueVv: 0,
				timestampMs: meta.timestampMs,
			});
		}
	}

	private emitWatchdogTurn(input: {
		runOrSliceKey: string;
		personaId: string;
		workspaceHash: string;
		workspaceLabel: string;
		sessionId: string;
		tabId: string | null;
		observedTurnBillable: number;
		costUsd: number | null;
		modelUnpriced?: boolean;
		attemptCount?: number;
		retryCount?: number;
		verifiedValueVv?: number;
		timestampMs: number;
	}): void {
		const state = this.activeRunTelemetry.get(input.runOrSliceKey) ?? {
			sessionId: input.sessionId,
			tabId: input.tabId,
			turns: [],
		};
		state.turns.push({
			billableTokens: input.observedTurnBillable,
			costUsd: input.costUsd,
			timestampMs: input.timestampMs,
			modelUnpriced: input.modelUnpriced,
		});
		if (state.turns.length > 200) {
			state.turns.splice(0, state.turns.length - 200);
		}
		this.activeRunTelemetry.set(input.runOrSliceKey, state);

		this.onTurnTelemetry?.({
			runOrSliceKey: input.runOrSliceKey,
			personaId: input.personaId,
			workspaceHash: input.workspaceHash,
			workspaceLabel: input.workspaceLabel,
			sessionId: input.sessionId,
			tabId: input.tabId,
			turnIndexInRun: state.turns.length,
			observedTurnBillable: input.observedTurnBillable,
			costUsd: input.costUsd,
			modelUnpriced: input.modelUnpriced,
			attemptCount: input.attemptCount,
			retryCount: input.retryCount,
			verifiedValueVv: input.verifiedValueVv,
			runTurns: [...state.turns],
			timestampMs: input.timestampMs,
		});
	}

	private recordSignalsFromText(
		text: string,
		meta: {
			sessionId: string;
			tabId: string | null;
			projectPath: string | null;
			timestampMs: number;
		},
		scanOptions: { minMatchEndIndex?: number; alreadySanitized?: boolean } = {}
	): LiveCrewObservation[] {
		const signals = detectCrewSignals(text, this.extraPersonas, scanOptions);
		if (signals.length === 0) return [];

		const workspaceHash = hashWorkspacePath(meta.projectPath);
		const workspaceLabel = safeWorkspaceLabel(meta.projectPath);
		const emitted: LiveCrewObservation[] = [];
		const batchPersonaIds = new Set<string>();
		for (const sig of signals) {
			if (sig.personaId) batchPersonaIds.add(sig.personaId);
		}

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
			const existing = this.activeAttributions.get(attrKey);
			// Distinguish an explicit switch back to a previously used persona (e.g. /rainmaker ->
			// /neckbeard -> /rainmaker) from concurrent personas inside the same multi-persona draft.
			const supersededByOtherPersonaOnTab =
				existing !== undefined &&
				Array.from(this.activeAttributions.values()).some((other) => {
					if (
						other === existing ||
						other.effectiveToMs !== null ||
						other.sessionId !== meta.sessionId ||
						other.tabId !== meta.tabId ||
						other.personaId === signal.personaId
					) {
						return false;
					}
					if (batchPersonaIds.has(other.personaId)) {
						return false;
					}
					if (other.effectiveFromMs > existing.effectiveFromMs) {
						return true;
					}
					if (other.effectiveFromMs === existing.effectiveFromMs) {
						if (meta.timestampMs > existing.effectiveFromMs) {
							return true;
						}
						return (
							(this.attributionOrder.get(other.attributionId) ?? 0) >
							(this.attributionOrder.get(existing.attributionId) ?? 0)
						);
					}
					return false;
				});
			const canReuseExisting =
				existing !== undefined &&
				existing.effectiveToMs === null &&
				!supersededByOtherPersonaOnTab &&
				(existing.workspaceHash === workspaceHash ||
					existing.workspaceHash === 'unknown-workspace' ||
					workspaceHash === 'unknown-workspace');

			let attribution: CrewSessionAttributionRow;
			if (canReuseExisting && existing) {
				if (
					existing.workspaceHash === 'unknown-workspace' &&
					workspaceHash !== 'unknown-workspace'
				) {
					existing.workspaceHash = workspaceHash;
				}
				attribution = existing;
			} else {
				if (existing && existing.effectiveToMs === null) {
					existing.effectiveToMs = Math.max(meta.timestampMs, existing.effectiveFromMs);
					this.activeAttributions.delete(attrKey);
					this.attributionOrder.delete(existing.attributionId);
					this.onAttributionEnded?.(existing);
					this.pruneClosedLiveAttributions();
				}
				const orderSeq = ++this.attributionSeq;
				const baseAttrId = `tap:${attrKey}:${meta.timestampMs}`;
				const attributionId = this.liveAttributions.has(baseAttrId)
					? `${baseAttrId}:${orderSeq}`
					: baseAttrId;
				attribution = {
					attributionId,
					sessionId: meta.sessionId,
					tabId: meta.tabId,
					workspaceHash,
					personaId: signal.personaId,
					source: attrSource,
					effectiveFromMs: meta.timestampMs,
					effectiveToMs: null,
					createdAtMs: meta.timestampMs,
				};
				this.attributionOrder.set(attribution.attributionId, orderSeq);
				this.activeAttributions.set(attrKey, attribution);
				this.liveAttributions.set(attribution.attributionId, attribution);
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
		const snapshotRes = withSafeReadOnlySqlite(targetPath, { allowedRoot }, (db) => {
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

			// Combine persisted explicit attributions + live-observed attributions, deduplicating
			// by `attributionId` so closed intervals (`effectiveToMs !== null`) always supersede
			// stale open rows from prior reads.
			const attrById = new Map<string, CrewSessionAttributionRow>();
			for (const attr of options.explicitAttributions ?? []) {
				attrById.set(attr.attributionId, attr);
			}
			for (const attr of this.liveAttributions.values()) {
				const prev = attrById.get(attr.attributionId);
				if (!prev || attr.effectiveToMs !== null || prev.effectiveToMs === null) {
					attrById.set(attr.attributionId, attr);
				}
			}
			const attrBySession = new Map<string, CrewSessionAttributionRow[]>();
			for (const attr of attrById.values()) {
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
				status: 'ok' as const,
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
		});

		if (!snapshotRes.ok) {
			return emptyResult(
				snapshotRes.reason,
				snapshotRes.reason === 'busy' ? 'Maestro stats.db is currently busy' : snapshotRes.detail
			);
		}
		return snapshotRes.value;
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

	const eventWorkspaceHash = event.project_path ? hashWorkspacePath(event.project_path) : null;
	const hasKnownEventWorkspace =
		eventWorkspaceHash !== null && eventWorkspaceHash !== 'unknown-workspace';

	// Prefer exact workspace + tabId match first, then session-wide attribution, matching active time window
	const matching = candidates.filter((attr) => {
		if (attr.tabId !== null && event.tab_id !== null && attr.tabId !== event.tab_id) {
			return false;
		}
		if (attr.tabId !== null && event.tab_id === null) {
			return false;
		}
		const attrWorkspaceHash = attr.workspaceHash?.trim() || null;
		const hasKnownAttrWorkspace =
			attrWorkspaceHash !== null && attrWorkspaceHash !== 'unknown-workspace';
		if (
			hasKnownEventWorkspace &&
			hasKnownAttrWorkspace &&
			attrWorkspaceHash !== eventWorkspaceHash
		) {
			return false;
		}
		const turnDurationMs =
			typeof event.duration === 'number' && Number.isFinite(event.duration) && event.duration > 0
				? event.duration
				: 0;
		const turnEndMs = event.start_time + turnDurationMs;
		// Attribute a turn if it overlaps or ends on/after the first Crew signal emitted during that turn,
		// without retroactively attributing earlier turns that already finished before effectiveFromMs.
		if (turnEndMs < attr.effectiveFromMs) {
			return false;
		}
		if (attr.effectiveToMs !== null && event.start_time > attr.effectiveToMs) {
			return false;
		}
		return true;
	});

	if (matching.length === 0) return null;

	matching.sort((a, b) => {
		const aWsExact = hasKnownEventWorkspace && a.workspaceHash === eventWorkspaceHash ? 1 : 0;
		const bWsExact = hasKnownEventWorkspace && b.workspaceHash === eventWorkspaceHash ? 1 : 0;
		if (bWsExact !== aWsExact) return bWsExact - aWsExact;
		const aTabExact = a.tabId !== null && a.tabId === event.tab_id ? 1 : 0;
		const bTabExact = b.tabId !== null && b.tabId === event.tab_id ? 1 : 0;
		if (bTabExact !== aTabExact) return bTabExact - aTabExact;
		return b.effectiveFromMs - a.effectiveFromMs;
	});

	return matching[0];
}
