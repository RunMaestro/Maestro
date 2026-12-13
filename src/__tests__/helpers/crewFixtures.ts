/**
 * Shared Node-test fixtures and SQLite DDL seeders for `src/__tests__/main/crew/`.
 *
 * Node-only helper (imports `./nodeSqlite` / `node:sqlite`). Import directly from
 * `../../helpers/crewFixtures` in `@vitest-environment node` suites - never from
 * `src/__tests__/helpers/index.ts`.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from '../../main/crew/ingestors/crew-ledger-reader';
import { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock, openNodeSqliteDb } from './nodeSqlite';

export { canLoadNodeSqlite, nodeSqliteBetterSqlite3Mock, openNodeSqliteDb };

function normalizeNodeSqliteError(err: unknown): never {
	if (err && typeof err === 'object') {
		const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
		if (e.code === 'ERR_SQLITE_ERROR') {
			const baseCode = typeof e.errcode === 'number' ? e.errcode & 0xff : 0;
			if (
				baseCode === 5 ||
				(typeof e.message === 'string' && /database is locked/i.test(e.message))
			) {
				e.code = 'SQLITE_BUSY';
			} else if (baseCode === 6) {
				e.code = 'SQLITE_LOCKED';
			} else if (baseCode === 8) {
				e.code = 'SQLITE_READONLY';
			} else if (baseCode === 11) {
				e.code = 'SQLITE_CORRUPT';
			} else if (baseCode === 14) {
				e.code = 'SQLITE_CANTOPEN';
			} else if (baseCode === 26) {
				e.code = 'SQLITE_NOTADB';
			}
		}
	}
	throw err;
}

/**
 * Wraps `nodeSqliteBetterSqlite3Mock()` with the extra `better-sqlite3` surface
 * used by `src/main/crew/` (`db.open`, `db.readonly`, `transaction(fn).immediate` /
 * `.deferred` / `.exclusive`, and `SQLITE_BUSY`/`SQLITE_LOCKED` error codes).
 */
export function crewSqliteBetterSqlite3Mock() {
	const Base = nodeSqliteBetterSqlite3Mock().default;

	class CrewNodeSqliteDatabaseShim extends Base {
		public open = true;
		public readonly: boolean;

		constructor(
			filename: string,
			options: { readonly?: boolean; fileMustExist?: boolean; timeout?: number } = {}
		) {
			try {
				super(filename, options);
			} catch (err) {
				normalizeNodeSqliteError(err);
			}
			this.readonly = options.readonly === true;
		}

		override pragma(source: string, options?: { simple?: boolean }): unknown {
			try {
				return super.pragma(source, options);
			} catch (err) {
				normalizeNodeSqliteError(err);
			}
		}

		override exec(sql: string): void {
			try {
				super.exec(sql);
			} catch (err) {
				normalizeNodeSqliteError(err);
			}
		}

		override prepare(sql: string) {
			try {
				const stmt = super.prepare(sql);
				return new Proxy(stmt, {
					get(target, prop, receiver) {
						const val = Reflect.get(target, prop, receiver);
						if (typeof val !== 'function') return val;
						return (...args: unknown[]) => {
							try {
								return val.apply(target, args);
							} catch (err) {
								normalizeNodeSqliteError(err);
							}
						};
					},
				});
			} catch (err) {
				normalizeNodeSqliteError(err);
			}
		}

		override transaction<Args extends unknown[], Result>(
			fn: (...args: Args) => Result
		): ((...args: Args) => Result) & {
			deferred: (...args: Args) => Result;
			immediate: (...args: Args) => Result;
			exclusive: (...args: Args) => Result;
		} {
			const runWithMode = (mode: '' | ' DEFERRED' | ' IMMEDIATE' | ' EXCLUSIVE') => {
				return (...args: Args): Result => {
					this.exec(`BEGIN${mode}`);
					try {
						const result = fn(...args);
						this.exec('COMMIT');
						return result;
					} catch (err) {
						try {
							this.exec('ROLLBACK');
						} catch {
							// Already rolled back
						}
						throw err;
					}
				};
			};
			const baseFn = runWithMode('');
			return Object.assign(baseFn, {
				deferred: runWithMode(' DEFERRED'),
				immediate: runWithMode(' IMMEDIATE'),
				exclusive: runWithMode(' EXCLUSIVE'),
			});
		}

		override close(): void {
			if (!this.open) return;
			this.open = false;
			super.close();
		}
	}

	return { default: CrewNodeSqliteDatabaseShim };
}

export function openCrewSqliteDb<T = SqliteLikeDb>(filename = ':memory:'): T {
	const { default: Ctor } = crewSqliteBetterSqlite3Mock();
	return new Ctor(filename) as unknown as T;
}

export interface SqliteLikeDb {
	pragma(source: string, options?: { simple?: boolean }): unknown;
	exec(sql: string): void;
	prepare(sql: string): {
		run(...params: unknown[]): unknown;
		get(...params: unknown[]): unknown;
		all(...params: unknown[]): unknown[];
	};
	close(): void;
}

export interface TempDirHandle {
	dir: string;
	cleanup: () => void;
}

/**
 * Create an isolated temporary directory under `os.tmpdir()` with safe cleanup.
 */
export function makeTempDir(prefix = 'crew-test-'): TempDirHandle {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	return {
		dir,
		cleanup: () => {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup on Windows handles
			}
		},
	};
}

/**
 * Create a symlink if the platform allows it; returns `false` on Windows without symlink privileges.
 */
export function tryCreateSymlink(
	target: string,
	linkPath: string,
	type?: fs.symlink.Type
): boolean {
	try {
		fs.symlinkSync(target, linkPath, type);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
			return false;
		}
		throw err;
	}
}

export function sha256File(filePath: string): string {
	return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

export function makeSettingsStore(initial: Record<string, unknown> = {}) {
	const data = new Map<string, unknown>(Object.entries(initial));
	return {
		get: (key: string) => data.get(key),
		set: (key: string, value: unknown) => {
			data.set(key, value);
		},
		data,
	};
}

// ---------------------------------------------------------------------------
// Reusable SQLite DDL blocks
// ---------------------------------------------------------------------------

/**
 * Exact v6 Crew ledger DDL (for positional INSERT fixtures in `crew-ledger-reader.test.ts`).
 */
export const CREW_LEDGER_V6_DDL = `
CREATE TABLE IF NOT EXISTS teams (
	team_id TEXT PRIMARY KEY,
	display_name TEXT NOT NULL,
	compliance_posture TEXT NOT NULL,
	member_persona_ids_json TEXT NOT NULL,
	enclave_id TEXT
);
CREATE TABLE IF NOT EXISTS efforts (
	effort_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	domain TEXT NOT NULL,
	status TEXT NOT NULL,
	north_star TEXT NOT NULL,
	workspace_root_canonical TEXT NOT NULL,
	workspace_label TEXT NOT NULL,
	budget_cap_usd REAL,
	spent_usd REAL,
	tokens_input INTEGER,
	tokens_output INTEGER,
	tokens_cache_read INTEGER,
	cache_savings_usd REAL,
	verified_value_vv REAL,
	active_persona TEXT,
	active_harness TEXT,
	latest_release_version TEXT,
	latest_release_verdict TEXT,
	team_id TEXT,
	created_at_ms INTEGER,
	updated_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS runs (
	run_id TEXT PRIMARY KEY,
	effort_id TEXT NOT NULL,
	persona_id TEXT NOT NULL,
	harness_type TEXT NOT NULL,
	harness_session_ref TEXT,
	slice_id TEXT,
	status TEXT NOT NULL,
	started_at_ms INTEGER NOT NULL,
	ended_at_ms INTEGER,
	exit_code INTEGER,
	workflow_mode TEXT
);
CREATE TABLE IF NOT EXISTS persona_run_stats (
	stat_id INTEGER PRIMARY KEY,
	idempotency_key TEXT,
	effort_id TEXT NOT NULL,
	run_id TEXT,
	persona_id TEXT NOT NULL,
	harness_type TEXT NOT NULL,
	milestone_id TEXT,
	current_focus TEXT,
	tokens_input INTEGER,
	tokens_output INTEGER,
	tokens_cache_read INTEGER,
	cost_usd REAL,
	cache_savings_usd REAL,
	duration_ms INTEGER,
	latency_p95_ms REAL,
	verified_value_vv REAL,
	accepted_by TEXT,
	gate_passed INTEGER,
	is_retry_churn INTEGER,
	bloat_cut_usd REAL,
	slices_verified INTEGER,
	friction_removed INTEGER,
	vectors_blocked INTEGER,
	open_critical_risks INTEGER,
	created_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS team_contributions (
	contrib_id TEXT PRIMARY KEY,
	from_team_slug TEXT NOT NULL,
	to_project_slug TEXT NOT NULL,
	to_effort_id TEXT,
	canon_or_deliverable TEXT NOT NULL,
	kind TEXT NOT NULL,
	vv_contributed REAL NOT NULL,
	est_hours_saved REAL NOT NULL,
	est_budget_saved_usd REAL NOT NULL,
	tokens_used INTEGER NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS canon_decisions (
	canon_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	owner_slug TEXT NOT NULL,
	summary TEXT NOT NULL,
	status TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS effort_releases (
	release_id TEXT PRIMARY KEY,
	effort_id TEXT NOT NULL,
	version_label TEXT NOT NULL,
	target_surface TEXT NOT NULL,
	verdict TEXT NOT NULL,
	vibes_seal_verified INTEGER NOT NULL,
	vv_shipped REAL NOT NULL,
	notes TEXT NOT NULL,
	created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS harness_sessions_cache (
	session_key TEXT PRIMARY KEY,
	harness_type TEXT NOT NULL,
	workspace_root_canonical TEXT NOT NULL,
	workspace_label TEXT NOT NULL,
	attributed_personas_json TEXT NOT NULL,
	tokens_input INTEGER NOT NULL,
	tokens_output INTEGER NOT NULL,
	tokens_cache_read INTEGER NOT NULL,
	tokens_cache_write INTEGER NOT NULL,
	cost_usd REAL,
	updated_at_ms INTEGER NOT NULL
);
`;

export const CREW_LEDGER_FULL_DDL = `
CREATE TABLE IF NOT EXISTS teams (
	team_id TEXT PRIMARY KEY,
	display_name TEXT NOT NULL DEFAULT '',
	name TEXT,
	compliance_posture TEXT NOT NULL DEFAULT 'commercial',
	member_persona_ids_json TEXT NOT NULL DEFAULT '[]',
	enclave_id TEXT,
	workspace_hash TEXT
);
CREATE TABLE IF NOT EXISTS efforts (
	effort_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	domain TEXT NOT NULL DEFAULT 'eng',
	status TEXT NOT NULL DEFAULT 'active',
	north_star TEXT NOT NULL DEFAULT '',
	workspace_root_canonical TEXT NOT NULL DEFAULT '',
	workspace_label TEXT NOT NULL DEFAULT '',
	workspace_hash TEXT,
	budget_cap_usd REAL,
	spent_usd REAL,
	tokens_input INTEGER,
	tokens_output INTEGER,
	tokens_cache_read INTEGER,
	cache_savings_usd REAL,
	verified_value_vv REAL,
	active_persona TEXT,
	active_harness TEXT,
	latest_release_version TEXT,
	latest_release_verdict TEXT,
	team_id TEXT,
	enclave_id TEXT,
	compliance_posture TEXT,
	created_at_ms INTEGER,
	updated_at_ms INTEGER,
	updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS runs (
	run_id TEXT PRIMARY KEY,
	effort_id TEXT NOT NULL,
	persona_id TEXT NOT NULL,
	harness_type TEXT NOT NULL DEFAULT 'claude',
	harness_session_ref TEXT,
	slice_id TEXT,
	status TEXT NOT NULL DEFAULT 'completed',
	started_at_ms INTEGER NOT NULL DEFAULT 0,
	ended_at_ms INTEGER,
	exit_code INTEGER,
	workflow_mode TEXT
);
CREATE TABLE IF NOT EXISTS persona_run_stats (
	stat_id INTEGER PRIMARY KEY,
	idempotency_key TEXT,
	effort_id TEXT NOT NULL,
	run_id TEXT,
	persona_id TEXT NOT NULL,
	harness_type TEXT NOT NULL DEFAULT 'claude',
	workflow_mode TEXT,
	milestone_id TEXT,
	current_focus TEXT,
	tokens_input INTEGER,
	tokens_output INTEGER,
	tokens_cache_read INTEGER,
	tokens_cache_write INTEGER,
	cost_usd REAL,
	cache_savings_usd REAL,
	duration_ms INTEGER,
	latency_p95_ms REAL,
	verified_value_vv REAL,
	accepted_by TEXT,
	gate_passed INTEGER,
	is_retry_churn INTEGER,
	bloat_cut_usd REAL,
	slices_verified INTEGER,
	friction_removed INTEGER,
	vectors_blocked INTEGER,
	open_critical_risks INTEGER,
	created_at_ms INTEGER
);
CREATE TABLE IF NOT EXISTS team_contributions (
	contrib_id TEXT PRIMARY KEY,
	from_team_slug TEXT NOT NULL,
	to_project_slug TEXT NOT NULL,
	to_effort_id TEXT,
	canon_or_deliverable TEXT NOT NULL,
	kind TEXT NOT NULL,
	vv_contributed REAL NOT NULL,
	est_hours_saved REAL NOT NULL,
	est_budget_saved_usd REAL NOT NULL,
	tokens_used INTEGER NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS canon_decisions (
	canon_id TEXT PRIMARY KEY,
	title TEXT NOT NULL,
	owner_slug TEXT NOT NULL,
	summary TEXT NOT NULL,
	status TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS effort_releases (
	release_id TEXT PRIMARY KEY,
	effort_id TEXT NOT NULL,
	version_label TEXT NOT NULL,
	target_surface TEXT NOT NULL,
	verdict TEXT NOT NULL,
	vibes_seal_verified INTEGER NOT NULL,
	vv_shipped REAL NOT NULL,
	notes TEXT NOT NULL,
	created_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS harness_sessions_cache (
	session_key TEXT PRIMARY KEY,
	harness_type TEXT NOT NULL,
	workspace_root_canonical TEXT NOT NULL,
	workspace_label TEXT NOT NULL,
	attributed_personas_json TEXT NOT NULL,
	tokens_input INTEGER NOT NULL,
	tokens_output INTEGER NOT NULL,
	tokens_cache_read INTEGER NOT NULL,
	tokens_cache_write INTEGER NOT NULL,
	cost_usd REAL,
	updated_at_ms INTEGER NOT NULL
);
`;

export const WAVE_TELEMETRY_DDL = `
CREATE TABLE IF NOT EXISTS wave_events (
	recorded_at TEXT NOT NULL,
	flashmob_slug TEXT NOT NULL,
	wave_number INTEGER NOT NULL,
	slice_id TEXT NOT NULL,
	persona_id TEXT NOT NULL,
	lane TEXT NOT NULL,
	checker_handle TEXT,
	worker_model_family TEXT,
	checker_model_family TEXT,
	latency_ms INTEGER NOT NULL,
	retry_count INTEGER NOT NULL,
	checker_verdict TEXT NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cached_tokens INTEGER NOT NULL,
	estimated_cost_usd REAL,
	files_owned_count INTEGER NOT NULL
);
`;

export const MODEL_RUNS_LEGACY_26_DDL = `
CREATE TABLE IF NOT EXISTS model_runs (
	run_id TEXT PRIMARY KEY NOT NULL,
	recorded_at TEXT NOT NULL,
	model_id TEXT NOT NULL,
	model_family TEXT NOT NULL,
	model_version TEXT NOT NULL,
	provider TEXT NOT NULL,
	tier TEXT NOT NULL,
	harness TEXT NOT NULL,
	task_type TEXT NOT NULL,
	topology TEXT NOT NULL,
	prompt_weight TEXT NOT NULL,
	slice_count INTEGER NOT NULL,
	success INTEGER NOT NULL,
	first_pass INTEGER NOT NULL,
	score REAL NOT NULL,
	checks_passed INTEGER NOT NULL,
	checks_total INTEGER NOT NULL,
	vvu REAL NOT NULL,
	retries INTEGER NOT NULL,
	rejections INTEGER NOT NULL,
	wall_clock_ms INTEGER NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cached_tokens INTEGER NOT NULL,
	cost_usd REAL NOT NULL,
	notes TEXT NOT NULL
);
`;

export const MODEL_RUNS_EXTENDED_37_DDL = `
CREATE TABLE IF NOT EXISTS model_runs (
	run_id TEXT PRIMARY KEY NOT NULL,
	recorded_at TEXT NOT NULL,
	model_id TEXT NOT NULL,
	model_family TEXT NOT NULL,
	model_version TEXT NOT NULL,
	provider TEXT NOT NULL,
	tier TEXT NOT NULL,
	harness TEXT NOT NULL,
	task_type TEXT NOT NULL,
	topology TEXT NOT NULL,
	prompt_weight TEXT NOT NULL,
	slice_count INTEGER NOT NULL,
	success INTEGER NOT NULL,
	first_pass INTEGER NOT NULL,
	score REAL NOT NULL,
	checks_passed INTEGER NOT NULL,
	checks_total INTEGER NOT NULL,
	vvu REAL NOT NULL,
	retries INTEGER NOT NULL,
	rejections INTEGER NOT NULL,
	wall_clock_ms INTEGER NOT NULL,
	input_tokens INTEGER NOT NULL,
	output_tokens INTEGER NOT NULL,
	cached_tokens INTEGER NOT NULL,
	cost_usd REAL NOT NULL,
	notes TEXT NOT NULL,
	pricing_known INTEGER NOT NULL DEFAULT 0,
	tokens_known INTEGER NOT NULL DEFAULT 0,
	outcome TEXT NOT NULL DEFAULT 'failed',
	timed_out INTEGER NOT NULL DEFAULT 0,
	failure_reason TEXT NOT NULL DEFAULT '',
	task_label TEXT NOT NULL DEFAULT '',
	benchmark_id TEXT NOT NULL DEFAULT '',
	persona_id TEXT NOT NULL DEFAULT '',
	lane TEXT NOT NULL DEFAULT '',
	model_fallback INTEGER NOT NULL DEFAULT 0,
	work_domain TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions_cache (
	session_key TEXT PRIMARY KEY NOT NULL,
	harness TEXT NOT NULL,
	mtime_ms INTEGER NOT NULL,
	size_bytes INTEGER NOT NULL,
	payload_json TEXT NOT NULL
);
`;

export const MAESTRO_STATS_DDL = `
CREATE TABLE IF NOT EXISTS query_events (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL,
	agent_type TEXT NOT NULL,
	source TEXT NOT NULL CHECK(source IN ('user', 'auto')),
	start_time INTEGER NOT NULL,
	duration INTEGER NOT NULL,
	project_path TEXT,
	tab_id TEXT,
	input_tokens INTEGER,
	output_tokens INTEGER,
	cache_read_tokens INTEGER,
	cache_creation_tokens INTEGER,
	cost_usd REAL
);
CREATE TABLE IF NOT EXISTS auto_run_sessions (
	id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL,
	agent_type TEXT NOT NULL,
	document_path TEXT,
	start_time INTEGER NOT NULL,
	duration INTEGER NOT NULL,
	tasks_total INTEGER,
	tasks_completed INTEGER,
	project_path TEXT
);
CREATE TABLE IF NOT EXISTS auto_run_tasks (
	id TEXT PRIMARY KEY,
	auto_run_session_id TEXT NOT NULL,
	session_id TEXT NOT NULL,
	agent_type TEXT NOT NULL,
	task_index INTEGER NOT NULL,
	task_content TEXT,
	start_time INTEGER NOT NULL,
	duration INTEGER NOT NULL,
	success INTEGER NOT NULL
);
`;

// ---------------------------------------------------------------------------
// SQLite Seeder Helpers
// ---------------------------------------------------------------------------

export interface SeedDbOptions {
	journalMode?: 'WAL' | 'DELETE';
	userVersion?: number;
	extraDdl?: string;
	seed?: (db: SqliteLikeDb) => void;
	/** Leave the handle open and return it (caller must close). Default: false (closes after seeding). */
	keepOpen?: boolean;
	/** Optional DB constructor override (e.g. native `better-sqlite3` for WAL lock contention tests). */
	openDb?: (dbPath: string) => SqliteLikeDb;
}

function openFixtureDb(dbPath: string, openDb?: (dbPath: string) => SqliteLikeDb): SqliteLikeDb {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	return openDb ? openDb(dbPath) : openCrewSqliteDb<SqliteLikeDb>(dbPath);
}

/**
 * Create and seed a Crew ledger SQLite DB (`teams`, `efforts`, `runs`, `persona_run_stats`, ...).
 */
export function seedCrewLedgerDb(
	dbPath: string,
	options: SeedDbOptions & { ddl?: string } = {}
): SqliteLikeDb | void {
	const db = openFixtureDb(dbPath, options.openDb);
	if (options.journalMode) db.pragma(`journal_mode = ${options.journalMode}`);
	if (options.userVersion !== undefined) db.pragma(`user_version = ${options.userVersion}`);
	db.exec(options.ddl ?? CREW_LEDGER_FULL_DDL);
	if (options.extraDdl) db.exec(options.extraDdl);
	options.seed?.(db);
	if (options.keepOpen) return db;
	db.close();
}

/**
 * Create and seed a `.crew/wave-telemetry.db` SQLite fixture.
 */
export function seedWaveTelemetryDb(
	dbPath: string,
	options: SeedDbOptions & { includeDefaultRow?: boolean } = {}
): SqliteLikeDb | void {
	const db = openFixtureDb(dbPath, options.openDb);
	if (options.journalMode) db.pragma(`journal_mode = ${options.journalMode}`);
	db.exec(WAVE_TELEMETRY_DDL);
	if (options.extraDdl) db.exec(options.extraDdl);
	if (options.includeDefaultRow) {
		db.prepare(
			`INSERT INTO wave_events VALUES (
				'2026-12-07T03:00:00.000Z', 'maestro-crew-plugin', 1, 'slice-a', 'neckbeard', 'build',
				'edgelord-verifier', 'claude-sonnet', 'claude-opus', 4500, 0, 'pass',
				3000, 1200, 8000, 0.42, 3
			)`
		).run();
	}
	options.seed?.(db);
	if (options.keepOpen) return db;
	db.close();
}

/**
 * Create and seed a `crew-hq.sqlite` model efficacy DB (`model_runs` + optional `sessions_cache`).
 */
export function seedModelRunsTable(
	dbPath: string,
	options: SeedDbOptions & { schema?: 'extended37' | 'legacy26' } = {}
): SqliteLikeDb | void {
	const db = openFixtureDb(dbPath, options.openDb);
	if (options.journalMode) db.pragma(`journal_mode = ${options.journalMode}`);
	db.exec(options.schema === 'legacy26' ? MODEL_RUNS_LEGACY_26_DDL : MODEL_RUNS_EXTENDED_37_DDL);
	if (options.extraDdl) db.exec(options.extraDdl);
	options.seed?.(db);
	if (options.keepOpen) return db;
	db.close();
}

/**
 * Create and seed a Maestro stats SQLite DB (`query_events`, `auto_run_sessions`, `auto_run_tasks`).
 */
export function seedMaestroStatsDb(
	dbPath: string,
	options: SeedDbOptions = {}
): SqliteLikeDb | void {
	const db = openFixtureDb(dbPath, options.openDb);
	if (options.journalMode) db.pragma(`journal_mode = ${options.journalMode}`);
	db.exec(MAESTRO_STATS_DDL);
	if (options.extraDdl) db.exec(options.extraDdl);
	options.seed?.(db);
	if (options.keepOpen) return db;
	db.close();
}

// ---------------------------------------------------------------------------
// Shared Pure-Data Snapshot Builders
// ---------------------------------------------------------------------------

export function makeLedgerEffort(
	overrides: Partial<CrewLedgerEffortRow> = {},
	nowMs = 1_750_000_000_000
): CrewLedgerEffortRow {
	return {
		effortId: 'eff-1',
		title: 'Core Effort',
		domain: 'eng',
		status: 'active',
		northStar: 'Deliver cleanly',
		workspaceLabel: 'maestro-app',
		workspaceHash: 'ws-1',
		budgetCapUsd: 200,
		spentUsd: 40,
		tokensInput: 100_000,
		tokensOutput: 20_000,
		tokensCacheRead: 500_000,
		cacheSavingsUsd: 35,
		verifiedValueVv: 150,
		activePersona: 'edgelord',
		activeHarness: 'claude',
		latestReleaseVersion: null,
		latestReleaseVerdict: null,
		teamId: null,
		enclaveId: null,
		createdAtMs: nowMs - 100_000,
		updatedAtMs: nowMs - 1_000,
		...overrides,
	};
}

export function makeLedgerStat(
	overrides: Partial<CrewLedgerPersonaStatRow> = {},
	nowMs = 1_750_000_000_000
): CrewLedgerPersonaStatRow {
	return {
		statId: 1,
		idempotencyKey: null,
		effortId: 'eff-1',
		runId: null,
		personaId: 'edgelord',
		harnessType: 'claude',
		milestoneId: null,
		currentFocus: 'Audit slice',
		sliceId: 'slice-1',
		workflowMode: 'standard',
		tokensInput: 10_000,
		tokensOutput: 5_000,
		tokensCacheRead: 90_000,
		tokensCacheWrite: 0,
		costUsd: 1.25,
		cacheSavingsUsd: 1.5,
		durationMs: 5_000,
		latencyP95Ms: null,
		rawVerifiedValueVv: 12,
		effectiveVerifiedValueVv: 12,
		acceptedBy: 'executive',
		gatePassed: true,
		isRetryChurn: false,
		bloatCutUsd: 0,
		slicesVerified: 0,
		frictionRemoved: 0,
		vectorsBlocked: 0,
		openCriticalRisks: 0,
		createdAtMs: nowMs - 50_000,
		...overrides,
	};
}

export function makeLedgerSnapshot(
	stats: CrewLedgerPersonaStatRow[],
	efforts: CrewLedgerEffortRow[] = [makeLedgerEffort()],
	teams: CrewLedgerTeamRow[] = [],
	nowMs = 1_750_000_000_000
): CrewLedgerSnapshot {
	return {
		ledgerStatus: 'connected',
		userVersion: 12,
		activeEnclaveId: null,
		regulatedEffortsWithheldCount: 0,
		teams,
		efforts,
		runs: [],
		personaRunStats: stats,
		fastRuns: [],
		teamContributions: [],
		canonDecisions: [],
		effortReleases: [],
		harnessSessionsCache: [],
		queriedAtMs: nowMs,
	};
}
