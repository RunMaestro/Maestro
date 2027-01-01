/**
 * Cue Database - lightweight SQLite persistence for Cue events and heartbeat.
 *
 * Uses the same `better-sqlite3` pattern as `src/main/stats/stats-db.ts`.
 * Stores event history (for the activity journal) and a single-row heartbeat
 * table used by the sleep/wake reconciler to detect missed intervals.
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { resolveUserDataDir } from '../../shared/userDataDir';
import { fileTimestampSlug } from '../../shared/formatters';
import { captureException } from '../utils/sentry';
import type { CueRunStatus } from '../../shared/cue/contracts';
import type { PipelineRunQuery } from './cue-pipeline-first-seen';
import { addLocalDays, parseLocalYmd, startOfLocalDay, toLocalYmd } from '../../shared/localDay';
import {
	buildCueDailyRollup,
	mergeCueDailyProfiles,
	parseCueDailyProfile,
	serializeCueDailyProfile,
	type CueDailyProfile,
	type CueDailyStats,
	type SerializedCueDailyProfile,
} from './stats/cue-daily-rollup';
import type { CueRunIdentity, ResolveCueRunAttribution } from './stats/cue-run-attribution';

const LOG_CONTEXT = '[CueDB]';

// ============================================================================
// Types
// ============================================================================

export interface CueEventRecord {
	id: string;
	type: string;
	triggerName: string;
	sessionId: string;
	subscriptionName: string;
	status: string;
	createdAt: number;
	completedAt: number | null;
	payload: string | null;
	pipelineId?: string | null;
	chainRootId?: string | null;
	parentEventId?: string | null;
	/**
	 * Provider session id (e.g. Claude's `session_id`) the run produced, parsed
	 * from agent stdout and written on completion. Distinct from `sessionId`
	 * (the Maestro agent id). Token attribution in the stats dashboard joins on
	 * this - the agents' on-disk session files are keyed by it. NULL until the
	 * run finishes, for command/shell runs, or when stdout carried no id.
	 */
	providerSessionId?: string | null;
	/**
	 * Failure reason for a non-completed run (trimmed stderr / agent error
	 * envelope). NULL for successful runs and for rows that never finished.
	 * Written on run completion so the activity log can explain WHY a dispatch
	 * failed without a DB dig - previously only `status` + the trigger payload
	 * were stored, which is what made the maestro-p 300s-timeout bug opaque.
	 */
	errorMessage?: string | null;
	/**
	 * Process exit code the run terminated with. For agent runs through
	 * maestro-p this is the distinguishing signal (3 = idle timeout, 4 =
	 * ready_timeout, 5 = first_byte_timeout, 6 = prompt_truncated, 7 =
	 * workspace_untrusted, 8 = terminal API error such as an unknown model or an ended login, 9 =
	 * resumed session has no transcript on this host, 1 =
	 * tui_exited, 2 = limit, 0 = success). NULL when the run never produced an exit code (spawn error,
	 * still running) or for status flips that aren't run completions.
	 */
	exitCode?: number | null;
	/**
	 * Short, sentence-aligned body derived from the run's output - what a
	 * History row renders as its summary. NULL when the run printed nothing,
	 * which is what makes it the noise filter (see
	 * {@link CUE_EVENT_WORTH_SHOWING_SQL}).
	 */
	outputExcerpt?: string | null;
	/** Head-truncated stdout behind the excerpt. NULL for a silent run. */
	fullOutput?: string | null;
}

// ============================================================================
// Schema
// ============================================================================

const CREATE_CUE_EVENTS_SQL = `
  CREATE TABLE IF NOT EXISTS cue_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    trigger_name TEXT NOT NULL,
    session_id TEXT NOT NULL,
    subscription_name TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    completed_at INTEGER,
    payload TEXT,
    pipeline_id TEXT,
    chain_root_id TEXT,
    parent_event_id TEXT,
    provider_session_id TEXT,
    error_message TEXT,
    exit_code INTEGER,
    output_excerpt TEXT,
    full_output TEXT
  )
`;

// Additive columns. These are nullable on purpose: existing callers that don't
// pass lineage / pipeline metadata (e.g. when usageStats is off) must continue
// to record events. `provider_session_id`, `error_message`, `exit_code`,
// `output_excerpt`, and `full_output` are written on run completion (NULL at
// record time, and for command/shell runs that carry no equivalent). Each entry
// carries its own column type (`exit_code` is INTEGER; the rest are TEXT) -
// same shape as the `cue_github_seen` additive set. The migration block in
// initCueDb() ALTERs existing databases to match the CREATE TABLE schema.
//
// `output_excerpt` is the short row body the activity log renders;
// `full_output` is the truncated stdout behind it. Both stay NULL for a run
// that produced no output, which is what makes
// `WHERE output_excerpt IS NOT NULL` the noise filter that lets History be
// served from this table instead of the per-agent JSONL files.
const CUE_EVENTS_ADDITIVE_COLUMNS = [
	{ name: 'pipeline_id', type: 'TEXT' },
	{ name: 'chain_root_id', type: 'TEXT' },
	{ name: 'parent_event_id', type: 'TEXT' },
	{ name: 'provider_session_id', type: 'TEXT' },
	{ name: 'error_message', type: 'TEXT' },
	{ name: 'exit_code', type: 'INTEGER' },
	{ name: 'output_excerpt', type: 'TEXT' },
	{ name: 'full_output', type: 'TEXT' },
] as const;

// `idx_cue_events_run_totals` covers every column getCueRunTotals() and
// getCueRunTotalsByDay() read, so those sums never touch the table rows.
// Without it the planner walks idx_cue_events_created and reads each row to
// test status and completed_at: 927 ms on a 199k-row field database, against
// 9 ms with it. IF NOT EXISTS, like every index here, so a database opened by
// any branch or build ends up with it.
const CREATE_CUE_EVENTS_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_cue_events_created ON cue_events(created_at);
  CREATE INDEX IF NOT EXISTS idx_cue_events_run_totals ON cue_events(status, created_at, completed_at);
  CREATE INDEX IF NOT EXISTS idx_cue_events_session ON cue_events(session_id);
  CREATE INDEX IF NOT EXISTS idx_cue_events_pipeline ON cue_events(pipeline_id);
  CREATE INDEX IF NOT EXISTS idx_cue_events_chain_root ON cue_events(chain_root_id);
  CREATE INDEX IF NOT EXISTS idx_cue_events_trigger_stats ON cue_events(session_id, subscription_name, status, created_at)
`;

// Statistics that outlive the runs they came from (see
// `stats/cue-daily-rollup.ts`). `pruneCueEvents()` fills both tables with a day
// of `cue_events` in the same transaction that deletes it, and nothing prunes
// them. Keys use '' rather than NULL because SQLite treats every NULL in a
// primary key as distinct, which would defeat the upsert. WITHOUT ROWID: the
// key is most of the row, and a rowid table would store it twice.
const CREATE_CUE_DAILY_STATS_SQL = `
  CREATE TABLE IF NOT EXISTS cue_daily_stats (
    day TEXT NOT NULL,
    type TEXT NOT NULL,
    session_id TEXT NOT NULL,
    subscription_name TEXT NOT NULL,
    pipeline_id TEXT NOT NULL,
    agent_type TEXT NOT NULL,
    occurrences INTEGER NOT NULL,
    success_count INTEGER NOT NULL,
    failure_count INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    timed_runs INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_creation_tokens INTEGER NOT NULL,
    cost_usd REAL NOT NULL,
    known_cost_runs INTEGER NOT NULL,
    unknown_cost_runs INTEGER NOT NULL,
    PRIMARY KEY (day, type, session_id, subscription_name, pipeline_id, agent_type)
  ) WITHOUT ROWID
`;

const CREATE_CUE_DAILY_PROFILES_SQL = `
  CREATE TABLE IF NOT EXISTS cue_daily_profiles (
    day TEXT NOT NULL,
    type TEXT NOT NULL,
    hours_json TEXT NOT NULL,
    durations_json TEXT NOT NULL,
    slowest_json TEXT NOT NULL,
    PRIMARY KEY (day, type)
  )
`;

const CREATE_CUE_HEARTBEAT_SQL = `
  CREATE TABLE IF NOT EXISTS cue_heartbeat (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_seen INTEGER NOT NULL
  )
`;

const CREATE_CUE_GITHUB_SEEN_SQL = `
  CREATE TABLE IF NOT EXISTS cue_github_seen (
    subscription_id TEXT NOT NULL,
    item_key TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    last_revision TEXT,
    fire_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (subscription_id, item_key)
  )
`;

const CREATE_CUE_GITHUB_SEEN_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_cue_github_seen_at ON cue_github_seen(seen_at)
`;

/**
 * Additive columns added to `cue_github_seen` to support per-item re-trigger
 * tracking. `last_revision` stores the GitHub `updatedAt` value at the last
 * fire (so the poller can detect new activity since then). `fire_count` counts
 * re-trigger fires only - the initial discovery fire is always allowed and
 * does NOT increment this counter. Migrated via ALTER TABLE on existing DBs
 * to keep schema in sync with CREATE TABLE.
 */
const CUE_GITHUB_SEEN_ADDITIVE_COLUMNS = [
	{ name: 'last_revision', sql: 'ALTER TABLE cue_github_seen ADD COLUMN last_revision TEXT' },
	{
		name: 'fire_count',
		sql: 'ALTER TABLE cue_github_seen ADD COLUMN fire_count INTEGER NOT NULL DEFAULT 0',
	},
] as const;

// Phase 12A - persisted queue table. Rows here survive engine shutdown / crash
// so the queue can be reconstructed on next start. Stores the full serialized
// event plus every param needed to redispatch via runManager.execute.
const CREATE_CUE_EVENT_QUEUE_SQL = `
  CREATE TABLE IF NOT EXISTS cue_event_queue (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    subscription_name TEXT NOT NULL,
    event_json TEXT NOT NULL,
    prompt TEXT NOT NULL,
    output_prompt TEXT,
    cli_output_json TEXT,
    action TEXT,
    command_json TEXT,
    chain_depth INTEGER DEFAULT 0,
    queued_at INTEGER NOT NULL,
    chain_root_id TEXT,
    parent_event_id TEXT,
    turn_settings_json TEXT
  )
`;

// Phase 01 additive columns on the persisted queue. Kept separate from the
// `cue_events` additive set because the two tables migrate independently:
// queue rows are transient (deleted on dispatch), so the migration only needs
// to keep schema in sync without backfilling values.
// `turn_settings_json` carries the subscription's tier / model / effort so a
// run restored after a crash spawns on the model it was queued with.
const CUE_EVENT_QUEUE_ADDITIVE_COLUMNS = [
	'chain_root_id',
	'parent_event_id',
	'turn_settings_json',
] as const;

const CREATE_CUE_EVENT_QUEUE_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS idx_cue_event_queue_session ON cue_event_queue(session_id);
  CREATE INDEX IF NOT EXISTS idx_cue_event_queue_queued ON cue_event_queue(queued_at)
`;

// Telemetry outbox - buffers telemetry events between flushes. Rows are
// inserted from the dispatch / run-completion hot paths, read in batches by
// the submitter, and deleted only after a successful POST to runmaestro.ai.
// Failed flushes leave rows in place so the next flush retries them. Bounded
// in practice by the outbox-threshold flush trigger.
const CREATE_CUE_TELEMETRY_OUTBOX_SQL = `
  CREATE TABLE IF NOT EXISTS cue_telemetry_outbox (
    id TEXT PRIMARY KEY,
    event_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )
`;

/**
 * Items blocked by the 0DIN SusFactor pre-flight check.
 *
 * Keyed by sha256 of the exact scored text, NOT by issue number: an edited
 * issue is different content and deserves a fresh verdict, while a re-poll of
 * unchanged content must not re-score (cost) or re-notify (spam). GitHub
 * polling revisits every open item on every cycle, so without this table the
 * user is toasted about the same malicious issue every few minutes.
 *
 * `event_json` stores the full CueEvent so an override can re-dispatch the
 * item directly instead of waiting for the poller to rediscover it.
 */
const CREATE_CUE_SUSFACTOR_BLOCKS_SQL = `
  CREATE TABLE IF NOT EXISTS cue_susfactor_blocks (
    content_hash TEXT PRIMARY KEY,
    subscription_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    subscription_name TEXT NOT NULL,
    event_type TEXT NOT NULL,
    item_ref TEXT NOT NULL,
    url TEXT,
    score REAL NOT NULL,
    threshold REAL NOT NULL,
    event_json TEXT NOT NULL,
    blocked_at INTEGER NOT NULL,
    notified INTEGER NOT NULL DEFAULT 0,
    allowed INTEGER NOT NULL DEFAULT 0,
    allowed_at INTEGER
  )
`;

const CREATE_CUE_SUSFACTOR_BLOCKS_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_cue_susfactor_blocked_at ON cue_susfactor_blocks(blocked_at)
`;

const CREATE_CUE_TELEMETRY_OUTBOX_INDEX_SQL = `
  CREATE INDEX IF NOT EXISTS idx_cue_telemetry_outbox_created ON cue_telemetry_outbox(created_at)
`;

// ============================================================================
// Module State
// ============================================================================

let db: Database.Database | null = null;
let logFn: ((level: string, message: string) => void) | null = null;
/** The file the engine last opened, so the history reader follows a path override. */
let lastDbPath: string | null = null;
/**
 * A read-only connection onto the same file, opened only while the engine's
 * own connection is closed (Cue switched off). See {@link historyDb}.
 */
let historyReader: Database.Database | null = null;

function log(level: string, message: string): void {
	if (logFn) {
		logFn(level, `${LOG_CONTEXT} ${message}`);
	}
}

// ============================================================================
// Lifecycle
// ============================================================================

/**
 * Initialize the Cue database. Must be called before any other operations.
 * Optionally accepts a logger callback for consistent logging with CueEngine.
 */
export function initCueDb(
	onLog?: (level: string, message: string) => void,
	dbPathOverride?: string
): void {
	if (db) return;

	if (onLog) logFn = onLog;

	// The engine's own connection takes over; the stand-in reader is not needed.
	closeHistoryReader();

	const dbPath = resolveCueDbPath(dbPathOverride);
	lastDbPath = dbPath;
	const dir = path.dirname(dbPath);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true });
	}

	const opened = new Database(dbPath);
	try {
		prepareCueDb(opened, dbPath);
	} catch (err) {
		// A half-prepared handle must not stay live. Left in place, `isCueDbReady()`
		// reports true and every later caller (telemetry flush, GitHub poller) hits
		// the same broken file, and a retry of initCueDb() returns early on it.
		try {
			opened.close();
		} catch {
			// The handle is already unusable; the original error is the one to report.
		}
		throw err;
	}
	db = opened;

	log('info', `Cue database initialized at ${dbPath}`);
}

function resolveCueDbPath(dbPathOverride?: string): string {
	return dbPathOverride ?? path.join(resolveUserDataDir(), 'cue.db');
}

function prepareCueDb(database: Database.Database, dbPath: string): void {
	// Tighten permissions so only the current user can read/write the DB. On
	// NTFS/Windows POSIX modes are largely ignored (near no-op); on network
	// mounts without POSIX support chmod can throw EPERM/ENOTSUP. Either way
	// this is best-effort - log and continue rather than failing DB init.
	try {
		fs.chmodSync(dbPath, 0o600);
	} catch (err) {
		log(
			'warn',
			`chmod 0o600 failed on ${dbPath}: ${err instanceof Error ? err.message : String(err)}`
		);
	}

	database.pragma('journal_mode = WAL');

	// Create tables
	database.prepare(CREATE_CUE_EVENTS_SQL).run();
	migrateCueEventsAdditiveColumns(database);
	for (const sql of CREATE_CUE_EVENTS_INDEXES_SQL.split(';').filter((s) => s.trim())) {
		database.prepare(sql).run();
	}
	database.prepare(CREATE_CUE_DAILY_STATS_SQL).run();
	database.prepare(CREATE_CUE_DAILY_PROFILES_SQL).run();
	database.prepare(CREATE_CUE_HEARTBEAT_SQL).run();
	database.prepare(CREATE_CUE_GITHUB_SEEN_SQL).run();
	migrateCueGitHubSeenAdditiveColumns(database);
	database.prepare(CREATE_CUE_GITHUB_SEEN_INDEX_SQL).run();
	database.prepare(CREATE_CUE_EVENT_QUEUE_SQL).run();
	migrateCueEventQueueAdditiveColumns(database);
	for (const sql of CREATE_CUE_EVENT_QUEUE_INDEXES_SQL.split(';').filter((s) => s.trim())) {
		database.prepare(sql).run();
	}
	database.prepare(CREATE_CUE_TELEMETRY_OUTBOX_SQL).run();
	database.prepare(CREATE_CUE_TELEMETRY_OUTBOX_INDEX_SQL).run();
	database.prepare(CREATE_CUE_SUSFACTOR_BLOCKS_SQL).run();
	database.prepare(CREATE_CUE_SUSFACTOR_BLOCKS_INDEX_SQL).run();
}

/**
 * Close the Cue database connection.
 */
export function closeCueDb(): void {
	if (db) {
		db.close();
		db = null;
		log('info', 'Cue database closed');
	}
	closeHistoryReader();
}

/**
 * Check if the Cue database is initialized and ready.
 */
export function isCueDbReady(): boolean {
	return db !== null;
}

function closeHistoryReader(): void {
	if (!historyReader) return;
	try {
		historyReader.close();
	} catch {
		// Already unusable; nothing else holds it.
	}
	historyReader = null;
}

/**
 * The connection history reads go through: the engine's own while Cue is on,
 * else a lazily opened READ-ONLY connection onto the same file. Stopping the
 * engine closes its connection, and without this every history read returned
 * empty, so the Dashboard drew zero runs over history that was still on disk.
 *
 * Read-only on purpose: it never creates the file, runs a migration or takes
 * a write lock, so it cannot race the engine when Cue comes back on (which
 * closes it first, in {@link initCueDb}). Returns null when there is no
 * history to read (the file is missing, or not a Cue database), so a caller
 * can say "unavailable" rather than show an empty history as zero.
 */
function historyDb(): Database.Database | null {
	if (db) return db;
	if (historyReader) return historyReader;
	const dbPath = lastDbPath ?? resolveCueDbPath();
	if (dbPath === ':memory:' || !fs.existsSync(dbPath)) return null;
	let reader: Database.Database | null = null;
	try {
		reader = new Database(dbPath, { readonly: true, fileMustExist: true });
		reader.prepare('SELECT 1 FROM cue_events LIMIT 1').get();
	} catch (err) {
		try {
			reader?.close();
		} catch {
			// Opening failed; nothing to release.
		}
		log('warn', `Cue history unreadable while Cue is off: ${errorMessage(err)}`);
		return null;
	}
	historyReader = reader;
	return historyReader;
}

/**
 * Whether Cue run history can be read right now: always while Cue is on, and
 * while it is off when the database file exists and opens read-only.
 */
export function isCueHistoryReadable(): boolean {
	return historyDb() !== null;
}

/**
 * True when `err` is SQLite saying the file itself is damaged: `SQLITE_CORRUPT`
 * ("database disk image is malformed", plus its extended codes) or
 * `SQLITE_NOTADB` ("file is not a database"). better-sqlite3 puts the result
 * code on `SqliteError.code`.
 *
 * These do not heal on a retry or a restart: the same bytes fail the same way
 * on every boot. Lock contention (`SQLITE_BUSY`), a full disk or a permission
 * error are not corruption and stay out of this set.
 */
export function isCueDbCorruptionError(err: unknown): boolean {
	const code = (err as { code?: unknown } | null)?.code;
	if (typeof code !== 'string') return false;
	return (
		code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT' || code.startsWith('SQLITE_CORRUPT_')
	);
}

/**
 * Move a damaged Cue database aside so the next initCueDb() starts clean.
 *
 * Closes the live handle first, then renames `cue.db` and its `-wal` / `-shm`
 * companions to `cue.corrupt-<stamp>.db[-wal|-shm]`. The WAL has to move with
 * the main file: SQLite would replay a stale WAL into the new database. Renamed,
 * not deleted, so the event history is still on disk for anyone who wants it.
 * The stamp keeps a second incident from overwriting the first.
 *
 * What a fresh database loses is recoverable by design: event history and the
 * heartbeat are bookkeeping, the GitHub pollers re-seed an empty seen table
 * without firing, and the telemetry outbox and persisted queue are best-effort.
 *
 * @returns the quarantined main-file path, or null when it could not be moved
 *   or a `-wal` / `-shm` beside it could be neither moved nor removed (the main
 *   file is then put back, because a fresh database would replay that WAL)
 */
export function quarantineCorruptCueDb(dbPathOverride?: string): string | null {
	closeHistoryReader();
	if (db) {
		try {
			db.close();
		} catch {
			// A corrupt handle may refuse to close cleanly; it is discarded either way.
		}
		db = null;
	}

	const dbPath = resolveCueDbPath(dbPathOverride);
	const quarantinedPath = unusedQuarantinePath(dbPath);

	try {
		fs.renameSync(dbPath, quarantinedPath);
	} catch (err) {
		log('error', `Could not move corrupt database ${dbPath} aside: ${errorMessage(err)}`);
		return null;
	}

	for (const suffix of CUE_DB_SIDECARS) {
		const sidecar = `${dbPath}${suffix}`;
		try {
			fs.renameSync(sidecar, `${quarantinedPath}${suffix}`);
			continue;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
		}
		// A WAL left beside a fresh cue.db would be replayed into it, so remove it.
		try {
			fs.rmSync(sidecar, { force: true });
		} catch {
			// Checked below.
		}
		if (fs.existsSync(sidecar)) {
			// Starting fresh beside this file would defeat the quarantine. Put the
			// main file back so the next boot meets the same, honest failure.
			log('error', `Could not clear ${sidecar}; leaving the corrupt database in place`);
			try {
				fs.renameSync(quarantinedPath, dbPath);
			} catch (err) {
				log('error', `Could not restore ${dbPath}: ${errorMessage(err)}`);
			}
			return null;
		}
	}

	log('warn', `Corrupt database moved to ${path.basename(quarantinedPath)}; starting a new one`);
	return quarantinedPath;
}

const CUE_DB_SIDECARS = ['-wal', '-shm'] as const;

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * `cue.corrupt-<stamp>.db`, plus `-2`, `-3`, ... when that name (or one of its
 * sidecars) is already taken. The stamp has whole-second resolution, so two
 * quarantines in one second would otherwise rename onto the earlier copy.
 */
function unusedQuarantinePath(dbPath: string): string {
	const dir = path.dirname(dbPath);
	const stem = `${path.basename(dbPath, '.db')}.corrupt-${fileTimestampSlug()}`;
	const taken = (candidate: string) =>
		fs.existsSync(candidate) || CUE_DB_SIDECARS.some((s) => fs.existsSync(`${candidate}${s}`));
	let candidate = path.join(dir, `${stem}.db`);
	for (let n = 2; taken(candidate); n++) {
		candidate = path.join(dir, `${stem}-${n}.db`);
	}
	return candidate;
}

// ============================================================================
// Internal accessor
// ============================================================================

function getDb(): Database.Database {
	if (!db) throw new Error('Cue database not initialized - call initCueDb() first');
	return db;
}

/**
 * Idempotent migration: ensures the `cue_events` table carries the Phase 01
 * additive columns (`pipeline_id`, `chain_root_id`, `parent_event_id`). Safe to
 * run on fresh databases (CREATE TABLE already added the columns, so nothing
 * is missing) and on existing databases where ALTER TABLE backfills only the
 * columns that aren't already present. Mirrors the conditional-ALTER pattern
 * used by `src/main/stats/migrations.ts`.
 */
function migrateCueEventsAdditiveColumns(database: Database.Database): void {
	const existing = database.pragma('table_info(cue_events)') as Array<{ name: string }>;
	const existingNames = new Set(existing.map((row) => row.name));
	for (const column of CUE_EVENTS_ADDITIVE_COLUMNS) {
		if (!existingNames.has(column.name)) {
			database.prepare(`ALTER TABLE cue_events ADD COLUMN ${column.name} ${column.type}`).run();
		}
	}
}

/**
 * Idempotent migration: ensures the `cue_event_queue` table carries the Phase
 * 01 chain-lineage columns (`chain_root_id`, `parent_event_id`) so persisted
 * queue rows survive a crash with their lineage intact. Without this, recovery
 * would orphan resumed runs into fresh chain roots in stats. Mirrors the
 * conditional-ALTER pattern of `migrateCueEventsAdditiveColumns`.
 */
function migrateCueEventQueueAdditiveColumns(database: Database.Database): void {
	const existing = database.pragma('table_info(cue_event_queue)') as Array<{ name: string }>;
	const existingNames = new Set(existing.map((row) => row.name));
	for (const column of CUE_EVENT_QUEUE_ADDITIVE_COLUMNS) {
		if (!existingNames.has(column)) {
			database.prepare(`ALTER TABLE cue_event_queue ADD COLUMN ${column} TEXT`).run();
		}
	}
}

/**
 * Idempotent migration: ensures the `cue_github_seen` table carries the
 * per-item re-trigger tracking columns (`last_revision`, `fire_count`).
 * Older databases predating the GitHub re-trigger feature only had
 * `(subscription_id, item_key, seen_at)`; this ALTER backfills the missing
 * columns. New columns default to NULL / 0 so legacy seeded items behave
 * exactly as before until they re-fire.
 */
function migrateCueGitHubSeenAdditiveColumns(database: Database.Database): void {
	const existing = database.pragma('table_info(cue_github_seen)') as Array<{ name: string }>;
	const existingNames = new Set(existing.map((row) => row.name));
	for (const column of CUE_GITHUB_SEEN_ADDITIVE_COLUMNS) {
		if (!existingNames.has(column.name)) {
			database.prepare(column.sql).run();
		}
	}
}

// ============================================================================
// Event Journal
// ============================================================================

/**
 * Record a new Cue event in the journal.
 *
 * `pipelineId`, `chainRootId`, `parentEventId` are Phase 01 additive fields:
 * the dispatch path snapshots them at write time so per-pipeline and per-chain
 * stats queries don't have to recompute lineage from in-memory state that's
 * already been discarded. All three are optional and stored as NULL when
 * omitted (e.g. when the usageStats Encore flag is off).
 */
export function recordCueEvent(event: {
	id: string;
	type: string;
	triggerName: string;
	sessionId: string;
	subscriptionName: string;
	status: string;
	payload?: string;
	pipelineId?: string | null;
	chainRootId?: string | null;
	parentEventId?: string | null;
}): void {
	getDb()
		.prepare(
			`INSERT OR REPLACE INTO cue_events (id, type, trigger_name, session_id, subscription_name, status, created_at, payload, pipeline_id, chain_root_id, parent_event_id)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			event.id,
			event.type,
			event.triggerName,
			event.sessionId,
			event.subscriptionName,
			event.status,
			Date.now(),
			event.payload ?? null,
			event.pipelineId ?? null,
			event.chainRootId ?? null,
			event.parentEventId ?? null
		);
}

/**
 * Optional diagnostics + output stamped on an event row at completion time.
 * Every field is a completion-time write: a status flip that isn't a run
 * completion (e.g. 'stopped') omits the whole object and leaves the columns
 * untouched rather than clobbering them with NULL.
 */
export interface CueEventCompletionInfo {
	/** Trimmed stderr / agent error reason; null when the run had no error. */
	errorMessage?: string | null;
	/** Process exit code; null when none was produced. */
	exitCode?: number | null;
	/** Short row body from the run's output; null when it printed nothing. */
	outputExcerpt?: string | null;
	/** Head-truncated stdout; null when the run printed nothing. */
	fullOutput?: string | null;
}

/**
 * Update the status (and completed_at) of a previously recorded event.
 *
 * When `providerSessionId` is provided (non-null/undefined), the run's parsed
 * provider session id is stamped on the row so stats can attribute token usage.
 * Omitting it leaves the column untouched - callers that don't have a session
 * id (command/shell runs, or status flips that aren't run completions) simply
 * don't pass it rather than clobbering a previously-written value with NULL.
 *
 * When `completion` is provided, `error_message`, `exit_code`,
 * `output_excerpt`, and `full_output` are written too (NULL is fine for a
 * success or a silent run - these are completion-time writes). Status flips
 * that aren't run completions (e.g. 'stopped') omit it and leave the columns
 * untouched. This is what lets the activity log explain WHY a dispatch failed
 * without a DB dig, and what lets History be served from this table instead of
 * the per-agent JSONL files.
 */
export function updateCueEventStatus(
	id: string,
	status: string,
	providerSessionId?: string | null,
	completion?: CueEventCompletionInfo
): void {
	const columns = ['status = ?', 'completed_at = ?'];
	const values: Array<string | number | null> = [status, Date.now()];

	if (providerSessionId) {
		columns.push('provider_session_id = ?');
		values.push(providerSessionId);
	}
	if (completion) {
		columns.push('error_message = ?');
		values.push(completion.errorMessage ?? null);
		columns.push('exit_code = ?');
		values.push(completion.exitCode ?? null);
		// NULL, never '' - `WHERE output_excerpt IS NOT NULL` is the filter
		// that separates runs worth reading from heartbeat noise.
		columns.push('output_excerpt = ?');
		values.push(completion.outputExcerpt ?? null);
		columns.push('full_output = ?');
		values.push(completion.fullOutput ?? null);
	}

	values.push(id);
	getDb()
		.prepare(`UPDATE cue_events SET ${columns.join(', ')} WHERE id = ?`)
		.run(...values);
}

/**
 * Safe wrapper: records a Cue event; logs warn on failure instead of throwing.
 * Non-fatal - callers must not rely on successful persistence.
 */
export function safeRecordCueEvent(event: Parameters<typeof recordCueEvent>[0]): void {
	if (!db) {
		// Expected during shutdown or before init completes - log and skip Sentry.
		log('warn', `Dropping safeRecordCueEvent (id=${event.id}): Cue DB not initialized`);
		return;
	}
	try {
		recordCueEvent(event);
	} catch (err) {
		log(
			'warn',
			`Failed to record Cue event (id=${event.id}): ${err instanceof Error ? err.message : String(err)}`
		);
		// Persist warns to Sentry too - DB write failures here are silent at
		// runtime (callers must remain non-fatal) but accumulate observability
		// gaps if not surfaced; keep returning without throwing.
		// Strip event.payload before reporting: for agent.completed runs it
		// contains the upstream agent's stdout (sourceOutput), which can carry
		// user content / secrets. Send only identifiers + size.
		const sanitizedEvent = {
			id: event.id,
			type: event.type,
			triggerName: event.triggerName,
			sessionId: event.sessionId,
			subscriptionName: event.subscriptionName,
			status: event.status,
			payloadSize: event.payload?.length ?? 0,
			payloadRedacted: event.payload != null,
		};
		captureException(err, { operation: 'safeRecordCueEvent', event: sanitizedEvent });
	}
}

/**
 * Safe wrapper: updates Cue event status; logs warn on failure instead of throwing.
 * Non-fatal - callers must not rely on successful persistence.
 */
export function safeUpdateCueEventStatus(
	id: string,
	status: string,
	providerSessionId?: string | null,
	completion?: CueEventCompletionInfo
): void {
	if (!db) {
		// Expected during shutdown or before init completes - log and skip Sentry.
		log(
			'warn',
			`Dropping safeUpdateCueEventStatus (id=${id}, status=${status}): Cue DB not initialized`
		);
		return;
	}
	try {
		updateCueEventStatus(id, status, providerSessionId, completion);
	} catch (err) {
		log(
			'warn',
			`Failed to update Cue event status (id=${id}, status=${status}): ${err instanceof Error ? err.message : String(err)}`
		);
		captureException(err, { operation: 'safeUpdateCueEventStatus', id, status });
	}
}

/** Raw `SELECT * FROM cue_events` row shape, before camelCase mapping. */
interface CueEventRow {
	id: string;
	type: string;
	trigger_name: string;
	session_id: string;
	subscription_name: string;
	status: string;
	created_at: number;
	completed_at: number | null;
	payload: string | null;
	pipeline_id: string | null;
	chain_root_id: string | null;
	parent_event_id: string | null;
	provider_session_id: string | null;
	error_message: string | null;
	exit_code: number | null;
	output_excerpt: string | null;
	full_output: string | null;
}

/** Single mapping from the on-disk row to {@link CueEventRecord}. */
function rowToCueEventRecord(row: CueEventRow): CueEventRecord {
	return {
		id: row.id,
		type: row.type,
		triggerName: row.trigger_name,
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		status: row.status,
		createdAt: row.created_at,
		completedAt: row.completed_at,
		payload: row.payload,
		pipelineId: row.pipeline_id,
		chainRootId: row.chain_root_id,
		parentEventId: row.parent_event_id,
		providerSessionId: row.provider_session_id,
		errorMessage: row.error_message,
		exitCode: row.exit_code,
		outputExcerpt: row.output_excerpt,
		fullOutput: row.full_output,
	};
}

/**
 * Whether a finished Cue run is worth a History row. A run earns one when
 * either is true:
 *
 * - It produced output - there is something to read.
 * - It did not complete cleanly (failed/timeout/stopped) - a silent failure is
 *   exactly the row worth keeping, precisely because it printed nothing.
 *
 * A silent success is a heartbeat with nothing to say: no `fullResponse`, a
 * summary that degrades to the bare trigger label, and a body that reads "This
 * run produced no captured output". Thousands of those per week are exactly
 * what buried real entries in the JSONL files.
 *
 * Exported so every reader of this table (History merge, activity-graph
 * buckets) filters on one predicate instead of three drifting copies.
 */
export const CUE_EVENT_WORTH_SHOWING_SQL = `(output_excerpt IS NOT NULL OR status != 'completed')`;

/**
 * Cue runs for one agent inside a time window, filtered to the runs worth
 * surfacing in History (see {@link CUE_EVENT_WORTH_SHOWING_SQL}).
 *
 * `since` is inclusive, `until` exclusive. Newest first, matching the order
 * the history read path merges on.
 *
 * Returns `[]` when the DB isn't initialized - same tolerance as
 * `getRecentCueEvents`, because History is readable long before (and after)
 * the Cue engine's lifecycle has touched the database.
 */
export function getCueEventsForHistory(options: {
	sessionId: string;
	since?: number;
	until?: number;
	limit?: number;
}): CueEventRecord[] {
	if (!db) return [];

	const clauses = [`session_id = ?`];
	const params: unknown[] = [options.sessionId];
	if (options.since !== undefined) {
		clauses.push(`created_at >= ?`);
		params.push(options.since);
	}
	if (options.until !== undefined) {
		clauses.push(`created_at < ?`);
		params.push(options.until);
	}
	clauses.push(CUE_EVENT_WORTH_SHOWING_SQL);

	let sql = `SELECT * FROM cue_events WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC`;
	if (options.limit !== undefined) {
		sql += ` LIMIT ?`;
		params.push(options.limit);
	}

	const rows = db.prepare(sql).all(...params) as CueEventRow[];
	return rows.map(rowToCueEventRecord);
}

/**
 * One trigger's runs inside a window, collapsed to a single row by
 * {@link getCueEventGroupCounts}.
 *
 * `latest` is the newest run in the group, mapped with the same
 * {@link rowToCueEventRecord} the ungrouped read path uses, so a caller can
 * render a one-run group as an ordinary row without a second mapping.
 */
export interface CueEventGroupCount {
	/** `pipeline_id` of the grouped runs; NULL for runs with no lineage. */
	pipelineId: string | null;
	/** Raw `subscription_name`, chain suffixes intact. */
	subscriptionName: string;
	/** Runs in the group, including silent failures. */
	runCount: number;
	/** Runs that did not reach `completed` - the same rule History paints red. */
	failureCount: number;
	/** The newest run in the group. Its `createdAt` IS the group's last run. */
	latest: CueEventRecord;
}

/**
 * Per-trigger rollup of the Cue runs worth showing for one agent, for the
 * History panel's collapsed rows.
 *
 * Grouping happens here rather than in the renderer because a week of a chatty
 * pipeline is thousands of rows: `Pedsidian-Command-Bus` alone put 1,382 of
 * them in one History list. This returns one row per `(pipeline_id,
 * subscription_name)` pair instead, which is at most a handful.
 *
 * Grouping stops at the raw subscription name on purpose. Collapsing the
 * `-chain-N` / `-fanin` steps of one pipeline onto a single label is a
 * NAME-parsing rule that already has a canonical owner in
 * `parseSubscriptionName()` (shared/cue/cue-summary.ts); re-implementing its
 * regex in SQL would be a second copy free to drift. The caller folds these
 * rows the rest of the way - the fold is over a handful of rows, not thousands.
 *
 * The bare columns in the `SELECT *` are not arbitrary: SQLite guarantees that
 * when a query contains exactly one `min()`/`max()` aggregate, every bare
 * column takes its value from the row that produced that extreme. `MAX(created_at)`
 * is that aggregate, so `latest` is the newest run of the group - which is
 * where `output_excerpt` (the group's preview body) comes from.
 *
 * `since` is inclusive, `until` exclusive. Newest last-run first.
 */
export function getCueEventGroupCounts(options: {
	sessionId: string;
	since?: number;
	until?: number;
}): CueEventGroupCount[] {
	if (!db) return [];

	const clauses = [`session_id = ?`];
	const params: unknown[] = [options.sessionId];
	if (options.since !== undefined) {
		clauses.push(`created_at >= ?`);
		params.push(options.since);
	}
	if (options.until !== undefined) {
		clauses.push(`created_at < ?`);
		params.push(options.until);
	}
	clauses.push(CUE_EVENT_WORTH_SHOWING_SQL);

	const sql = `SELECT *,
			COUNT(*) AS run_count,
			MAX(created_at) AS last_run_at,
			SUM(status != 'completed') AS failure_count
		FROM cue_events
		WHERE ${clauses.join(' AND ')}
		GROUP BY pipeline_id, subscription_name
		ORDER BY last_run_at DESC`;

	const rows = db.prepare(sql).all(...params) as Array<
		CueEventRow & { run_count: number; failure_count: number }
	>;
	return rows.map((row) => ({
		pipelineId: row.pipeline_id,
		subscriptionName: row.subscription_name,
		runCount: row.run_count,
		failureCount: row.failure_count,
		latest: rowToCueEventRecord(row),
	}));
}

/** How often one subscription has fired, for `maestro-cli cue list`. */
export interface CueSubscriptionTriggerStat {
	sessionId: string;
	/** Raw `subscription_name`, as the YAML names it. */
	subscriptionName: string;
	/** Every recorded run, whatever its outcome. */
	triggerCount: number;
	/** `created_at` of the newest run (epoch ms). */
	lastTriggered: number;
	/** Status of that newest run: `completed`, `failed`, `running`, ... */
	lastStatus: CueRunStatus;
}

/**
 * Rows a queue cleanup wrote for work it discarded without running it (stale,
 * malformed, or whose agent is gone). Both cleanup paths (`cue-run-manager.ts`
 * and `cue-queue-persistence.ts`) mark them `droppedFromQueue: true` in the
 * payload and stamp them with the cleanup time. A real run that timed out
 * carries no such flag. `json_valid` guards `json_extract`, which throws on a
 * payload that is not JSON, and `IS 1` (not `= 1`) keeps rows with no flag:
 * `= 1` on a missing key is NULL, and `NOT NULL` would drop the row.
 */
function droppedFromQueueSql(alias?: string): string {
	const payload = alias ? `${alias}.payload` : 'payload';
	return `(${payload} IS NOT NULL AND json_valid(${payload}) AND json_extract(${payload}, '$.droppedFromQueue') IS 1)`;
}
const CUE_EVENT_DROPPED_FROM_QUEUE_SQL = droppedFromQueueSql();

/**
 * Per-subscription trigger counts and last-trigger times across all retained
 * Cue history. Unlike {@link getCueEventGroupCounts}, this does NOT apply
 * {@link CUE_EVENT_WORTH_SHOWING_SQL}: a quiet heartbeat that completes with
 * no output still fired, and `cue list` must say so. It does exclude
 * {@link CUE_EVENT_DROPPED_FROM_QUEUE_SQL}: discarding queued work is not a
 * trigger, and counting it would report a fresh last-trigger time for a run
 * that never happened.
 *
 * Returns `[]` when the DB is not initialized, so `cue list` falls back to
 * "never triggered" instead of throwing.
 *
 * Both cleanup paths write dropped rows as `status = 'timeout'`, so the
 * `status != 'timeout'` guard lets SQLite answer every other row from
 * `idx_cue_events_trigger_stats` and fetch (and JSON-parse) the payload only
 * for timeout rows. Without it, every `cue list` read the whole table and
 * parsed every payload: about 600ms of main-process block on a 200k-row DB.
 */
export function getCueSubscriptionTriggerStats(): CueSubscriptionTriggerStat[] {
	const reader = historyDb();
	if (!reader) return [];
	const rows = reader
		.prepare(
			`SELECT session_id, subscription_name,
				COUNT(*) AS trigger_count,
				MAX(created_at) AS last_triggered,
				-- SQLite takes a bare column from the row MAX() picked: the newest run.
				status AS last_status
			FROM cue_events
			WHERE status != 'timeout' OR NOT ${CUE_EVENT_DROPPED_FROM_QUEUE_SQL}
			GROUP BY session_id, subscription_name`
		)
		.all() as Array<{
		session_id: string;
		subscription_name: string;
		trigger_count: number;
		last_triggered: number;
		last_status: CueRunStatus;
	}>;
	return rows.map((row) => ({
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		triggerCount: row.trigger_count,
		lastTriggered: row.last_triggered,
		lastStatus: row.last_status,
	}));
}

/**
 * Cue's contribution to the delegation split: how many runs finished and how
 * much wall-clock time they took, over all recorded history or since `sinceMs`.
 * Days whose runs were pruned are counted from the daily rollup, so the total
 * does not shrink with the retention setting.
 *
 * Only naturally-completed runs count, matching the crediting rule the engine
 * and `getHistoricalConductorCreditMs` already use. A failed or killed run has
 * a `completed_at` too, so including them would credit hours of hung processes
 * as delegated work - the dashboard's Cue duration total already does that, and
 * it is why that figure reads so much higher than the Conductor card's.
 *
 * Unlike the Conductor credit, durations are NOT floored to whole minutes: this
 * feeds a ratio against per-turn query durations, most of which are seconds, so
 * flooring would drop the short runs entirely and skew the ratio.
 *
 * Returns zeroes when the DB hasn't been initialized, the same tolerance as the
 * other read paths, so a delegation surface renders "no Cue history" instead of
 * throwing.
 */
export function getCueRunTotals(sinceMs = 0): { count: number; durationMs: number } {
	if (!db) return { count: 0, durationMs: 0 };
	const row = db
		.prepare(
			`SELECT COUNT(*) AS count, COALESCE(SUM(completed_at - created_at), 0) AS duration_ms
			 FROM cue_events
			 WHERE status = 'completed'
			   AND completed_at IS NOT NULL
			   AND completed_at >= created_at
			   AND created_at >= ?`
		)
		.get(sinceMs) as { count: number; duration_ms: number } | undefined;
	const totals = { count: row?.count ?? 0, durationMs: Math.max(0, row?.duration_ms ?? 0) };
	for (const day of rolledUpRunTotalsByDay(db, sinceMs)) {
		totals.count += day.count;
		totals.durationMs += day.durationMs;
	}
	return totals;
}

/**
 * The first local day a read since `sinceMs` may take from the daily rollup. A
 * rolled-up day cannot be split, so a cutoff inside a day starts at the next
 * one. Dashboard ranges start at local midnight and lose nothing to this.
 */
function firstWholeDay(sinceMs: number): string {
	const day = toLocalYmd(sinceMs);
	return startOfLocalDay(sinceMs) === sinceMs ? day : addLocalDays(day, 1);
}

/** Completed runs per rolled-up day. A timed run is exactly a completed run with an end time. */
function rolledUpRunTotalsByDay(
	database: Database.Database,
	sinceMs: number
): Array<{ date: string; count: number; durationMs: number }> {
	const rows = database
		.prepare(
			`SELECT day, SUM(timed_runs) AS count, SUM(duration_ms) AS duration_ms
			 FROM cue_daily_stats
			 WHERE day >= ?
			 GROUP BY day
			 HAVING SUM(timed_runs) > 0
			 ORDER BY day ASC`
		)
		.all(firstWholeDay(sinceMs)) as Array<{ day: string; count: number; duration_ms: number }>;
	return rows.map((row) => ({ date: row.day, count: row.count, durationMs: row.duration_ms }));
}

/**
 * Every finished Cue run that overlaps `[sinceMs, now)`, as a busy interval on
 * the agent it ran on. Any terminal status counts: a run that failed or timed
 * out still kept its agent busy. In-flight runs (no `completed_at`) are left
 * for a later read. Intervals need the individual runs, which the daily rollup
 * does not keep, so only what retention still holds is returned
 * (`resolveCueHistoryRetentionDays()`, 14 days by default) and older weeks
 * read low; the leaderboard keeps the highest value it saw per week.
 *
 * Returns an empty list when the DB hasn't been initialized.
 */
export function getCueRunIntervals(
	sinceMs: number
): Array<{ agentKey: string; startMs: number; endMs: number }> {
	if (!db) return [];
	const rows = db
		.prepare(
			`SELECT session_id, created_at, completed_at
			 FROM cue_events
			 WHERE created_at >= ?
			   AND completed_at IS NOT NULL
			   AND completed_at > created_at
			   AND completed_at > ?`
		)
		// A day of slack lets the created_at index bound the scan while still
		// finding a run that started before the window and ran into it.
		.all(sinceMs - 24 * 60 * 60 * 1000, sinceMs) as Array<{
		session_id: string;
		created_at: number;
		completed_at: number;
	}>;
	return rows.map((row) => ({
		agentKey: row.session_id,
		startMs: row.created_at,
		endMs: row.completed_at,
	}));
}

/**
 * The same completed-run totals, bucketed by local-time day so the delegation
 * trend chart can lay Cue runs alongside the per-day query series.
 *
 * Bucketing is by `created_at` (when the run started), matching how the stats
 * DB buckets a query by its start time - a run that crosses midnight belongs to
 * the day it was triggered on.
 */
export function getCueRunTotalsByDay(
	sinceMs = 0
): Array<{ date: string; count: number; durationMs: number }> {
	if (!db) return [];
	const rows = db
		.prepare(
			`SELECT date(created_at / 1000, 'unixepoch', 'localtime') AS date,
			        COUNT(*) AS count,
			        COALESCE(SUM(completed_at - created_at), 0) AS duration_ms
			 FROM cue_events
			 WHERE status = 'completed'
			   AND completed_at IS NOT NULL
			   AND completed_at >= created_at
			   AND created_at >= ?
			 GROUP BY date(created_at / 1000, 'unixepoch', 'localtime')
			 ORDER BY date ASC`
		)
		.all(sinceMs) as Array<{ date: string; count: number; duration_ms: number }>;
	const byDate = new Map(rolledUpRunTotalsByDay(db, sinceMs).map((day) => [day.date, day]));
	for (const row of rows) {
		const durationMs = Math.max(0, row.duration_ms);
		const day = byDate.get(row.date);
		if (day) {
			day.count += row.count;
			day.durationMs += durationMs;
		} else {
			byDate.set(row.date, { date: row.date, count: row.count, durationMs });
		}
	}
	return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Bucket width the activity-graph counts are grouped to in SQL.
 *
 * One minute is finer than the graph's finest bucket by a wide margin (the
 * tightest lookback is 24 hours over 24 buckets, i.e. one hour a bar), so
 * grouping here is lossless for every window the renderer can ask for while
 * collapsing a busy agent's thousands of daily runs into a few hundred rows.
 */
export const CUE_EVENT_BUCKET_MS = 60_000;

/** One minute of Cue runs, as counted by {@link getCueEventBucketCounts}. */
export interface CueEventBucketCount {
	/** Start of the minute the runs were dispatched in, unix ms. */
	bucketStart: number;
	count: number;
}

/**
 * Per-minute counts of the Cue runs worth showing inside a time window. Feeds
 * the activity graph's CUE series.
 *
 * This exists instead of counting {@link getCueEventsForHistory} rows because
 * the graph needs numbers, not text: a bar chart over a year of history would
 * otherwise drag every run's `full_output` through memory to increment a
 * counter.
 *
 * `sessionId` scopes to one agent (the History panel's graph); omit it for the
 * whole fleet, which is what Director's Notes draws - one GROUP BY beats one
 * query per agent.
 *
 * `since` is inclusive, `until` exclusive. Ordered oldest first.
 */
export function getCueEventBucketCounts(options: {
	sessionId?: string;
	since?: number;
	until?: number;
}): CueEventBucketCount[] {
	if (!db) return [];

	const clauses: string[] = [];
	const params: unknown[] = [];
	if (options.sessionId !== undefined) {
		clauses.push(`session_id = ?`);
		params.push(options.sessionId);
	}
	if (options.since !== undefined) {
		clauses.push(`created_at >= ?`);
		params.push(options.since);
	}
	if (options.until !== undefined) {
		clauses.push(`created_at < ?`);
		params.push(options.until);
	}
	clauses.push(CUE_EVENT_WORTH_SHOWING_SQL);

	const sql = `SELECT CAST(created_at / ${CUE_EVENT_BUCKET_MS} AS INTEGER) * ${CUE_EVENT_BUCKET_MS} AS bucket_start,
			COUNT(*) AS run_count
		FROM cue_events
		WHERE ${clauses.join(' AND ')}
		GROUP BY bucket_start
		ORDER BY bucket_start ASC`;

	const rows = db.prepare(sql).all(...params) as Array<{
		bucket_start: number;
		run_count: number;
	}>;
	return rows.map((row) => ({ bucketStart: row.bucket_start, count: row.run_count }));
}

/**
 * A row that is a run, for the fleet summary. Status must be one this build
 * writes for a run (a row from a newer build with a status it does not know is
 * not counted as something it cannot describe), and queue cleanups that
 * discarded work are left out the same way {@link getCueSubscriptionTriggerStats}
 * leaves them out.
 */
function isRunSql(alias?: string): string {
	const status = alias ? `${alias}.status` : 'status';
	return `(${status} IN ('running','completed','failed','timeout','stopped') AND (${status} != 'timeout' OR NOT ${droppedFromQueueSql(alias)}))`;
}
const CUE_EVENT_IS_RUN_SQL = isRunSql();

/**
 * A generated output-phase row: the second row of a two-phase run, named
 * `<name>:output` AND carrying the `outputPromptPhase` marker the run manager
 * writes. The name alone is not enough: a user may name a subscription
 * `x:output`, and that is an ordinary run. CASE, not AND: SQLite does not
 * promise to short-circuit AND, and json_extract raises on a malformed payload.
 */
function isOutputPhaseSql(alias?: string): string {
	const c = alias ? `${alias}.` : '';
	return `(CASE WHEN ${c}subscription_name LIKE '%:output' AND json_valid(${c}payload) THEN COALESCE(json_extract(${c}payload, '$.outputPromptPhase'), 0) ELSE 0 END <> 0)`;
}

/** Wall-clock time of a finished run, 0 while it is still running. */
const CUE_EVENT_RUNTIME_SQL = `CASE WHEN completed_at IS NOT NULL AND completed_at >= created_at THEN completed_at - created_at ELSE 0 END`;

/**
 * Runs in `[sinceMs, untilMs)`, counted per `bucketMs` bucket and split into
 * heartbeats and everything else. Feeds the "When it runs" chart.
 *
 * Bounded by the window on `idx_cue_events_created` and grouped in SQL, so a
 * day of a busy install (16k rows, nearly all heartbeats) comes back as at most
 * 192 rows. Buckets are aligned to the epoch, not to local hours: the caller
 * folds them into local hours, which works because every real UTC offset is a
 * multiple of the 15-minute bucket.
 */
export function getCueFleetRunBuckets(options: {
	sinceMs: number;
	untilMs: number;
	bucketMs: number;
}): Array<{
	bucketStart: number;
	heartbeat: boolean;
	runs: number;
	runtimeMs: number;
	failed: number;
}> {
	const reader = historyDb();
	if (!reader) return [];
	const bucketMs = Math.max(1, Math.floor(options.bucketMs));
	const rows = reader
		.prepare(
			`SELECT CAST(created_at / ${bucketMs} AS INTEGER) * ${bucketMs} AS bucket_start,
				type = 'time.heartbeat' AS heartbeat,
				COUNT(*) AS runs,
				COALESCE(SUM(${CUE_EVENT_RUNTIME_SQL}), 0) AS runtime_ms,
				SUM(CASE WHEN status IN ('failed','timeout') THEN 1 ELSE 0 END) AS failed
			FROM cue_events
			WHERE created_at >= ? AND created_at < ? AND ${CUE_EVENT_IS_RUN_SQL}
			GROUP BY bucket_start, heartbeat
			ORDER BY bucket_start ASC`
		)
		.all(options.sinceMs, options.untilMs) as Array<{
		bucket_start: number;
		heartbeat: number;
		runs: number;
		runtime_ms: number;
		failed: number;
	}>;
	return rows.map((row) => ({
		bucketStart: row.bucket_start,
		heartbeat: row.heartbeat === 1,
		runs: row.runs,
		runtimeMs: Math.max(0, row.runtime_ms),
		failed: row.failed,
	}));
}

/**
 * Runs in `[sinceMs, untilMs)` per agent and subscription: "what ran in this
 * hour", and each subscription's average runtime for the upcoming-fires
 * estimate. Grouped in SQL and capped, never raw rows.
 */
export function getCueFleetSubscriptionRuns(options: {
	sinceMs: number;
	untilMs: number;
	includeHeartbeats: boolean;
	limit?: number;
}): Array<{
	sessionId: string;
	subscriptionName: string;
	eventType: string;
	runs: number;
	runtimeMs: number;
	finished: number;
	failed: number;
	lastAtMs: number;
	/** A two-phase run's generated output rows, kept apart from a subscription the user named `x:output`. */
	outputPhase: boolean;
}> {
	const reader = historyDb();
	if (!reader) return [];
	const heartbeatClause = options.includeHeartbeats ? '' : `AND type != 'time.heartbeat'`;
	const rows = reader
		.prepare(
			`SELECT session_id, subscription_name, ${isOutputPhaseSql()} AS output_phase,
				MAX(type) AS event_type,
				COUNT(*) AS runs,
				COALESCE(SUM(${CUE_EVENT_RUNTIME_SQL}), 0) AS runtime_ms,
				SUM(CASE WHEN completed_at IS NOT NULL AND completed_at >= created_at THEN 1 ELSE 0 END) AS finished,
				SUM(CASE WHEN status IN ('failed','timeout') THEN 1 ELSE 0 END) AS failed,
				MAX(created_at) AS last_at
			FROM cue_events
			WHERE created_at >= ? AND created_at < ? AND ${CUE_EVENT_IS_RUN_SQL} ${heartbeatClause}
			GROUP BY session_id, subscription_name, output_phase
			ORDER BY runs DESC, last_at DESC
			LIMIT ?`
		)
		.all(options.sinceMs, options.untilMs, options.limit ?? 500) as Array<{
		session_id: string;
		subscription_name: string;
		output_phase: number;
		event_type: string;
		runs: number;
		runtime_ms: number;
		finished: number;
		failed: number;
		last_at: number;
	}>;
	return rows.map((row) => ({
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		eventType: row.event_type,
		runs: row.runs,
		runtimeMs: Math.max(0, row.runtime_ms),
		finished: row.finished,
		failed: row.failed,
		lastAtMs: row.last_at,
		outputPhase: row.output_phase !== 0,
	}));
}

/**
 * Recorded chain steps since `sinceMs`: each child run joined to the run named
 * by its `parent_event_id`, grouped by the parent and child subscriptions.
 * Confirms the declared "what triggers what" edges. The child side is bounded
 * by `idx_cue_events_created` and the parent side is a primary-key lookup.
 *
 * Only children that are runs count: a queued item a cleanup discarded also
 * carries a `parent_event_id`, and counting it would confirm a step that never
 * ran. A two-phase run's generated output row (see {@link isOutputPhaseSql}) is
 * one run in two rows, not a chain step, so it is left out.
 */
export function getCueObservedChainEdges(sinceMs: number): Array<{
	parentSessionId: string;
	parentSubscription: string;
	childSessionId: string;
	childSubscription: string;
	runs: number;
	lastAtMs: number;
}> {
	const reader = historyDb();
	if (!reader) return [];
	const rows = reader
		.prepare(
			`SELECT p.session_id AS parent_session, p.subscription_name AS parent_sub,
				c.session_id AS child_session, c.subscription_name AS child_sub,
				COUNT(*) AS runs, MAX(c.created_at) AS last_at
			FROM cue_events c
			JOIN cue_events p ON p.id = c.parent_event_id
			WHERE c.created_at >= ? AND c.parent_event_id IS NOT NULL
				AND ${isRunSql('c')}
				AND NOT ${isOutputPhaseSql('c')}
			GROUP BY p.session_id, p.subscription_name, c.session_id, c.subscription_name`
		)
		.all(sinceMs) as Array<{
		parent_session: string;
		parent_sub: string;
		child_session: string;
		child_sub: string;
		runs: number;
		last_at: number;
	}>;
	return rows.map((row) => ({
		parentSessionId: row.parent_session,
		parentSubscription: row.parent_sub,
		childSessionId: row.child_session,
		childSubscription: row.child_sub,
		runs: row.runs,
		lastAtMs: row.last_at,
	}));
}

/**
 * Cheap change-detector for Cue history, used as the Cue half of the
 * activity-graph cache fingerprint. `sessionId` scopes to one agent; omit it
 * for the fleet-wide graph Director's Notes draws.
 *
 * The graph cache keys off the history JSONL file's mtime + size, which no
 * longer moves when a Cue run lands - so without this the graph would keep
 * serving the bars it computed the first time and never show a new run again.
 *
 * Three aggregates over the same predicate the bucket query uses, so the stamp
 * moves on every transition that can change a bar: a new run (count and
 * `MAX(created_at)`), a run finishing (`MAX(completed_at)`), a silent success
 * dropping out of the filter or a failure entering it (count).
 */
export interface CueEventHistoryStamp {
	count: number;
	maxCreatedAt: number;
	maxCompletedAt: number;
}

export function getCueEventHistoryStamp(sessionId?: string): CueEventHistoryStamp {
	if (!db) return { count: 0, maxCreatedAt: 0, maxCompletedAt: 0 };

	const scope = sessionId !== undefined ? `session_id = ? AND ` : '';
	const params = sessionId !== undefined ? [sessionId] : [];
	const row = db
		.prepare(
			`SELECT COUNT(*) AS run_count,
				COALESCE(MAX(created_at), 0) AS max_created,
				COALESCE(MAX(completed_at), 0) AS max_completed
			FROM cue_events
			WHERE ${scope}${CUE_EVENT_WORTH_SHOWING_SQL}`
		)
		.get(...params) as
		| { run_count: number; max_created: number; max_completed: number }
		| undefined;

	return {
		count: row?.run_count ?? 0,
		maxCreatedAt: row?.max_created ?? 0,
		maxCompletedAt: row?.max_completed ?? 0,
	};
}

/**
 * Retrieve recent Cue events created after a given timestamp.
 *
 * Returns `[]` if the DB hasn't been initialized yet. Like every read here,
 * read paths can be hit from IPC (stats UI, activity panel)
 * before/after the engine's start/stop lifecycle has touched the DB, e.g. when
 * boot-time `initCueDb()` failed but the user's encore flags are still on. The
 * UI renders empty results instead of crashing.
 */
export function getRecentCueEvents(since: number, limit?: number): CueEventRecord[] {
	if (!db) return [];
	const sql = limit
		? `SELECT * FROM cue_events WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?`
		: `SELECT * FROM cue_events WHERE created_at >= ? ORDER BY created_at DESC`;

	const rows = (
		limit ? db.prepare(sql).all(since, limit) : db.prepare(sql).all(since)
	) as CueEventRow[];

	return rows.map(rowToCueEventRecord);
}

/**
 * The columns the Usage Dashboard's Cue aggregation reads, one row per run.
 * Leaves out the payload and the stored output (`full_output` can be tens of
 * KB per run), which the aggregation never looks at.
 */
export type CueStatsEventRecord = Pick<
	CueEventRecord,
	| 'id'
	| 'type'
	| 'sessionId'
	| 'subscriptionName'
	| 'status'
	| 'createdAt'
	| 'completedAt'
	| 'pipelineId'
	| 'chainRootId'
	| 'parentEventId'
	| 'providerSessionId'
> & {
	/**
	 * True when the engine-start sweep settled this run (`failOrphanedRunningEvents`):
	 * its `completed_at` is when the NEXT engine started, so its "duration" is
	 * downtime, not run time.
	 */
	orphaned?: boolean;
};

/**
 * Cue runs created at or after `since`, newest first, with only the columns
 * the stats aggregation needs. `orphanedMessage` is the error message the
 * engine-start sweep stamps on runs it settled; rows carrying it come back
 * flagged `orphaned`.
 *
 * Returns `[]` when the DB is not initialized, like {@link getRecentCueEvents}.
 */
export function getCueEventsForStats(
	since: number,
	orphanedMessage: string
): CueStatsEventRecord[] {
	if (!db) return [];
	return readCueStatsEvents(db, orphanedMessage, since, Number.MAX_SAFE_INTEGER);
}

/** Runs created in `[since, until)`, newest first, as the statistics count them. */
function readCueStatsEvents(
	database: Database.Database,
	orphanedMessage: string,
	since: number,
	until: number
): CueStatsEventRecord[] {
	const rows = database
		.prepare(
			`SELECT id, type, session_id, subscription_name, status, created_at, completed_at,
			        pipeline_id, chain_root_id, parent_event_id, provider_session_id,
			        CASE WHEN error_message = ? THEN 1 ELSE 0 END AS orphaned
			 FROM cue_events
			 WHERE created_at >= ? AND created_at < ?
			 ORDER BY created_at DESC`
		)
		.all(orphanedMessage, since, until) as Array<
		Pick<
			CueEventRow,
			| 'id'
			| 'type'
			| 'session_id'
			| 'subscription_name'
			| 'status'
			| 'created_at'
			| 'completed_at'
			| 'pipeline_id'
			| 'chain_root_id'
			| 'parent_event_id'
			| 'provider_session_id'
		> & { orphaned: number }
	>;
	return rows.map((row) => ({
		id: row.id,
		type: row.type,
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		status: row.status,
		createdAt: row.created_at,
		completedAt: row.completed_at,
		pipelineId: row.pipeline_id,
		chainRootId: row.chain_root_id,
		parentEventId: row.parent_event_id,
		providerSessionId: row.provider_session_id,
		orphaned: row.orphaned === 1,
	}));
}

/**
 * Rolled-up runs since `sinceMs`, summed over days: one row per trigger type,
 * agent, subscription, pipeline and provider. The per-day split lives in
 * {@link getCueDailyProfiles}.
 */
export function getCueDailyStats(sinceMs: number): CueDailyStats[] {
	if (!db) return [];
	const rows = db
		.prepare(
			`SELECT type, session_id, subscription_name, pipeline_id, agent_type,
			        SUM(occurrences) AS occurrences,
			        SUM(success_count) AS success_count,
			        SUM(failure_count) AS failure_count,
			        SUM(duration_ms) AS duration_ms,
			        SUM(timed_runs) AS timed_runs,
			        SUM(input_tokens) AS input_tokens,
			        SUM(output_tokens) AS output_tokens,
			        SUM(cache_read_tokens) AS cache_read_tokens,
			        SUM(cache_creation_tokens) AS cache_creation_tokens,
			        SUM(cost_usd) AS cost_usd,
			        SUM(known_cost_runs) AS known_cost_runs,
			        SUM(unknown_cost_runs) AS unknown_cost_runs
			 FROM cue_daily_stats
			 WHERE day >= ?
			 GROUP BY type, session_id, subscription_name, pipeline_id, agent_type`
		)
		.all(firstWholeDay(sinceMs)) as Array<{
		type: string;
		session_id: string;
		subscription_name: string;
		pipeline_id: string;
		agent_type: string;
		occurrences: number;
		success_count: number;
		failure_count: number;
		duration_ms: number;
		timed_runs: number;
		input_tokens: number;
		output_tokens: number;
		cache_read_tokens: number;
		cache_creation_tokens: number;
		cost_usd: number;
		known_cost_runs: number;
		unknown_cost_runs: number;
	}>;
	return rows.map((row) => ({
		type: row.type,
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		pipelineId: row.pipeline_id,
		agentType: row.agent_type,
		totals: {
			occurrences: row.occurrences,
			successCount: row.success_count,
			failureCount: row.failure_count,
			totalDurationMs: row.duration_ms,
			timedRunCount: row.timed_runs,
			totalInputTokens: row.input_tokens,
			totalOutputTokens: row.output_tokens,
			totalCacheReadTokens: row.cache_read_tokens,
			totalCacheCreationTokens: row.cache_creation_tokens,
			costSum: row.cost_usd,
			knownCostRuns: row.known_cost_runs,
			unknownCostRuns: row.unknown_cost_runs,
		},
	}));
}

/** Hourly split, duration histogram and slowest runs of each rolled-up day, oldest first. */
export function getCueDailyProfiles(sinceMs: number): Array<CueDailyProfile & { day: string }> {
	if (!db) return [];
	const rows = db
		.prepare(
			`SELECT day, type, hours_json AS hours, durations_json AS durations, slowest_json AS slowest
			 FROM cue_daily_profiles
			 WHERE day >= ?
			 ORDER BY day ASC`
		)
		.all(firstWholeDay(sinceMs)) as Array<
		SerializedCueDailyProfile & { day: string; type: string }
	>;
	return rows.map((row) => ({ day: row.day, ...parseCueDailyProfile(row.type, row) }));
}

/**
 * The first local day (`YYYY-MM-DD`) Cue statistics cover, or null when no run
 * was ever recorded. A range that starts before it has no Cue data for its
 * first days, either because Cue was not in use or because those days were
 * pruned by a build that kept no rollup.
 */
export function getCueStatsSince(): string | null {
	if (!db) return null;
	const rolledUp = db.prepare(`SELECT MIN(day) AS day FROM cue_daily_stats`).get() as
		| { day: string | null }
		| undefined;
	// A rolled-up day is always older than every run still in `cue_events`,
	// unless the clock moved back, so compare rather than prefer one.
	const oldest = db.prepare(`SELECT MIN(created_at) AS created_at FROM cue_events`).get() as
		| { created_at: number | null }
		| undefined;
	const detailDay = oldest?.created_at != null ? toLocalYmd(oldest.created_at) : null;
	const rolledUpDay = rolledUp?.day ?? null;
	if (!detailDay || !rolledUpDay) return detailDay ?? rolledUpDay;
	return rolledUpDay < detailDay ? rolledUpDay : detailDay;
}

/**
 * Start of the first local day each pipeline in `query` has a recorded
 * run, keyed by name. A name with no run is left out. Whole days, because that
 * is all the rollup keeps once the runs themselves are pruned.
 *
 * Runs recorded while usage stats were off, or for a subscription without a
 * `pipeline_name`, carry no pipeline. Those are matched by subscription name,
 * each on its own agents: another agent can have a subscription of that name.
 */
export function getCuePipelineFirstRunDays(query: PipelineRunQuery): Map<string, number> {
	const result = new Map<string, number>();
	const names = Array.from(query.keys());
	if (!db || names.length === 0) return result;

	const members = Array.from(query.values()).flat();
	const subscriptions = Array.from(new Set(members.map((m) => m.subscription)));
	const sessionIds = Array.from(new Set(members.flatMap((m) => m.sessionIds)));
	const keep = (name: string, dayStart: number) =>
		result.set(name, Math.min(dayStart, result.get(name) ?? Infinity));

	const marks = (values: readonly string[]) => values.map(() => '?').join(', ');
	const sources = [
		{ table: 'cue_events', first: 'MIN(created_at)', unnamed: 'pipeline_id IS NULL' },
		{ table: 'cue_daily_stats', first: 'MIN(day)', unnamed: `pipeline_id = ''` },
	];
	const startOf = (first: number | string) =>
		typeof first === 'number' ? startOfLocalDay(first) : parseLocalYmd(first)?.getTime();

	for (const { table, first, unnamed } of sources) {
		const named = db
			.prepare(
				`SELECT pipeline_id AS name, ${first} AS first FROM ${table}
				 WHERE pipeline_id IN (${marks(names)}) GROUP BY pipeline_id`
			)
			.all(...names) as Array<{ name: string; first: number | string }>;
		for (const row of named) {
			const dayStart = startOf(row.first);
			if (dayStart !== undefined) keep(row.name, dayStart);
		}

		const bySubscription = db
			.prepare(
				`SELECT session_id AS sessionId, subscription_name AS subscription, ${first} AS first
				 FROM ${table}
				 WHERE ${unnamed} AND session_id IN (${marks(sessionIds)})
				   AND subscription_name IN (${marks(subscriptions)})
				 GROUP BY session_id, subscription_name`
			)
			.all(...sessionIds, ...subscriptions) as Array<{
			sessionId: string;
			subscription: string;
			first: number | string;
		}>;
		for (const row of bySubscription) {
			const dayStart = startOf(row.first);
			if (dayStart === undefined) continue;
			for (const [name, own] of query) {
				const ran = own.some(
					(m) => m.subscription === row.subscription && m.sessionIds.includes(row.sessionId)
				);
				if (ran) keep(name, dayStart);
			}
		}
	}
	return result;
}

/** One subscription's open failure streak as recorded in `cue_events`. */
export interface CueFailureStreakRecord {
	sessionId: string;
	subscriptionName: string;
	consecutiveFailures: number;
	/** Epoch ms the first failure of the streak ended. */
	firstFailedAt: number;
	/** Epoch ms the newest failure ended. */
	lastFailedAt: number;
	lastStatus: 'failed' | 'timeout';
	lastError: string | null;
}

/**
 * Every open failure streak: per (agent, subscription), the `failed` /
 * `timeout` runs that ended after that subscription's last `completed` run.
 * Read once at engine start so a restart neither forgets a failing
 * subscription nor re-alerts for it. Mirrors the live tracker in
 * `cue-failure-streak.ts`:
 * - Runs are ordered by when they ENDED, the order the live tracker sees
 *   them in: a failure that started before a success but finished after it
 *   still counts. A failure that ends in the same millisecond as the last
 *   success cannot be ordered from the row (completed_at is all we have), so
 *   it is kept: hiding a real failure is the bug this alert exists to stop.
 * - `stopped` rows neither count nor reset (they are simply not selected).
 * - Generated output-phase rows (`<name>:output` with `outputPromptPhase` in
 *   the payload) are skipped: live tracking sees only the parent run, which
 *   keeps its own status when the output phase fails. A subscription the user
 *   named `x:output` is an ordinary run and is kept.
 * - Rows carrying `orphanedMessage` (settled by the engine-start sweep because
 *   the previous engine died mid-run) are skipped: a quit is not a failure.
 * - Queued work a cleanup discarded (a `timeout` row marked
 *   `droppedFromQueue`) is skipped: it never ran, and the live tracker never
 *   counts it. A timeout from a run that did start is kept.
 *
 * Unlike the activity log's 1000-row window, this covers the whole retention
 * period, so a busy agent cannot push a failing subscription out of view.
 * Returns `[]` when there is no history to read. While Cue is off it reads
 * through the read-only history connection (see `historyDb()`).
 */
export function getCueFailureStreakRecords(orphanedMessage: string): CueFailureStreakRecord[] {
	const reader = historyDb();
	if (!reader) return [];
	const rows = reader
		.prepare(
			`WITH runs AS (
			   SELECT rowid AS seq, session_id, subscription_name, status, error_message,
			          COALESCE(completed_at, created_at) AS ended_at
			   FROM cue_events
			   WHERE NOT ${isOutputPhaseSql()}
			     AND (status != 'timeout' OR NOT ${CUE_EVENT_DROPPED_FROM_QUEUE_SQL})
			 ),
			 last_ok AS (
			   SELECT session_id, subscription_name, MAX(ended_at) AS ok_at
			   FROM runs
			   WHERE status = 'completed'
			   GROUP BY session_id, subscription_name
			 ),
			 streak AS (
			   SELECT r.session_id, r.subscription_name, r.status, r.error_message, r.ended_at,
			          COUNT(*) OVER (PARTITION BY r.session_id, r.subscription_name) AS failures,
			          MIN(r.ended_at) OVER (PARTITION BY r.session_id, r.subscription_name) AS first_at,
			          ROW_NUMBER() OVER (
			            PARTITION BY r.session_id, r.subscription_name
			            ORDER BY r.ended_at DESC, r.seq DESC
			          ) AS newest
			   FROM runs r
			   LEFT JOIN last_ok l
			     ON l.session_id = r.session_id AND l.subscription_name = r.subscription_name
			   WHERE r.status IN ('failed', 'timeout')
			     AND (r.error_message IS NULL OR r.error_message <> ?)
			     AND (l.ok_at IS NULL OR r.ended_at >= l.ok_at)
			 )
			 SELECT session_id, subscription_name, status, error_message, ended_at, failures, first_at
			 FROM streak
			 WHERE newest = 1`
		)
		.all(orphanedMessage) as Array<{
		session_id: string;
		subscription_name: string;
		status: 'failed' | 'timeout';
		error_message: string | null;
		ended_at: number;
		failures: number;
		first_at: number;
	}>;
	return rows.map((row) => ({
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		consecutiveFailures: row.failures,
		firstFailedAt: row.first_at,
		lastFailedAt: row.ended_at,
		lastStatus: row.status,
		lastError: row.error_message,
	}));
}

/**
 * Total Conductor time that Cue runs recorded in this database would have
 * credited, using the engine's live crediting rule (see cue-engine.ts): only
 * naturally-completed runs count, and each is floored to whole minutes.
 *
 * Used once, by the renderer's `cueTimeMs` backfill, to attribute the Cue share
 * of Conductor time that accrued before the split was tracked separately. Two
 * known imprecisions, both accepted because this is a one-shot estimate of an
 * already-spent total rather than a live counter:
 *
 *   - Under-counts: `cue_events` is pruned on a retention window, so anything
 *     older than the retained history is simply gone.
 *   - Over-counts slightly: command nodes are excluded from live credit via the
 *     in-memory event payload's `actionKind`, which is not persisted on the row,
 *     so shell-only runs can't be filtered back out here.
 *
 * Returns 0 when the DB hasn't been initialized (same tolerance as the other
 * read paths) so a failed backfill degrades to "no historical credit".
 */
export function getHistoricalConductorCreditMs(): number {
	if (!db) return 0;
	const row = db
		.prepare(
			`SELECT COALESCE(SUM((completed_at - created_at) / 60000), 0) AS whole_minutes
			 FROM cue_events
			 WHERE status = 'completed'
			   AND completed_at IS NOT NULL
			   AND completed_at >= created_at`
		)
		.get() as { whole_minutes: number } | undefined;
	// Integer division in SQL already floors each run to whole minutes; scale the
	// summed minutes back to ms here rather than summing ms and flooring once,
	// which would credit sub-minute runs the live path drops.
	return Math.max(0, Math.floor(row?.whole_minutes ?? 0)) * 60000;
}

// ============================================================================
// Heartbeat
// ============================================================================

/**
 * Write the current timestamp as the heartbeat. Uses an upsert on the
 * single-row heartbeat table (id = 1).
 */
export function updateHeartbeat(): void {
	getDb()
		.prepare(`INSERT OR REPLACE INTO cue_heartbeat (id, last_seen) VALUES (1, ?)`)
		.run(Date.now());
}

/**
 * Read the last-seen heartbeat timestamp, or null if none exists.
 */
export function getLastHeartbeat(): number | null {
	const row = getDb().prepare(`SELECT last_seen FROM cue_heartbeat WHERE id = 1`).get() as
		| { last_seen: number }
		| undefined;
	return row?.last_seen ?? null;
}

// ============================================================================
// Housekeeping
// ============================================================================

export interface PruneCueEventsOptions {
	/** Message the engine-start sweep stamps on runs it settled (see {@link getCueEventsForStats}). */
	orphanedMessage: string;
	/**
	 * Finds the tokens and provider of the runs about to be deleted. When it
	 * rejects, nothing is pruned: the rows are the only link to those figures,
	 * so they wait for the next engine start. Omit (tests) to roll the runs up
	 * with neither.
	 */
	resolveAttribution?: ResolveCueRunAttribution;
}

/**
 * Move events older than the given age out of `cue_events`, keeping their
 * statistics in the daily rollup.
 *
 * Works in whole local days, one transaction per day, so a day is either fully
 * in `cue_events` or fully rolled up and no read counts a run twice or drops
 * it. The cutoff is therefore the local midnight before `now - olderThanMs`:
 * up to one day more than asked is kept.
 *
 * The rows to prune are read once before this returns, so a damaged database
 * throws here, inside the engine-start corruption recovery. The rest runs in
 * the background, because the token totals come from an async transcript read
 * that must not hold up the engine. It stops when the database is closed; what
 * is left is pruned at the next engine start.
 */
export function pruneCueEvents(olderThanMs: number, options: PruneCueEventsOptions): Promise<void> {
	const database = getDb();
	const cutoff = startOfLocalDay(Date.now() - olderThanMs);
	const runs = database
		.prepare(
			`SELECT DISTINCT session_id AS sessionId, provider_session_id AS providerSessionId
			 FROM cue_events WHERE created_at < ?`
		)
		.all(cutoff) as CueRunIdentity[];
	if (runs.length === 0) return Promise.resolve();
	return rollUpAndPrune(database, cutoff, runs, options);
}

async function rollUpAndPrune(
	database: Database.Database,
	cutoff: number,
	runs: CueRunIdentity[],
	{ orphanedMessage, resolveAttribution }: PruneCueEventsOptions
): Promise<void> {
	const attribution = (await resolveAttribution?.(runs)) ?? {
		tokensByProvider: new Map(),
		agentTypeBySession: new Map(),
	};

	let pruned = 0;
	const pruneDay = database.transaction((dayStart: number, dayEnd: number) => {
		const events = readCueStatsEvents(database, orphanedMessage, dayStart, dayEnd);
		const { stats, profiles } = buildCueDailyRollup(events, attribution);
		const day = toLocalYmd(dayStart);
		for (const row of stats) upsertCueDailyStats(database, day, row);
		for (const profile of profiles) upsertCueDailyProfile(database, day, profile);
		database
			.prepare(`DELETE FROM cue_events WHERE created_at >= ? AND created_at < ?`)
			.run(dayStart, dayEnd);
		pruned += events.length;
	});

	// Yield between days: a busy day is ~15,000 rows, and shortening the
	// retention setting can release months of them at once.
	for (; db === database; await new Promise((resolve) => setImmediate(resolve))) {
		const oldest = database
			.prepare(`SELECT MIN(created_at) AS created_at FROM cue_events WHERE created_at < ?`)
			.get(cutoff) as { created_at: number | null } | undefined;
		if (oldest?.created_at == null) break;
		const day = toLocalYmd(oldest.created_at);
		const dayEnd = parseLocalYmd(addLocalDays(day, 1))?.getTime() ?? cutoff;
		pruneDay(startOfLocalDay(oldest.created_at), dayEnd);
	}
	if (pruned > 0) log('info', `Pruned ${pruned} old Cue event(s) into the daily statistics`);
}

function upsertCueDailyStats(database: Database.Database, day: string, row: CueDailyStats): void {
	const t = row.totals;
	database
		.prepare(
			`INSERT INTO cue_daily_stats (
			   day, type, session_id, subscription_name, pipeline_id, agent_type,
			   occurrences, success_count, failure_count, duration_ms, timed_runs,
			   input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
			   cost_usd, known_cost_runs, unknown_cost_runs
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT (day, type, session_id, subscription_name, pipeline_id, agent_type) DO UPDATE SET
			   occurrences = occurrences + excluded.occurrences,
			   success_count = success_count + excluded.success_count,
			   failure_count = failure_count + excluded.failure_count,
			   duration_ms = duration_ms + excluded.duration_ms,
			   timed_runs = timed_runs + excluded.timed_runs,
			   input_tokens = input_tokens + excluded.input_tokens,
			   output_tokens = output_tokens + excluded.output_tokens,
			   cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
			   cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
			   cost_usd = cost_usd + excluded.cost_usd,
			   known_cost_runs = known_cost_runs + excluded.known_cost_runs,
			   unknown_cost_runs = unknown_cost_runs + excluded.unknown_cost_runs`
		)
		.run(
			day,
			row.type,
			row.sessionId,
			row.subscriptionName,
			row.pipelineId,
			row.agentType,
			t.occurrences,
			t.successCount,
			t.failureCount,
			t.totalDurationMs,
			t.timedRunCount,
			t.totalInputTokens,
			t.totalOutputTokens,
			t.totalCacheReadTokens,
			t.totalCacheCreationTokens,
			t.costSum,
			t.knownCostRuns,
			t.unknownCostRuns
		);
}

function upsertCueDailyProfile(
	database: Database.Database,
	day: string,
	profile: CueDailyProfile
): void {
	const existing = database
		.prepare(
			`SELECT hours_json AS hours, durations_json AS durations, slowest_json AS slowest
			 FROM cue_daily_profiles WHERE day = ? AND type = ?`
		)
		.get(day, profile.type) as SerializedCueDailyProfile | undefined;
	const merged = serializeCueDailyProfile(
		existing
			? mergeCueDailyProfiles(parseCueDailyProfile(profile.type, existing), profile)
			: profile
	);
	database
		.prepare(
			`INSERT OR REPLACE INTO cue_daily_profiles (day, type, hours_json, durations_json, slowest_json)
			 VALUES (?, ?, ?, ?, ?)`
		)
		.run(day, profile.type, merged.hours, merged.durations, merged.slowest);
}

/**
 * Settle every run a previous engine left `running`. Only called at engine
 * start, and the single-instance desktop app is the only process that runs a
 * Cue engine over this data directory, so no live engine can own one of these
 * rows: its engine was killed (SIGKILL, crash, power loss) before the run
 * finished. Left alone, the row reads as in progress
 * forever. The run's own process may have outlived the engine and finished,
 * but nothing recorded how, so `failed` with an explanation is the honest
 * status. Returns how many rows were settled.
 */
export function failOrphanedRunningEvents(message: string): number {
	const result = getDb()
		.prepare(
			`UPDATE cue_events SET status = 'failed', completed_at = ?, error_message = COALESCE(error_message, ?) WHERE status = 'running'`
		)
		.run(Date.now(), message);
	return result.changes;
}

// ============================================================================
// GitHub Seen Tracking
// ============================================================================

/**
 * Check if a GitHub item has been seen for a given subscription.
 */
export function isGitHubItemSeen(subscriptionId: string, itemKey: string): boolean {
	if (!db) return true;
	const row = getDb()
		.prepare(`SELECT 1 FROM cue_github_seen WHERE subscription_id = ? AND item_key = ?`)
		.get(subscriptionId, itemKey);
	return row !== undefined;
}

/**
 * Mark a GitHub item as seen for a given subscription.
 *
 * `lastRevision` (optional) stores the item's `updatedAt` at the time it was
 * first seen so the re-trigger detector has a reference point on the very next
 * poll. Callers that don't track revisions (legacy code paths) can omit it.
 */
export function markGitHubItemSeen(
	subscriptionId: string,
	itemKey: string,
	lastRevision?: string
): void {
	if (!db) {
		log(
			'warn',
			`Dropping markGitHubItemSeen (subscriptionId=${subscriptionId}, itemKey=${itemKey}): Cue DB not initialized`
		);
		return;
	}
	getDb()
		.prepare(
			`INSERT OR IGNORE INTO cue_github_seen (subscription_id, item_key, seen_at, last_revision, fire_count)
			 VALUES (?, ?, ?, ?, 0)`
		)
		.run(subscriptionId, itemKey, Date.now(), lastRevision ?? null);
}

export interface CueGitHubItemState {
	/** Last known `updatedAt` for this item, or null if never tracked. */
	lastRevision: string | null;
	/** Number of re-trigger fires so far (initial discovery NOT counted). */
	fireCount: number;
}

/**
 * Read the tracked revision + re-trigger count for a specific item, or null
 * if the item has never been seen. Used by the poller to decide whether new
 * activity warrants a re-fire and whether the cap has been reached.
 */
export function getGitHubItemState(
	subscriptionId: string,
	itemKey: string
): CueGitHubItemState | null {
	if (!db) return null;
	const row = getDb()
		.prepare(
			`SELECT last_revision, fire_count FROM cue_github_seen WHERE subscription_id = ? AND item_key = ?`
		)
		.get(subscriptionId, itemKey) as
		| { last_revision: string | null; fire_count: number }
		| undefined;
	if (!row) return null;
	return {
		lastRevision: row.last_revision,
		fireCount: row.fire_count ?? 0,
	};
}

/**
 * Upsert an item's tracked revision WITHOUT touching `fire_count`, refreshing
 * `seen_at` so the row survives the 30-day prune while its subscription is
 * still live.
 *
 * Used by the `github.label` poller, which tracks one watermark row per
 * subscription (the highest GitHub issue-event id already processed) rather
 * than one row per PR/issue. `markGitHubItemSeen` cannot do this: it is
 * INSERT OR IGNORE, so it silently no-ops once the watermark row exists.
 */
export function setGitHubItemRevision(
	subscriptionId: string,
	itemKey: string,
	revision: string
): void {
	if (!db) {
		log(
			'warn',
			`Dropping setGitHubItemRevision (subscriptionId=${subscriptionId}, itemKey=${itemKey}): Cue DB not initialized`
		);
		return;
	}
	getDb()
		.prepare(
			`INSERT INTO cue_github_seen (subscription_id, item_key, seen_at, last_revision, fire_count)
			 VALUES (?, ?, ?, ?, 0)
			 ON CONFLICT(subscription_id, item_key)
			 DO UPDATE SET last_revision = excluded.last_revision, seen_at = excluded.seen_at`
		)
		.run(subscriptionId, itemKey, Date.now(), revision);
}

/**
 * Record a re-trigger fire: bump `fire_count` and update `last_revision` so
 * subsequent polls only fire on activity newer than this point. Caller is
 * responsible for the cap check - this helper always advances state.
 */
export function recordGitHubRetrigger(
	subscriptionId: string,
	itemKey: string,
	newRevision: string
): void {
	if (!db) {
		log(
			'warn',
			`Dropping recordGitHubRetrigger (subscriptionId=${subscriptionId}, itemKey=${itemKey}): Cue DB not initialized`
		);
		return;
	}
	getDb()
		.prepare(
			`UPDATE cue_github_seen
			 SET fire_count = fire_count + 1, last_revision = ?, seen_at = ?
			 WHERE subscription_id = ? AND item_key = ?`
		)
		.run(newRevision, Date.now(), subscriptionId, itemKey);
}

/**
 * Check if any GitHub items have been seen for a subscription.
 * Used for first-run seeding detection.
 */
export function hasAnyGitHubSeen(subscriptionId: string): boolean {
	if (!db) return true;
	const row = getDb()
		.prepare(`SELECT 1 FROM cue_github_seen WHERE subscription_id = ? LIMIT 1`)
		.get(subscriptionId);
	return row !== undefined;
}

/**
 * Delete GitHub seen records older than the specified age in milliseconds.
 */
export function pruneGitHubSeen(olderThanMs: number): void {
	if (!db) return;
	const cutoff = Date.now() - olderThanMs;
	const result = getDb().prepare(`DELETE FROM cue_github_seen WHERE seen_at < ?`).run(cutoff);
	if (result.changes > 0) {
		log('info', `Pruned ${result.changes} old GitHub seen record(s)`);
	}
}

/**
 * Delete all GitHub seen records for a subscription.
 */
export function clearGitHubSeenForSubscription(subscriptionId: string): void {
	getDb().prepare(`DELETE FROM cue_github_seen WHERE subscription_id = ?`).run(subscriptionId);
}

// ============================================================================
// Phase 12A - Queue Persistence
// ============================================================================

export interface CueQueuedEventRecord {
	id: string;
	sessionId: string;
	subscriptionName: string;
	eventJson: string;
	prompt: string;
	outputPrompt: string | null;
	cliOutputJson: string | null;
	action: string | null;
	commandJson: string | null;
	chainDepth: number;
	queuedAt: number;
	/** Phase 01 - chain root identity copied from the parent run, NULL for roots
	 *  and for queue rows persisted before usageStats was enabled. */
	chainRootId: string | null;
	/** Phase 01 - immediate parent's runId, NULL for roots. */
	parentEventId: string | null;
	/** JSON of the subscription's `CueTurnSettings`, NULL when it sets none. */
	turnSettingsJson: string | null;
}

/** Persist a queued event. Throws on DB failure - use safePersistQueuedEvent for
 *  non-fatal semantics in the run-manager hot path. */
export function persistQueuedEvent(record: CueQueuedEventRecord): void {
	getDb()
		.prepare(
			`INSERT OR REPLACE INTO cue_event_queue
			 (id, session_id, subscription_name, event_json, prompt, output_prompt,
			  cli_output_json, action, command_json, chain_depth, queued_at,
			  chain_root_id, parent_event_id, turn_settings_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			record.id,
			record.sessionId,
			record.subscriptionName,
			record.eventJson,
			record.prompt,
			record.outputPrompt,
			record.cliOutputJson,
			record.action,
			record.commandJson,
			record.chainDepth,
			record.queuedAt,
			record.chainRootId,
			record.parentEventId,
			record.turnSettingsJson ?? null
		);
}

/** Remove a persisted queued event by id. Missing rows are a no-op (matches
 *  the in-memory queue's tolerance for races between persist and drain). */
export function removeQueuedEvent(id: string): void {
	getDb().prepare(`DELETE FROM cue_event_queue WHERE id = ?`).run(id);
}

/** Fetch persisted queue entries. Scoped to a session if provided, or the full
 *  queue across all sessions when called without arguments. Rows are returned
 *  ordered by `queued_at ASC` so restore preserves FIFO semantics. */
export function getQueuedEvents(sessionId?: string): CueQueuedEventRecord[] {
	const rows = (
		sessionId
			? getDb()
					.prepare(`SELECT * FROM cue_event_queue WHERE session_id = ? ORDER BY queued_at ASC`)
					.all(sessionId)
			: getDb().prepare(`SELECT * FROM cue_event_queue ORDER BY queued_at ASC`).all()
	) as Array<{
		id: string;
		session_id: string;
		subscription_name: string;
		event_json: string;
		prompt: string;
		output_prompt: string | null;
		cli_output_json: string | null;
		action: string | null;
		command_json: string | null;
		chain_depth: number;
		queued_at: number;
		chain_root_id: string | null;
		parent_event_id: string | null;
		turn_settings_json: string | null;
	}>;

	return rows.map((row) => ({
		id: row.id,
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		eventJson: row.event_json,
		prompt: row.prompt,
		outputPrompt: row.output_prompt,
		cliOutputJson: row.cli_output_json,
		action: row.action,
		commandJson: row.command_json,
		chainDepth: row.chain_depth,
		queuedAt: row.queued_at,
		chainRootId: row.chain_root_id,
		parentEventId: row.parent_event_id,
		turnSettingsJson: row.turn_settings_json ?? null,
	}));
}

/** Clear persisted queue for a session, or the entire persisted queue when
 *  called without arguments. Used by stopAll/reset to drop every trace of the
 *  in-memory queue from disk. */
export function clearPersistedQueue(sessionId?: string): void {
	if (sessionId) {
		getDb().prepare(`DELETE FROM cue_event_queue WHERE session_id = ?`).run(sessionId);
	} else {
		getDb().prepare(`DELETE FROM cue_event_queue`).run();
	}
}

/** Safe wrapper: persist a queued event; logs warn and reports to Sentry on
 *  failure instead of throwing. The in-memory queue is unaffected by a failed
 *  persist - the only loss surface is app crash before a successful persist. */
export function safePersistQueuedEvent(record: CueQueuedEventRecord): void {
	try {
		persistQueuedEvent(record);
	} catch (err) {
		log(
			'warn',
			`Failed to persist queued event (id=${record.id}): ${err instanceof Error ? err.message : String(err)}`
		);
		// Strip prompt + payload before reporting - they may carry user content.
		const sanitized = {
			id: record.id,
			sessionId: record.sessionId,
			subscriptionName: record.subscriptionName,
			action: record.action,
			chainDepth: record.chainDepth,
			promptLen: record.prompt.length,
			outputPromptLen: record.outputPrompt?.length ?? 0,
			eventJsonLen: record.eventJson.length,
		};
		captureException(err, { operation: 'safePersistQueuedEvent', record: sanitized });
	}
}

/** Safe wrapper: remove a persisted queued event by id; non-throwing. */
export function safeRemoveQueuedEvent(id: string): void {
	try {
		removeQueuedEvent(id);
	} catch (err) {
		log(
			'warn',
			`Failed to remove queued event (id=${id}): ${err instanceof Error ? err.message : String(err)}`
		);
		captureException(err, { operation: 'safeRemoveQueuedEvent', id });
	}
}

// ============================================================================
// Telemetry Outbox
// ============================================================================

export interface CueTelemetryOutboxRow {
	id: string;
	eventJson: string;
	createdAt: number;
}

/**
 * Insert a telemetry event into the outbox. Failures are non-fatal - the
 * dispatch / run-completion hot paths must never throw because of telemetry.
 * A dropped row means at most one missed event in the next batch.
 */
export function insertTelemetryEvent(id: string, eventJson: string): void {
	if (!db) return;
	try {
		db.prepare(
			`INSERT OR REPLACE INTO cue_telemetry_outbox (id, event_json, created_at) VALUES (?, ?, ?)`
		).run(id, eventJson, Date.now());
	} catch (err) {
		log(
			'warn',
			`Failed to insert telemetry event (id=${id}): ${err instanceof Error ? err.message : String(err)}`
		);
	}
}

/**
 * Read up to `limit` outbox rows ordered by `created_at` (oldest first) so the
 * submitter sends events in the order they were captured.
 */
export function getTelemetryBatch(limit: number): CueTelemetryOutboxRow[] {
	if (!db) return [];
	const rows = db
		.prepare(
			`SELECT id, event_json, created_at FROM cue_telemetry_outbox ORDER BY created_at ASC LIMIT ?`
		)
		.all(limit) as Array<{ id: string; event_json: string; created_at: number }>;
	return rows.map((row) => ({
		id: row.id,
		eventJson: row.event_json,
		createdAt: row.created_at,
	}));
}

/**
 * Delete outbox rows by id after a successful submission. Missing rows are a
 * no-op (a concurrent flush could have removed them already).
 */
export function deleteTelemetryEvents(ids: string[]): void {
	if (!db || ids.length === 0) return;
	const placeholders = ids.map(() => '?').join(',');
	db.prepare(`DELETE FROM cue_telemetry_outbox WHERE id IN (${placeholders})`).run(...ids);
}

/** Count rows in the outbox. Used by the threshold-flush guard. */
export function countTelemetryEvents(): number {
	if (!db) return 0;
	const row = db.prepare(`SELECT COUNT(*) AS c FROM cue_telemetry_outbox`).get() as
		| { c: number }
		| undefined;
	return row?.c ?? 0;
}

/** Truncate the outbox. Used by tests and the kill-switch reset path. */
export function clearTelemetryOutbox(): void {
	if (!db) return;
	db.prepare(`DELETE FROM cue_telemetry_outbox`).run();
}

// ─── SusFactor blocks ────────────────────────────────────────────────────────

export interface CueSusFactorBlock {
	contentHash: string;
	subscriptionId: string;
	sessionId: string;
	subscriptionName: string;
	eventType: string;
	itemRef: string;
	url: string | null;
	score: number;
	threshold: number;
	eventJson: string;
	blockedAt: number;
	notified: boolean;
	allowed: boolean;
	allowedAt: number | null;
}

interface SusFactorBlockRow {
	content_hash: string;
	subscription_id: string;
	session_id: string;
	subscription_name: string;
	event_type: string;
	item_ref: string;
	url: string | null;
	score: number;
	threshold: number;
	event_json: string;
	blocked_at: number;
	notified: number;
	allowed: number;
	allowed_at: number | null;
}

function toSusFactorBlock(row: SusFactorBlockRow): CueSusFactorBlock {
	return {
		contentHash: row.content_hash,
		subscriptionId: row.subscription_id,
		sessionId: row.session_id,
		subscriptionName: row.subscription_name,
		eventType: row.event_type,
		itemRef: row.item_ref,
		url: row.url,
		score: row.score,
		threshold: row.threshold,
		eventJson: row.event_json,
		blockedAt: row.blocked_at,
		notified: row.notified === 1,
		allowed: row.allowed === 1,
		allowedAt: row.allowed_at,
	};
}

/**
 * Look up a prior verdict for this exact content. A hit means the item was
 * already scored and blocked, so the poller skips both the API call and the
 * notification - unless `allowed` is set, in which case the user overrode it.
 */
export function getSusFactorBlock(contentHash: string): CueSusFactorBlock | null {
	if (!db) return null;
	const row = getDb()
		.prepare(`SELECT * FROM cue_susfactor_blocks WHERE content_hash = ?`)
		.get(contentHash) as SusFactorBlockRow | undefined;
	return row ? toSusFactorBlock(row) : null;
}

/**
 * Persist a block. `INSERT OR IGNORE` so a concurrent re-poll cannot clobber
 * the `notified` / `allowed` flags on an existing row.
 */
export function recordSusFactorBlock(
	block: Omit<CueSusFactorBlock, 'notified' | 'allowed' | 'allowedAt'>
): void {
	if (!db) {
		log(
			'warn',
			`Dropping recordSusFactorBlock (${block.itemRef}): Cue DB not initialized - the item is still blocked, but it will be re-scored on the next poll`
		);
		return;
	}
	getDb()
		.prepare(
			`INSERT OR IGNORE INTO cue_susfactor_blocks
			 (content_hash, subscription_id, session_id, subscription_name, event_type, item_ref, url,
			  score, threshold, event_json, blocked_at, notified, allowed, allowed_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL)`
		)
		.run(
			block.contentHash,
			block.subscriptionId,
			block.sessionId,
			block.subscriptionName,
			block.eventType,
			block.itemRef,
			block.url,
			block.score,
			block.threshold,
			block.eventJson,
			block.blockedAt
		);
}

/** Mark that the user has been told about this block, so we never re-toast it. */
export function markSusFactorNotified(contentHash: string): void {
	if (!db) return;
	getDb()
		.prepare(`UPDATE cue_susfactor_blocks SET notified = 1 WHERE content_hash = ?`)
		.run(contentHash);
}

/**
 * Override a block. Returns the row so the caller can re-dispatch the stored
 * event, or null when the hash is unknown. Idempotent.
 */
export function allowSusFactorBlock(contentHash: string): CueSusFactorBlock | null {
	if (!db) return null;
	const existing = getSusFactorBlock(contentHash);
	if (!existing) return null;
	getDb()
		.prepare(`UPDATE cue_susfactor_blocks SET allowed = 1, allowed_at = ? WHERE content_hash = ?`)
		.run(Date.now(), contentHash);
	return { ...existing, allowed: true, allowedAt: Date.now() };
}

/** Most recent blocks first - backs the review/override surface. */
export function listSusFactorBlocks(limit: number = 50): CueSusFactorBlock[] {
	if (!db) return [];
	const rows = getDb()
		.prepare(`SELECT * FROM cue_susfactor_blocks ORDER BY blocked_at DESC LIMIT ?`)
		.all(limit) as SusFactorBlockRow[];
	return rows.map(toSusFactorBlock);
}

export function pruneSusFactorBlocks(olderThanMs: number): void {
	if (!db) return;
	getDb()
		.prepare(`DELETE FROM cue_susfactor_blocks WHERE blocked_at < ?`)
		.run(Date.now() - olderThanMs);
}
