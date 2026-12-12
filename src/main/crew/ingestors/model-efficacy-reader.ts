/**
 * Read-Only `crew-hq.sqlite` / `model-runs.json` / `sessions_cache` Ingestor &
 * Safe Atomic `model-profiles.json` Writer for Maestro Crew Model Efficacy.
 *
 * Security & Architecture Invariants:
 * - 100% Electron-free: safe for direct import from Electron main, `maestro-cli`, and Vitest.
 * - Strictly read-only SQLite ingestion: `validateSqliteDatabasePath()` on DB + WAL/SHM/journal
 *   sidecars, `{ readonly: true, fileMustExist: true, timeout: SQLITE_BUSY_TIMEOUT_MS }`,
 *   `PRAGMA query_only = ON`, `PRAGMA temp_store = MEMORY`, bounded `LIMIT <= 2000`,
 *   immediate `db.close()` in `finally`.
 * - Backward-compatible schema introspection via `PRAGMA table_info(model_runs)` supporting
 *   both legacy 26-column and CrewFlashMob v0.7.0+ 37-column `model_runs` tables, plus
 *   automatic JSON fallback (`model-runs.json`, `sessions-cache.json`) when SQLite is absent.
 * - Fail-closed atomic writes to `$CREW_CONFIG_DIR/model-profiles.json` using
 *   `assertPathContainedInRoot()`, symlink rejection, `O_CREAT | O_EXCL | O_NOFOLLOW` temp file,
 *   `0o600` mode, and `renameSync`.
 */

import Database from 'better-sqlite3';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
	CREW_LANE_WORK_DOMAIN_MAP,
	CREW_MODEL_BOARD_CEREMONIES,
	CREW_MODEL_EFFORTS,
	CREW_MODEL_KEY_RE,
	CREW_MODEL_MCP_MODES,
	CREW_MODEL_PROFILES_SCHEMA,
	CREW_MODEL_PROMPT_WEIGHTS,
	CREW_MODEL_RUN_OUTCOMES,
	CREW_MODEL_VERIFIER_PROVIDERS,
	CREW_PERSONA_WORK_DOMAIN_MAP,
	CREW_TASK_TYPE_WORK_DOMAIN_MAP,
	MAX_MODEL_CUSTOM_GUIDANCE_CHARS,
	MAX_MODEL_PROFILES_BYTES,
	MAX_MODEL_RUNS_JSON_BYTES,
	MAX_MODEL_RUNS_QUERY_ROWS,
	SQLITE_BUSY_TIMEOUT_MS,
	isCrewModelBoardCeremony,
	isCrewModelEffort,
	isCrewModelMcpMode,
	isCrewModelPromptWeight,
	isCrewModelRunSource,
	isCrewModelVerifierProvider,
} from '../../../shared/crew/constants';
import type {
	CrewModelProfileConfig,
	CrewModelProfileMutationReceipt,
	CrewModelRunOutcome,
	CrewModelRunRecord,
	CrewModelRunSource,
	CrewModelSessionFootprint,
} from '../../../shared/crew/types';
import {
	PROTO_POLLUTION_KEYS,
	assertPathContainedInRoot,
	hashWorkspacePath,
	isSqliteLockedOrBusy,
	parseSafeJson,
	readBoundedFileSync,
	sanitizeUntrustedText,
	validateSqliteDatabasePath,
} from '../path-safety';

// ---------------------------------------------------------------------------
// Exported Snapshot Types
// ---------------------------------------------------------------------------

export type ModelEfficacyReadStatus = 'ok' | 'missing' | 'busy' | 'unsafe_path' | 'error';

export interface ReadCrewModelRunsOptions {
	sinceMs?: number;
	limit?: number;
}

export interface CrewModelRunsSnapshot {
	status: ModelEfficacyReadStatus;
	source: 'sqlite' | 'json' | 'empty';
	errorDetail?: string;
	runs: CrewModelRunRecord[];
}

export interface CrewSessionFootprintSnapshot {
	status: ModelEfficacyReadStatus;
	source: 'sqlite' | 'json' | 'empty';
	errorDetail?: string;
	entries: CrewModelSessionFootprint[];
}

/** Privacy-safe per-session metadata from `sessions_cache` (zero raw file paths or prompts). */
export interface CrewRawSessionRecord {
	sessionKey: string;
	harness: string;
	project: string;
	/** Non-reversible 16-char workspace hash derived from explicit hash or absolute project path. */
	workspaceHash?: string;
	model: string;
	turns: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	costUsd: number;
	cacheSavingsUsd?: number;
	agentComputeMs: number;
	wallClockMs: number;
	startedAtMs: number;
	endedAtMs: number;
	mtimeMs: number;
	personas: string[];
}

export interface CrewRawSessionsSnapshot {
	status: ModelEfficacyReadStatus;
	source: 'sqlite' | 'json' | 'empty';
	errorDetail?: string;
	sessions: CrewRawSessionRecord[];
}

export interface CrewUserModelProfilesSnapshot {
	status: ModelEfficacyReadStatus;
	schema: string;
	updatedAt: string | null;
	profiles: Record<string, CrewModelProfileConfig>;
	errorDetail?: string;
}

// ---------------------------------------------------------------------------
// Internal Parsing & Normalization Helpers (O(N), ReDoS-safe)
// ---------------------------------------------------------------------------

const VALID_OUTCOME_SET: ReadonlySet<string> = new Set(CREW_MODEL_RUN_OUTCOMES);
const WORKSPACE_HASH_HEX_RE = /^[a-f0-9]{8,64}$/i;
const FALLBACK_MODEL_RE = /^[a-z0-9._-]{1,32}-default$/;
const PURE_VERSION_RE = /^\d{1,2}(?:\.\d{1,2}){0,2}(?:-[a-z0-9]{1,12})?$/;
const MAX_SESSIONS_CACHE_ROWS = 5000;
const MAX_SESSIONS_CACHE_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SESSION_PAYLOAD_CHARS = 65_536;
const MAX_SESSION_PAYLOAD_BYTES = 256 * 1024;
const MAX_VALID_EPOCH_MS = 8_640_000_000_000_000;

const ALLOWED_PATCH_KEYS: ReadonlySet<string> = new Set([
	'promptWeight',
	'preferSingleBelowSlices',
	'boardCeremony',
	'mcpTools',
	'verifierRatio',
	'preferredVerifierProvider',
	'maxSlicesPerWave',
	'effort',
	'customGuidance',
]);

interface ParsedNotesMeta {
	kv: Record<string, string>;
	hasTimeoutToken: boolean;
}

function cleanSingleLine(raw: unknown, maxChars: number): string {
	if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') return '';
	return sanitizeUntrustedText(String(raw), {
		preserveNewlines: false,
		maxChars,
	}).trim();
}

function toNonNegInt(value: unknown, fallback = 0): number {
	if (typeof value !== 'number' && typeof value !== 'string') return fallback;
	if (value === '') return fallback;
	const n = Math.floor(Number(value));
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function toNonNegFloat(value: unknown, fallback = 0): number {
	if (typeof value !== 'number' && typeof value !== 'string') return fallback;
	if (value === '') return fallback;
	const n = Number(value);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function round4(value: number): number {
	return Number.isFinite(value) ? Math.round(value * 10000) / 10000 : 0;
}

function round2(value: number): number {
	return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

function parseTimestampMs(raw: unknown): number {
	if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0 && raw <= MAX_VALID_EPOCH_MS) {
		return raw;
	}
	if (typeof raw === 'string' && raw.trim().length > 0) {
		const num = Number(raw);
		if (Number.isFinite(num) && num > 0 && num <= MAX_VALID_EPOCH_MS) return num;
		const parsed = Date.parse(raw);
		if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_VALID_EPOCH_MS) return parsed;
	}
	return 0;
}

function deriveSessionWorkspaceHash(rawHash: unknown, rawProjectPath: string): string {
	const explicit = cleanSingleLine(rawHash, 64).toLowerCase();
	if (explicit && WORKSPACE_HASH_HEX_RE.test(explicit)) {
		return explicit.slice(0, 16);
	}
	if (!rawProjectPath) return '';
	if (path.isAbsolute(rawProjectPath)) {
		const hashed = hashWorkspacePath(rawProjectPath);
		return WORKSPACE_HASH_HEX_RE.test(hashed) ? hashed.slice(0, 16) : '';
	}
	// Handle Windows absolute paths (e.g. C:\Users\...) when running on POSIX
	if (/^[A-Za-z]:[\\/]/.test(rawProjectPath)) {
		const folded = `${rawProjectPath[0].toLowerCase()}${rawProjectPath.slice(1).replace(/\\+$/, '').replace(/\/+$/, '')}`;
		return crypto.createHash('sha256').update(folded, 'utf8').digest('hex').slice(0, 16);
	}
	return '';
}

function splitTokensLower(raw: string): string[] {
	const lower = raw.trim().toLowerCase();
	const out: string[] = [];
	let cur = '';
	for (let i = 0; i < lower.length; i += 1) {
		const ch = lower[i];
		const isAlnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9');
		if (isAlnum) {
			cur += ch;
		} else if (cur.length > 0) {
			out.push(cur);
			cur = '';
		}
	}
	if (cur.length > 0) out.push(cur);
	return out;
}

/**
 * Linear O(N) key=value and timeout token parser mirroring `CrewFlashMob/lib/model-profiles.js`.
 */
function parseNotesMetadata(notes: string): ParsedNotesMeta {
	const kv: Record<string, string> = Object.create(null);
	let hasTimeoutToken = false;
	if (!notes) return { kv, hasTimeoutToken };

	let token = '';
	const flush = (tok: string): void => {
		if (!tok) return;
		const eq = tok.indexOf('=');
		if (eq > 0 && eq < tok.length - 1) {
			const k = tok.slice(0, eq).trim().toLowerCase();
			const v = tok.slice(eq + 1).trim();
			if (k && v && !PROTO_POLLUTION_KEYS.has(k)) {
				kv[k] = v;
			}
			return;
		}
		const lower = tok.toLowerCase();
		if (
			lower === 'timeout' ||
			lower === 'timed_out' ||
			lower === 'timed-out' ||
			lower === 'timedout'
		) {
			hasTimeoutToken = true;
		}
	};

	for (let i = 0; i < notes.length; i += 1) {
		const ch = notes[i];
		if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === ';') {
			if (token) {
				flush(token);
				token = '';
			}
		} else {
			token += ch;
		}
	}
	if (token) flush(token);

	if (
		kv.timeout === 'true' ||
		kv.timeout === '1' ||
		kv.timedout === 'true' ||
		kv.timed_out === 'true' ||
		kv.outcome === 'timeout'
	) {
		hasTimeoutToken = true;
	}
	return { kv, hasTimeoutToken };
}

function isFallbackModelId(rawId: string): boolean {
	const s = rawId.trim().toLowerCase();
	if (!s || s === 'auto' || s === 'default' || s === 'inherit' || s === 'unknown') return true;
	return FALLBACK_MODEL_RE.test(s);
}

function extractVersionFromModelId(lowerId: string): string {
	const tokens = splitTokensLower(lowerId);
	const parts: string[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const t = tokens[i];
		if (/^\d{1,2}$/.test(t)) {
			parts.push(t);
			if (i + 1 < tokens.length && /^\d{1,2}$/.test(tokens[i + 1])) {
				parts.push(tokens[i + 1]);
			}
			break;
		}
	}
	return parts.length > 0 ? parts.join('.') : 'default';
}

function normalizeModelVersion(rawVersion: unknown, modelId: string): string {
	const lowerId = modelId.trim().toLowerCase();
	const fromId = extractVersionFromModelId(lowerId);
	const cleaned = cleanSingleLine(rawVersion, 48).toLowerCase();
	if (
		!cleaned ||
		cleaned === 'default' ||
		cleaned === 'auto' ||
		cleaned === 'unknown' ||
		cleaned === 'inherit'
	) {
		return fromId;
	}
	const stripped = /^v\d/.test(cleaned) ? cleaned.slice(1) : cleaned;
	if (PURE_VERSION_RE.test(stripped)) {
		return stripped;
	}
	// Preserve distinct non-empty version tags (e.g. legacy `claude-fable-5-2`)
	// so grouped version-breakdown sub-rows remain transparent when tags differ.
	return stripped;
}

function normalizeWorkDomainSlug(raw: unknown): string {
	const s = cleanSingleLine(raw, 48).toLowerCase();
	if (!s) return '';
	let out = '';
	let prevDash = false;
	for (let i = 0; i < s.length; i += 1) {
		const ch = s[i];
		const isOk =
			(ch >= 'a' && ch <= 'z') ||
			(ch >= '0' && ch <= '9') ||
			ch === '-' ||
			ch === '.' ||
			ch === '/';
		if (isOk) {
			if (ch === '-') {
				if (out && !prevDash) {
					out += '-';
					prevDash = true;
				}
			} else {
				out += ch;
				prevDash = false;
			}
		} else if (ch === ' ' || ch === '_' || ch === ':') {
			if (out && !prevDash) {
				out += '-';
				prevDash = true;
			}
		}
	}
	while (out.endsWith('-')) out = out.slice(0, -1);
	if (!out || out.includes('..') || !CREW_MODEL_KEY_RE.test(out)) return '';
	return out;
}

function extractPersonaId(rawPersona: unknown, notesMeta: ParsedNotesMeta): string {
	const direct = cleanSingleLine(rawPersona, 48).toLowerCase();
	if (direct && CREW_MODEL_KEY_RE.test(direct)) return direct;

	const fromKv = cleanSingleLine(
		notesMeta.kv.persona ?? notesMeta.kv.persona_id ?? notesMeta.kv.personaid ?? '',
		48
	).toLowerCase();
	if (fromKv && CREW_MODEL_KEY_RE.test(fromKv)) return fromKv;

	const arm = (notesMeta.kv.arm ?? '').trim().toLowerCase();
	if (arm) {
		const tokens = splitTokensLower(arm);
		for (const tok of tokens) {
			if (Object.prototype.hasOwnProperty.call(CREW_PERSONA_WORK_DOMAIN_MAP, tok)) {
				return tok;
			}
		}
	}
	return '';
}

function inferWorkDomain(args: {
	rawWorkDomain: unknown;
	personaId: string;
	lane: string;
	taskType: string;
	taskLabel: string;
	notes: string;
	notesMeta: ParsedNotesMeta;
}): string {
	const explicit = normalizeWorkDomainSlug(
		args.rawWorkDomain ||
			args.notesMeta.kv.workdomain ||
			args.notesMeta.kv.work_domain ||
			args.notesMeta.kv.domain ||
			''
	);
	if (explicit && explicit !== 'auto' && explicit !== 'default') {
		return explicit;
	}

	const persona = args.personaId.trim().toLowerCase();
	if (persona && Object.prototype.hasOwnProperty.call(CREW_PERSONA_WORK_DOMAIN_MAP, persona)) {
		return CREW_PERSONA_WORK_DOMAIN_MAP[persona];
	}

	const lane = args.lane.trim().toLowerCase();
	if (lane && Object.prototype.hasOwnProperty.call(CREW_LANE_WORK_DOMAIN_MAP, lane)) {
		return CREW_LANE_WORK_DOMAIN_MAP[lane];
	}

	const taskType = args.taskType.trim().toLowerCase();
	if (taskType && Object.prototype.hasOwnProperty.call(CREW_TASK_TYPE_WORK_DOMAIN_MAP, taskType)) {
		return CREW_TASK_TYPE_WORK_DOMAIN_MAP[taskType];
	}

	// Scan taskLabel + lane + notes tokens for domain or persona hints
	const tokens = splitTokensLower(`${args.taskLabel} ${lane} ${args.notes}`);
	if (tokens.length > 0) {
		const tokenSet = new Set(tokens);
		const hasAny = (list: readonly string[]) => list.some((t) => tokenSet.has(t));
		if (
			hasAny([
				'marketing',
				'sales',
				'copy',
				'campaign',
				'growth',
				'narrative',
				'deck',
				'outreach',
				'social',
				'cloutchaser',
				'storyteller',
				'dealmaker',
			])
		) {
			return 'marketing';
		}
		if (
			hasAny([
				'architecture',
				'decompose',
				'system',
				'rfc',
				'blueprint',
				'roadmap',
				'propellerhead',
				'rainmaker',
				'headhoncho',
			])
		) {
			return 'architecture';
		}
		if (
			hasAny([
				'ops',
				'devops',
				'infra',
				'deploy',
				'runbook',
				'docs',
				'documentation',
				'release',
				'pacemaker',
				'infrasmith',
			])
		) {
			return 'ops-docs';
		}
		if (
			hasAny([
				'security',
				'audit',
				'privacy',
				'crypto',
				'vuln',
				'rbac',
				'pentest',
				'redteam',
				'tinfoil',
				'edgelord',
				'cipherpunk',
				'redline',
			])
		) {
			return 'security';
		}
		if (hasAny(['ux', 'ui', 'a11y', 'design', 'css', 'layout', 'visual', 'polish', 'hipster'])) {
			return 'ui-ux';
		}
		if (
			hasAny([
				'research',
				'support',
				'metrics',
				'analytics',
				'triage',
				'investigate',
				'spike',
				'userchamp',
				'measureup',
			])
		) {
			return 'research';
		}
	}

	return 'unclassified';
}

function inferProvider(rawProvider: unknown, modelId: string, harness: string): string {
	const cleaned = cleanSingleLine(rawProvider, 32).toLowerCase();
	if (cleaned && cleaned !== 'unknown') return cleaned;
	const tokens = splitTokensLower(modelId);
	const has = (t: string) => tokens.includes(t);
	if (
		has('ollama') ||
		has('mlx') ||
		has('vllm') ||
		has('llama') ||
		has('qwen') ||
		has('mistral') ||
		has('deepseek') ||
		has('local')
	) {
		return 'local';
	}
	if (
		has('claude') ||
		has('anthropic') ||
		has('fable') ||
		has('opus') ||
		has('sonnet') ||
		has('haiku')
	) {
		return 'anthropic';
	}
	if (
		has('gpt') ||
		has('openai') ||
		has('codex') ||
		has('o1') ||
		has('o3') ||
		has('o4') ||
		has('astra')
	) {
		return 'openai';
	}
	if (
		has('gemini') ||
		has('google') ||
		has('antigravity') ||
		has('carbon') ||
		has('neon') ||
		has('gemma')
	) {
		return 'google';
	}
	if (has('grok') || has('xai')) return 'xai';
	if (harness === 'claude') return 'anthropic';
	if (harness === 'codex') return 'openai';
	if (harness === 'antigravity' || harness === 'gemini') return 'google';
	if (harness === 'grok') return 'xai';
	if (harness === 'ollama') return 'local';
	return 'unknown';
}

function inferModelFamily(rawFamily: unknown, modelId: string, provider: string): string {
	const cleaned = cleanSingleLine(rawFamily, 48).toLowerCase();
	if (cleaned && cleaned !== 'unknown') return cleaned;
	const tokens = splitTokensLower(modelId);
	const has = (t: string) => tokens.includes(t);
	if (provider === 'anthropic') {
		if (has('fable')) return 'claude-fable';
		if (has('opus')) return 'claude-opus';
		if (has('sonnet')) return 'claude-sonnet';
		if (has('haiku')) return 'claude-haiku';
		return 'claude';
	}
	if (provider === 'openai') {
		if ((has('gpt') && has('6')) || has('astra')) return 'gpt-6';
		if (has('gpt') && has('5')) return 'gpt-5';
		if (has('gpt') && has('4o')) return 'gpt-4o';
		if (has('codex')) return 'codex';
		if (has('o4')) return 'o4';
		if (has('o3')) return 'o3';
		return 'openai';
	}
	if (provider === 'google') {
		if (
			(has('gemini') && (has('4') || has('neon') || has('carbon'))) ||
			has('neon') ||
			has('carbon') ||
			has('antigravity')
		) {
			return 'gemini-4';
		}
		if (has('gemini') && has('3')) return 'gemini-3';
		if (has('gemini') && has('flash')) return 'gemini-2.5-flash';
		if (has('gemini') && has('pro')) return 'gemini-2.5-pro';
		return 'gemini';
	}
	if (provider === 'xai') return has('4') ? 'grok-4' : 'grok';
	if (provider === 'local') return 'local';
	return modelId || 'unknown';
}

function toBooleanFlag(value: unknown): boolean {
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return value === 1;
	if (typeof value === 'string') {
		const norm = value.trim().toLowerCase();
		return norm === '1' || norm === 'true' || norm === 'yes';
	}
	return false;
}

function inferRunSource(
	rawSource: unknown,
	runId: string,
	notesMeta: ParsedNotesMeta
): CrewModelRunSource {
	const direct = cleanSingleLine(rawSource, 32).toLowerCase();
	if (isCrewModelRunSource(direct)) return direct;

	const kvSource = cleanSingleLine(notesMeta.kv.source ?? '', 32).toLowerCase();
	if (isCrewModelRunSource(kvSource)) return kvSource;
	if (kvSource === 'crew-bench' || kvSource === 'e2e' || kvSource === 'bench') {
		return 'benchmark';
	}
	if (kvSource === 'flashmob' || kvSource === 'board') {
		return 'live_flashmob';
	}
	if (kvSource === 'session' || kvSource === 'hook') {
		return 'live_session';
	}

	if (runId.startsWith('live-fm:')) return 'live_flashmob';
	if (runId.startsWith('live-sess:')) return 'live_session';
	return 'benchmark';
}

function inferWorkspaceHash(rawHash: unknown, notesMeta: ParsedNotesMeta): string {
	const direct = cleanSingleLine(rawHash, 64).toLowerCase();
	if (direct && WORKSPACE_HASH_HEX_RE.test(direct)) return direct.slice(0, 16);

	const kvHash = cleanSingleLine(
		notesMeta.kv.workspace ?? notesMeta.kv.workspace_hash ?? notesMeta.kv.ws ?? '',
		64
	).toLowerCase();
	if (kvHash && WORKSPACE_HASH_HEX_RE.test(kvHash)) return kvHash.slice(0, 16);

	return '';
}

export function normalizeModelRunRow(
	raw: Record<string, unknown>,
	hasExtendedCols: boolean
): CrewModelRunRecord | null {
	const notes = cleanSingleLine(raw.notes, 240);
	const notesMeta = parseNotesMetadata(notes);

	const harness = cleanSingleLine(raw.harness ?? 'unknown', 32).toLowerCase() || 'unknown';
	const rawModelId = cleanSingleLine(
		raw.model_id ?? raw.modelId ?? raw.model ?? '',
		64
	).toLowerCase();
	const modelId = rawModelId || `${harness}-default`;
	const provider = inferProvider(raw.provider, modelId, harness);
	const modelFamily = inferModelFamily(raw.model_family ?? raw.modelFamily, modelId, provider);
	const modelVersion = normalizeModelVersion(raw.model_version ?? raw.modelVersion, modelId);
	const tier = cleanSingleLine(raw.tier ?? 'standard', 24).toLowerCase() || 'standard';

	const recordedAt = cleanSingleLine(raw.recorded_at ?? raw.recordedAt, 64);
	const recordedAtMs = parseTimestampMs(raw.recorded_at ?? raw.recordedAt);
	const runId =
		cleanSingleLine(raw.run_id ?? raw.runId, 160) || `mr-${recordedAtMs}-${modelId.slice(0, 16)}`;

	const taskType =
		cleanSingleLine(raw.task_type ?? raw.taskType ?? 'custom', 48).toLowerCase() || 'custom';
	const topology =
		cleanSingleLine(raw.topology ?? 'single-freehand', 48).toLowerCase() || 'single-freehand';
	const promptWeight =
		cleanSingleLine(raw.prompt_weight ?? raw.promptWeight ?? 'lean', 24).toLowerCase() || 'lean';
	const sliceCount = Math.max(1, toNonNegInt(raw.slice_count ?? raw.sliceCount, 1));

	const checksPassed = toNonNegInt(raw.checks_passed ?? raw.checksPassed, 0);
	const checksTotal = toNonNegInt(raw.checks_total ?? raw.checksTotal, 0);
	const retries = toNonNegInt(raw.retries, 0);
	const rejections = toNonNegInt(raw.rejections, 0);
	const wallClockMs = toNonNegInt(raw.wall_clock_ms ?? raw.wallClockMs, 0);
	const inputTokens = toNonNegInt(raw.input_tokens ?? raw.inputTokens, 0);
	const outputTokens = toNonNegInt(raw.output_tokens ?? raw.outputTokens, 0);
	const cachedTokens = toNonNegInt(raw.cached_tokens ?? raw.cachedTokens, 0);

	const rawCost = round4(toNonNegFloat(raw.cost_usd ?? raw.costUsd, 0));
	const rawPricingKnown = raw.pricing_known ?? raw.pricingKnown;
	const pricingKnown =
		hasExtendedCols && rawPricingKnown !== undefined && rawPricingKnown !== null
			? toBooleanFlag(rawPricingKnown)
			: rawCost > 0;

	const rawTokensKnown = raw.tokens_known ?? raw.tokensKnown;
	const ioTokens = inputTokens + outputTokens;
	const tokensKnown =
		hasExtendedCols && rawTokensKnown !== undefined && rawTokensKnown !== null
			? toBooleanFlag(rawTokensKnown) || ioTokens > 0
			: ioTokens > 0;

	// Outcome & timeout classification (honest timeout guardrail)
	let exitCode: number | null = null;
	if (notesMeta.kv.exit !== undefined) {
		const parsedExit = Number.parseInt(notesMeta.kv.exit, 10);
		if (Number.isInteger(parsedExit)) exitCode = parsedExit;
	}
	const rawOutcome = cleanSingleLine(raw.outcome, 24).toLowerCase();
	const isInProgress = rawOutcome === 'in_progress';
	const rawTimedOut = raw.timed_out ?? raw.timedOut;
	const timedOut =
		!isInProgress &&
		((hasExtendedCols && rawTimedOut !== undefined && toBooleanFlag(rawTimedOut)) ||
			rawOutcome === 'timeout' ||
			exitCode === 143 ||
			exitCode === 124 ||
			notesMeta.hasTimeoutToken);

	const rawSuccess = toBooleanFlag(raw.success);
	let outcome: CrewModelRunOutcome;
	if (isInProgress) {
		outcome = 'in_progress';
	} else if (timedOut) {
		outcome = 'timeout';
	} else if (hasExtendedCols && rawOutcome && VALID_OUTCOME_SET.has(rawOutcome)) {
		outcome = rawOutcome as CrewModelRunOutcome;
	} else if (rawSuccess) {
		outcome = 'passed';
	} else if (
		exitCode !== null &&
		exitCode !== 0 &&
		(notesMeta.kv.turns === '0' || checksTotal === 0)
	) {
		outcome = 'error';
	} else {
		outcome = 'failed';
	}

	const success = outcome === 'passed' && !timedOut;
	const rawFirstPass = raw.first_pass ?? raw.firstPass;
	const firstPass = !success
		? false
		: rawFirstPass !== undefined && rawFirstPass !== null
			? toBooleanFlag(rawFirstPass)
			: retries === 0 && rejections === 0;

	const computedScore =
		checksTotal > 0 ? round2((checksPassed / checksTotal) * 100) : success ? 100 : 0;
	const score = Math.min(
		100,
		Math.max(
			0,
			raw.score !== undefined && raw.score !== null
				? round2(toNonNegFloat(raw.score, computedScore))
				: computedScore
		)
	);

	// Honest VVU accounting: timed-out / failed / errored / in-progress runs never earn VVU
	const rawVvu = round2(toNonNegFloat(raw.vvu, 0));
	const vvu = success ? rawVvu : 0;

	let failureReason = '';
	if (!success && outcome !== 'in_progress') {
		const explicitFailure = cleanSingleLine(raw.failure_reason ?? raw.failureReason, 120);
		if (explicitFailure) {
			failureReason = explicitFailure;
		} else if (outcome === 'timeout') {
			failureReason = exitCode !== null ? `timeout (exit=${exitCode})` : 'timeout';
		} else if (outcome === 'error') {
			failureReason = exitCode !== null ? `harness_error (exit=${exitCode})` : 'harness_error';
		} else if (notesMeta.kv.boardpassed === 'false') {
			failureReason = 'board_gate_failed';
		} else if (notesMeta.kv.approvals === '0') {
			failureReason = 'unapproved';
		} else if (checksTotal > 0 && checksPassed < checksTotal) {
			failureReason = 'checks_failed';
		} else {
			failureReason = 'failed';
		}
	}

	const taskLabel = cleanSingleLine(
		raw.task_label ?? raw.taskLabel ?? notesMeta.kv.taskid ?? notesMeta.kv.scenario ?? '',
		64
	);
	const benchmarkId = cleanSingleLine(
		raw.benchmark_id ?? raw.benchmarkId ?? notesMeta.kv.runid ?? notesMeta.kv.benchmark ?? '',
		64
	);
	const personaId = extractPersonaId(
		raw.persona_id ?? raw.personaId ?? raw.persona ?? '',
		notesMeta
	);
	const lane = cleanSingleLine(raw.lane ?? notesMeta.kv.lane ?? '', 32).toLowerCase();

	const rawFallback = raw.model_fallback ?? raw.modelFallback;
	const modelFallback =
		hasExtendedCols && rawFallback !== undefined && rawFallback !== null
			? toBooleanFlag(rawFallback)
			: isFallbackModelId(modelId);

	const workDomain = inferWorkDomain({
		rawWorkDomain: raw.work_domain ?? raw.workDomain ?? '',
		personaId,
		lane,
		taskType,
		taskLabel,
		notes,
		notesMeta,
	});
	const runSource = inferRunSource(raw.run_source ?? raw.runSource, runId, notesMeta);
	const workspaceHash = inferWorkspaceHash(raw.workspace_hash ?? raw.workspaceHash, notesMeta);

	return {
		runId,
		recordedAt,
		recordedAtMs,
		modelId,
		modelFamily,
		modelVersion,
		provider,
		tier,
		harness,
		taskType,
		topology,
		promptWeight,
		sliceCount,
		success,
		firstPass,
		score,
		checksPassed,
		checksTotal,
		vvu,
		retries,
		rejections,
		wallClockMs,
		inputTokens,
		outputTokens,
		cachedTokens,
		costUsd: pricingKnown ? rawCost : 0,
		notes,
		pricingKnown,
		tokensKnown,
		outcome,
		timedOut,
		failureReason,
		taskLabel,
		benchmarkId,
		personaId,
		lane,
		modelFallback,
		workDomain,
		runSource,
		workspaceHash,
	};
}

// ---------------------------------------------------------------------------
// 1. Read-Only `model_runs` Reader (SQLite + JSON Fallback)
// ---------------------------------------------------------------------------

function readModelRunsFromJsonFallback(
	configDir: string,
	options: ReadCrewModelRunsOptions
): CrewModelRunsSnapshot {
	const jsonPath = path.join(configDir, 'telemetry', 'model-runs.json');
	const readRes = readBoundedFileSync(jsonPath, {
		allowedRoot: configDir,
		maxBytes: MAX_MODEL_RUNS_JSON_BYTES,
	});
	if (!readRes.ok) {
		if (readRes.reason === 'missing') {
			return { status: 'missing', source: 'empty', runs: [] };
		}
		return {
			status:
				readRes.reason === 'symlink' ||
				readRes.reason === 'outside_root' ||
				readRes.reason === 'not_regular_file'
					? 'unsafe_path'
					: 'error',
			source: 'empty',
			errorDetail: readRes.detail,
			runs: [],
		};
	}
	if (readRes.truncated) {
		return {
			status: 'error',
			source: 'empty',
			errorDetail: `model-runs.json exceeds maximum allowed size (${MAX_MODEL_RUNS_JSON_BYTES} bytes)`,
			runs: [],
		};
	}

	let parsed: unknown;
	try {
		parsed = parseSafeJson<unknown>(readRes.content);
	} catch (err) {
		return {
			status: 'error',
			source: 'empty',
			errorDetail: `Failed to parse model-runs.json: ${err instanceof Error ? err.message : String(err)}`,
			runs: [],
		};
	}

	const rawList: unknown[] = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === 'object' && Array.isArray((parsed as { runs?: unknown[] }).runs)
			? (parsed as { runs: unknown[] }).runs
			: [];

	const limit = Math.max(
		1,
		Math.min(options.limit ?? MAX_MODEL_RUNS_QUERY_ROWS, MAX_MODEL_RUNS_QUERY_ROWS)
	);
	const runs: CrewModelRunRecord[] = [];
	for (const item of rawList) {
		if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		const hasExt =
			'pricingKnown' in rec ||
			'pricing_known' in rec ||
			'outcome' in rec ||
			'workDomain' in rec ||
			'work_domain' in rec;
		const normalized = normalizeModelRunRow(rec, hasExt);
		if (!normalized) continue;
		if (
			typeof options.sinceMs === 'number' &&
			normalized.recordedAtMs > 0 &&
			normalized.recordedAtMs < options.sinceMs
		) {
			continue;
		}
		runs.push(normalized);
	}

	runs.sort((a, b) => b.recordedAtMs - a.recordedAtMs || a.runId.localeCompare(b.runId));
	return {
		status: 'ok',
		source: 'json',
		runs: runs.slice(0, limit),
	};
}

/**
 * Strictly read-only reader for `<configDir>/telemetry/crew-hq.sqlite` (`model_runs`),
 * supporting both legacy 26-column and CrewFlashMob v0.7.0+ 37-column schemas with
 * automatic fallback to `<configDir>/telemetry/model-runs.json` when SQLite or the
 * `model_runs` table is absent.
 */
export function readCrewModelRuns(
	configDir: string,
	options: ReadCrewModelRunsOptions = {}
): CrewModelRunsSnapshot {
	if (!configDir || configDir.includes('\0')) {
		return {
			status: 'unsafe_path',
			source: 'empty',
			errorDetail: 'Invalid Crew config directory',
			runs: [],
		};
	}

	const dbPath = path.join(configDir, 'telemetry', 'crew-hq.sqlite');
	const validation = validateSqliteDatabasePath(dbPath, {
		allowedRoot: configDir,
		mustExist: true,
	});
	if (!validation.ok) {
		if (validation.reason === 'missing') {
			return readModelRunsFromJsonFallback(configDir, options);
		}
		return {
			status: 'unsafe_path',
			source: 'empty',
			errorDetail: validation.detail,
			runs: [],
		};
	}

	let db: Database.Database | null = null;
	try {
		db = new Database(validation.resolvedPath, {
			readonly: true,
			fileMustExist: true,
			timeout: SQLITE_BUSY_TIMEOUT_MS,
		});
		db.pragma('query_only = ON');
		db.pragma('temp_store = MEMORY');

		const tables = new Set(
			(
				db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
					name: string;
				}>
			).map((r) => r.name)
		);
		if (!tables.has('model_runs')) {
			return readModelRunsFromJsonFallback(configDir, options);
		}

		const cols = new Set(
			(db.prepare('PRAGMA table_info(model_runs)').all() as Array<{ name: string }>).map(
				(c) => c.name
			)
		);
		const hasExtendedCols =
			cols.has('pricing_known') ||
			cols.has('outcome') ||
			cols.has('timed_out') ||
			cols.has('work_domain');

		const limit = Math.max(
			1,
			Math.min(options.limit ?? MAX_MODEL_RUNS_QUERY_ROWS, MAX_MODEL_RUNS_QUERY_ROWS)
		);

		const selectExpr = (col: string, fallbackSql: string): string =>
			cols.has(col) ? col : `${fallbackSql} AS ${col}`;

		const sql = `SELECT
			${selectExpr('run_id', "''")},
			${selectExpr('recorded_at', "''")},
			${selectExpr('model_id', "''")},
			${selectExpr('model_family', "''")},
			${selectExpr('model_version', "''")},
			${selectExpr('provider', "'unknown'")},
			${selectExpr('tier', "'standard'")},
			${selectExpr('harness', "'unknown'")},
			${selectExpr('task_type', "'custom'")},
			${selectExpr('topology', "'single-freehand'")},
			${selectExpr('prompt_weight', "'lean'")},
			${selectExpr('slice_count', '1')},
			${selectExpr('success', '0')},
			${selectExpr('first_pass', 'NULL')},
			${selectExpr('score', '0')},
			${selectExpr('checks_passed', '0')},
			${selectExpr('checks_total', '0')},
			${selectExpr('vvu', '0')},
			${selectExpr('retries', '0')},
			${selectExpr('rejections', '0')},
			${selectExpr('wall_clock_ms', '0')},
			${selectExpr('input_tokens', '0')},
			${selectExpr('output_tokens', '0')},
			${selectExpr('cached_tokens', '0')},
			${selectExpr('cost_usd', '0')},
			${selectExpr('notes', "''")},
			${selectExpr('pricing_known', 'NULL')},
			${selectExpr('tokens_known', 'NULL')},
			${selectExpr('outcome', 'NULL')},
			${selectExpr('timed_out', 'NULL')},
			${selectExpr('failure_reason', "''")},
			${selectExpr('task_label', "''")},
			${selectExpr('benchmark_id', "''")},
			${selectExpr('persona_id', "''")},
			${selectExpr('lane', "''")},
			${selectExpr('model_fallback', 'NULL')},
			${selectExpr('work_domain', "''")},
			${selectExpr('run_source', "''")},
			${selectExpr('workspace_hash', "''")}
		FROM model_runs
		ORDER BY ${cols.has('recorded_at') ? 'recorded_at DESC' : 'rowid DESC'}
		LIMIT ?`;

		const rows = db.prepare(sql).all(limit) as Array<Record<string, unknown>>;
		const runs: CrewModelRunRecord[] = [];
		for (const row of rows) {
			const normalized = normalizeModelRunRow(row, hasExtendedCols);
			if (!normalized) continue;
			if (
				typeof options.sinceMs === 'number' &&
				normalized.recordedAtMs > 0 &&
				normalized.recordedAtMs < options.sinceMs
			) {
				continue;
			}
			runs.push(normalized);
		}
		return {
			status: 'ok',
			source: 'sqlite',
			runs,
		};
	} catch (err) {
		if (isSqliteLockedOrBusy(err)) {
			return {
				status: 'busy',
				source: 'empty',
				errorDetail: 'crew-hq.sqlite is busy or locked',
				runs: [],
			};
		}
		return {
			status: 'error',
			source: 'empty',
			errorDetail: err instanceof Error ? err.message : String(err),
			runs: [],
		};
	} finally {
		if (db) {
			try {
				db.close();
			} catch {
				// Best-effort immediate close
			}
		}
	}
}

// ---------------------------------------------------------------------------
// 2. Read-Only `sessions_cache` Privacy-Safe Footprint Reader
// ---------------------------------------------------------------------------

function accumulateSessionPayload(
	acc: Map<string, CrewModelSessionFootprint>,
	payload: unknown,
	fallbackHarness = ''
): void {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
	const rec = payload as Record<string, unknown>;
	const harness =
		cleanSingleLine(rec.harness ?? fallbackHarness ?? 'unknown', 32).toLowerCase() || 'unknown';
	const model =
		cleanSingleLine(rec.model ?? `${harness}-default`, 64).toLowerCase() || `${harness}-default`;
	const key = `${harness}||${model}`;

	let entry = acc.get(key);
	if (!entry) {
		entry = {
			harness,
			model,
			sessions: 0,
			turns: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			costUsd: 0,
			cacheSavingsUsd: 0,
			agentComputeMs: 0,
		};
		acc.set(key, entry);
	}

	entry.sessions += 1;
	entry.turns += toNonNegInt(rec.turns, 0);
	entry.inputTokens += toNonNegInt(rec.inputTokens ?? rec.input_tokens, 0);
	entry.outputTokens += toNonNegInt(rec.outputTokens ?? rec.output_tokens, 0);
	entry.cacheReadTokens += toNonNegInt(rec.cacheReadTokens ?? rec.cache_read_tokens, 0);
	entry.costUsd = round4(entry.costUsd + toNonNegFloat(rec.costUsd ?? rec.cost_usd, 0));
	entry.cacheSavingsUsd = round4(
		entry.cacheSavingsUsd + toNonNegFloat(rec.cacheSavingsUsd ?? rec.cache_savings_usd, 0)
	);
	entry.agentComputeMs += toNonNegInt(rec.agentComputeMs ?? rec.agent_compute_ms, 0);
}

function finalizeFootprintMap(
	acc: Map<string, CrewModelSessionFootprint>
): CrewModelSessionFootprint[] {
	return Array.from(acc.values()).sort(
		(a, b) =>
			b.costUsd - a.costUsd ||
			b.turns - a.turns ||
			b.sessions - a.sessions ||
			a.harness.localeCompare(b.harness) ||
			a.model.localeCompare(b.model)
	);
}

function readSessionFootprintFromJsonFallback(configDir: string): CrewSessionFootprintSnapshot {
	const jsonPath = path.join(configDir, 'telemetry', 'sessions-cache.json');
	const readRes = readBoundedFileSync(jsonPath, {
		allowedRoot: configDir,
		maxBytes: MAX_SESSIONS_CACHE_JSON_BYTES,
	});
	if (!readRes.ok) {
		if (readRes.reason === 'missing') {
			return { status: 'missing', source: 'empty', entries: [] };
		}
		return {
			status:
				readRes.reason === 'symlink' ||
				readRes.reason === 'outside_root' ||
				readRes.reason === 'not_regular_file'
					? 'unsafe_path'
					: 'error',
			source: 'empty',
			errorDetail: readRes.detail,
			entries: [],
		};
	}
	if (readRes.truncated) {
		return {
			status: 'error',
			source: 'empty',
			errorDetail: 'sessions-cache.json exceeds maximum allowed size',
			entries: [],
		};
	}

	let parsed: unknown;
	try {
		parsed = parseSafeJson<unknown>(readRes.content);
	} catch (err) {
		return {
			status: 'error',
			source: 'empty',
			errorDetail: `Failed to parse sessions-cache.json: ${err instanceof Error ? err.message : String(err)}`,
			entries: [],
		};
	}

	const acc = new Map<string, CrewModelSessionFootprint>();
	if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
		let count = 0;
		for (const value of Object.values(parsed as Record<string, unknown>)) {
			if (count >= MAX_SESSIONS_CACHE_ROWS) break;
			count += 1;
			if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
			const wrapper = value as Record<string, unknown>;
			const payload =
				wrapper.data && typeof wrapper.data === 'object' && !Array.isArray(wrapper.data)
					? wrapper.data
					: wrapper;
			accumulateSessionPayload(acc, payload);
		}
	}

	return {
		status: 'ok',
		source: 'json',
		entries: finalizeFootprintMap(acc),
	};
}

/**
 * Strictly read-only reader for `sessions_cache` in `<configDir>/telemetry/crew-hq.sqlite`
 * (fallback `sessions-cache.json`). Emits strictly aggregated per-`(harness, model)` rollups
 * with zero raw file paths, session keys, or prompts.
 */
export function readCrewSessionFootprint(configDir: string): CrewSessionFootprintSnapshot {
	if (!configDir || configDir.includes('\0')) {
		return {
			status: 'unsafe_path',
			source: 'empty',
			errorDetail: 'Invalid Crew config directory',
			entries: [],
		};
	}

	const dbPath = path.join(configDir, 'telemetry', 'crew-hq.sqlite');
	const validation = validateSqliteDatabasePath(dbPath, {
		allowedRoot: configDir,
		mustExist: true,
	});
	if (!validation.ok) {
		if (validation.reason === 'missing') {
			return readSessionFootprintFromJsonFallback(configDir);
		}
		return {
			status: 'unsafe_path',
			source: 'empty',
			errorDetail: validation.detail,
			entries: [],
		};
	}

	let db: Database.Database | null = null;
	try {
		db = new Database(validation.resolvedPath, {
			readonly: true,
			fileMustExist: true,
			timeout: SQLITE_BUSY_TIMEOUT_MS,
		});
		db.pragma('query_only = ON');
		db.pragma('temp_store = MEMORY');

		const tables = new Set(
			(
				db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
					name: string;
				}>
			).map((r) => r.name)
		);
		if (!tables.has('sessions_cache')) {
			return readSessionFootprintFromJsonFallback(configDir);
		}

		const stmt = db.prepare(
			`SELECT
				CASE WHEN typeof(harness) = 'text' AND length(harness) <= 64 THEN SUBSTR(harness, 1, 64) ELSE '' END AS harness,
				CASE WHEN typeof(payload_json) = 'text' AND length(payload_json) <= ${MAX_SESSION_PAYLOAD_CHARS} THEN SUBSTR(payload_json, 1, ${MAX_SESSION_PAYLOAD_CHARS}) ELSE NULL END AS payload_json
			FROM sessions_cache
			ORDER BY mtime_ms DESC
			LIMIT ?`
		);

		const acc = new Map<string, CrewModelSessionFootprint>();
		let cumulativeBytes = 0;
		for (const rawRow of stmt.iterate(MAX_SESSIONS_CACHE_ROWS)) {
			const row = rawRow as { harness?: unknown; payload_json?: unknown };
			if (typeof row.payload_json !== 'string' || !row.payload_json.trim()) continue;
			const rowBytes = Buffer.byteLength(row.payload_json, 'utf8');
			if (rowBytes > MAX_SESSION_PAYLOAD_BYTES) continue;
			if (cumulativeBytes + rowBytes > MAX_SESSIONS_CACHE_JSON_BYTES) break;
			cumulativeBytes += rowBytes;
			try {
				const parsed = parseSafeJson<unknown>(row.payload_json);
				accumulateSessionPayload(acc, parsed, typeof row.harness === 'string' ? row.harness : '');
			} catch {
				// Skip corrupt JSON payload row safely
			}
		}

		return {
			status: 'ok',
			source: 'sqlite',
			entries: finalizeFootprintMap(acc),
		};
	} catch (err) {
		if (isSqliteLockedOrBusy(err)) {
			return {
				status: 'busy',
				source: 'empty',
				errorDetail: 'crew-hq.sqlite is busy or locked',
				entries: [],
			};
		}
		return {
			status: 'error',
			source: 'empty',
			errorDetail: err instanceof Error ? err.message : String(err),
			entries: [],
		};
	} finally {
		if (db) {
			try {
				db.close();
			} catch {
				// Best-effort immediate close
			}
		}
	}
}

function parseRawSessionPayload(
	sessionKey: string,
	payload: unknown,
	fallbackHarness = '',
	fallbackMtimeMs = 0
): CrewRawSessionRecord | null {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
	const rec = payload as Record<string, unknown>;
	if (rec._empty) return null;
	const harness =
		cleanSingleLine(rec.harness ?? fallbackHarness ?? 'unknown', 32).toLowerCase() || 'unknown';
	const model =
		cleanSingleLine(rec.model ?? `${harness}-default`, 64).toLowerCase() || `${harness}-default`;
	const rawProjectStr = typeof rec.project === 'string' ? rec.project.trim() : '';
	const normalizedProjectPath = rawProjectStr.replace(/\\/g, '/').replace(/\/+$/, '');
	const project = normalizedProjectPath
		? cleanSingleLine(path.posix.basename(normalizedProjectPath), 96)
		: '';
	const workspaceHash = deriveSessionWorkspaceHash(
		rec.workspaceHash ?? rec.workspace_hash,
		rawProjectStr
	);
	const startedAtMs = parseTimestampMs(rec.startedAtUtc ?? rec.started_at_utc);
	const endedAtMs = parseTimestampMs(rec.endedAtUtc ?? rec.ended_at_utc);
	const safeFallbackMtime = parseTimestampMs(fallbackMtimeMs);
	const mtimeMs = Math.max(safeFallbackMtime, endedAtMs, startedAtMs);
	const personas = Array.isArray(rec.personas)
		? rec.personas
				.map((p) => cleanSingleLine(p, 32).toLowerCase())
				.filter((p) => p.length > 0 && CREW_MODEL_KEY_RE.test(p))
				.slice(0, 24)
		: [];
	return {
		sessionKey: cleanSingleLine(sessionKey, 64),
		harness,
		project,
		workspaceHash,
		model,
		turns: toNonNegInt(rec.turns, 0),
		inputTokens: toNonNegInt(rec.inputTokens ?? rec.input_tokens, 0),
		outputTokens: toNonNegInt(rec.outputTokens ?? rec.output_tokens, 0),
		cacheReadTokens: toNonNegInt(rec.cacheReadTokens ?? rec.cache_read_tokens, 0),
		costUsd: round4(toNonNegFloat(rec.costUsd ?? rec.cost_usd, 0)),
		cacheSavingsUsd: round4(toNonNegFloat(rec.cacheSavingsUsd ?? rec.cache_savings_usd, 0)),
		agentComputeMs: toNonNegInt(rec.agentComputeMs ?? rec.agent_compute_ms, 0),
		wallClockMs: toNonNegInt(rec.wallClockMs ?? rec.wall_clock_ms, 0),
		startedAtMs,
		endedAtMs,
		mtimeMs,
		personas,
	};
}

function readRawSessionsFromJsonFallback(configDir: string): CrewRawSessionsSnapshot {
	const jsonPath = path.join(configDir, 'telemetry', 'sessions-cache.json');
	const readRes = readBoundedFileSync(jsonPath, {
		allowedRoot: configDir,
		maxBytes: MAX_SESSIONS_CACHE_JSON_BYTES,
	});
	if (!readRes.ok) {
		if (readRes.reason === 'missing') {
			return { status: 'missing', source: 'empty', sessions: [] };
		}
		return {
			status:
				readRes.reason === 'symlink' ||
				readRes.reason === 'outside_root' ||
				readRes.reason === 'not_regular_file'
					? 'unsafe_path'
					: 'error',
			source: 'empty',
			errorDetail: readRes.detail,
			sessions: [],
		};
	}
	if (readRes.truncated) {
		return {
			status: 'error',
			source: 'empty',
			errorDetail: 'sessions-cache.json exceeds maximum allowed size',
			sessions: [],
		};
	}

	let parsed: unknown;
	try {
		parsed = parseSafeJson<unknown>(readRes.content);
	} catch (err) {
		return {
			status: 'error',
			source: 'empty',
			errorDetail: `Failed to parse sessions-cache.json: ${err instanceof Error ? err.message : String(err)}`,
			sessions: [],
		};
	}

	const sessions: CrewRawSessionRecord[] = [];
	if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (sessions.length >= MAX_SESSIONS_CACHE_ROWS) break;
			if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
			const wrapper = value as Record<string, unknown>;
			const payload =
				wrapper.data && typeof wrapper.data === 'object' && !Array.isArray(wrapper.data)
					? wrapper.data
					: wrapper;
			const row = parseRawSessionPayload(
				key,
				payload,
				'',
				toNonNegInt(wrapper.mtimeMs ?? wrapper.mtime_ms, 0)
			);
			if (row) sessions.push(row);
		}
	}
	sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
	return { status: 'ok', source: 'json', sessions };
}

/**
 * Strictly read-only reader returning privacy-safe per-session summaries from `sessions_cache`
 * (zero raw file paths or prompt content) so Maestro can correlate watched FlashMob boards
 * with their real model ID, token counts, and USD cost.
 */
export function readCrewRawSessions(configDir: string): CrewRawSessionsSnapshot {
	if (!configDir || configDir.includes('\0')) {
		return {
			status: 'unsafe_path',
			source: 'empty',
			errorDetail: 'Invalid Crew config directory',
			sessions: [],
		};
	}

	const dbPath = path.join(configDir, 'telemetry', 'crew-hq.sqlite');
	const validation = validateSqliteDatabasePath(dbPath, {
		allowedRoot: configDir,
		mustExist: true,
	});
	if (!validation.ok) {
		if (validation.reason === 'missing') {
			return readRawSessionsFromJsonFallback(configDir);
		}
		return {
			status: 'unsafe_path',
			source: 'empty',
			errorDetail: validation.detail,
			sessions: [],
		};
	}

	let db: Database.Database | null = null;
	try {
		db = new Database(validation.resolvedPath, {
			readonly: true,
			fileMustExist: true,
			timeout: SQLITE_BUSY_TIMEOUT_MS,
		});
		db.pragma('query_only = ON');
		db.pragma('temp_store = MEMORY');

		const tables = new Set(
			(
				db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
					name: string;
				}>
			).map((r) => r.name)
		);
		if (!tables.has('sessions_cache')) {
			return readRawSessionsFromJsonFallback(configDir);
		}

		const stmt = db.prepare(
			`SELECT
				CASE WHEN typeof(session_key) = 'text' AND length(session_key) <= 256 THEN SUBSTR(session_key, 1, 256) ELSE '' END AS session_key,
				CASE WHEN typeof(harness) = 'text' AND length(harness) <= 64 THEN SUBSTR(harness, 1, 64) ELSE '' END AS harness,
				CASE WHEN typeof(mtime_ms) IN ('integer', 'real') THEN mtime_ms ELSE 0 END AS mtime_ms,
				CASE WHEN typeof(payload_json) = 'text' AND length(payload_json) <= ${MAX_SESSION_PAYLOAD_CHARS} THEN SUBSTR(payload_json, 1, ${MAX_SESSION_PAYLOAD_CHARS}) ELSE NULL END AS payload_json
			FROM sessions_cache
			ORDER BY mtime_ms DESC
			LIMIT ?`
		);

		const sessions: CrewRawSessionRecord[] = [];
		let cumulativeBytes = 0;
		for (const rawRow of stmt.iterate(MAX_SESSIONS_CACHE_ROWS)) {
			const row = rawRow as {
				session_key?: unknown;
				harness?: unknown;
				mtime_ms?: unknown;
				payload_json?: unknown;
			};
			if (typeof row.payload_json !== 'string' || !row.payload_json.trim()) continue;
			const rowBytes = Buffer.byteLength(row.payload_json, 'utf8');
			if (rowBytes > MAX_SESSION_PAYLOAD_BYTES) continue;
			if (cumulativeBytes + rowBytes > MAX_SESSIONS_CACHE_JSON_BYTES) break;
			cumulativeBytes += rowBytes;
			try {
				const parsed = parseSafeJson<unknown>(row.payload_json);
				const entry = parseRawSessionPayload(
					typeof row.session_key === 'string' ? row.session_key : '',
					parsed,
					typeof row.harness === 'string' ? row.harness : '',
					parseTimestampMs(row.mtime_ms)
				);
				if (entry) sessions.push(entry);
			} catch {
				// Skip corrupt JSON payload row safely
			}
		}

		return {
			status: 'ok',
			source: 'sqlite',
			sessions,
		};
	} catch (err) {
		if (isSqliteLockedOrBusy(err)) {
			return {
				status: 'busy',
				source: 'empty',
				errorDetail: 'crew-hq.sqlite is busy or locked',
				sessions: [],
			};
		}
		return {
			status: 'error',
			source: 'empty',
			errorDetail: err instanceof Error ? err.message : String(err),
			sessions: [],
		};
	} finally {
		if (db) {
			try {
				db.close();
			} catch {
				// Best-effort immediate close
			}
		}
	}
}

// ---------------------------------------------------------------------------
// 3. `model-profiles.json` Bounded Reader & Safe Atomic Writer
// ---------------------------------------------------------------------------

function normalizeModelKey(modelKey: unknown): string {
	if (typeof modelKey !== 'string') {
		throw new Error('Model profile key must be a non-empty string');
	}
	const cleaned = modelKey.trim().toLowerCase();
	if (
		!cleaned ||
		cleaned.includes('..') ||
		PROTO_POLLUTION_KEYS.has(cleaned) ||
		!CREW_MODEL_KEY_RE.test(cleaned)
	) {
		throw new Error(`Invalid model profile key '${String(modelKey)}'`);
	}
	return cleaned;
}

/**
 * Strictly validate a harness profile patch against the CrewFlashMob `model-profiles.json`
 * allowlists. Rejects unknown keys, out-of-range numbers, invalid enums, and oversized guidance.
 */
export function validateModelProfilePatch(
	patch: unknown
): Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
		throw new Error('Model profile patch must be a plain JSON object');
	}
	const raw = patch as Record<string, unknown>;
	const out: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {};

	for (const key of Object.keys(raw)) {
		if (PROTO_POLLUTION_KEYS.has(key) || !ALLOWED_PATCH_KEYS.has(key)) {
			throw new Error(`Unknown or disallowed model profile field '${key}'`);
		}
	}

	if (raw.promptWeight !== undefined) {
		if (typeof raw.promptWeight !== 'string') {
			throw new Error('Invalid promptWeight: expected string');
		}
		const pw = raw.promptWeight.trim().toLowerCase();
		if (!isCrewModelPromptWeight(pw)) {
			throw new Error(
				`Invalid promptWeight '${raw.promptWeight}' (expected: ${CREW_MODEL_PROMPT_WEIGHTS.join(', ')})`
			);
		}
		out.promptWeight = pw;
	}

	if (raw.preferSingleBelowSlices !== undefined) {
		const n = typeof raw.preferSingleBelowSlices === 'number' ? raw.preferSingleBelowSlices : NaN;
		if (!Number.isInteger(n) || n < 0 || n > 12) {
			throw new Error(
				`Invalid preferSingleBelowSlices '${String(raw.preferSingleBelowSlices)}' (expected integer 0..12)`
			);
		}
		out.preferSingleBelowSlices = n;
	}

	if (raw.boardCeremony !== undefined) {
		if (typeof raw.boardCeremony !== 'string') {
			throw new Error('Invalid boardCeremony: expected string');
		}
		const bc = raw.boardCeremony.trim().toLowerCase();
		if (!isCrewModelBoardCeremony(bc)) {
			throw new Error(
				`Invalid boardCeremony '${raw.boardCeremony}' (expected: ${CREW_MODEL_BOARD_CEREMONIES.join(', ')})`
			);
		}
		out.boardCeremony = bc;
	}

	if (raw.mcpTools !== undefined) {
		if (typeof raw.mcpTools !== 'string') {
			throw new Error('Invalid mcpTools: expected string');
		}
		const m = raw.mcpTools.trim().toLowerCase();
		if (!isCrewModelMcpMode(m)) {
			throw new Error(
				`Invalid mcpTools '${raw.mcpTools}' (expected: ${CREW_MODEL_MCP_MODES.join(', ')})`
			);
		}
		out.mcpTools = m;
	}

	if (raw.verifierRatio !== undefined) {
		const n = typeof raw.verifierRatio === 'number' ? raw.verifierRatio : NaN;
		if (!Number.isInteger(n) || n < 1 || n > 8) {
			throw new Error(
				`Invalid verifierRatio '${String(raw.verifierRatio)}' (expected integer 1..8)`
			);
		}
		out.verifierRatio = n;
	}

	if (raw.preferredVerifierProvider !== undefined) {
		if (typeof raw.preferredVerifierProvider !== 'string') {
			throw new Error('Invalid preferredVerifierProvider: expected string');
		}
		const p = raw.preferredVerifierProvider.trim().toLowerCase();
		if (!isCrewModelVerifierProvider(p)) {
			throw new Error(
				`Invalid preferredVerifierProvider '${raw.preferredVerifierProvider}' (expected: ${CREW_MODEL_VERIFIER_PROVIDERS.join(', ')})`
			);
		}
		out.preferredVerifierProvider = p;
	}

	if (raw.maxSlicesPerWave !== undefined) {
		const n = typeof raw.maxSlicesPerWave === 'number' ? raw.maxSlicesPerWave : NaN;
		if (!Number.isInteger(n) || n < 1 || n > 16) {
			throw new Error(
				`Invalid maxSlicesPerWave '${String(raw.maxSlicesPerWave)}' (expected integer 1..16)`
			);
		}
		out.maxSlicesPerWave = n;
	}

	if (raw.effort !== undefined) {
		if (raw.effort === null || raw.effort === '') {
			out.effort = null;
		} else if (typeof raw.effort === 'string') {
			const e = raw.effort.trim().toLowerCase();
			if (!isCrewModelEffort(e)) {
				throw new Error(
					`Invalid effort '${raw.effort}' (expected: ${CREW_MODEL_EFFORTS.join(', ')})`
				);
			}
			out.effort = e;
		} else {
			throw new Error('Invalid effort: expected string or null');
		}
	}

	if (raw.customGuidance !== undefined) {
		if (typeof raw.customGuidance !== 'string') {
			throw new Error('Invalid customGuidance: expected string');
		}
		const sanitized = sanitizeUntrustedText(raw.customGuidance, {
			preserveNewlines: false,
		}).trim();
		if (sanitized.length > MAX_MODEL_CUSTOM_GUIDANCE_CHARS) {
			throw new Error(
				`Invalid customGuidance: exceeds ${MAX_MODEL_CUSTOM_GUIDANCE_CHARS} characters`
			);
		}
		out.customGuidance = sanitized;
	}

	if (Object.keys(out).length === 0) {
		throw new Error('Model profile patch must specify at least one valid field');
	}

	return out;
}

function sanitizeStoredProfile(raw: unknown): CrewModelProfileConfig | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const rec = raw as Record<string, unknown>;
	const out: CrewModelProfileConfig = {};

	if (typeof rec.promptWeight === 'string') {
		const pw = rec.promptWeight.trim().toLowerCase();
		if (isCrewModelPromptWeight(pw)) out.promptWeight = pw;
	}
	if (
		typeof rec.preferSingleBelowSlices === 'number' &&
		Number.isInteger(rec.preferSingleBelowSlices) &&
		rec.preferSingleBelowSlices >= 0 &&
		rec.preferSingleBelowSlices <= 12
	) {
		out.preferSingleBelowSlices = rec.preferSingleBelowSlices;
	}
	if (typeof rec.boardCeremony === 'string') {
		const bc = rec.boardCeremony.trim().toLowerCase();
		if (isCrewModelBoardCeremony(bc)) out.boardCeremony = bc;
	}
	if (typeof rec.mcpTools === 'string') {
		const m = rec.mcpTools.trim().toLowerCase();
		if (isCrewModelMcpMode(m)) out.mcpTools = m;
	}
	if (
		typeof rec.verifierRatio === 'number' &&
		Number.isInteger(rec.verifierRatio) &&
		rec.verifierRatio >= 1 &&
		rec.verifierRatio <= 8
	) {
		out.verifierRatio = rec.verifierRatio;
	}
	if (typeof rec.preferredVerifierProvider === 'string') {
		const p = rec.preferredVerifierProvider.trim().toLowerCase();
		if (isCrewModelVerifierProvider(p)) out.preferredVerifierProvider = p;
	}
	if (
		typeof rec.maxSlicesPerWave === 'number' &&
		Number.isInteger(rec.maxSlicesPerWave) &&
		rec.maxSlicesPerWave >= 1 &&
		rec.maxSlicesPerWave <= 16
	) {
		out.maxSlicesPerWave = rec.maxSlicesPerWave;
	}
	if (rec.effort === null) {
		out.effort = null;
	} else if (typeof rec.effort === 'string') {
		const e = rec.effort.trim().toLowerCase();
		if (isCrewModelEffort(e)) out.effort = e;
	}
	if (typeof rec.customGuidance === 'string') {
		out.customGuidance = cleanSingleLine(rec.customGuidance, MAX_MODEL_CUSTOM_GUIDANCE_CHARS);
	}
	if (typeof rec.updatedAt === 'string' && rec.updatedAt.trim()) {
		out.updatedAt = cleanSingleLine(rec.updatedAt, 64);
	}

	return out;
}

/**
 * Bounded, symlink-safe reader for `<configDir>/model-profiles.json`.
 */
export function readUserModelProfiles(configDir: string): CrewUserModelProfilesSnapshot {
	if (!configDir || configDir.includes('\0')) {
		return {
			status: 'unsafe_path',
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: null,
			profiles: {},
			errorDetail: 'Invalid Crew config directory',
		};
	}

	const profilesPath = path.join(configDir, 'model-profiles.json');
	const readRes = readBoundedFileSync(profilesPath, {
		allowedRoot: configDir,
		maxBytes: MAX_MODEL_PROFILES_BYTES,
	});
	if (!readRes.ok) {
		if (readRes.reason === 'missing') {
			return {
				status: 'missing',
				schema: CREW_MODEL_PROFILES_SCHEMA,
				updatedAt: null,
				profiles: {},
			};
		}
		return {
			status:
				readRes.reason === 'symlink' ||
				readRes.reason === 'outside_root' ||
				readRes.reason === 'not_regular_file'
					? 'unsafe_path'
					: 'error',
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: null,
			profiles: {},
			errorDetail: readRes.detail,
		};
	}

	if (readRes.truncated) {
		return {
			status: 'error',
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: null,
			profiles: {},
			errorDetail: `model-profiles.json exceeds ${MAX_MODEL_PROFILES_BYTES} byte limit`,
		};
	}

	let parsed: unknown;
	try {
		parsed = parseSafeJson<unknown>(readRes.content);
	} catch (err) {
		return {
			status: 'error',
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: null,
			profiles: {},
			errorDetail: `Failed to parse model-profiles.json: ${err instanceof Error ? err.message : String(err)}`,
		};
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {
			status: 'ok',
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: null,
			profiles: {},
		};
	}

	const doc = parsed as Record<string, unknown>;
	const rawProfiles =
		doc.profiles && typeof doc.profiles === 'object' && !Array.isArray(doc.profiles)
			? (doc.profiles as Record<string, unknown>)
			: {};

	const profiles: Record<string, CrewModelProfileConfig> = {};
	for (const [k, v] of Object.entries(rawProfiles)) {
		const cleanKey = k.trim().toLowerCase();
		if (
			!cleanKey ||
			cleanKey.includes('..') ||
			PROTO_POLLUTION_KEYS.has(cleanKey) ||
			!CREW_MODEL_KEY_RE.test(cleanKey)
		) {
			continue;
		}
		const cleanProfile = sanitizeStoredProfile(v);
		if (cleanProfile) {
			profiles[cleanKey] = cleanProfile;
		}
	}

	return {
		status: 'ok',
		schema:
			typeof doc.schema === 'string' && doc.schema.trim()
				? cleanSingleLine(doc.schema, 64)
				: CREW_MODEL_PROFILES_SCHEMA,
		updatedAt:
			typeof doc.updatedAt === 'string' && doc.updatedAt.trim()
				? cleanSingleLine(doc.updatedAt, 64)
				: null,
		profiles,
	};
}

function assertSafeConfigDirForWrite(configDir: string): {
	realConfigDir: string;
	targetPath: string;
} {
	if (!configDir || configDir.includes('\0')) {
		throw new Error('Invalid Crew config directory');
	}
	const resolvedConfigDir = path.resolve(configDir);
	let dirStat: fs.Stats | null = null;
	try {
		dirStat = fs.lstatSync(resolvedConfigDir);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') {
			throw new Error(`Unable to inspect Crew config directory: ${code ?? 'error'}`);
		}
	}

	if (dirStat) {
		if (dirStat.isSymbolicLink()) {
			throw new Error('Refusing to write inside symlinked Crew config directory');
		}
		if (!dirStat.isDirectory()) {
			throw new Error('Crew config path is not a directory');
		}
	} else {
		// Verify parent directory is not a symlink before creating configDir
		const parentDir = path.dirname(resolvedConfigDir);
		const parentStat = fs.lstatSync(parentDir);
		if (parentStat.isSymbolicLink()) {
			throw new Error('Refusing to create Crew config directory under symlinked parent');
		}
		fs.mkdirSync(resolvedConfigDir, { recursive: true, mode: 0o700 });
	}

	const targetCandidate = path.join(resolvedConfigDir, 'model-profiles.json');
	const contained = assertPathContainedInRoot(targetCandidate, resolvedConfigDir, {
		allowMissing: true,
	});
	if (!contained.ok) {
		throw new Error(`Unsafe model-profiles.json target: ${contained.detail}`);
	}

	// Explicitly reject symlinks or non-regular files at target
	try {
		const st = fs.lstatSync(contained.realPath);
		if (st.isSymbolicLink()) {
			throw new Error('Refusing to overwrite symlinked model-profiles.json');
		}
		if (!st.isFile()) {
			throw new Error('Refusing to overwrite non-regular model-profiles.json');
		}
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'ENOENT') {
			throw err;
		}
	}

	return {
		realConfigDir: contained.realRoot,
		targetPath: contained.realPath,
	};
}

function serializeModelProfilesStore(store: unknown): string {
	const pretty = `${JSON.stringify(store, null, 2)}\n`;
	if (Buffer.byteLength(pretty, 'utf8') <= MAX_MODEL_PROFILES_BYTES) {
		return pretty;
	}
	const compact = `${JSON.stringify(store)}\n`;
	if (Buffer.byteLength(compact, 'utf8') <= MAX_MODEL_PROFILES_BYTES) {
		return compact;
	}
	throw new Error(
		`Serialized model-profiles.json exceeds maximum allowed size (${MAX_MODEL_PROFILES_BYTES} bytes)`
	);
}

function writeJsonAtomicNoFollow(realDir: string, targetPath: string, payload: string): void {
	const buf = Buffer.from(payload, 'utf8');
	if (buf.length > MAX_MODEL_PROFILES_BYTES) {
		throw new Error(
			`Serialized model-profiles.json exceeds maximum allowed size (${MAX_MODEL_PROFILES_BYTES} bytes)`
		);
	}

	const tmpName = `model-profiles.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
	const tmpPath = path.join(realDir, tmpName);
	const tmpContained = assertPathContainedInRoot(tmpPath, realDir, { allowMissing: true });
	if (!tmpContained.ok) {
		throw new Error(`Unsafe temp path: ${tmpContained.detail}`);
	}

	let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
	if (typeof fs.constants.O_NOFOLLOW === 'number') {
		flags |= fs.constants.O_NOFOLLOW;
	}

	let fd: number | null = null;
	try {
		fd = fs.openSync(tmpContained.realPath, flags, 0o600);
		const fstat = fs.fstatSync(fd);
		if (!fstat.isFile()) {
			throw new Error('Temp file descriptor is not a regular file');
		}
		let written = 0;
		while (written < buf.length) {
			const n = fs.writeSync(fd, buf, written, buf.length - written);
			if (n <= 0) break;
			written += n;
		}
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;

		// Re-check target immediately prior to atomic rename
		try {
			const targetStat = fs.lstatSync(targetPath);
			if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
				throw new Error('Target model-profiles.json became unsafe prior to rename');
			}
		} catch (err) {
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'ENOENT') throw err;
		}

		fs.renameSync(tmpContained.realPath, targetPath);
		if (process.platform !== 'win32') {
			try {
				fs.chmodSync(targetPath, 0o600);
			} catch {
				// Best-effort permission hardening
			}
		}
	} catch (err) {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// Ignore close error
			}
		}
		try {
			fs.unlinkSync(tmpContained.realPath);
		} catch {
			// Best-effort cleanup
		}
		throw err;
	}
}

const MODEL_PROFILES_LOCK_FILENAME = '.model-profiles.json.lock';
const MODEL_PROFILES_RECLAIM_LOCK_FILENAME = '.model-profiles.json.lock.reclaim';
const MODEL_PROFILES_LOCK_TIMEOUT_MS = 5_000;
const MODEL_PROFILES_STALE_LOCK_MS = 15_000;
const MODEL_PROFILES_DEAD_PID_MIN_AGE_MS = 250;
const lockSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncBounded(ms: number): void {
	const clamped = Math.max(1, Math.min(200, Math.floor(ms)));
	try {
		Atomics.wait(lockSleepBuffer, 0, 0, clamped);
	} catch {
		const deadline = Date.now() + clamped;
		while (Date.now() < deadline) {
			// Fallback spin only if Atomics.wait is unavailable
		}
	}
}

function isDefinitelyDeadPid(pid: unknown): boolean {
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return false;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		return code === 'ESRCH';
	}
}

function readLockTokenSafe(lockPath: string): { pid?: number; token?: string } | null {
	try {
		const stat = fs.lstatSync(lockPath);
		if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return null;
		const raw = fs.readFileSync(lockPath, 'utf8');
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== 'object') return null;
		return parsed as { pid?: number; token?: string };
	} catch {
		return null;
	}
}

function isModelProfilesLockMetadataStale(
	meta: { pid?: number; token?: string } | null,
	ageMs: number,
	staleLockMs: number
): boolean {
	if (meta !== null && typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0) {
		// Never reclaim a lock solely due to age while its recorded owner PID is still alive.
		return isDefinitelyDeadPid(meta.pid);
	}
	// Corrupt or unparseable lock metadata is only eligible for reclamation after stale grace.
	return ageMs >= staleLockMs;
}

function tryReclaimStaleLock(params: {
	lockPath: string;
	reclaimLockPath: string;
	flags: number;
	observedIno: number;
	observedMtimeMs: number;
	observedToken: string | undefined;
	staleLockMs: number;
	deadPidMinAgeMs: number;
	label: string;
}): boolean {
	const reclaimToken = crypto.randomBytes(12).toString('hex');
	let reclaimFd: number | null = null;
	try {
		reclaimFd = fs.openSync(params.reclaimLockPath, params.flags, 0o600);
		const fstat = fs.fstatSync(reclaimFd);
		if (!fstat.isFile()) {
			throw new Error(`Unsafe non-regular ${params.label} reclaim lock descriptor`);
		}
		const payload = JSON.stringify({
			pid: process.pid,
			token: reclaimToken,
			acquiredAtMs: Date.now(),
		});
		fs.writeSync(reclaimFd, payload, 0, 'utf8');
		fs.closeSync(reclaimFd);
		reclaimFd = null;
	} catch (err) {
		if (reclaimFd !== null) {
			try {
				fs.closeSync(reclaimFd);
			} catch {
				// Ignore close error
			}
			try {
				fs.unlinkSync(params.reclaimLockPath);
			} catch {
				// Best-effort cleanup of lock created by this attempt
			}
		}
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code !== 'EEXIST') {
			throw err;
		}
		// Another process is actively reclaiming, or crashed holding the reclaim lock.
		try {
			const reclaimStat = fs.lstatSync(params.reclaimLockPath);
			if (reclaimStat.isSymbolicLink() || !reclaimStat.isFile()) {
				throw new Error(`Unsafe non-regular ${params.label} reclaim lock file`);
			}
			const reclaimAgeMs = Date.now() - reclaimStat.mtimeMs;
			const reclaimMeta =
				reclaimAgeMs >= params.deadPidMinAgeMs ? readLockTokenSafe(params.reclaimLockPath) : null;
			const reclaimIsStale =
				reclaimAgeMs >= params.deadPidMinAgeMs &&
				isModelProfilesLockMetadataStale(reclaimMeta, reclaimAgeMs, params.staleLockMs);
			if (reclaimIsStale) {
				try {
					fs.unlinkSync(params.reclaimLockPath);
				} catch (unlinkErr) {
					const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
					if (unlinkCode !== 'ENOENT') {
						throw unlinkErr;
					}
				}
			}
		} catch (statErr) {
			const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
			if (statCode !== 'ENOENT') {
				throw statErr;
			}
		}
		return false;
	}

	try {
		let currentStat: fs.Stats;
		try {
			currentStat = fs.lstatSync(params.lockPath);
		} catch (statErr) {
			const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
			if (statCode === 'ENOENT') {
				return false;
			}
			throw statErr;
		}
		if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
			throw new Error(`Unsafe non-regular ${params.label} lock file`);
		}
		const currentMeta = readLockTokenSafe(params.lockPath);
		const currentAgeMs = Date.now() - currentStat.mtimeMs;
		const stillStale = isModelProfilesLockMetadataStale(
			currentMeta,
			currentAgeMs,
			params.staleLockMs
		);
		const sameIno =
			params.observedIno !== 0 && currentStat.ino !== 0
				? currentStat.ino === params.observedIno
				: true;
		const sameMtime = currentStat.mtimeMs === params.observedMtimeMs;
		const sameToken = currentMeta?.token === params.observedToken;
		if (!stillStale || !sameIno || !sameMtime || !sameToken) {
			return false;
		}
		try {
			fs.unlinkSync(params.lockPath);
			return true;
		} catch (unlinkErr) {
			const unlinkCode = (unlinkErr as NodeJS.ErrnoException | null)?.code;
			if (unlinkCode === 'ENOENT') {
				return false;
			}
			throw unlinkErr;
		}
	} finally {
		try {
			const meta = readLockTokenSafe(params.reclaimLockPath);
			if (meta && meta.token === reclaimToken) {
				fs.unlinkSync(params.reclaimLockPath);
			}
		} catch {
			// Best-effort reclaim lock cleanup
		}
	}
}

/**
 * Cross-process file lock protecting read + revision check + atomic replace of `model-profiles.json`.
 * Uses atomic `O_CREAT | O_EXCL` lockfile creation with bounded non-spinning retry and serialized stale-lock recovery.
 */
function withModelProfilesFileLock<T>(realDir: string, fn: () => T): T {
	const lockCandidate = path.join(realDir, MODEL_PROFILES_LOCK_FILENAME);
	const lockContained = assertPathContainedInRoot(lockCandidate, realDir, { allowMissing: true });
	if (!lockContained.ok) {
		throw new Error(`Unsafe model-profiles lock path: ${lockContained.detail}`);
	}
	const reclaimCandidate = path.join(realDir, MODEL_PROFILES_RECLAIM_LOCK_FILENAME);
	const reclaimContained = assertPathContainedInRoot(reclaimCandidate, realDir, {
		allowMissing: true,
	});
	if (!reclaimContained.ok) {
		throw new Error(`Unsafe model-profiles reclaim lock path: ${reclaimContained.detail}`);
	}
	const lockPath = lockContained.realPath;
	const reclaimLockPath = reclaimContained.realPath;
	const token = crypto.randomBytes(12).toString('hex');

	let flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
	if (typeof fs.constants.O_NOFOLLOW === 'number') {
		flags |= fs.constants.O_NOFOLLOW;
	}

	const deadline = Date.now() + MODEL_PROFILES_LOCK_TIMEOUT_MS;
	let backoffMs = 5;
	let reclaimAttempts = 0;
	let acquired = false;

	while (!acquired) {
		let fd: number | null = null;
		try {
			fd = fs.openSync(lockPath, flags, 0o600);
			const fstat = fs.fstatSync(fd);
			if (!fstat.isFile()) {
				throw new Error('Model profiles lock descriptor is not a regular file');
			}
			const payload = JSON.stringify({
				pid: process.pid,
				token,
				acquiredAtMs: Date.now(),
			});
			fs.writeSync(fd, payload, 0, 'utf8');
			fs.closeSync(fd);
			fd = null;
			acquired = true;
		} catch (err) {
			if (fd !== null) {
				try {
					fs.closeSync(fd);
				} catch {
					// Ignore close error
				}
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Best-effort cleanup of lock created by this attempt
				}
			}
			const code = (err as NodeJS.ErrnoException | null)?.code;
			if (code !== 'EEXIST') {
				throw err;
			}

			// Inspect existing lock for symlink safety or serialized stale-lock recovery
			let reclaimedStale = false;
			try {
				const existingStat = fs.lstatSync(lockPath);
				if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
					throw new Error('Unsafe non-regular model-profiles.json lock file');
				}
				const ageMs = Date.now() - existingStat.mtimeMs;
				const meta =
					ageMs >= MODEL_PROFILES_DEAD_PID_MIN_AGE_MS ? readLockTokenSafe(lockPath) : null;
				const isStale =
					ageMs >= MODEL_PROFILES_DEAD_PID_MIN_AGE_MS &&
					isModelProfilesLockMetadataStale(meta, ageMs, MODEL_PROFILES_STALE_LOCK_MS);
				if (isStale) {
					reclaimedStale = tryReclaimStaleLock({
						lockPath,
						reclaimLockPath,
						flags,
						observedIno: existingStat.ino,
						observedMtimeMs: existingStat.mtimeMs,
						observedToken: meta?.token,
						staleLockMs: MODEL_PROFILES_STALE_LOCK_MS,
						deadPidMinAgeMs: MODEL_PROFILES_DEAD_PID_MIN_AGE_MS,
						label: 'model-profiles.json',
					});
					if (reclaimedStale) {
						reclaimAttempts += 1;
					}
				}
			} catch (statErr) {
				const statCode = (statErr as NodeJS.ErrnoException | null)?.code;
				if (statCode !== 'ENOENT') {
					throw statErr;
				}
			}

			const remainingMs = deadline - Date.now();
			if (remainingMs <= 0) {
				throw new Error('Timed out acquiring model-profiles.json lock');
			}
			if (!reclaimedStale || reclaimAttempts > 1) {
				sleepSyncBounded(Math.min(backoffMs, remainingMs));
				backoffMs = Math.min(40, backoffMs * 2);
			}
		}
	}

	try {
		return fn();
	} finally {
		try {
			const meta = readLockTokenSafe(lockPath);
			if (meta && meta.token === token) {
				fs.unlinkSync(lockPath);
			}
		} catch {
			// Best-effort lock cleanup
		}
	}
}

function computeMonotonicProfileUpdatedAtIso(
	...priorTimestamps: Array<string | null | undefined>
): string {
	let nowMs = Date.now();
	for (const prevUpdatedAt of priorTimestamps) {
		if (!prevUpdatedAt) continue;
		const prevMs = Date.parse(prevUpdatedAt);
		if (Number.isFinite(prevMs) && nowMs <= prevMs) {
			nowMs = prevMs + 1;
		} else if (!Number.isFinite(prevMs) && new Date(nowMs).toISOString() === prevUpdatedAt) {
			nowMs += 1;
		}
	}
	return new Date(nowMs).toISOString();
}

export interface WriteUserModelProfilePatchOptions {
	/** When true, build the saved profile strictly from `patch` (dropping keys omitted from `patch`). */
	replace?: boolean;
	/** Optional optimistic concurrency guard: reject write if current `updatedAt` differs. */
	expectedUpdatedAt?: string | null;
}

/**
 * Validate and atomically merge (or replace) a harness profile patch into `<configDir>/model-profiles.json`.
 */
export function writeUserModelProfilePatch(
	configDir: string,
	modelKey: string,
	patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>>,
	options?: WriteUserModelProfilePatchOptions
): CrewModelProfileMutationReceipt {
	const cleanKey = normalizeModelKey(modelKey);
	const validatedPatch = validateModelProfilePatch(patch);
	const { realConfigDir, targetPath } = assertSafeConfigDirForWrite(configDir);

	return withModelProfilesFileLock(realConfigDir, () => {
		const existing = readUserModelProfiles(realConfigDir);
		if (existing.status === 'unsafe_path') {
			throw new Error(existing.errorDetail ?? 'Unsafe model-profiles.json');
		}
		if (existing.status === 'error') {
			throw new Error(existing.errorDetail ?? 'Failed to read existing model-profiles.json');
		}

		const previousProfile = existing.profiles[cleanKey] ? { ...existing.profiles[cleanKey] } : null;
		if (
			options?.expectedUpdatedAt !== undefined &&
			(previousProfile?.updatedAt ?? null) !== options.expectedUpdatedAt
		) {
			return {
				ok: false,
				action: 'update',
				modelKey: cleanKey,
				profile: previousProfile,
				previousProfile,
				updatedAt: previousProfile?.updatedAt ?? new Date().toISOString(),
				error: 'Profile was modified by another edit',
			};
		}

		const nowIso = computeMonotonicProfileUpdatedAtIso(
			previousProfile?.updatedAt,
			existing.updatedAt
		);
		const nextProfile: CrewModelProfileConfig = options?.replace
			? {
					...validatedPatch,
					updatedAt: nowIso,
				}
			: {
					...(previousProfile ?? {}),
					...validatedPatch,
					updatedAt: nowIso,
				};

		const nextStore = {
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: nowIso,
			profiles: {
				...existing.profiles,
				[cleanKey]: nextProfile,
			},
		};

		writeJsonAtomicNoFollow(realConfigDir, targetPath, serializeModelProfilesStore(nextStore));

		return {
			ok: true,
			action: 'update',
			modelKey: cleanKey,
			profile: nextProfile,
			previousProfile,
			updatedAt: nowIso,
		};
	});
}

/**
 * Atomically remove a custom harness profile override from `<configDir>/model-profiles.json`.
 */
export function resetUserModelProfile(
	configDir: string,
	modelKey: string,
	options?: { expectedUpdatedAt?: string | null }
): CrewModelProfileMutationReceipt {
	const cleanKey = normalizeModelKey(modelKey);
	const { realConfigDir, targetPath } = assertSafeConfigDirForWrite(configDir);

	return withModelProfilesFileLock(realConfigDir, () => {
		const existing = readUserModelProfiles(realConfigDir);
		if (existing.status === 'unsafe_path') {
			throw new Error(existing.errorDetail ?? 'Unsafe model-profiles.json');
		}
		if (existing.status === 'error') {
			throw new Error(existing.errorDetail ?? 'Failed to read existing model-profiles.json');
		}

		const previousProfile = existing.profiles[cleanKey] ? { ...existing.profiles[cleanKey] } : null;
		if (
			options?.expectedUpdatedAt !== undefined &&
			(previousProfile?.updatedAt ?? null) !== options.expectedUpdatedAt
		) {
			return {
				ok: false,
				action: 'reset',
				modelKey: cleanKey,
				profile: previousProfile,
				previousProfile,
				removed: false,
				updatedAt: previousProfile?.updatedAt ?? new Date().toISOString(),
				error: 'Profile was modified by another edit',
			};
		}

		const existed = previousProfile !== null;
		const nextProfiles = { ...existing.profiles };
		delete nextProfiles[cleanKey];

		const nowIso = computeMonotonicProfileUpdatedAtIso(
			previousProfile?.updatedAt,
			existing.updatedAt
		);
		const nextStore = {
			schema: CREW_MODEL_PROFILES_SCHEMA,
			updatedAt: nowIso,
			profiles: nextProfiles,
		};

		writeJsonAtomicNoFollow(realConfigDir, targetPath, serializeModelProfilesStore(nextStore));

		return {
			ok: true,
			action: 'reset',
			modelKey: cleanKey,
			profile: null,
			previousProfile,
			removed: existed,
			updatedAt: nowIso,
		};
	});
}
