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
	CrewPersonaVvuStats,
	CrewPostureAutonomyLevel,
	CrewPushbackAction,
	CrewRigorLevel,
	CrewWindowMode,
} from '../../shared/crew/types';
import { isSqliteCorruptionError } from '../../shared/sqliteErrors';
import { resolveUserDataDir } from '../../shared/userDataDir';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CREW_CACHE_DB_FILENAME = 'crew-cache.sqlite';
export const CREW_CACHE_SCHEMA_VERSION = 5;
const CREW_CACHE_BUSY_TIMEOUT_MS = 3000;

// ---------------------------------------------------------------------------
// Row Types
// ---------------------------------------------------------------------------

export interface CrewPersonaPackOptInRow {
	packId: string;
	pluginId: string;
	optedIn: boolean;
	updatedAtMs: number;
	updatedBy: string;
}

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
	enclaveId?: string | null;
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
	taskTitle?: string | null;
	note: string;
	stampLabel: string | null;
	reinforcementJson?: string | null;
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

/** Append-only audit receipt & offline fallback row for pushback decisions (v2). */
export interface CrewDecisionJournalRow {
	id: string;
	pushbackId: string;
	workspaceId: string;
	actor: string;
	action: CrewPushbackAction;
	reasonRedacted: string | null;
	cliExitCode: number | null;
	persistedTo: 'crew_cli' | 'maestro_local_journal';
	createdAtMs: number;
}

/** Workspace- and persona-scoped Rigor / Autonomy posture override row (v2). */
export interface CrewPostureOverrideRow {
	workspaceId: string;
	/** Empty string `''` for workspace-level posture; validated persona slug for per-persona rigor. */
	personaId: string;
	rigor: CrewRigorLevel | null;
	autonomy: CrewPostureAutonomyLevel | null;
	updatedAtMs: number;
	updatedBy: string;
}

/** Per-persona Watchdog cooldown & turn counter row (v2). */
export interface CrewWatchdogCooldownRow {
	personaId: string;
	workspaceId: string;
	lastAlertMs: number;
	turnsSinceAlert: number;
	lastRuleId: string | null;
	lastSeverity: 'warning' | 'critical' | null;
	acknowledgedRunKey: string | null;
}

// ---------------------------------------------------------------------------
// Schema Migrations
// ---------------------------------------------------------------------------

interface CrewMigration {
	version: number;
	description: string;
	sql?: string;
	apply?: (db: Database.Database) => void;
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
	{
		version: 2,
		description:
			'Phase 6 control loop schema: append-only crew_decision_journal, crew_posture_overrides, and crew_watchdog_cooldowns',
		sql: `
CREATE TABLE IF NOT EXISTS crew_decision_journal (
	id TEXT PRIMARY KEY,
	pushback_id TEXT NOT NULL,
	workspace_id TEXT NOT NULL,
	actor TEXT NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('approve', 'override', 'guidance')),
	reason_redacted TEXT,
	cli_exit_code INTEGER,
	persisted_to TEXT NOT NULL DEFAULT 'maestro_local_journal' CHECK (persisted_to IN ('crew_cli', 'maestro_local_journal')),
	created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_decision_journal_pushback ON crew_decision_journal(pushback_id, created_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_crew_decision_journal_workspace ON crew_decision_journal(workspace_id, created_at_ms DESC);

CREATE TRIGGER IF NOT EXISTS trg_crew_decision_journal_no_update
BEFORE UPDATE ON crew_decision_journal
BEGIN
	SELECT RAISE(ABORT, 'crew_decision_journal is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_crew_decision_journal_no_delete
BEFORE DELETE ON crew_decision_journal
BEGIN
	SELECT RAISE(ABORT, 'crew_decision_journal is append-only');
END;

CREATE TABLE IF NOT EXISTS crew_posture_overrides (
	workspace_id TEXT NOT NULL,
	persona_id TEXT NOT NULL DEFAULT '',
	rigor TEXT CHECK (rigor IS NULL OR rigor IN ('off', 'lite', 'full', 'paranoid')),
	autonomy TEXT CHECK (autonomy IS NULL OR autonomy IN ('autopilot', 'critical-only', 'strategic', 'boardroom')),
	updated_at_ms INTEGER NOT NULL,
	updated_by TEXT NOT NULL,
	PRIMARY KEY (workspace_id, persona_id)
);
CREATE INDEX IF NOT EXISTS idx_crew_posture_overrides_workspace ON crew_posture_overrides(workspace_id, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS crew_watchdog_cooldowns (
	persona_id TEXT NOT NULL,
	workspace_id TEXT NOT NULL,
	last_alert_ms INTEGER NOT NULL,
	turns_since_alert INTEGER NOT NULL DEFAULT 0 CHECK (turns_since_alert >= 0),
	last_rule_id TEXT,
	last_severity TEXT CHECK (last_severity IS NULL OR last_severity IN ('warning', 'critical')),
	acknowledged_run_key TEXT,
	PRIMARY KEY (persona_id, workspace_id)
);
`,
	},
	{
		version: 3,
		description: 'Phase 9 Tier-0 crewPersonaPacks explicit per-pack opt-in state (Floor #8)',
		sql: `
CREATE TABLE IF NOT EXISTS crew_persona_pack_opt_ins (
	pack_id TEXT PRIMARY KEY,
	plugin_id TEXT NOT NULL,
	opted_in INTEGER NOT NULL DEFAULT 0 CHECK (opted_in IN (0, 1)),
	updated_at_ms INTEGER NOT NULL,
	updated_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_crew_persona_pack_opt_ins_plugin ON crew_persona_pack_opt_ins(plugin_id, updated_at_ms DESC);
`,
	},
	{
		version: 4,
		description:
			'Task-linked reward context & Crew reinforcement receipts on crew_commendations (INV-CREW-FUN-01 isolated)',
		apply: (db: Database.Database) => {
			const existingCols = new Set(
				(db.prepare('PRAGMA table_info(crew_commendations)').all() as Array<{ name: string }>).map(
					(col) => col.name
				)
			);
			if (!existingCols.has('task_title')) {
				db.exec('ALTER TABLE crew_commendations ADD COLUMN task_title TEXT;');
			}
			if (!existingCols.has('reinforcement_json')) {
				db.exec('ALTER TABLE crew_commendations ADD COLUMN reinforcement_json TEXT;');
			}
		},
	},
	{
		version: 5,
		description:
			'Enclave isolation column/index on crew_persona_runs_local and workspace-scoped pushback index on crew_decision_journal',
		apply: (db: Database.Database) => {
			const existingCols = new Set(
				(
					db.prepare('PRAGMA table_info(crew_persona_runs_local)').all() as Array<{ name: string }>
				).map((col) => col.name)
			);
			if (!existingCols.has('enclave_id')) {
				db.exec('ALTER TABLE crew_persona_runs_local ADD COLUMN enclave_id TEXT DEFAULT NULL;');
			}
			db.exec(
				'CREATE INDEX IF NOT EXISTS idx_crew_local_runs_enclave_workspace ON crew_persona_runs_local(enclave_id, workspace_hash, created_at_ms DESC);'
			);
			db.exec(
				'CREATE INDEX IF NOT EXISTS idx_crew_decision_journal_workspace_pushback ON crew_decision_journal(workspace_id, pushback_id, created_at_ms DESC);'
			);
		},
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
			try {
				handle.pragma(`busy_timeout = ${CREW_CACHE_BUSY_TIMEOUT_MS}`);
				handle.pragma('journal_mode = WAL');
				handle.pragma('foreign_keys = ON');
				const quickCheck = handle.pragma('quick_check', { simple: true }) as string;
				if (quickCheck !== 'ok') {
					const err = Object.assign(new Error(`SQLite quick_check failed: ${quickCheck}`), {
						code: 'SQLITE_CORRUPT',
					});
					throw err;
				}
				return handle;
			} catch (err) {
				try {
					if (handle.open) {
						handle.close();
					}
				} catch {
					// Best-effort close on failed open/configure
				}
				throw err;
			}
		};

		try {
			this.db = openAndConfigure();
		} catch (err) {
			if (!isSqliteCorruptionError(err)) {
				this.close();
				throw err;
			}
			corruptedBackupPath = quarantineCorruptCacheFile(this.dbPath);
			wasRecoveredFromCorruption = true;
			try {
				this.db = openAndConfigure();
			} catch (reopenErr) {
				this.close();
				throw reopenErr;
			}
		}

		try {
			const schemaVersion = this.runMigrations(this.db);
			applySecureFilePermissions(this.dbPath);

			this.initInfo = {
				dbPath: this.dbPath,
				schemaVersion,
				wasRecoveredFromCorruption,
				corruptedBackupPath,
			};
			return this.initInfo;
		} catch (err) {
			this.close();
			throw err;
		}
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
		// Serialize schema inspection + DDL inside BEGIN IMMEDIATE so concurrent Desktop + CLI
		// startup never races on ALTER TABLE ADD COLUMN.
		const runAllImmediate = db.transaction(() => {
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
				if (migration.apply) {
					migration.apply(db);
				} else if (migration.sql) {
					db.exec(migration.sql);
				}
				db.prepare(
					'INSERT OR IGNORE INTO _migrations (version, description, applied_at_ms) VALUES (?, ?, ?)'
				).run(migration.version, migration.description, Date.now());
				db.prepare(
					'INSERT INTO _meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
				).run('schema_version', String(migration.version));
			}
		});
		runAllImmediate.immediate();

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

	private static readonly UPSERT_LOCAL_PERSONA_RUN_SQL = `INSERT INTO crew_persona_runs_local (
					local_run_id, task_id, idempotency_key, persona_id, enclave_id, workspace_hash, workspace_label,
					effort_id, effort_label, flashmob_slug, slice_id, summary, source_tier, workflow_mode,
					accepted_by, tokens_input, tokens_output, tokens_cache_read, tokens_cache_write,
					cost_usd, duration_ms, verified_value_vv, gate_passed, is_retry_churn,
					bloat_cut_usd, slices_verified, friction_removed, vectors_blocked,
					invariants_locked, root_causes_resolved, live_glass_proofs, open_critical_risks,
					receipts_json, created_at_ms
				) VALUES (
					@localRunId, @taskId, @idempotencyKey, @personaId, @enclaveId, @workspaceHash, @workspaceLabel,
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
					persona_id = excluded.persona_id,
					enclave_id = excluded.enclave_id,
					workspace_hash = excluded.workspace_hash,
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
					receipts_json = excluded.receipts_json,
					created_at_ms = excluded.created_at_ms`;

	private static normalizeLedgerSourceKey(sourceKey: string | null | undefined): string | null {
		if (typeof sourceKey !== 'string') return null;
		const trimmed = sourceKey.trim().toLowerCase();
		return /^[a-z0-9_-]{4,64}$/.test(trimmed) ? trimmed : null;
	}

	private static normalizeEnclaveId(enclaveId: string | null | undefined): string | null {
		if (typeof enclaveId !== 'string') return null;
		const trimmed = enclaveId.trim();
		return trimmed.length > 0 ? trimmed : null;
	}

	private static normalizeExcludedWorkspaceHashes(
		hashes: ReadonlyArray<string> | ReadonlySet<string> | undefined
	): string[] {
		if (!hashes) return [];
		const out = new Set<string>();
		for (const raw of hashes) {
			if (typeof raw !== 'string') continue;
			const trimmed = raw.trim();
			if (trimmed.length > 0) {
				out.add(trimmed);
			}
		}
		return Array.from(out);
	}

	upsertLocalPersonaRun(row: CrewLocalPersonaRunRow): void {
		this.database.prepare(CrewCacheDB.UPSERT_LOCAL_PERSONA_RUN_SQL).run({
			...row,
			enclaveId: CrewCacheDB.normalizeEnclaveId(row.enclaveId),
			gatePassed: row.gatePassed ? 1 : 0,
			isRetryChurn: row.isRetryChurn ? 1 : 0,
		});
	}

	/** Batch-upsert local persona runs inside a single SQLite transaction. */
	upsertLocalPersonaRunsBatch(rows: readonly CrewLocalPersonaRunRow[]): number {
		if (rows.length === 0) return 0;
		const stmt = this.database.prepare(CrewCacheDB.UPSERT_LOCAL_PERSONA_RUN_SQL);
		const runBatch = this.database.transaction((batch: readonly CrewLocalPersonaRunRow[]) => {
			let written = 0;
			for (const row of batch) {
				stmt.run({
					...row,
					enclaveId: CrewCacheDB.normalizeEnclaveId(row.enclaveId),
					gatePassed: row.gatePassed ? 1 : 0,
					isRetryChurn: row.isRetryChurn ? 1 : 0,
				});
				written += 1;
			}
			return written;
		});
		return runBatch(rows);
	}

	/**
	 * Remove legacy un-namespaced Tier A rows (`tierA:<statId>` without a ledger source hash)
	 * so upgrading to source-namespaced keys (`tierA:<sourceKey>:<statId>`) never counts prior
	 * ledger rows twice.
	 */
	purgeLegacyUnscopedTierARuns(): number {
		const res = this.database
			.prepare(
				"DELETE FROM crew_persona_runs_local WHERE source_tier = 'A' AND local_run_id LIKE 'tierA:%' AND local_run_id NOT LIKE 'tierA:%:%'"
			)
			.run();
		return res.changes;
	}

	listLocalPersonaRuns(
		filter: {
			personaId?: string;
			workspaceHash?: string;
			enclaveId?: string | null;
			excludeWorkspaceHashes?: ReadonlyArray<string> | ReadonlySet<string>;
			activeLedgerSourceKey?: string | null;
			sinceMs?: number;
			limit?: number;
		} = {}
	): CrewLocalPersonaRunRow[] {
		const conditions: string[] = [];
		const params: unknown[] = [];

		const normalizedEnclave = CrewCacheDB.normalizeEnclaveId(filter.enclaveId);
		if (normalizedEnclave !== null) {
			conditions.push('enclave_id = ?');
			params.push(normalizedEnclave);
		} else {
			conditions.push('enclave_id IS NULL');
		}

		const normalizedLedgerSource = CrewCacheDB.normalizeLedgerSourceKey(
			filter.activeLedgerSourceKey
		);
		if (normalizedLedgerSource !== null) {
			conditions.push("(source_tier <> 'A' OR local_run_id LIKE ?)");
			params.push(`tierA:${normalizedLedgerSource}:%`);
		}

		const excludedWorkspaces = CrewCacheDB.normalizeExcludedWorkspaceHashes(
			filter.excludeWorkspaceHashes
		);
		if (excludedWorkspaces.length > 0) {
			conditions.push(`workspace_hash NOT IN (${excludedWorkspaces.map(() => '?').join(', ')})`);
			params.push(...excludedWorkspaces);
		}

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
			enclaveId: r.enclave_id === null || r.enclave_id === undefined ? null : String(r.enclave_id),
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

	/**
	 * Aggregate locally persisted per-agent Verified Value Units (VVU) stats across projects & runs
	 * directly in SQL (`GROUP BY` + bounded per-persona window for sparkline points).
	 */
	getPersonaVvuSummaryMap(
		filter: {
			workspaceHash?: string;
			enclaveId?: string | null;
			excludeWorkspaceHashes?: ReadonlyArray<string> | ReadonlySet<string>;
			activeLedgerSourceKey?: string | null;
			maxSparklinePoints?: number;
		} = {}
	): Record<string, CrewPersonaVvuStats> {
		const conditions: string[] = ["TRIM(persona_id) <> ''"];
		const params: unknown[] = [];
		const normalizedEnclave = CrewCacheDB.normalizeEnclaveId(filter.enclaveId);
		if (normalizedEnclave !== null) {
			conditions.push('enclave_id = ?');
			params.push(normalizedEnclave);
		} else {
			conditions.push('enclave_id IS NULL');
		}
		const normalizedLedgerSource = CrewCacheDB.normalizeLedgerSourceKey(
			filter.activeLedgerSourceKey
		);
		if (normalizedLedgerSource !== null) {
			conditions.push("(source_tier <> 'A' OR local_run_id LIKE ?)");
			params.push(`tierA:${normalizedLedgerSource}:%`);
		}
		const excludedWorkspaces = CrewCacheDB.normalizeExcludedWorkspaceHashes(
			filter.excludeWorkspaceHashes
		);
		if (excludedWorkspaces.length > 0) {
			conditions.push(`workspace_hash NOT IN (${excludedWorkspaces.map(() => '?').join(', ')})`);
			params.push(...excludedWorkspaces);
		}
		if (filter.workspaceHash) {
			conditions.push('workspace_hash = ?');
			params.push(filter.workspaceHash);
		}
		const where = `WHERE ${conditions.join(' AND ')}`;
		const maxPoints = Math.max(2, Math.min(filter.maxSparklinePoints ?? 12, 32));

		const aggregateRows = this.database
			.prepare(
				`SELECT
					LOWER(TRIM(persona_id)) AS persona_id,
					COUNT(*) AS runs_count,
					ROUND(SUM(
						CASE
							WHEN gate_passed = 1 AND is_retry_churn = 0 AND verified_value_vv > 0
							THEN ROUND(verified_value_vv, 2)
							ELSE 0
						END
					), 2) AS total_vvu,
					COUNT(DISTINCT CASE WHEN TRIM(workspace_hash) <> '' THEN TRIM(workspace_hash) END) AS projects_count,
					MAX(created_at_ms) AS last_run_at_ms
				FROM crew_persona_runs_local
				${where}
				GROUP BY LOWER(TRIM(persona_id))`
			)
			.all(...params) as Array<Record<string, unknown>>;

		const sparklineRows = this.database
			.prepare(
				`SELECT persona_id, effective_vv
				FROM (
					SELECT
						LOWER(TRIM(persona_id)) AS persona_id,
						CASE
							WHEN gate_passed = 1 AND is_retry_churn = 0 AND verified_value_vv > 0
							THEN ROUND(verified_value_vv, 2)
							ELSE 0
						END AS effective_vv,
						created_at_ms,
						rowid AS row_id,
						ROW_NUMBER() OVER (
							PARTITION BY LOWER(TRIM(persona_id))
							ORDER BY created_at_ms DESC, rowid DESC
						) AS rn
					FROM crew_persona_runs_local
					${where}
				)
				WHERE rn <= ?
				ORDER BY persona_id ASC, created_at_ms ASC, row_id ASC`
			)
			.all(...params, maxPoints) as Array<Record<string, unknown>>;

		const sparklineByPersona = new Map<string, number[]>();
		for (const r of sparklineRows) {
			const pid = String(r.persona_id || '');
			if (!pid) continue;
			const vv = Number(r.effective_vv);
			const list = sparklineByPersona.get(pid) ?? [];
			list.push(Number.isFinite(vv) ? Math.round(vv * 100) / 100 : 0);
			sparklineByPersona.set(pid, list);
		}

		const out: Record<string, CrewPersonaVvuStats> = {};
		for (const r of aggregateRows) {
			const pid = String(r.persona_id || '');
			if (!pid) continue;
			const rawTotal = Number(r.total_vvu);
			const rawLast = r.last_run_at_ms === null ? null : Number(r.last_run_at_ms);
			const series = sparklineByPersona.get(pid) ?? [];
			out[pid] = {
				totalVvu: Number.isFinite(rawTotal) ? Math.round(rawTotal * 100) / 100 : 0,
				runsCount: Number(r.runs_count) || 0,
				projectsCount: Number(r.projects_count) || 0,
				sparkline: series.length >= 2 ? series : [],
				lastRunAtMs: rawLast !== null && Number.isFinite(rawLast) ? rawLast : null,
			};
		}
		return out;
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

	/**
	 * Conditionally update ONLY the Stage 2 AI polish columns on `crew_highlight_cache`
	 * when the persisted row still matches the expected fingerprint, rubric version, and pin state.
	 * Returns `true` when the row was updated and `false` if a concurrent pin or recompute changed it.
	 */
	updateSpotlightPolishIfMatching(params: {
		personaId: string;
		horizon: CrewContributionHorizon;
		windowMode: CrewWindowMode;
		workspaceScope: string;
		windowKey: string;
		expectedFingerprintHash: string;
		expectedRubricVersion: number;
		expectedPinned: boolean;
		expectedPinnedCandidateId: string | null;
		aiNarrativeJson: string;
		aiModelUsed: string | null;
		computedAtMs: number;
	}): boolean {
		const res = this.database
			.prepare(
				`UPDATE crew_highlight_cache
				 SET ai_narrative_json = @aiNarrativeJson,
				     ai_model_used = @aiModelUsed,
				     computed_at_ms = @computedAtMs
				 WHERE persona_id = @personaId
				   AND horizon = @horizon
				   AND window_mode = @windowMode
				   AND workspace_scope = @workspaceScope
				   AND window_key = @windowKey
				   AND fingerprint_hash = @expectedFingerprintHash
				   AND rubric_version = @expectedRubricVersion
				   AND pinned = @expectedPinned
				   AND (
				     (pinned_candidate_id IS NULL AND @expectedPinnedCandidateId IS NULL)
				     OR pinned_candidate_id = @expectedPinnedCandidateId
				   )`
			)
			.run({
				...params,
				expectedPinned: params.expectedPinned ? 1 : 0,
			});
		return res.changes > 0;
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
		const normalized: Omit<CrewCommendationRow, 'nonVvBadge'> = {
			...row,
			taskTitle: row.taskTitle ?? null,
			reinforcementJson: row.reinforcementJson ?? null,
		};
		this.database
			.prepare(
				`INSERT INTO crew_commendations (
					commendation_id, persona_id, workspace_hash, task_id, task_title, note, stamp_label, reinforcement_json, non_vv_badge, created_at_ms
				) VALUES (
					@commendationId, @personaId, @workspaceHash, @taskId, @taskTitle, @note, @stampLabel, @reinforcementJson, 1, @createdAtMs
				)`
			)
			.run(normalized);
		return { ...normalized, nonVvBadge: true };
	}

	updateCommendationReinforcement(commendationId: string, reinforcementJson: string | null): void {
		this.database
			.prepare(
				`UPDATE crew_commendations
				 SET reinforcement_json = @reinforcementJson
				 WHERE commendation_id = @commendationId`
			)
			.run({ commendationId, reinforcementJson });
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
			taskTitle: r.task_title === null || r.task_title === undefined ? null : String(r.task_title),
			note: String(r.note),
			stampLabel: r.stamp_label === null ? null : String(r.stamp_label),
			reinforcementJson:
				r.reinforcement_json === null || r.reinforcement_json === undefined
					? null
					: String(r.reinforcement_json),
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

	// -----------------------------------------------------------------------
	// Phase 6 Control Loop Tables (v2):
	// `crew_decision_journal` (append-only), `crew_posture_overrides`, `crew_watchdog_cooldowns`
	// -----------------------------------------------------------------------

	appendDecisionJournal(row: CrewDecisionJournalRow): CrewDecisionJournalRow {
		this.database
			.prepare(
				`INSERT INTO crew_decision_journal (
					id, pushback_id, workspace_id, actor, action, reason_redacted, cli_exit_code, persisted_to, created_at_ms
				) VALUES (
					@id, @pushbackId, @workspaceId, @actor, @action, @reasonRedacted, @cliExitCode, @persistedTo, @createdAtMs
				)`
			)
			.run(row);
		return row;
	}

	getLatestDecisionForPushback(
		pushbackId: string,
		workspaceId?: string
	): CrewDecisionJournalRow | null {
		const normalizedWorkspaceId = workspaceId?.trim();
		const r = normalizedWorkspaceId
			? (this.database
					.prepare(
						`SELECT * FROM crew_decision_journal
						 WHERE pushback_id = ? AND workspace_id = ?
						 ORDER BY created_at_ms DESC, rowid DESC
						 LIMIT 1`
					)
					.get(pushbackId, normalizedWorkspaceId) as Record<string, unknown> | undefined)
			: (this.database
					.prepare(
						`SELECT * FROM crew_decision_journal
						 WHERE pushback_id = ?
						 ORDER BY created_at_ms DESC, rowid DESC
						 LIMIT 1`
					)
					.get(pushbackId) as Record<string, unknown> | undefined);
		return r ? this.mapDecisionJournalRow(r) : null;
	}

	listDecisionJournal(
		options: { workspaceId?: string; pushbackId?: string; limit?: number } = {}
	): CrewDecisionJournalRow[] {
		const clauses: string[] = [];
		const params: unknown[] = [];
		if (options.workspaceId) {
			clauses.push('workspace_id = ?');
			params.push(options.workspaceId);
		}
		if (options.pushbackId) {
			clauses.push('pushback_id = ?');
			params.push(options.pushbackId);
		}
		const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
		const capped = Math.max(1, Math.min(options.limit ?? 100, 1000));
		params.push(capped);
		const rows = this.database
			.prepare(
				`SELECT * FROM crew_decision_journal ${where} ORDER BY created_at_ms DESC, rowid DESC LIMIT ?`
			)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map((r) => this.mapDecisionJournalRow(r));
	}

	private mapDecisionJournalRow(r: Record<string, unknown>): CrewDecisionJournalRow {
		return {
			id: String(r.id),
			pushbackId: String(r.pushback_id),
			workspaceId: String(r.workspace_id),
			actor: String(r.actor),
			action: String(r.action) as CrewPushbackAction,
			reasonRedacted: r.reason_redacted === null ? null : String(r.reason_redacted),
			cliExitCode: r.cli_exit_code === null ? null : Number(r.cli_exit_code),
			persistedTo: String(r.persisted_to) as 'crew_cli' | 'maestro_local_journal',
			createdAtMs: Number(r.created_at_ms),
		};
	}

	upsertPostureOverride(row: CrewPostureOverrideRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_posture_overrides (
					workspace_id, persona_id, rigor, autonomy, updated_at_ms, updated_by
				) VALUES (
					@workspaceId, @personaId, @rigor, @autonomy, @updatedAtMs, @updatedBy
				)
				ON CONFLICT(workspace_id, persona_id) DO UPDATE SET
					rigor = excluded.rigor,
					autonomy = excluded.autonomy,
					updated_at_ms = excluded.updated_at_ms,
					updated_by = excluded.updated_by`
			)
			.run(row);
	}

	getPostureOverride(workspaceId: string, personaId = ''): CrewPostureOverrideRow | null {
		const r = this.database
			.prepare('SELECT * FROM crew_posture_overrides WHERE workspace_id = ? AND persona_id = ?')
			.get(workspaceId, personaId) as Record<string, unknown> | undefined;
		return r ? this.mapPostureOverrideRow(r) : null;
	}

	listPostureOverrides(workspaceId?: string): CrewPostureOverrideRow[] {
		const rows = workspaceId
			? (this.database
					.prepare(
						'SELECT * FROM crew_posture_overrides WHERE workspace_id = ? ORDER BY persona_id ASC'
					)
					.all(workspaceId) as Array<Record<string, unknown>>)
			: (this.database
					.prepare('SELECT * FROM crew_posture_overrides ORDER BY workspace_id ASC, persona_id ASC')
					.all() as Array<Record<string, unknown>>);
		return rows.map((r) => this.mapPostureOverrideRow(r));
	}

	deletePostureOverride(workspaceId: string, personaId = ''): boolean {
		const res = this.database
			.prepare('DELETE FROM crew_posture_overrides WHERE workspace_id = ? AND persona_id = ?')
			.run(workspaceId, personaId);
		return res.changes > 0;
	}

	private mapPostureOverrideRow(r: Record<string, unknown>): CrewPostureOverrideRow {
		return {
			workspaceId: String(r.workspace_id),
			personaId: String(r.persona_id),
			rigor: r.rigor === null ? null : (String(r.rigor) as CrewRigorLevel),
			autonomy: r.autonomy === null ? null : (String(r.autonomy) as CrewPostureAutonomyLevel),
			updatedAtMs: Number(r.updated_at_ms),
			updatedBy: String(r.updated_by),
		};
	}

	upsertWatchdogCooldown(row: CrewWatchdogCooldownRow): void {
		this.database
			.prepare(
				`INSERT INTO crew_watchdog_cooldowns (
					persona_id, workspace_id, last_alert_ms, turns_since_alert, last_rule_id, last_severity, acknowledged_run_key
				) VALUES (
					@personaId, @workspaceId, @lastAlertMs, @turnsSinceAlert, @lastRuleId, @lastSeverity, @acknowledgedRunKey
				)
				ON CONFLICT(persona_id, workspace_id) DO UPDATE SET
					last_alert_ms = excluded.last_alert_ms,
					turns_since_alert = excluded.turns_since_alert,
					last_rule_id = excluded.last_rule_id,
					last_severity = excluded.last_severity,
					acknowledged_run_key = excluded.acknowledged_run_key`
			)
			.run(row);
	}

	getWatchdogCooldown(personaId: string, workspaceId: string): CrewWatchdogCooldownRow | null {
		const r = this.database
			.prepare('SELECT * FROM crew_watchdog_cooldowns WHERE persona_id = ? AND workspace_id = ?')
			.get(personaId, workspaceId) as Record<string, unknown> | undefined;
		if (!r) return null;
		return {
			personaId: String(r.persona_id),
			workspaceId: String(r.workspace_id),
			lastAlertMs: Number(r.last_alert_ms),
			turnsSinceAlert: Number(r.turns_since_alert),
			lastRuleId: r.last_rule_id === null ? null : String(r.last_rule_id),
			lastSeverity:
				r.last_severity === null ? null : (String(r.last_severity) as 'warning' | 'critical'),
			acknowledgedRunKey: r.acknowledged_run_key === null ? null : String(r.acknowledged_run_key),
		};
	}

	incrementWatchdogCooldownTurns(personaId: string, workspaceId: string): number {
		const row = this.database
			.prepare(
				`UPDATE crew_watchdog_cooldowns
				 SET turns_since_alert = turns_since_alert + 1
				 WHERE persona_id = ? AND workspace_id = ?
				 RETURNING turns_since_alert`
			)
			.get(personaId, workspaceId) as { turns_since_alert: number } | undefined;
		return row ? Number(row.turns_since_alert) : 0;
	}

	// -----------------------------------------------------------------------
	// Phase 9: Tier-0 crewPersonaPacks explicit opt-in state (Floor #8)
	// -----------------------------------------------------------------------

	getPersonaPackOptIn(packId: string): CrewPersonaPackOptInRow | null {
		const r = this.database
			.prepare('SELECT * FROM crew_persona_pack_opt_ins WHERE pack_id = ?')
			.get(packId) as Record<string, unknown> | undefined;
		if (!r) return null;
		return {
			packId: String(r.pack_id),
			pluginId: String(r.plugin_id),
			optedIn: Number(r.opted_in) === 1,
			updatedAtMs: Number(r.updated_at_ms),
			updatedBy: String(r.updated_by),
		};
	}

	listPersonaPackOptIns(): CrewPersonaPackOptInRow[] {
		const rows = this.database
			.prepare('SELECT * FROM crew_persona_pack_opt_ins ORDER BY pack_id ASC')
			.all() as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			packId: String(r.pack_id),
			pluginId: String(r.plugin_id),
			optedIn: Number(r.opted_in) === 1,
			updatedAtMs: Number(r.updated_at_ms),
			updatedBy: String(r.updated_by),
		}));
	}

	setPersonaPackOptIn(row: CrewPersonaPackOptInRow): CrewPersonaPackOptInRow {
		this.database
			.prepare(
				`INSERT INTO crew_persona_pack_opt_ins (
					pack_id, plugin_id, opted_in, updated_at_ms, updated_by
				) VALUES (
					@packId, @pluginId, @optedInInt, @updatedAtMs, @updatedBy
				)
				ON CONFLICT(pack_id) DO UPDATE SET
					plugin_id = excluded.plugin_id,
					opted_in = excluded.opted_in,
					updated_at_ms = excluded.updated_at_ms,
					updated_by = excluded.updated_by`
			)
			.run({
				packId: row.packId,
				pluginId: row.pluginId,
				optedInInt: row.optedIn ? 1 : 0,
				updatedAtMs: row.updatedAtMs,
				updatedBy: row.updatedBy,
			});
		return row;
	}

	deletePersonaPackOptIn(packId: string): boolean {
		const res = this.database
			.prepare('DELETE FROM crew_persona_pack_opt_ins WHERE pack_id = ?')
			.run(packId);
		return res.changes > 0;
	}
}
