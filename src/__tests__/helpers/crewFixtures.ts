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
import type { CrewLocalPersonaRunRow } from '../../main/crew/crew-cache-db';
import type {
	CrewLedgerEffortRow,
	CrewLedgerPersonaStatRow,
	CrewLedgerRunRow,
	CrewLedgerSnapshot,
	CrewLedgerTeamRow,
} from '../../main/crew/crew-ledger-types';
import type {
	TierCAttributedTurn,
	TierCStatsSnapshot,
} from '../../main/crew/ingestors/maestro-session-tap';
import type { CrewWaveTelemetryEvent } from '../../main/crew/ingestors/wave-telemetry-reader';
import type { CrewExecFileRequest, CrewExecFileResult } from '../../main/crew/subprocess-runner';
import {
	CREW_REGULATED_COMPLIANCE_POSTURES,
	isRegulatedEnclaveValues,
} from '../../shared/crew/constants';
import type {
	CrewGraphModel,
	CrewModelRunRecord,
	CrewPushbackItem,
	CrewTaskSession,
} from '../../shared/crew/types';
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

export const fastSetupCommandRunner = async (
	req: CrewExecFileRequest
): Promise<CrewExecFileResult> => {
	if (req.command === 'git') return { exitCode: 0, stdout: 'git version 2.43.0\n', stderr: '' };
	if (req.command === 'node') return { exitCode: 0, stdout: 'v22.11.0\n', stderr: '' };
	return { exitCode: 1, stdout: '', stderr: 'not installed' };
};

export function makeExecutableFile(filePath: string): void {
	if (process.platform === 'win32') {
		fs.writeFileSync(filePath, 'MZ', 'utf8');
	} else {
		fs.writeFileSync(filePath, '#!/bin/sh\necho "{}"\n', { mode: 0o755 });
		fs.chmodSync(filePath, 0o755);
	}
}

export interface BoardPostSpec {
	num?: number;
	from: string;
	to: string;
	body: string;
	ts?: number;
}

export function formatBoardMd(
	slug: string,
	posts: readonly BoardPostSpec[],
	opts: { closeTag?: boolean } = {}
): string {
	const lines = [`<!-- crew-board:v1 flashmob=${slug} -->`];
	posts.forEach((p, idx) => {
		const tsAttr = p.ts !== undefined ? ` ts=${p.ts}` : '';
		lines.push(
			`<!-- post ${p.num ?? idx + 1} from=${p.from} to=${p.to}${tsAttr} -->`,
			p.body,
			'<!-- /post -->'
		);
	});
	if (opts.closeTag) lines.push('<!-- /crew-board -->');
	return lines.join('\n');
}

export function writeFlashmobBoard(
	wsRoot: string,
	slug: string,
	posts: readonly BoardPostSpec[],
	opts: { closeTag?: boolean; plan?: Record<string, unknown>; mtimeMs?: number } = {}
): string {
	const dir = path.join(wsRoot, '.crew', 'flashmob', slug);
	fs.mkdirSync(dir, { recursive: true });
	if (opts.plan) {
		fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify(opts.plan), 'utf8');
	}
	const boardPath = path.join(dir, 'board.md');
	fs.writeFileSync(boardPath, formatBoardMd(slug, posts, opts), 'utf8');
	if (opts.mtimeMs !== undefined) {
		const d = new Date(opts.mtimeMs);
		fs.utimesSync(boardPath, d, d);
	}
	return boardPath;
}

export interface SimpleLedgerSeed {
	teams?: Array<[string, string, string, string | null, string?]>;
	efforts?: Array<{
		effortId: string;
		teamId: string | null;
		title: string;
		domain?: string;
		workspaceLabel: string;
		workspaceHash: string;
		enclaveId?: string | null;
		compliancePosture?: string | null;
		activePersona?: string | null;
		updatedAtMs: number;
	}>;
	runs?: Array<[string, string, string, string, number, number]>;
	stats?: Array<{
		statId: number;
		runId: string | null;
		effortId: string;
		personaId: string;
		workflowMode?: string;
		acceptedBy?: string | null;
		gatePassed?: number;
		isRetryChurn?: number;
		vv: number;
		tokensInput?: number;
		tokensOutput?: number;
		tokensCacheRead?: number;
		tokensCacheWrite?: number;
		costUsd?: number;
		createdAtMs: number;
	}>;
}

export function buildLedgerResolver(
	data: SimpleLedgerSeed
): (requestedEnclaveId: string | null) => CrewLedgerSnapshot {
	const teamMetaById = new Map<string, { row: CrewLedgerTeamRow; wsHash: string | null }>();
	for (const [teamId, displayName, posture, enclaveId, wsHash] of data.teams ?? []) {
		const isRegulated =
			isRegulatedEnclaveValues(posture, enclaveId, { posturePresent: true }) ||
			CREW_REGULATED_COMPLIANCE_POSTURES.has(posture.toLowerCase());
		teamMetaById.set(teamId, {
			row: {
				teamId,
				displayName,
				compliancePosture: posture,
				enclaveId,
				isRegulated,
				memberPersonaIds: [],
			},
			wsHash: wsHash ?? null,
		});
	}
	return (requestedEnclaveId: string | null): CrewLedgerSnapshot => {
		const normalizedEnclave = requestedEnclaveId?.trim() || null;
		const teams: CrewLedgerTeamRow[] = [];
		const efforts: CrewLedgerEffortRow[] = [];
		const allowedEffortIds = new Set<string>();
		const withheldHashes = new Set<string>();
		let withheldCount = 0;

		for (const { row, wsHash } of teamMetaById.values()) {
			const match =
				normalizedEnclave === null ? !row.isRegulated : row.enclaveId === normalizedEnclave;
			if (match) teams.push(row);
			else if (normalizedEnclave === null && row.isRegulated && wsHash) withheldHashes.add(wsHash);
		}
		for (const e of data.efforts ?? []) {
			const team = e.teamId ? teamMetaById.get(e.teamId)?.row : undefined;
			const effEnclave = e.enclaveId ?? team?.enclaveId ?? null;
			const effPosture = e.compliancePosture ?? team?.compliancePosture ?? 'commercial';
			const isRegulated =
				(team?.isRegulated ?? false) ||
				isRegulatedEnclaveValues(effPosture, effEnclave, { posturePresent: true });
			const match = normalizedEnclave === null ? !isRegulated : effEnclave === normalizedEnclave;
			if (!match) {
				if (normalizedEnclave === null && isRegulated) {
					withheldCount += 1;
					if (e.workspaceHash) withheldHashes.add(e.workspaceHash);
				}
				continue;
			}
			allowedEffortIds.add(e.effortId);
			efforts.push(
				makeLedgerEffort({
					effortId: e.effortId,
					title: e.title,
					domain: e.domain ?? 'dev',
					northStar: 'ship',
					workspaceLabel: e.workspaceLabel,
					workspaceHash: e.workspaceHash,
					workspaceHashResolved: Boolean(e.workspaceHash),
					budgetCapUsd: null,
					spentUsd: null,
					tokensInput: 0,
					tokensOutput: 0,
					tokensCacheRead: 0,
					cacheSavingsUsd: null,
					verifiedValueVv: 0,
					activePersona: e.activePersona ?? null,
					teamId: e.teamId,
					enclaveId: effEnclave,
					createdAtMs: e.updatedAtMs - 60_000,
					updatedAtMs: e.updatedAtMs,
				})
			);
		}
		const runs: CrewLedgerRunRow[] = [];
		for (const [runId, effortId, personaId, mode, startMs, endMs] of data.runs ?? []) {
			if (!allowedEffortIds.has(effortId)) continue;
			runs.push(
				makeLedgerRun({
					runId,
					effortId,
					personaId,
					sliceId: null,
					startedAtMs: startMs,
					endedAtMs: endMs,
					workflowMode: mode === 'fast' ? 'fast' : 'standard',
				})
			);
		}
		const personaRunStats: CrewLedgerPersonaStatRow[] = [];
		for (const s of data.stats ?? []) {
			if (!allowedEffortIds.has(s.effortId)) continue;
			const gatePassed = (s.gatePassed ?? 1) === 1;
			const isRetryChurn = (s.isRetryChurn ?? 0) === 1;
			const workflowMode = s.workflowMode === 'fast' ? 'fast' : 'standard';
			const acceptedBy = (s.acceptedBy ?? 'rainmaker') as CrewLedgerPersonaStatRow['acceptedBy'];
			const effectiveVv =
				gatePassed && !isRetryChurn && workflowMode === 'standard' && acceptedBy ? s.vv : 0;
			personaRunStats.push(
				makeLedgerStat({
					statId: s.statId,
					effortId: s.effortId,
					runId: s.runId,
					personaId: s.personaId,
					currentFocus: '',
					sliceId: null,
					workflowMode,
					tokensInput: s.tokensInput ?? 1000,
					tokensOutput: s.tokensOutput ?? 500,
					tokensCacheRead: s.tokensCacheRead ?? 0,
					tokensCacheWrite: s.tokensCacheWrite ?? 0,
					costUsd: s.costUsd ?? 0.25,
					cacheSavingsUsd: 0,
					durationMs: 50_000,
					rawVerifiedValueVv: s.vv,
					effectiveVerifiedValueVv: effectiveVv,
					acceptedBy,
					gatePassed,
					isRetryChurn,
					slicesVerified: gatePassed ? 1 : 0,
					createdAtMs: s.createdAtMs,
				})
			);
		}
		return {
			...makeLedgerSnapshot(personaRunStats, efforts, teams, Date.now()),
			activeEnclaveId: normalizedEnclave,
			regulatedEffortsWithheldCount: withheldCount,
			withheldRegulatedWorkspaceHashes: Array.from(withheldHashes),
			runs,
		};
	};
}

export function makeLedgerRun(
	overrides: Partial<CrewLedgerRunRow> = {},
	nowMs = 1_750_000_000_000
): CrewLedgerRunRow {
	return {
		runId: 'run-1',
		effortId: 'eff-1',
		personaId: 'neckbeard',
		harnessType: 'claude',
		harnessSessionRef: null,
		sliceId: 'slice-1',
		status: 'completed',
		startedAtMs: nowMs - 60_000,
		endedAtMs: nowMs - 10_000,
		exitCode: 0,
		workflowMode: 'standard',
		...overrides,
	};
}

export function makeLedgerTeam(overrides: Partial<CrewLedgerTeamRow> = {}): CrewLedgerTeamRow {
	return {
		teamId: 'team-comm',
		displayName: 'Core',
		compliancePosture: 'commercial',
		enclaveId: null,
		isRegulated: false,
		memberPersonaIds: [],
		...overrides,
	};
}

export function makeLocalPersonaRun(
	overrides: Partial<CrewLocalPersonaRunRow> = {},
	nowMs = 1_750_000_000_000
): CrewLocalPersonaRunRow {
	return {
		localRunId: 'tierB:board:proj-a:slug-1:p1:neckbeard',
		taskId: 'proj-a:slug-1',
		idempotencyKey: overrides.localRunId ?? 'tierB:board:proj-a:slug-1:p1:neckbeard',
		personaId: 'neckbeard',
		enclaveId: null,
		workspaceHash: 'proj-a',
		workspaceLabel: 'Project Alpha',
		effortId: 'flashmob:slug-1',
		effortLabel: 'Auth Hardening',
		flashmobSlug: 'slug-1',
		sliceId: 'auth',
		summary: 'Hardened slice',
		sourceTier: 'B',
		workflowMode: 'standard',
		acceptedBy: 'rainmaker',
		tokensInput: 4000,
		tokensOutput: 1200,
		tokensCacheRead: 0,
		tokensCacheWrite: 0,
		costUsd: 0.04,
		durationMs: 12_000,
		verifiedValueVv: 4.5,
		gatePassed: true,
		isRetryChurn: false,
		bloatCutUsd: 0,
		slicesVerified: 1,
		frictionRemoved: 0,
		vectorsBlocked: 0,
		invariantsLocked: 0,
		rootCausesResolved: 0,
		liveGlassProofs: 0,
		openCriticalRisks: 0,
		receiptsJson: '[]',
		createdAtMs: nowMs,
		...overrides,
	};
}

export function makeWaveEvent(
	overrides: Partial<CrewWaveTelemetryEvent> = {},
	nowMs = 1_750_000_000_000
): CrewWaveTelemetryEvent {
	return {
		recordedAtMs: nowMs - 5_000,
		flashmobSlug: 'fm-1',
		waveNumber: 1,
		sliceId: 'slice-1',
		personaId: 'neckbeard',
		lane: 'build',
		checkerHandle: 'edgelord',
		workerModelFamily: 'claude-3-7',
		checkerModelFamily: 'gpt-5',
		latencyMs: 5_000,
		retryCount: 0,
		checkerVerdict: 'pass',
		tokensInput: 8_000,
		tokensOutput: 2_000,
		tokensCacheRead: 0,
		estimatedCostUsd: 1.0,
		filesOwnedCount: 2,
		...overrides,
	};
}

export function makeModelRun(overrides: Partial<CrewModelRunRecord> = {}): CrewModelRunRecord {
	const recordedAt = overrides.recordedAt ?? '2026-12-10T10:00:00.000Z';
	return {
		runId: overrides.runId ?? `mr-${Math.random().toString(36).slice(2, 10)}`,
		recordedAt,
		recordedAtMs: overrides.recordedAtMs ?? Date.parse(recordedAt),
		modelId: 'claude-sonnet-4-6',
		modelFamily: 'claude-sonnet',
		modelVersion: '4.6',
		provider: 'anthropic',
		tier: 'frontier',
		harness: 'claude',
		taskType: 'single-slice-bugfix',
		topology: 'single-freehand',
		promptWeight: 'lean',
		sliceCount: 1,
		success: true,
		firstPass: true,
		score: 98,
		checksPassed: 8,
		checksTotal: 8,
		vvu: 2.0,
		retries: 0,
		rejections: 0,
		wallClockMs: 60_000,
		inputTokens: 20_000,
		outputTokens: 4_000,
		cachedTokens: 10_000,
		costUsd: 0.25,
		notes: 'clean run',
		pricingKnown: true,
		tokensKnown: true,
		outcome: 'passed',
		timedOut: false,
		failureReason: '',
		taskLabel: '',
		benchmarkId: '',
		personaId: 'neckbeard',
		lane: 'implement',
		modelFallback: false,
		workDomain: 'software-dev',
		...overrides,
	};
}

export function makeEmptyMaestroStats(
	overrides: Partial<TierCStatsSnapshot> = {}
): TierCStatsSnapshot {
	return {
		status: 'ok',
		attributedTurns: [],
		unattributed: {
			bucket: 'unattributed_direct_harness',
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
		...overrides,
	};
}

export function makeAttributedTurn(
	overrides: Partial<TierCAttributedTurn> = {},
	nowMs = 1_700_000_050_000
): TierCAttributedTurn {
	return {
		maestroTurnKey: 'maestro::sess-1::q1',
		queryEventId: 'q1',
		sessionId: 'sess-1',
		tabId: 'tab-1',
		workspaceHash: 'ws-1',
		workspaceLabel: 'Maestro',
		agentType: 'claude',
		source: 'user',
		personaId: 'neckbeard',
		attributionId: 'attr-1',
		attributionSource: 'slash_command',
		sourceTier: 'C',
		vvLabel: 'Unverified / Pending Gate',
		verifiedValueVv: 0,
		gatePassed: false,
		acceptedBy: null,
		startTimeMs: nowMs,
		durationMs: 3200,
		tokensInput: 10_000,
		tokensOutput: 2_000,
		tokensCacheRead: 5_000,
		tokensCacheWrite: 1_000,
		costUsd: 0.42,
		isPriced: true,
		...overrides,
	};
}

export function makeCrewTaskSession(
	overrides: Partial<CrewTaskSession> = {},
	nowMs = Date.UTC(2026, 11, 7, 15, 0, 0)
): CrewTaskSession {
	const day = 86_400_000;
	return {
		taskId: 'task-pass-01',
		workspaceHash: 'ws-alpha',
		workspaceLabel: 'maestro-app',
		maestroSessionId: 'session-1',
		maestroTabId: 'tab-1',
		flashmobSlug: 'phase-8-build',
		effortId: 'effort-1',
		provenance: 'merged',
		title: 'Ship Auth Hardening',
		promptPreview: 'Harden auth flow',
		status: 'completed',
		progressPct: 100,
		engagedPersonaIds: ['propellerhead', 'neckbeard', 'edgelord'],
		hiredPersonaIds: ['propellerhead', 'neckbeard', 'edgelord'],
		tokensInput: 20_000,
		tokensOutput: 8_000,
		tokensCacheRead: 5_000,
		tokensCacheWrite: 2_000,
		costUsd: 0.42,
		vvProduced: 18,
		startedAtMs: nowMs - 2 * day,
		updatedAtMs: nowMs - day,
		endedAtMs: nowMs - day,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		gateLedgerBadge: 'BULLETPROOF',
		...overrides,
	};
}

export function makeCrewGraphModel(
	overrides: Partial<CrewGraphModel> = {},
	nowMs = Date.UTC(2026, 11, 7, 15, 0, 0)
): CrewGraphModel {
	const day = 86_400_000;
	return {
		taskId: 'task-pass-01',
		revision: 3,
		generatedAtMs: nowMs - day,
		overallProgressPct: 100,
		activePhaseLabel: 'Completed',
		atStep: null,
		totalSteps: 4,
		boardAuditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
		segments: [],
		nodes: [
			{
				id: 'arch-worker',
				personaId: 'propellerhead',
				displayName: 'PropellerHead',
				role: 'decompose',
				kind: 'worker',
				status: 'verified',
				progressPct: 100,
				ownedPaths: ['src/auth/policy.ts'],
				checksHandles: [],
				waveNumber: 1,
				layer: 1,
				laneIndex: 0,
				tokensTotal: 10_000,
				costUsd: 0.12,
				vvProduced: 6,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: nowMs - day,
				clusterId: null,
			},
			{
				id: 'audit-verifier',
				personaId: 'edgelord',
				displayName: 'EdgeLord',
				role: 'audit',
				kind: 'verifier',
				status: 'verified',
				progressPct: 100,
				ownedPaths: [],
				checksHandles: ['arch-worker'],
				waveNumber: 2,
				layer: 2,
				laneIndex: 0,
				tokensTotal: 8_000,
				costUsd: 0.1,
				vvProduced: 6,
				reviewRounds: 1,
				maxReviewRounds: 3,
				lastActivityAtMs: nowMs - day,
				clusterId: null,
			},
		],
		edges: [
			{
				id: 'e-1',
				fromNodeId: 'arch-worker',
				toNodeId: 'audit-verifier',
				kind: 'depends_on',
				label: 'verify',
				active: false,
				postNumber: 2,
				timestampMs: nowMs - day,
			},
		],
		sequenceSteps: [],
		overflowClusters: [],
		truncated: { nodesOmitted: 0, edgesOmitted: 0, stepsOmitted: 0 },
		boardParseWarning: null,
		...overrides,
	};
}

export function makePushbackCard(
	overrides: Partial<CrewPushbackItem> = {},
	nowMs = 1_700_000_000_000
): CrewPushbackItem {
	return {
		pushbackId: 'PB-1',
		taskId: 'task-1',
		effortId: 'EFF-1',
		workspaceHash: 'ws-alpha',
		workspaceLabel: 'maestro',
		personaId: 'edgelord',
		severity: 'critical',
		safeGateHardBlock: false,
		title: 'Pushback Title',
		askSummary: 'Needs decision',
		recommendedCall: 'Approve',
		status: 'open',
		resolutionReason: null,
		resolutionSource: null,
		createdAtMs: nowMs,
		resolvedAtMs: null,
		...overrides,
	};
}
