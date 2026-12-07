/**
 * Maestro-owned local SQLite cache database (`<userData>/crew-cache.sqlite`).
 *
 * 100% Electron-free so both the Electron main process and `maestro-cli` share
 * the exact same storage layer.
 *
 * Security & Accounting Invariants:
 * - RW WAL mode with `0o600` POSIX permissions and corruption backup/recovery.
 * - Never touches or mutates Crew's external `ledger.db` or `.local/wave-telemetry.sqlite`.
 * - Zero `workspace_root_canonical` columns anywhere (INV-13).
 * - Hard `INV-CREW-FUN-01` schema isolation: `crew_commendations` and `crew_banter_history`
 *   have zero foreign-key or rollup coupling into VV / run tables.
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import type {
	CrewAcceptanceAuthority,
	CrewBanterKind,
	CrewBanterLevel,
	CrewContributionHorizon,
	CrewDataProvenance,
	CrewWindowMode,
} from '../../shared/crew/types';
import { isSqliteCorruptionError } from '../../shared/sqliteErrors';
import { resolveUserDataDir } from '../../shared/userDataDir';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CREW_CACHE_DB_FILENAME = 'crew-cache.sqlite';
export const CREW_CACHE_SCHEMA_VERSION = 1;
const CREW_CACHE_BUSY_TIMEOUT_MS = 3000;

// ---------------------------------------------------------------------------
// Row Types
// ---------------------------------------------------------------------------

export interface CrewCacheInitInfo {
	dbPath: string;
	schemaVersion: number;
	wasRecoveredFromCorruption: boolean;
	corruptedBackupPath: string | null;
}

export interface CrewTaskSessionRow {
	taskId: string;
	workspaceHash: string;
	workspaceLabel: string;
	maestroSessionId: string | null;
	maestroTabId: string | null;
	flashmobSlug: string | null;
	effortId: string | null;
	sourceKind: CrewDataProvenance;
	title: string;
	promptPreview: string;
	status: 'queued' | 'running' | 'waiting_review' | 'completed' | 'blocked' | 'failed';
	progressPct: number;
	engagedPersonasJson: string;
	graphSnapshotJson: string;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	vvProduced: number;
	startedAtMs: number;
	updatedAtMs: number;
	endedAtMs: number | null;
}

export interface CrewLocalPersonaRunRow {
	localRunId: string;
	taskId: string | null;
	idempotencyKey: string | null;
	personaId: string;
	workspaceHash: string;
	workspaceLabel: string;
	effortId: string | null;
	effortLabel: string;
	flashmobSlug: string | null;
	sliceId: string | null;
	summary: string;
	sourceTier: 'A' | 'B' | 'C';
	workflowMode: 'standard' | 'fast';
	acceptedBy: CrewAcceptanceAuthority | null;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	durationMs: number;
	verifiedValueVv: number;
	gatePassed: boolean;
	isRetryChurn: boolean;
	bloatCutUsd: number;
	slicesVerified: number;
	frictionRemoved: number;
	vectorsBlocked: number;
	invariantsLocked: number;
	rootCausesResolved: number;
	liveGlassProofs: number;
	openCriticalRisks: number;
	receiptsJson: string;
	createdAtMs: number;
}

export interface CrewSessionAttributionRow {
	attributionId: string;
	sessionId: string;
	tabId: string | null;
	workspaceHash: string;
	personaId: string;
	source: 'slash_command' | 'wire_envelope' | 'git_trailer' | 'manual_hire' | 'flashmob';
	effectiveFromMs: number;
	effectiveToMs: number | null;
	createdAtMs: number;
}

export interface CrewHighlightCacheRow {
	personaId: string;
	horizon: CrewContributionHorizon;
	windowMode: CrewWindowMode;
	workspaceScope: string;
	windowKey: string;
	fingerprintHash: string;
	rubricVersion: number;
	deterministicPayloadJson: string;
	aiNarrativeJson: string | null;
	aiModelUsed: string | null;
	pinned: boolean;
	pinnedCandidateId: string | null;
	computedAtMs: number;
}

export interface CrewRosterPrefRow {
	scopeKey: string;
	personaId: string;
	hired: boolean;
	alterEgoId: string | null;
	nickname: string | null;
	banterLevel: CrewBanterLevel;
	updatedAtMs: number;
}

/** Isolated INV-CREW-FUN-01 social commendation row (zero VV coupling). */
export interface CrewCommendationRow {
	commendationId: string;
	personaId: string;
	workspaceHash: string | null;
	taskId: string | null;
	note: string;
	stampLabel: string | null;
	nonVvBadge: true;
	createdAtMs: number;
}

/** Isolated INV-CREW-FUN-01 banter history row (zero VV coupling). */
export interface CrewBanterHistoryRow {
	banterId: string;
	personaId: string;
	alterEgoId: string | null;
	kind: CrewBanterKind;
	mode: 'deterministic' | 'ai_spiced';
	promptLabel: string;
	reply: string;
	receiptRefsJson: string;
	nonVvBadge: true;
	createdAtMs: number;
}

// ---------------------------------------------------------------------------
// Schema Migrations
// ---------------------------------------------------------------------------

interface CrewMigration {
	version: number;
	description: string;
	sql: string;
}

const CREW_CACHE_MIGRATIONS: readonly CrewMigration[] = [
	{
		version: 1,
		description:
			'Initial Crew cache schema: tasks, local persona runs, session attributions, 5-horizon highlights, roster prefs, and isolated INV-CREW-FUN-01 social tables',
		sql: `
CREATE TABLE IF NOT EXISTS _meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS _migrations (
	version INTEGER PRIMARY KEY,
	description TEXT NOT NULL,
	applied_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS crew_task_sessions (
	task_id TEXT PRIMARY KEY,
	workspace_hash TEXT NOT NULL,
	workspace_label TEXT NOT NULL,
	maestro_session_id TEXT,
	maestro_tab_id TEXT,
	flashmob_slug TEXT,
	effort_id TEXT,
	source_kind TEXT NOT NULL CHECK (source_kind IN ('crew_ledger', 'flashmob_telemetry', 'maestro_live', 'merged')),
	title TEXT NOT NULL,
	prompt_preview TEXT NOT NULL DEFAULT '',
	status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'waiting_review', 'completed', 'blocked', 'failed')),
	progress_pct REAL NOT NULL DEFAULT 0.0 CHECK (progress_pct >= 0.0 AND progress_pct <= 100.0),
	engaged_personas_json TEXT NOT NULL DEFAULT '[]',
	graph_snapshot_json TEXT NOT NULL DEFAULT '{}',
	tokens_input INTEGER NOT NULL DEFAULT 0,
	tokens_output INTEGER NOT NULL DEFAULT 0,
	tokens_cache_read INTEGER NOT NULL DEFAULT 0,
	tokens_cache_write INTEGER NOT NULL DEFAULT 0,
	cost_usd REAL,
	vv_produced REAL NOT NULL DEFAULT 0.0,
	started_at_ms INTEGER NOT NULL,
	updated_at_ms INTEGER NOT NULL,
	ended_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_crew_tasks_updated ON crew_task_sessions(updated_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_crew_tasks_workspace ON crew_task_sessions(workspace_hash, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS crew_persona_runs_local (
	local_run_id TEXT PRIMARY KEY,
	task_id TEXT,
	idempotency_key TEXT,
	persona_id TEXT NOT NULL,
	workspace_hash TEXT NOT NULL,
	workspace_label TEXT NOT NULL DEFAULT '',
	effort_id TEXT,
	effort_label TEXT NOT NULL DEFAULT '',
	flashmob_slug TEXT,
	slice_id TEXT,
	summary TEXT NOT NULL DEFAULT '',
	source_tier TEXT NOT NULL DEFAULT 'C' CHECK (source_tier IN ('A', 'B', 'C')),
	workflow_mode TEXT NOT NULL DEFAULT 'standard' CHECK (workflow_mode IN ('standard', 'fast')),
	accepted_by TEXT CHECK (accepted_by IS NULL OR accepted_by IN ('executive', 'rainmaker')),
	tokens_input INTEGER NOT NULL DEFAULT 0,
	tokens_output INTEGER NOT NULL DEFAULT 0,
	tokens_cache_read INTEGER NOT NULL DEFAULT 0,
	tokens_cache_write INTEGER NOT NULL DEFAULT 0,
	cost_usd REAL,
	duration_ms INTEGER NOT NULL DEFAULT 0,
	verified_value_vv REAL NOT NULL DEFAULT 0.0,
	gate_passed INTEGER NOT NULL DEFAULT 0 CHECK (gate_passed IN (0, 1)),
	is_retry_churn INTEGER NOT NULL DEFAULT 0 CHECK (is_retry_churn IN (0, 1)),
	bloat_cut_usd REAL NOT NULL DEFAULT 0.0,
	slices_verified INTEGER NOT NULL DEFAULT 0,
	friction_removed INTEGER NOT NULL DEFAULT 0,
	vectors_blocked INTEGER NOT NULL DEFAULT 0,
	invariants_locked INTEGER NOT NULL DEFAULT 0,
	root_causes_resolved INTEGER NOT NULL DEFAULT 0,
	live_glass_proofs INTEGER NOT NULL DEFAULT 0,
	open_critical_risks INTEGER NOT NULL DEFAULT 0,
	receipts_json TEXT NOT NULL DEFAULT '[]',
	created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_local_runs_persona_time ON crew_persona_runs_local(persona_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_crew_local_runs_workspace ON crew_persona_runs_local(workspace_hash, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_crew_local_runs_idempotency ON crew_persona_runs_local(idempotency_key);

CREATE TABLE IF NOT EXISTS crew_session_attributions (
	attribution_id TEXT PRIMARY KEY,
	session_id TEXT NOT NULL,
	tab_id TEXT,
	workspace_hash TEXT NOT NULL,
	persona_id TEXT NOT NULL,
	source TEXT NOT NULL CHECK (source IN ('slash_command', 'wire_envelope', 'git_trailer', 'manual_hire', 'flashmob')),
	effective_from_ms INTEGER NOT NULL,
	effective_to_ms INTEGER,
	created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_attr_session_time ON crew_session_attributions(session_id, effective_from_ms DESC);
CREATE INDEX IF NOT EXISTS idx_crew_attr_persona ON crew_session_attributions(persona_id, effective_from_ms DESC);

CREATE TABLE IF NOT EXISTS crew_highlight_cache (
	persona_id TEXT NOT NULL,
	horizon TEXT NOT NULL CHECK (horizon IN ('day', 'week', 'month', 'quarter', 'year')),
	window_mode TEXT NOT NULL DEFAULT 'rolling' CHECK (window_mode IN ('rolling', 'calendar')),
	workspace_scope TEXT NOT NULL DEFAULT 'all',
	window_key TEXT NOT NULL,
	fingerprint_hash TEXT NOT NULL,
	rubric_version INTEGER NOT NULL DEFAULT 1,
	deterministic_payload_json TEXT NOT NULL,
	ai_narrative_json TEXT,
	ai_model_used TEXT,
	pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
	pinned_candidate_id TEXT,
	computed_at_ms INTEGER NOT NULL,
	PRIMARY KEY (persona_id, horizon, window_mode, workspace_scope, window_key)
);
CREATE INDEX IF NOT EXISTS idx_crew_highlight_lookup ON crew_highlight_cache(persona_id, horizon, computed_at_ms DESC);

CREATE TABLE IF NOT EXISTS crew_roster_prefs (
	scope_key TEXT NOT NULL,
	persona_id TEXT NOT NULL,
	hired INTEGER NOT NULL DEFAULT 1 CHECK (hired IN (0, 1)),
	alter_ego_id TEXT,
	nickname TEXT,
	banter_level TEXT NOT NULL DEFAULT 'playful' CHECK (banter_level IN ('off', 'playful', 'unhinged-lite')),
	updated_at_ms INTEGER NOT NULL,
	PRIMARY KEY (scope_key, persona_id)
);

-- INV-CREW-FUN-01: Strictly isolated social tables with ZERO foreign-key coupling into VV tables.
CREATE TABLE IF NOT EXISTS crew_commendations (
	commendation_id TEXT PRIMARY KEY,
	persona_id TEXT NOT NULL,
	workspace_hash TEXT,
	task_id TEXT,
	note TEXT NOT NULL,
	stamp_label TEXT,
	non_vv_badge INTEGER NOT NULL DEFAULT 1 CHECK (non_vv_badge = 1),
	created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_commendations_persona ON crew_commendations(persona_id, created_at_ms DESC);

CREATE TABLE IF NOT EXISTS crew_banter_history (
	banter_id TEXT PRIMARY KEY,
	persona_id TEXT NOT NULL,
	alter_ego_id TEXT,
	kind TEXT NOT NULL CHECK (kind IN ('poke', 'roast', 'hype', 'pip', 'watercooler')),
	mode TEXT NOT NULL CHECK (mode IN ('deterministic', 'ai_spiced')),
	prompt_label TEXT NOT NULL DEFAULT '',
	reply TEXT NOT NULL,
	receipt_refs_json TEXT NOT NULL DEFAULT '[]',
	non_vv_badge INTEGER NOT NULL DEFAULT 1 CHECK (non_vv_badge = 1),
	created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_banter_persona_time ON crew_banter_history(persona_id, created_at_ms DESC);
`,
	},
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function applySecureFilePermissions(dbPath: string): void {
	if (process.platform === 'win32') return;
	for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
		try {
			if (fs.existsSync(candidate)) {
				fs.chmodSync(candidate, 0o600);
			}
		} catch {
			// Best-effort POSIX permission hardening
		}
	}
}

function quarantineCorruptCacheFile(dbPath: string): string | null {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const backupPath = `${dbPath}.corrupt-${stamp}`;
	try {
		if (fs.existsSync(dbPath)) {
			fs.renameSync(dbPath, backupPath);
		}
		for (const suffix of ['-wal', '-shm', '-journal']) {
			const sidecar = `${dbPath}${suffix}`;
			if (fs.existsSync(sidecar)) {
				try {
					fs.unlinkSync(sidecar);
				} catch {
					// Ignore busy/missing sidecars on recovery
				}
			}
		}
		return backupPath;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// CrewCacheDB
// ---------------------------------------------------------------------------

export class CrewCacheDB {
	private db: Database.Database | null = null;
	private readonly dbPath: string;
	private initInfo: CrewCacheInitInfo | null = null;

	constructor(dbPath?: string) {
		this.dbPath = dbPath ?? path.join(resolveUserDataDir(), CREW_CACHE_DB_FILENAME);
	}

	get path(): string {
		return this.dbPath;
	}

	isOpen(): boolean {
		return this.db !== null && this.db.open;
	}

	getInitializationInfo(): CrewCacheInitInfo | null {
		return this.initInfo;
	}

	get database(): Database.Database {
		if (!this.db || !this.db.open) {
			throw new Error('CrewCacheDB is not initialized');
		}
		return this.db;
	}

	/**
	 * Open (or create) `<userData>/crew-cache.sqlite` with RW WAL, `0o600` POSIX
	 * permissions, schema migrations, and automatic corruption backup/recovery.
	 */
	initialize(): CrewCacheInitInfo {
		if (this.db && this.db.open && this.initInfo) {
			return this.initInfo;
		}

		const dir = path.dirname(this.dbPath);
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		}

		let wasRecoveredFromCorruption = false;
		let corruptedBackupPath: string | null = null;

		const openAndConfigure = (): Database.Database => {
			const handle = new Database(this.dbPath, { timeout: CREW_CACHE_BUSY_TIMEOUT_MS });
			handle.pragma(`busy_timeout = ${CREW_CACHE_BUSY_TIMEOUT_MS}`);
			handle.pragma('journal_mode = WAL');
			handle.pragma('foreign_keys = ON');
			const quickCheck = handle.pragma('quick_check', { simple: true }) as string;
			if (quickCheck !== 'ok') {
				handle.close();
				const err = Object.assign(new Error(`SQLite quick_check failed: ${quickCheck}`), {
					code: 'SQLITE_CORRUPT',
				});
				throw err;
			}
			return handle;
		};

		try {
			this.db = openAndConfigure();
		} catch (err) {
			if (!isSqliteCorruptionError(err)) {
				throw err;
			}
			corruptedBackupPath = quarantineCorruptCacheFile(this.dbPath);
			wasRecoveredFromCorruption = true;
			this.db = openAndConfigure();
		}

		const schemaVersion = this.runMigrations(this.db);
		applySecureFilePermissions(this.dbPath);

		this.initInfo = {
			dbPath: this.dbPath,
			schemaVersion,
			wasRecoveredFromCorruption,
			corruptedBackupPath,
		};
		return this.initInfo;
	}

	/** Synchronously close the cache handle (required for zero-leak `stopAll()`). */
	close(): void {
		if (this.db) {
			try {
				if (this.db.open) {
					this.db.close();
				}
			} finally {
				this.db = null;
			}
		}
	}

	getSchemaVersion(): number {
		const row = this.database.prepare('SELECT MAX(version) as version FROM _migrations').get() as
			| { version: number | null }
			| undefined;
		return row?.version ?? 0;
	}

	private runMigrations(db: Database.Database): number {
		db.exec(`
			CREATE TABLE IF NOT EXISTS _migrations (
				version INTEGER PRIMARY KEY,
				description TEXT NOT NULL,
				applied_at_ms INTEGER NOT NULL
			);
		`);

		const appliedRows = db.prepare('SELECT version FROM _migrations').all() as Array<{
			version: number;
		}>;
		const applied = new Set(appliedRows.map((r) => r.version));

		for (const migration of CREW_CACHE_MIGRATIONS) {
			if (applied.has(migration.version)) continue;
			const applyTx = db.transaction(() => {
				db.exec(migration.sql);
				db.prepare(
					'INSERT INTO _migrations (version, description, applied_at_ms) VALUES (?, ?, ?)'
				).run(migration.version, migration.description, Date.now());
				db.prepare(
					'INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
				).run('schema_version', String(migration.version));
			});
			applyTx();
		}

		return this.getSchemaVersion();
	}

	// -----------------------------------------------------------------------
	// Task Sessions
	// -----------------------------------------------------------------------

	upsertTaskSession(row: CrewTaskSessionRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_task_sessions (
					task_id, workspace_hash, workspace_label, maestro_session_id, maestro_tab_id,
					flashmob_slug, effort_id, source_kind, title, prompt_preview, status,
					progress_pct, engaged_personas_json, graph_snapshot_json,
					tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
					cost_usd, vv_produced, started_at_ms, updated_at_ms, ended_at_ms
				) VALUES (
					@taskId, @workspaceHash, @workspaceLabel, @maestroSessionId, @maestroTabId,
					@flashmobSlug, @effortId, @sourceKind, @title, @promptPreview, @status,
					@progressPct, @engagedPersonasJson, @graphSnapshotJson,
					@tokensInput, @tokensOutput, @tokensCacheRead, @tokensCacheWrite,
					@costUsd, @vvProduced, @startedAtMs, @updatedAtMs, @endedAtMs
				)
				ON CONFLICT(task_id) DO UPDATE SET
					workspace_hash = excluded.workspace_hash,
					workspace_label = excluded.workspace_label,
					maestro_session_id = excluded.maestro_session_id,
					maestro_tab_id = excluded.maestro_tab_id,
					flashmob_slug = excluded.flashmob_slug,
					effort_id = excluded.effort_id,
					source_kind = excluded.source_kind,
					title = excluded.title,
					prompt_preview = excluded.prompt_preview,
					status = excluded.status,
					progress_pct = excluded.progress_pct,
					engaged_personas_json = excluded.engaged_personas_json,
					graph_snapshot_json = excluded.graph_snapshot_json,
					tokens_input = excluded.tokens_input,
					tokens_output = excluded.tokens_output,
					tokens_cache_read = excluded.tokens_cache_read,
					tokens_cache_write = excluded.tokens_cache_write,
					cost_usd = excluded.cost_usd,
					vv_produced = excluded.vv_produced,
					updated_at_ms = excluded.updated_at_ms,
					ended_at_ms = excluded.ended_at_ms`
			)
			.run(row);
	}

	listTaskSessions(filter: { workspaceHash?: string; limit?: number } = {}): CrewTaskSessionRow[] {
		const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
		const rows = filter.workspaceHash
			? (this.database
					.prepare(
						'SELECT * FROM crew_task_sessions WHERE workspace_hash = ? ORDER BY updated_at_ms DESC LIMIT ?'
					)
					.all(filter.workspaceHash, limit) as Array<Record<string, unknown>>)
			: (this.database
					.prepare('SELECT * FROM crew_task_sessions ORDER BY updated_at_ms DESC LIMIT ?')
					.all(limit) as Array<Record<string, unknown>>);

		return rows.map((r) => ({
			taskId: String(r.task_id),
			workspaceHash: String(r.workspace_hash),
			workspaceLabel: String(r.workspace_label),
			maestroSessionId: r.maestro_session_id === null ? null : String(r.maestro_session_id),
			maestroTabId: r.maestro_tab_id === null ? null : String(r.maestro_tab_id),
			flashmobSlug: r.flashmob_slug === null ? null : String(r.flashmob_slug),
			effortId: r.effort_id === null ? null : String(r.effort_id),
			sourceKind: String(r.source_kind) as CrewDataProvenance,
			title: String(r.title),
			promptPreview: String(r.prompt_preview),
			status: String(r.status) as CrewTaskSessionRow['status'],
			progressPct: Number(r.progress_pct),
			engagedPersonasJson: String(r.engaged_personas_json),
			graphSnapshotJson: String(r.graph_snapshot_json),
			tokensInput: Number(r.tokens_input),
			tokensOutput: Number(r.tokens_output),
			tokensCacheRead: Number(r.tokens_cache_read),
			tokensCacheWrite: Number(r.tokens_cache_write),
			costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
			vvProduced: Number(r.vv_produced),
			startedAtMs: Number(r.started_at_ms),
			updatedAtMs: Number(r.updated_at_ms),
			endedAtMs: r.ended_at_ms === null ? null : Number(r.ended_at_ms),
		}));
	}

	// -----------------------------------------------------------------------
	// Local Persona Runs (`crew_persona_runs_local`)
	// -----------------------------------------------------------------------

	upsertLocalPersonaRun(row: CrewLocalPersonaRunRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_persona_runs_local (
					local_run_id, task_id, idempotency_key, persona_id, workspace_hash, workspace_label,
					effort_id, effort_label, flashmob_slug, slice_id, summary, source_tier, workflow_mode,
					accepted_by, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
					cost_usd, duration_ms, verified_value_vv, gate_passed, is_retry_churn,
					bloat_cut_usd, slices_verified, friction_removed, vectors_blocked,
					invariants_locked, root_causes_resolved, live_glass_proofs, open_critical_risks,
					receipts_json, created_at_ms
				) VALUES (
					@localRunId, @taskId, @idempotencyKey, @personaId, @workspaceHash, @workspaceLabel,
					@effortId, @effortLabel, @flashmobSlug, @sliceId, @summary, @sourceTier, @workflowMode,
					@acceptedBy, @tokensInput, @tokensOutput, @tokensCacheRead, @tokensCacheWrite,
					@costUsd, @durationMs, @verifiedValueVv, @gatePassed, @isRetryChurn,
					@bloatCutUsd, @slicesVerified, @frictionRemoved, @vectorsBlocked,
					@invariantsLocked, @rootCausesResolved, @liveGlassProofs, @openCriticalRisks,
					@receiptsJson, @createdAtMs
				)
				ON CONFLICT(local_run_id) DO UPDATE SET
					task_id = excluded.task_id,
					idempotency_key = excluded.idempotency_key,
					workspace_label = excluded.workspace_label,
					effort_id = excluded.effort_id,
					effort_label = excluded.effort_label,
					flashmob_slug = excluded.flashmob_slug,
					slice_id = excluded.slice_id,
					summary = excluded.summary,
					source_tier = excluded.source_tier,
					workflow_mode = excluded.workflow_mode,
					accepted_by = excluded.accepted_by,
					tokens_input = excluded.tokens_input,
					tokens_output = excluded.tokens_output,
					tokens_cache_read = excluded.tokens_cache_read,
					tokens_cache_write = excluded.tokens_cache_write,
					cost_usd = excluded.cost_usd,
					duration_ms = excluded.duration_ms,
					verified_value_vv = excluded.verified_value_vv,
					gate_passed = excluded.gate_passed,
					is_retry_churn = excluded.is_retry_churn,
					bloat_cut_usd = excluded.bloat_cut_usd,
					slices_verified = excluded.slices_verified,
					friction_removed = excluded.friction_removed,
					vectors_blocked = excluded.vectors_blocked,
					invariants_locked = excluded.invariants_locked,
					root_causes_resolved = excluded.root_causes_resolved,
					live_glass_proofs = excluded.live_glass_proofs,
					open_critical_risks = excluded.open_critical_risks,
					receipts_json = excluded.receipts_json`
			)
			.run({
				...row,
				gatePassed: row.gatePassed ? 1 : 0,
				isRetryChurn: row.isRetryChurn ? 1 : 0,
			});
	}

	listLocalPersonaRuns(
		filter: { personaId?: string; workspaceHash?: string; sinceMs?: number; limit?: number } = {}
	): CrewLocalPersonaRunRow[] {
		const conditions: string[] = [];
		const params: unknown[] = [];

		if (filter.personaId) {
			conditions.push('persona_id = ?');
			params.push(filter.personaId);
		}
		if (filter.workspaceHash) {
			conditions.push('workspace_hash = ?');
			params.push(filter.workspaceHash);
		}
		if (typeof filter.sinceMs === 'number') {
			conditions.push('created_at_ms >= ?');
			params.push(filter.sinceMs);
		}

		const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		const limit = Math.max(1, Math.min(filter.limit ?? 500, 1000));
		params.push(limit);

		const rows = this.database
			.prepare(`SELECT * FROM crew_persona_runs_local ${where} ORDER BY created_at_ms DESC LIMIT ?`)
			.all(...params) as Array<Record<string, unknown>>;

		return rows.map((r) => ({
			localRunId: String(r.local_run_id),
			taskId: r.task_id === null ? null : String(r.task_id),
			idempotencyKey: r.idempotency_key === null ? null : String(r.idempotency_key),
			personaId: String(r.persona_id),
			workspaceHash: String(r.workspace_hash),
			workspaceLabel: String(r.workspace_label),
			effortId: r.effort_id === null ? null : String(r.effort_id),
			effortLabel: String(r.effort_label),
			flashmobSlug: r.flashmob_slug === null ? null : String(r.flashmob_slug),
			sliceId: r.slice_id === null ? null : String(r.slice_id),
			summary: String(r.summary),
			sourceTier: String(r.source_tier) as 'A' | 'B' | 'C',
			workflowMode: String(r.workflow_mode) as 'standard' | 'fast',
			acceptedBy:
				r.accepted_by === null ? null : (String(r.accepted_by) as CrewAcceptanceAuthority),
			tokensInput: Number(r.tokens_input),
			tokensOutput: Number(r.tokens_output),
			tokensCacheRead: Number(r.tokens_cache_read),
			tokensCacheWrite: Number(r.tokens_cache_write),
			costUsd: r.cost_usd === null ? null : Number(r.cost_usd),
			durationMs: Number(r.duration_ms),
			verifiedValueVv: Number(r.verified_value_vv),
			gatePassed: Number(r.gate_passed) === 1,
			isRetryChurn: Number(r.is_retry_churn) === 1,
			bloatCutUsd: Number(r.bloat_cut_usd),
			slicesVerified: Number(r.slices_verified),
			frictionRemoved: Number(r.friction_removed),
			vectorsBlocked: Number(r.vectors_blocked),
			invariantsLocked: Number(r.invariants_locked),
			rootCausesResolved: Number(r.root_causes_resolved),
			liveGlassProofs: Number(r.live_glass_proofs),
			openCriticalRisks: Number(r.open_critical_risks),
			receiptsJson: String(r.receipts_json),
			createdAtMs: Number(r.created_at_ms),
		}));
	}

	// -----------------------------------------------------------------------
	// Session Attributions (`crew_session_attributions`)
	// -----------------------------------------------------------------------

	upsertSessionAttribution(row: CrewSessionAttributionRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_session_attributions (
					attribution_id, session_id, tab_id, workspace_hash, persona_id,
					source, effective_from_ms, effective_to_ms, created_at_ms
				) VALUES (
					@attributionId, @sessionId, @tabId, @workspaceHash, @personaId,
					@source, @effectiveFromMs, @effectiveToMs, @createdAtMs
				)
				ON CONFLICT(attribution_id) DO UPDATE SET
					tab_id = excluded.tab_id,
					effective_to_ms = excluded.effective_to_ms`
			)
			.run(row);
	}

	listSessionAttributions(
		filter: { sessionId?: string; personaId?: string; limit?: number } = {}
	): CrewSessionAttributionRow[] {
		const conditions: string[] = [];
		const params: unknown[] = [];

		if (filter.sessionId) {
			conditions.push('session_id = ?');
			params.push(filter.sessionId);
		}
		if (filter.personaId) {
			conditions.push('persona_id = ?');
			params.push(filter.personaId);
		}

		const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
		const limit = Math.max(1, Math.min(filter.limit ?? 500, 1000));
		params.push(limit);

		const rows = this.database
			.prepare(
				`SELECT * FROM crew_session_attributions ${where} ORDER BY effective_from_ms DESC LIMIT ?`
			)
			.all(...params) as Array<Record<string, unknown>>;

		return rows.map((r) => ({
			attributionId: String(r.attribution_id),
			sessionId: String(r.session_id),
			tabId: r.tab_id === null ? null : String(r.tab_id),
			workspaceHash: String(r.workspace_hash),
			personaId: String(r.persona_id),
			source: String(r.source) as CrewSessionAttributionRow['source'],
			effectiveFromMs: Number(r.effective_from_ms),
			effectiveToMs: r.effective_to_ms === null ? null : Number(r.effective_to_ms),
			createdAtMs: Number(r.created_at_ms),
		}));
	}

	// -----------------------------------------------------------------------
	// 5-Horizon Contribution Highlight Cache (`crew_highlight_cache`)
	// -----------------------------------------------------------------------

	upsertHighlightCache(row: CrewHighlightCacheRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_highlight_cache (
					persona_id, horizon, window_mode, workspace_scope, window_key,
					fingerprint_hash, rubric_version, deterministic_payload_json,
					ai_narrative_json, ai_model_used, pinned, pinned_candidate_id, computed_at_ms
				) VALUES (
					@personaId, @horizon, @windowMode, @workspaceScope, @windowKey,
					@fingerprintHash, @rubricVersion, @deterministicPayloadJson,
					@aiNarrativeJson, @aiModelUsed, @pinned, @pinnedCandidateId, @computedAtMs
				)
				ON CONFLICT(persona_id, horizon, window_mode, workspace_scope, window_key) DO UPDATE SET
					fingerprint_hash = excluded.fingerprint_hash,
					rubric_version = excluded.rubric_version,
					deterministic_payload_json = excluded.deterministic_payload_json,
					ai_narrative_json = excluded.ai_narrative_json,
					ai_model_used = excluded.ai_model_used,
					pinned = excluded.pinned,
					pinned_candidate_id = excluded.pinned_candidate_id,
					computed_at_ms = excluded.computed_at_ms`
			)
			.run({
				...row,
				pinned: row.pinned ? 1 : 0,
			});
	}

	getHighlightCache(key: {
		personaId: string;
		horizon: CrewContributionHorizon;
		windowMode: CrewWindowMode;
		workspaceScope: string;
		windowKey: string;
	}): CrewHighlightCacheRow | null {
		const row = this.database
			.prepare(
				`SELECT * FROM crew_highlight_cache
				 WHERE persona_id = ? AND horizon = ? AND window_mode = ? AND workspace_scope = ? AND window_key = ?`
			)
			.get(key.personaId, key.horizon, key.windowMode, key.workspaceScope, key.windowKey) as
			| Record<string, unknown>
			| undefined;

		if (!row) return null;
		return {
			personaId: String(row.persona_id),
			horizon: String(row.horizon) as CrewContributionHorizon,
			windowMode: String(row.window_mode) as CrewWindowMode,
			workspaceScope: String(row.workspace_scope),
			windowKey: String(row.window_key),
			fingerprintHash: String(row.fingerprint_hash),
			rubricVersion: Number(row.rubric_version),
			deterministicPayloadJson: String(row.deterministic_payload_json),
			aiNarrativeJson: row.ai_narrative_json === null ? null : String(row.ai_narrative_json),
			aiModelUsed: row.ai_model_used === null ? null : String(row.ai_model_used),
			pinned: Number(row.pinned) === 1,
			pinnedCandidateId: row.pinned_candidate_id === null ? null : String(row.pinned_candidate_id),
			computedAtMs: Number(row.computed_at_ms),
		};
	}

	// -----------------------------------------------------------------------
	// Roster Preferences (`crew_roster_prefs`)
	// -----------------------------------------------------------------------

	upsertRosterPref(row: CrewRosterPrefRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_roster_prefs (
					scope_key, persona_id, hired, alter_ego_id, nickname, banter_level, updated_at_ms
				) VALUES (
					@scopeKey, @personaId, @hired, @alterEgoId, @nickname, @banterLevel, @updatedAtMs
				)
				ON CONFLICT(scope_key, persona_id) DO UPDATE SET
					hired = excluded.hired,
					alter_ego_id = excluded.alter_ego_id,
					nickname = excluded.nickname,
					banter_level = excluded.banter_level,
					updated_at_ms = excluded.updated_at_ms`
			)
			.run({
				...row,
				hired: row.hired ? 1 : 0,
			});
	}

	getRosterPref(scopeKey: string, personaId: string): CrewRosterPrefRow | null {
		const r = this.database
			.prepare('SELECT * FROM crew_roster_prefs WHERE scope_key = ? AND persona_id = ?')
			.get(scopeKey, personaId) as Record<string, unknown> | undefined;
		if (!r) return null;
		return {
			scopeKey: String(r.scope_key),
			personaId: String(r.persona_id),
			hired: Number(r.hired) === 1,
			alterEgoId: r.alter_ego_id === null ? null : String(r.alter_ego_id),
			nickname: r.nickname === null ? null : String(r.nickname),
			banterLevel: String(r.banter_level) as CrewBanterLevel,
			updatedAtMs: Number(r.updated_at_ms),
		};
	}

	listRosterPrefs(scopeKey?: string): CrewRosterPrefRow[] {
		const rows = scopeKey
			? (this.database
					.prepare('SELECT * FROM crew_roster_prefs WHERE scope_key = ? ORDER BY persona_id ASC')
					.all(scopeKey) as Array<Record<string, unknown>>)
			: (this.database
					.prepare('SELECT * FROM crew_roster_prefs ORDER BY scope_key ASC, persona_id ASC')
					.all() as Array<Record<string, unknown>>);

		return rows.map((r) => ({
			scopeKey: String(r.scope_key),
			personaId: String(r.persona_id),
			hired: Number(r.hired) === 1,
			alterEgoId: r.alter_ego_id === null ? null : String(r.alter_ego_id),
			nickname: r.nickname === null ? null : String(r.nickname),
			banterLevel: String(r.banter_level) as CrewBanterLevel,
			updatedAtMs: Number(r.updated_at_ms),
		}));
	}

	// -----------------------------------------------------------------------
	// Isolated INV-CREW-FUN-01 Social Tables (`crew_commendations`, `crew_banter_history`)
	// -----------------------------------------------------------------------

	insertCommendation(row: Omit<CrewCommendationRow, 'nonVvBadge'>): CrewCommendationRow {
		this.database
			.prepare(
				`INSERT INTO crew_commendations (
					commendation_id, persona_id, workspace_hash, task_id, note, stamp_label, non_vv_badge, created_at_ms
				) VALUES (
					@commendationId, @personaId, @workspaceHash, @taskId, @note, @stampLabel, 1, @createdAtMs
				)`
			)
			.run(row);
		return { ...row, nonVvBadge: true };
	}

	listCommendations(personaId?: string, limit = 50): CrewCommendationRow[] {
		const capped = Math.max(1, Math.min(limit, 500));
		const rows = personaId
			? (this.database
					.prepare(
						'SELECT * FROM crew_commendations WHERE persona_id = ? ORDER BY created_at_ms DESC LIMIT ?'
					)
					.all(personaId, capped) as Array<Record<string, unknown>>)
			: (this.database
					.prepare('SELECT * FROM crew_commendations ORDER BY created_at_ms DESC LIMIT ?')
					.all(capped) as Array<Record<string, unknown>>);

		return rows.map((r) => ({
			commendationId: String(r.commendation_id),
			personaId: String(r.persona_id),
			workspaceHash: r.workspace_hash === null ? null : String(r.workspace_hash),
			taskId: r.task_id === null ? null : String(r.task_id),
			note: String(r.note),
			stampLabel: r.stamp_label === null ? null : String(r.stamp_label),
			nonVvBadge: true,
			createdAtMs: Number(r.created_at_ms),
		}));
	}

	insertBanterEvent(row: Omit<CrewBanterHistoryRow, 'nonVvBadge'>): CrewBanterHistoryRow {
		this.database
			.prepare(
				`INSERT INTO crew_banter_history (
					banter_id, persona_id, alter_ego_id, kind, mode, prompt_label, reply, receipt_refs_json, non_vv_badge, created_at_ms
				) VALUES (
					@banterId, @personaId, @alterEgoId, @kind, @mode, @promptLabel, @reply, @receiptRefsJson, 1, @createdAtMs
				)`
			)
			.run(row);
		return { ...row, nonVvBadge: true };
	}

	listBanterHistory(personaId?: string, limit = 50): CrewBanterHistoryRow[] {
		const capped = Math.max(1, Math.min(limit, 500));
		const rows = personaId
			? (this.database
					.prepare(
						'SELECT * FROM crew_banter_history WHERE persona_id = ? ORDER BY created_at_ms DESC LIMIT ?'
					)
					.all(personaId, capped) as Array<Record<string, unknown>>)
			: (this.database
					.prepare('SELECT * FROM crew_banter_history ORDER BY created_at_ms DESC LIMIT ?')
					.all(capped) as Array<Record<string, unknown>>);

		return rows.map((r) => ({
			banterId: String(r.banter_id),
			personaId: String(r.persona_id),
			alterEgoId: r.alter_ego_id === null ? null : String(r.alter_ego_id),
			kind: String(r.kind) as CrewBanterKind,
			mode: String(r.mode) as 'deterministic' | 'ai_spiced',
			promptLabel: String(r.prompt_label),
			reply: String(r.reply),
			receiptRefsJson: String(r.receipt_refs_json),
			nonVvBadge: true,
			createdAtMs: Number(r.created_at_ms),
		}));
	}
}
