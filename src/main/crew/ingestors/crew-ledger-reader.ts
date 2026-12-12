/**
 * Source A1 Ingestor: Strictly Read-Only Crew Desktop `ledger.db` Reader.
 *
 * Enforces EdgeLord Hard Floors #1 and #4 (board.md Post #11 & Post #18):
 * - 100% Electron-free (`src/main/crew/` shared by main process and `maestro-cli`).
 * - Validates DB and `-wal`/`-shm`/`-journal` sidecars via `path-safety.ts` before open.
 * - Opens strictly `{ readonly: true, fileMustExist: true, timeout: 1500 }`.
 * - Immediately runs `PRAGMA query_only = ON;` and `PRAGMA temp_store = MEMORY;`.
 * - Short bounded queries (`LIMIT <= 1000`), idle close after `10s`, synchronous `close()`.
 * - NEVER creates missing DBs, NEVER runs `wal_checkpoint`/`VACUUM`/sidecar unlinks.
 * - NEVER `SELECT workspace_root_canonical` into any DTO (INV-13 / INV-17).
 * - Enforces the regulated enclave compartment wall (`cmmc`, `finsec`, `hipaa`,
 *   `regulated_custom` / `enclave_id`) so regulated effort titles and snippets NEVER
 *   leak into commercial rollups or exports.
 */

import Database from 'better-sqlite3';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	CREW_REGULATED_COMPLIANCE_POSTURES,
	isRegulatedEnclaveValues,
	SQLITE_BUSY_TIMEOUT_MS,
	SQLITE_IDLE_CLOSE_MS,
	SQLITE_MAX_QUERY_ROWS,
} from '../../../shared/crew/constants';
import type { CrewAcceptanceAuthority } from '../../../shared/crew/types';
import { redactCrewText } from '../dlp-redactor';
import {
	isSqliteLockedOrBusy,
	sanitizeUntrustedText,
	validateSqliteDatabasePath,
} from '../path-safety';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Highest Crew ledger `PRAGMA user_version` known to this reader before degrading to `'schema-newer'`. */
export const MAX_SUPPORTED_LEDGER_USER_VERSION = 20;

/** Compliance postures that MUST be isolated behind the regulated enclave compartment wall. */
export const REGULATED_COMPLIANCE_POSTURES: ReadonlySet<string> =
	CREW_REGULATED_COMPLIANCE_POSTURES;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type CrewLedgerStatus =
	| 'connected'
	| 'not-installed'
	| 'busy'
	| 'schema-newer'
	| 'unsafe-path'
	| 'error';

export interface CrewLedgerTeamRow {
	teamId: string;
	displayName: string;
	compliancePosture: string;
	enclaveId: string | null;
	isRegulated: boolean;
	memberPersonaIds: string[];
}

export interface CrewLedgerEffortRow {
	effortId: string;
	title: string;
	domain: string;
	status: string;
	northStar: string;
	/** Basename / label only (INV-13: zero workspace_root_canonical). */
	workspaceLabel: string;
	workspaceHash: string;
	budgetCapUsd: number | null;
	spentUsd: number | null;
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	cacheSavingsUsd: number | null;
	verifiedValueVv: number;
	activePersona: string | null;
	activeHarness: string | null;
	latestReleaseVersion: string | null;
	latestReleaseVerdict: string | null;
	teamId: string | null;
	enclaveId: string | null;
	createdAtMs: number;
	updatedAtMs: number;
}

export interface CrewLedgerRunRow {
	runId: string;
	effortId: string;
	personaId: string;
	harnessType: string;
	harnessSessionRef: string | null;
	sliceId: string | null;
	status: string;
	startedAtMs: number;
	endedAtMs: number | null;
	exitCode: number | null;
	workflowMode: 'standard' | 'fast';
}

export interface CrewLedgerPersonaStatRow {
	statId: number;
	idempotencyKey: string | null;
	effortId: string;
	runId: string | null;
	personaId: string;
	harnessType: string;
	milestoneId: string | null;
	currentFocus: string;
	sliceId: string | null;
	workflowMode: 'standard' | 'fast';
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	cacheSavingsUsd: number | null;
	durationMs: number;
	latencyP95Ms: number | null;
	rawVerifiedValueVv: number;
	/** INV-14 re-verified VV (strictly 0.0 on failed gate, retry churn, unaccepted, or fast mode). */
	effectiveVerifiedValueVv: number;
	acceptedBy: CrewAcceptanceAuthority | null;
	gatePassed: boolean;
	isRetryChurn: boolean;
	bloatCutUsd: number;
	slicesVerified: number;
	frictionRemoved: number;
	vectorsBlocked: number;
	openCriticalRisks: number;
	createdAtMs: number;
}

export interface CrewLedgerFastRunRow {
	fastRunId: string;
	effortId: string | null;
	runId: string | null;
	personaId: string | null;
	route: string;
	adoptionState: string | null;
	budgetSpentUsd: number | null;
	createdAtMs: number;
}

/** Kept strictly as Team/Fleet rollups (never folded into single-persona totalAuditedVv). */
export interface CrewLedgerTeamContributionRow {
	contribId: string;
	fromTeamSlug: string;
	toProjectSlug: string;
	toEffortId: string | null;
	canonOrDeliverable: string;
	kind: string;
	vvContributed: number;
	estHoursSaved: number;
	estBudgetSavedUsd: number;
	tokensUsed: number;
	status: string;
	createdAtMs: number;
}

export interface CrewLedgerCanonDecisionRow {
	canonId: string;
	title: string;
	ownerSlug: string;
	summary: string;
	status: string;
	updatedAtMs: number;
}

export interface CrewLedgerReleaseRow {
	releaseId: string;
	effortId: string;
	versionLabel: string;
	targetSurface: string;
	verdict: string;
	vibesSealVerified: boolean;
	vvShipped: number;
	notes: string;
	createdAtMs: number;
}

export interface CrewLedgerHarnessSessionCacheRow {
	sessionKey: string;
	harnessType: string;
	workspaceLabel: string;
	workspaceHash?: string | null;
	effortId?: string | null;
	attributedPersonas: string[];
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	tokensCacheWrite: number;
	costUsd: number | null;
	updatedAtMs: number;
}

export interface CrewLedgerSnapshot {
	ledgerStatus: CrewLedgerStatus;
	userVersion: number | null;
	errorDetail?: string;
	/** Active enclave filter (`null` = commercial compartment only). */
	activeEnclaveId: string | null;
	/** Count of regulated efforts withheld by the enclave compartment wall (zero titles/snippets leaked). */
	regulatedEffortsWithheldCount: number;
	/** Opaque 16-char hashes of withheld regulated workspaces (internal compartment guard; zero labels/titles). */
	withheldRegulatedWorkspaceHashes?: string[];
	teams: CrewLedgerTeamRow[];
	efforts: CrewLedgerEffortRow[];
	runs: CrewLedgerRunRow[];
	personaRunStats: CrewLedgerPersonaStatRow[];
	fastRuns: CrewLedgerFastRunRow[];
	teamContributions: CrewLedgerTeamContributionRow[];
	canonDecisions: CrewLedgerCanonDecisionRow[];
	effortReleases: CrewLedgerReleaseRow[];
	harnessSessionsCache: CrewLedgerHarnessSessionCacheRow[];
	queriedAtMs: number;
}

export interface CrewLedgerReaderOptions {
	configDirOverride?: string | null;
	ledgerDbPathOverride?: string | null;
	idleCloseMs?: number;
	maxSupportedUserVersion?: number;
	/** Optional query row limit (clamped strictly to <= SQLITE_MAX_QUERY_ROWS = 1000). */
	maxRows?: number;
}

export interface CrewLedgerQueryOptions {
	/**
	 * Enclave compartment selector:
	 * - `null` / `undefined` (default): Commercial view only; ALL regulated (`cmmc`, `finsec`,
	 *   `hipaa`, `regulated_custom` or non-empty `enclave_id`) efforts and snippets are strictly excluded.
	 * - `<enclaveId>`: Returns ONLY rows belonging to that exact enclave compartment.
	 */
	enclaveId?: string | null;
	sinceMs?: number;
	limit?: number;
}

// ---------------------------------------------------------------------------
// Path Resolution & Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve `$CREW_CONFIG_DIR` cleanly without Electron.
 * Order: explicit override -> `process.env.CREW_CONFIG_DIR` -> `~/.config/crew`
 * (with `%APPDATA%\crew` fallback on Windows if present).
 */
export function resolveCrewConfigDir(configDirOverride?: string | null): string {
	const override = configDirOverride?.trim();
	if (override) return path.resolve(override);

	const envDir = process.env.CREW_CONFIG_DIR?.trim();
	if (envDir) return path.resolve(envDir);

	const posixDefault = path.join(os.homedir(), '.config', 'crew');
	if (process.platform === 'win32' && !fs.existsSync(posixDefault)) {
		const appData = process.env.APPDATA?.trim();
		if (appData) {
			const winCandidate = path.join(appData, 'crew');
			if (fs.existsSync(winCandidate)) {
				return path.resolve(winCandidate);
			}
		}
	}
	return path.resolve(posixDefault);
}

function isTeamRegulated(compliancePosture: unknown, enclaveId: unknown): boolean {
	return isRegulatedEnclaveValues(compliancePosture, enclaveId, { posturePresent: true });
}

function safeCleanString(value: unknown, maxChars = 400): string {
	if (value === null || value === undefined) return '';
	const raw = sanitizeUntrustedText(String(value), { preserveNewlines: false, maxChars });
	return redactCrewText(raw, { preserveNewlines: false }).text;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
	const n = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function toNullableFiniteNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const n = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(n) ? n : null;
}

function parseTimestampMs(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string') {
		const asNum = Number(value);
		if (Number.isFinite(asNum)) return asNum;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function parseJsonStringArray(raw: unknown): string[] {
	if (typeof raw !== 'string' || !raw.trim()) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed
			.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
			.map((item) => item.trim());
	} catch {
		return [];
	}
}

function hashLabel(label: string, effortId: string): string {
	const seed = label.trim() || effortId;
	return crypto.createHash('sha256').update(`crew-effort-ws:${seed}`).digest('hex').slice(0, 16);
}

function normalizeAcceptance(value: unknown): CrewAcceptanceAuthority | null {
	if (typeof value !== 'string') return null;
	const lowered = value.trim().toLowerCase();
	if (lowered === 'executive' || lowered === 'rainmaker') return lowered;
	return null;
}

// ---------------------------------------------------------------------------
// CrewLedgerReader
// ---------------------------------------------------------------------------

export class CrewLedgerReader {
	private readonly configDir: string;
	private readonly ledgerPath: string;
	private readonly allowedRoot: string;
	private readonly idleCloseMs: number;
	private readonly maxSupportedUserVersion: number;
	private readonly defaultMaxRows: number;

	private db: Database.Database | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(options: CrewLedgerReaderOptions = {}) {
		this.configDir = resolveCrewConfigDir(options.configDirOverride);
		this.ledgerPath = options.ledgerDbPathOverride
			? path.resolve(options.ledgerDbPathOverride)
			: path.join(this.configDir, 'ledger.db');
		this.allowedRoot = options.configDirOverride
			? this.configDir
			: options.ledgerDbPathOverride
				? path.dirname(this.ledgerPath)
				: this.configDir;
		this.idleCloseMs = options.idleCloseMs ?? SQLITE_IDLE_CLOSE_MS;
		this.maxSupportedUserVersion =
			options.maxSupportedUserVersion ?? MAX_SUPPORTED_LEDGER_USER_VERSION;
		this.defaultMaxRows = Math.max(
			1,
			Math.min(options.maxRows ?? SQLITE_MAX_QUERY_ROWS, SQLITE_MAX_QUERY_ROWS)
		);
	}

	get path(): string {
		return this.ledgerPath;
	}

	isOpen(): boolean {
		return this.db !== null && this.db.open;
	}

	/** Synchronously close any open read-only handle and cancel the idle reaper (`stopAll()`). */
	close(): void {
		if (this.idleTimer !== null) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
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

	private scheduleIdleClose(): void {
		if (this.idleTimer !== null) {
			clearTimeout(this.idleTimer);
		}
		this.idleTimer = setTimeout(() => {
			this.close();
		}, this.idleCloseMs);
		if (typeof this.idleTimer.unref === 'function') {
			this.idleTimer.unref();
		}
	}

	/**
	 * Lightweight stat check on `ledger.db` and `ledger.db-wal` so watchers can detect
	 * WAL appends without opening SQLite.
	 */
	getWalMtimeFingerprint(): string | null {
		const check = validateSqliteDatabasePath(this.ledgerPath, {
			allowedRoot: this.allowedRoot,
			mustExist: true,
		});
		if (!check.ok) return null;
		const parts: string[] = [];
		for (const candidate of [check.resolvedPath, `${check.resolvedPath}-wal`]) {
			try {
				const st = fs.lstatSync(candidate);
				if (st.isFile()) {
					parts.push(`${path.basename(candidate)}:${st.size}:${Math.floor(st.mtimeMs)}`);
				}
			} catch {
				// Optional -wal absent when checkpointed
			}
		}
		return parts.length > 0 ? parts.join('|') : null;
	}

	/**
	 * Read a bounded, schema-probed, enclave-isolated snapshot of `$CREW_CONFIG_DIR/ledger.db`.
	 * Strictly read-only: never creates, checkpoints, VACUUMs, or unlinks sidecars.
	 */
	readSnapshot(options: CrewLedgerQueryOptions = {}): CrewLedgerSnapshot {
		const queriedAtMs = Date.now();
		const activeEnclaveId = options.enclaveId?.trim() || null;
		const rowLimit = Math.max(
			1,
			Math.min(options.limit ?? this.defaultMaxRows, SQLITE_MAX_QUERY_ROWS)
		);

		const makeEmpty = (
			ledgerStatus: CrewLedgerStatus,
			userVersion: number | null = null,
			errorDetail?: string
		): CrewLedgerSnapshot => ({
			ledgerStatus,
			userVersion,
			errorDetail,
			activeEnclaveId,
			regulatedEffortsWithheldCount: 0,
			teams: [],
			efforts: [],
			runs: [],
			personaRunStats: [],
			fastRuns: [],
			teamContributions: [],
			canonDecisions: [],
			effortReleases: [],
			harnessSessionsCache: [],
			queriedAtMs,
		});

		const validation = validateSqliteDatabasePath(this.ledgerPath, {
			allowedRoot: this.allowedRoot,
			mustExist: true,
		});
		if (!validation.ok) {
			this.close();
			if (validation.reason === 'missing') {
				return makeEmpty('not-installed', null, validation.detail);
			}
			return makeEmpty('unsafe-path', null, validation.detail);
		}

		let db: Database.Database;
		try {
			if (!this.db || !this.db.open) {
				db = new Database(validation.resolvedPath, {
					readonly: true,
					fileMustExist: true,
					timeout: SQLITE_BUSY_TIMEOUT_MS,
				});
				db.pragma('query_only = ON');
				db.pragma('temp_store = MEMORY');
				this.db = db;
			} else {
				db = this.db;
			}
			this.scheduleIdleClose();
		} catch (err) {
			this.close();
			if (isSqliteLockedOrBusy(err)) {
				return makeEmpty('busy', null, 'Crew ledger.db is busy or locked');
			}
			return makeEmpty('error', null, err instanceof Error ? err.message : String(err));
		}

		try {
			const userVersion = Number(db.pragma('user_version', { simple: true }) ?? 0);
			if (userVersion > this.maxSupportedUserVersion) {
				this.close();
				return makeEmpty(
					'schema-newer',
					userVersion,
					`Crew ledger schema user_version=${userVersion} exceeds max supported ${this.maxSupportedUserVersion}`
				);
			}

			const tables = new Set(
				(
					db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
						name: string;
					}>
				).map((r) => r.name)
			);

			const getColumns = (tableName: string): Set<string> => {
				if (!tables.has(tableName)) return new Set();
				const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
				return new Set(cols.map((c) => c.name));
			};

			// 1. Teams (needed first to enforce the Regulated Enclave Compartment Wall)
			const teamsById = new Map<string, CrewLedgerTeamRow>();
			const teams: CrewLedgerTeamRow[] = [];
			if (tables.has('teams')) {
				const tCols = getColumns('teams');
				const sql = `SELECT
					${tCols.has('team_id') ? 'team_id' : "'' AS team_id"},
					${tCols.has('display_name') ? 'display_name' : "'' AS display_name"},
					${tCols.has('compliance_posture') ? 'compliance_posture' : "'commercial' AS compliance_posture"},
					${tCols.has('member_persona_ids_json') ? 'member_persona_ids_json' : "'[]' AS member_persona_ids_json"},
					${tCols.has('enclave_id') ? 'enclave_id' : 'NULL AS enclave_id'}
				FROM teams LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const rawPosture = tCols.has('compliance_posture') ? r.compliance_posture : 'commercial';
					const posture = typeof rawPosture === 'string' ? safeCleanString(rawPosture, 64) : '';
					const rawEnclaveId = tCols.has('enclave_id') ? r.enclave_id : null;
					const enclaveId =
						rawEnclaveId === null || rawEnclaveId === undefined
							? null
							: safeCleanString(rawEnclaveId, 128) || null;
					const team: CrewLedgerTeamRow = {
						teamId: safeCleanString(r.team_id, 128),
						displayName: safeCleanString(r.display_name, 160),
						compliancePosture: posture,
						enclaveId,
						isRegulated: isTeamRegulated(rawPosture, rawEnclaveId),
						memberPersonaIds: parseJsonStringArray(r.member_persona_ids_json),
					};
					teamsById.set(team.teamId, team);
					// Compartment filter for teams list as well
					if (activeEnclaveId === null) {
						if (!team.isRegulated) teams.push(team);
					} else if (team.enclaveId === activeEnclaveId) {
						teams.push(team);
					}
				}
			}

			// 2. Efforts (INV-13 HARD FLOOR: NEVER SELECT workspace_root_canonical)
			const allowedEffortIds = new Set<string>();
			let regulatedEffortsWithheldCount = 0;
			const withheldRegulatedWorkspaceHashSet = new Set<string>();
			const efforts: CrewLedgerEffortRow[] = [];
			if (tables.has('efforts')) {
				const eCols = getColumns('efforts');
				const sql = `SELECT
					${eCols.has('effort_id') ? 'effort_id' : "'' AS effort_id"},
					${eCols.has('title') ? 'title' : "'' AS title"},
					${eCols.has('domain') ? 'domain' : "'' AS domain"},
					${eCols.has('status') ? 'status' : "'active' AS status"},
					${eCols.has('north_star') ? 'north_star' : "'' AS north_star"},
					${eCols.has('workspace_label') ? 'workspace_label' : "'' AS workspace_label"},
					${eCols.has('workspace_hash') ? 'workspace_hash' : 'NULL AS workspace_hash'},
					${eCols.has('budget_cap_usd') ? 'budget_cap_usd' : 'NULL AS budget_cap_usd'},
					${eCols.has('spent_usd') ? 'spent_usd' : 'NULL AS spent_usd'},
					${eCols.has('tokens_input') ? 'tokens_input' : '0 AS tokens_input'},
					${eCols.has('tokens_output') ? 'tokens_output' : '0 AS tokens_output'},
					${eCols.has('tokens_cache_read') ? 'tokens_cache_read' : '0 AS tokens_cache_read'},
					${eCols.has('cache_savings_usd') ? 'cache_savings_usd' : 'NULL AS cache_savings_usd'},
					${eCols.has('verified_value_vv') ? 'verified_value_vv' : '0.0 AS verified_value_vv'},
					${eCols.has('active_persona') ? 'active_persona' : 'NULL AS active_persona'},
					${eCols.has('active_harness') ? 'active_harness' : 'NULL AS active_harness'},
					${eCols.has('latest_release_version') ? 'latest_release_version' : 'NULL AS latest_release_version'},
					${eCols.has('latest_release_verdict') ? 'latest_release_verdict' : 'NULL AS latest_release_verdict'},
					${eCols.has('team_id') ? 'team_id' : 'NULL AS team_id'},
					${eCols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms'},
					${eCols.has('updated_at_ms') ? 'updated_at_ms' : '0 AS updated_at_ms'}
				FROM efforts ORDER BY updated_at_ms DESC LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const effortId = safeCleanString(r.effort_id, 128);
					const teamId = r.team_id === null ? null : safeCleanString(r.team_id, 128) || null;
					const team = teamId ? teamsById.get(teamId) : undefined;
					const regulated = team?.isRegulated ?? false;
					const effortEnclaveId = team?.enclaveId ?? null;

					const rawWorkspaceText =
						typeof r.workspace_label === 'string' ? r.workspace_label.trim() : '';
					const normalizedWorkspacePath = rawWorkspaceText.replace(/\\/g, '/').replace(/\/+$/, '');
					const workspaceBase = normalizedWorkspacePath
						? path.posix.basename(normalizedWorkspacePath)
						: '';
					const workspaceLabel = safeCleanString(workspaceBase, 120) || 'Workspace';
					const explicitWsHash =
						typeof r.workspace_hash === 'string' && r.workspace_hash.trim()
							? safeCleanString(r.workspace_hash, 64).toLowerCase().slice(0, 16)
							: '';
					const effortWorkspaceHash = explicitWsHash || hashLabel(workspaceLabel, effortId);

					// Enforce Regulated Enclave Compartment Wall
					if (activeEnclaveId === null) {
						if (regulated) {
							regulatedEffortsWithheldCount += 1;
							withheldRegulatedWorkspaceHashSet.add(effortWorkspaceHash);
							continue;
						}
					} else if (effortEnclaveId !== activeEnclaveId) {
						if (regulated) {
							regulatedEffortsWithheldCount += 1;
							withheldRegulatedWorkspaceHashSet.add(effortWorkspaceHash);
						}
						continue;
					}

					allowedEffortIds.add(effortId);
					efforts.push({
						effortId,
						title: safeCleanString(r.title, 240),
						domain: safeCleanString(r.domain, 80),
						status: safeCleanString(r.status, 64),
						northStar: safeCleanString(r.north_star, 300),
						workspaceLabel,
						workspaceHash: effortWorkspaceHash,
						budgetCapUsd: toNullableFiniteNumber(r.budget_cap_usd),
						spentUsd: toNullableFiniteNumber(r.spent_usd),
						tokensInput: toFiniteNumber(r.tokens_input),
						tokensOutput: toFiniteNumber(r.tokens_output),
						tokensCacheRead: toFiniteNumber(r.tokens_cache_read),
						cacheSavingsUsd: toNullableFiniteNumber(r.cache_savings_usd),
						verifiedValueVv: Math.max(0, toFiniteNumber(r.verified_value_vv)),
						activePersona:
							r.active_persona === null ? null : safeCleanString(r.active_persona, 64) || null,
						activeHarness:
							r.active_harness === null ? null : safeCleanString(r.active_harness, 64) || null,
						latestReleaseVersion:
							r.latest_release_version === null
								? null
								: safeCleanString(r.latest_release_version, 64) || null,
						latestReleaseVerdict:
							r.latest_release_verdict === null
								? null
								: safeCleanString(r.latest_release_verdict, 64) || null,
						teamId,
						enclaveId: effortEnclaveId,
						createdAtMs: parseTimestampMs(r.created_at_ms),
						updatedAtMs: parseTimestampMs(r.updated_at_ms),
					});
				}
			}

			const hasEffortsTable = tables.has('efforts');
			const isEffortPermitted = (effortId: string | null): boolean => {
				if (!hasEffortsTable) return activeEnclaveId === null;
				if (!effortId) return activeEnclaveId === null;
				return allowedEffortIds.has(effortId);
			};

			// 3. Runs
			const runs: CrewLedgerRunRow[] = [];
			if (tables.has('runs')) {
				const rCols = getColumns('runs');
				const sql = `SELECT
					${rCols.has('run_id') ? 'run_id' : "'' AS run_id"},
					${rCols.has('effort_id') ? 'effort_id' : "'' AS effort_id"},
					${rCols.has('persona_id') ? 'persona_id' : "'' AS persona_id"},
					${rCols.has('harness_type') ? 'harness_type' : "'' AS harness_type"},
					${rCols.has('harness_session_ref') ? 'harness_session_ref' : 'NULL AS harness_session_ref'},
					${rCols.has('slice_id') ? 'slice_id' : 'NULL AS slice_id'},
					${rCols.has('status') ? 'status' : "'' AS status"},
					${rCols.has('started_at_ms') ? 'started_at_ms' : '0 AS started_at_ms'},
					${rCols.has('ended_at_ms') ? 'ended_at_ms' : 'NULL AS ended_at_ms'},
					${rCols.has('exit_code') ? 'exit_code' : 'NULL AS exit_code'},
					${rCols.has('workflow_mode') ? "COALESCE(workflow_mode, 'standard') AS workflow_mode" : "'standard' AS workflow_mode"}
				FROM runs ORDER BY started_at_ms DESC LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const effortId = safeCleanString(r.effort_id, 128);
					if (!isEffortPermitted(effortId)) continue;
					runs.push({
						runId: safeCleanString(r.run_id, 128),
						effortId,
						personaId: safeCleanString(r.persona_id, 64),
						harnessType: safeCleanString(r.harness_type, 64),
						harnessSessionRef:
							r.harness_session_ref === null
								? null
								: safeCleanString(r.harness_session_ref, 128) || null,
						sliceId: r.slice_id === null ? null : safeCleanString(r.slice_id, 128) || null,
						status: safeCleanString(r.status, 64),
						startedAtMs: parseTimestampMs(r.started_at_ms),
						endedAtMs: r.ended_at_ms === null ? null : parseTimestampMs(r.ended_at_ms),
						exitCode: toNullableFiniteNumber(r.exit_code),
						workflowMode: String(r.workflow_mode).toLowerCase() === 'fast' ? 'fast' : 'standard',
					});
				}
			}

			// 4. Persona Run Stats (LEFT JOIN runs with COALESCE(runs.workflow_mode, 'standard') != 'fast'
			//    so nullable run_id rows are NEVER dropped and fast runs never earn VV)
			const personaRunStats: CrewLedgerPersonaStatRow[] = [];
			if (tables.has('persona_run_stats')) {
				const sCols = getColumns('persona_run_stats');
				const rCols = getColumns('runs');
				const canJoinRuns = tables.has('runs') && sCols.has('run_id') && rCols.has('run_id');
				const joinClause = canJoinRuns ? 'LEFT JOIN runs r ON s.run_id = r.run_id' : '';
				const workflowExpr =
					canJoinRuns && rCols.has('workflow_mode')
						? "COALESCE(r.workflow_mode, 'standard')"
						: "'standard'";
				const sliceExpr =
					canJoinRuns && rCols.has('slice_id')
						? 'r.slice_id'
						: sCols.has('slice_id')
							? 's.slice_id'
							: 'NULL';

				const whereConditions = [`${workflowExpr} != 'fast'`];
				const statParams: unknown[] = [];
				if (typeof options.sinceMs === 'number' && sCols.has('created_at_ms')) {
					whereConditions.push('s.created_at_ms >= ?');
					statParams.push(options.sinceMs);
				}
				statParams.push(rowLimit);

				const sql = `SELECT
					${sCols.has('stat_id') ? 's.stat_id' : '0 AS stat_id'},
					${sCols.has('idempotency_key') ? 's.idempotency_key' : 'NULL AS idempotency_key'},
					${sCols.has('effort_id') ? 's.effort_id' : "'' AS effort_id"},
					${sCols.has('run_id') ? 's.run_id' : 'NULL AS run_id'},
					${sCols.has('persona_id') ? 's.persona_id' : "'' AS persona_id"},
					${sCols.has('harness_type') ? 's.harness_type' : "'' AS harness_type"},
					${sCols.has('milestone_id') ? 's.milestone_id' : 'NULL AS milestone_id'},
					${sCols.has('current_focus') ? 's.current_focus' : "'' AS current_focus"},
					${sliceExpr} AS slice_id,
					${workflowExpr} AS workflow_mode,
					${sCols.has('tokens_input') ? 's.tokens_input' : '0 AS tokens_input'},
					${sCols.has('tokens_output') ? 's.tokens_output' : '0 AS tokens_output'},
					${sCols.has('tokens_cache_read') ? 's.tokens_cache_read' : '0 AS tokens_cache_read'},
					${sCols.has('tokens_cache_write') ? 's.tokens_cache_write' : '0 AS tokens_cache_write'},
					${sCols.has('cost_usd') ? 's.cost_usd' : 'NULL AS cost_usd'},
					${sCols.has('cache_savings_usd') ? 's.cache_savings_usd' : 'NULL AS cache_savings_usd'},
					${sCols.has('duration_ms') ? 's.duration_ms' : '0 AS duration_ms'},
					${sCols.has('latency_p95_ms') ? 's.latency_p95_ms' : 'NULL AS latency_p95_ms'},
					${sCols.has('verified_value_vv') ? 's.verified_value_vv' : '0.0 AS verified_value_vv'},
					${sCols.has('accepted_by') ? 's.accepted_by' : 'NULL AS accepted_by'},
					${sCols.has('gate_passed') ? 's.gate_passed' : '0 AS gate_passed'},
					${sCols.has('is_retry_churn') ? 's.is_retry_churn' : '0 AS is_retry_churn'},
					${sCols.has('bloat_cut_usd') ? 's.bloat_cut_usd' : '0.0 AS bloat_cut_usd'},
					${sCols.has('slices_verified') ? 's.slices_verified' : '0 AS slices_verified'},
					${sCols.has('friction_removed') ? 's.friction_removed' : '0 AS friction_removed'},
					${sCols.has('vectors_blocked') ? 's.vectors_blocked' : '0 AS vectors_blocked'},
					${sCols.has('open_critical_risks') ? 's.open_critical_risks' : '0 AS open_critical_risks'},
					${sCols.has('created_at_ms') ? 's.created_at_ms' : '0 AS created_at_ms'}
				FROM persona_run_stats s
				${joinClause}
				WHERE ${whereConditions.join(' AND ')}
				ORDER BY ${sCols.has('created_at_ms') ? 's.created_at_ms DESC' : 's.stat_id DESC'}
				LIMIT ?`;

				const rows = db.prepare(sql).all(...statParams) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const effortId = safeCleanString(r.effort_id, 128);
					if (!isEffortPermitted(effortId)) continue;

					const gatePassed = Number(r.gate_passed) === 1;
					const isRetryChurn = Number(r.is_retry_churn) === 1;
					const acceptedBy = normalizeAcceptance(r.accepted_by);
					const workflowMode =
						String(r.workflow_mode).toLowerCase() === 'fast' ? 'fast' : 'standard';
					const rawVv = toFiniteNumber(r.verified_value_vv, 0);
					// INV-14 parity re-verification on read
					const effectiveVv =
						gatePassed &&
						!isRetryChurn &&
						acceptedBy !== null &&
						workflowMode !== 'fast' &&
						rawVv > 0
							? rawVv
							: 0.0;

					personaRunStats.push({
						statId: toFiniteNumber(r.stat_id),
						idempotencyKey:
							r.idempotency_key === null ? null : safeCleanString(r.idempotency_key, 160) || null,
						effortId,
						runId: r.run_id === null ? null : safeCleanString(r.run_id, 128) || null,
						personaId: safeCleanString(r.persona_id, 64),
						harnessType: safeCleanString(r.harness_type, 64),
						milestoneId:
							r.milestone_id === null ? null : safeCleanString(r.milestone_id, 128) || null,
						currentFocus: safeCleanString(r.current_focus, 240),
						sliceId: r.slice_id === null ? null : safeCleanString(r.slice_id, 128) || null,
						workflowMode,
						tokensInput: toFiniteNumber(r.tokens_input),
						tokensOutput: toFiniteNumber(r.tokens_output),
						tokensCacheRead: toFiniteNumber(r.tokens_cache_read),
						tokensCacheWrite: toFiniteNumber(r.tokens_cache_write),
						costUsd: toNullableFiniteNumber(r.cost_usd),
						cacheSavingsUsd: toNullableFiniteNumber(r.cache_savings_usd),
						durationMs: toFiniteNumber(r.duration_ms),
						latencyP95Ms: toNullableFiniteNumber(r.latency_p95_ms),
						rawVerifiedValueVv: rawVv,
						effectiveVerifiedValueVv: effectiveVv,
						acceptedBy,
						gatePassed,
						isRetryChurn,
						bloatCutUsd: toFiniteNumber(r.bloat_cut_usd),
						slicesVerified: toFiniteNumber(r.slices_verified),
						frictionRemoved: toFiniteNumber(r.friction_removed),
						vectorsBlocked: toFiniteNumber(r.vectors_blocked),
						openCriticalRisks: toFiniteNumber(r.open_critical_risks),
						createdAtMs: parseTimestampMs(r.created_at_ms),
					});
				}
			}

			// 5. Fast Runs (optional table, strictly 0.0 VV)
			const fastRuns: CrewLedgerFastRunRow[] = [];
			if (tables.has('fast_runs')) {
				const fCols = getColumns('fast_runs');
				const sql = `SELECT
					${fCols.has('fast_run_id') ? 'fast_run_id' : fCols.has('id') ? 'id AS fast_run_id' : "'' AS fast_run_id"},
					${fCols.has('effort_id') ? 'effort_id' : 'NULL AS effort_id'},
					${fCols.has('run_id') ? 'run_id' : 'NULL AS run_id'},
					${fCols.has('persona_id') ? 'persona_id' : 'NULL AS persona_id'},
					${fCols.has('route') ? 'route' : "'go_fast' AS route"},
					${fCols.has('adoption_state') ? 'adoption_state' : 'NULL AS adoption_state'},
					${fCols.has('budget_spent_usd') ? 'budget_spent_usd' : 'NULL AS budget_spent_usd'},
					${fCols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms'}
				FROM fast_runs ORDER BY created_at_ms DESC LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const effortId = r.effort_id === null ? null : safeCleanString(r.effort_id, 128) || null;
					if (effortId && !isEffortPermitted(effortId)) continue;
					fastRuns.push({
						fastRunId: safeCleanString(r.fast_run_id, 128),
						effortId,
						runId: r.run_id === null ? null : safeCleanString(r.run_id, 128) || null,
						personaId: r.persona_id === null ? null : safeCleanString(r.persona_id, 64) || null,
						route: safeCleanString(r.route, 64),
						adoptionState:
							r.adoption_state === null ? null : safeCleanString(r.adoption_state, 64) || null,
						budgetSpentUsd: toNullableFiniteNumber(r.budget_spent_usd),
						createdAtMs: parseTimestampMs(r.created_at_ms),
					});
				}
			}

			// 6. Team Contributions (kept strictly as Team/Fleet rollups)
			const teamContributions: CrewLedgerTeamContributionRow[] = [];
			if (tables.has('team_contributions')) {
				const cCols = getColumns('team_contributions');
				const sql = `SELECT
					${cCols.has('contrib_id') ? 'contrib_id' : "'' AS contrib_id"},
					${cCols.has('from_team_slug') ? 'from_team_slug' : "'' AS from_team_slug"},
					${cCols.has('to_project_slug') ? 'to_project_slug' : "'' AS to_project_slug"},
					${cCols.has('to_effort_id') ? 'to_effort_id' : 'NULL AS to_effort_id'},
					${cCols.has('canon_or_deliverable') ? 'canon_or_deliverable' : "'' AS canon_or_deliverable"},
					${cCols.has('kind') ? 'kind' : "'' AS kind"},
					${cCols.has('vv_contributed') ? 'vv_contributed' : '0.0 AS vv_contributed'},
					${cCols.has('est_hours_saved') ? 'est_hours_saved' : '0.0 AS est_hours_saved'},
					${cCols.has('est_budget_saved_usd') ? 'est_budget_saved_usd' : '0.0 AS est_budget_saved_usd'},
					${cCols.has('tokens_used') ? 'tokens_used' : '0 AS tokens_used'},
					${cCols.has('status') ? 'status' : "'pending' AS status"},
					${cCols.has('created_at') ? 'created_at' : cCols.has('created_at_ms') ? 'created_at_ms AS created_at' : '0 AS created_at'}
				FROM team_contributions LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const toEffortId =
						r.to_effort_id === null ? null : safeCleanString(r.to_effort_id, 128) || null;
					if (toEffortId && !isEffortPermitted(toEffortId)) continue;
					const status = safeCleanString(r.status, 32).toLowerCase();
					const rawVv = toFiniteNumber(r.vv_contributed, 0);
					// INV-14: pending/rejected cross-team contributions strictly yield 0.0 VV
					const vvContributed =
						(status === 'verified' || status === 'accepted') && rawVv > 0 ? rawVv : 0.0;
					teamContributions.push({
						contribId: safeCleanString(r.contrib_id, 128),
						fromTeamSlug: safeCleanString(r.from_team_slug, 128),
						toProjectSlug: safeCleanString(r.to_project_slug, 128),
						toEffortId,
						canonOrDeliverable: safeCleanString(r.canon_or_deliverable, 240),
						kind: safeCleanString(r.kind, 64),
						vvContributed,
						estHoursSaved: toFiniteNumber(r.est_hours_saved),
						estBudgetSavedUsd: toFiniteNumber(r.est_budget_saved_usd),
						tokensUsed: toFiniteNumber(r.tokens_used),
						status,
						createdAtMs: parseTimestampMs(r.created_at),
					});
				}
			}

			const hasRegulatedTeams = Array.from(teamsById.values()).some((t) => t.isRegulated);
			const isCompartmentRowPermitted = (
				row: Record<string, unknown>,
				cols: Set<string>
			): boolean => {
				if (cols.has('effort_id') && row.effort_id !== null && row.effort_id !== undefined) {
					const rowEffortId = safeCleanString(row.effort_id, 128);
					if (rowEffortId) return isEffortPermitted(rowEffortId);
				}
				if (cols.has('team_id') && row.team_id !== null && row.team_id !== undefined) {
					const rowTeamId = safeCleanString(row.team_id, 128);
					if (rowTeamId) {
						const team = teamsById.get(rowTeamId);
						if (!team) return false;
						return activeEnclaveId === null
							? !team.isRegulated
							: team.enclaveId === activeEnclaveId;
					}
				}
				if (cols.has('enclave_id')) {
					const rawEnc = row.enclave_id;
					if (rawEnc !== null && rawEnc !== undefined) {
						if (typeof rawEnc !== 'string') return false;
						const rowEnc = safeCleanString(rawEnc, 128);
						if (rowEnc.length > 0) {
							return activeEnclaveId !== null && rowEnc === activeEnclaveId;
						}
					}
				}
				// Untagged row: fail closed whenever regulated teams exist or querying a specific enclave
				return activeEnclaveId === null && !hasRegulatedTeams;
			};

			// 7. Canon Decisions (matched via owner_slug, gated by enclave compartment)
			const canonDecisions: CrewLedgerCanonDecisionRow[] = [];
			if (tables.has('canon_decisions')) {
				const dCols = getColumns('canon_decisions');
				const sql = `SELECT
					${dCols.has('canon_id') ? 'canon_id' : "'' AS canon_id"},
					${dCols.has('title') ? 'title' : "'' AS title"},
					${dCols.has('owner_slug') ? 'owner_slug' : "'' AS owner_slug"},
					${dCols.has('summary') ? 'summary' : "'' AS summary"},
					${dCols.has('status') ? 'status' : "'' AS status"},
					${dCols.has('effort_id') ? 'effort_id' : 'NULL AS effort_id'},
					${dCols.has('team_id') ? 'team_id' : 'NULL AS team_id'},
					${dCols.has('enclave_id') ? 'enclave_id' : 'NULL AS enclave_id'},
					${dCols.has('updated_at') ? 'updated_at' : dCols.has('updated_at_ms') ? 'updated_at_ms AS updated_at' : '0 AS updated_at'}
				FROM canon_decisions LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					if (!isCompartmentRowPermitted(r, dCols)) continue;
					canonDecisions.push({
						canonId: safeCleanString(r.canon_id, 128),
						title: safeCleanString(r.title, 200),
						ownerSlug: safeCleanString(r.owner_slug, 64).toLowerCase(),
						summary: safeCleanString(r.summary, 300),
						status: safeCleanString(r.status, 64),
						updatedAtMs: parseTimestampMs(r.updated_at),
					});
				}
			}

			// 8. Effort Releases
			const effortReleases: CrewLedgerReleaseRow[] = [];
			if (tables.has('effort_releases')) {
				const relCols = getColumns('effort_releases');
				const sql = `SELECT
					${relCols.has('release_id') ? 'release_id' : "'' AS release_id"},
					${relCols.has('effort_id') ? 'effort_id' : "'' AS effort_id"},
					${relCols.has('version_label') ? 'version_label' : "'' AS version_label"},
					${relCols.has('target_surface') ? 'target_surface' : "'' AS target_surface"},
					${relCols.has('verdict') ? 'verdict' : "'' AS verdict"},
					${relCols.has('vibes_seal_verified') ? 'vibes_seal_verified' : '0 AS vibes_seal_verified'},
					${relCols.has('vv_shipped') ? 'vv_shipped' : '0.0 AS vv_shipped'},
					${relCols.has('notes') ? 'notes' : "'' AS notes"},
					${relCols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms'}
				FROM effort_releases ORDER BY created_at_ms DESC LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					const effortId = safeCleanString(r.effort_id, 128);
					if (!isEffortPermitted(effortId)) continue;
					effortReleases.push({
						releaseId: safeCleanString(r.release_id, 128),
						effortId,
						versionLabel: safeCleanString(r.version_label, 64),
						targetSurface: safeCleanString(r.target_surface, 64),
						verdict: safeCleanString(r.verdict, 64),
						vibesSealVerified: Number(r.vibes_seal_verified) === 1,
						vvShipped: Math.max(0, toFiniteNumber(r.vv_shipped)),
						notes: safeCleanString(r.notes, 300),
						createdAtMs: parseTimestampMs(r.created_at_ms),
					});
				}
			}

			// 9. Harness Sessions Cache (INV-13: NEVER SELECT workspace_root_canonical; gated by enclave compartment)
			const harnessSessionsCache: CrewLedgerHarnessSessionCacheRow[] = [];
			if (tables.has('harness_sessions_cache')) {
				const effortWorkspaceHashById = new Map<string, string>();
				for (const eff of efforts) {
					effortWorkspaceHashById.set(eff.effortId, eff.workspaceHash);
				}
				const hCols = getColumns('harness_sessions_cache');
				const sql = `SELECT
					${hCols.has('session_key') ? 'session_key' : "'' AS session_key"},
					${hCols.has('harness_type') ? 'harness_type' : "'' AS harness_type"},
					${hCols.has('workspace_label') ? 'workspace_label' : "'' AS workspace_label"},
					${hCols.has('workspace_hash') ? 'workspace_hash' : 'NULL AS workspace_hash'},
					${hCols.has('attributed_personas_json') ? 'attributed_personas_json' : "'[]' AS attributed_personas_json"},
					${hCols.has('tokens_input') ? 'tokens_input' : '0 AS tokens_input'},
					${hCols.has('tokens_output') ? 'tokens_output' : '0 AS tokens_output'},
					${hCols.has('tokens_cache_read') ? 'tokens_cache_read' : '0 AS tokens_cache_read'},
					${hCols.has('tokens_cache_write') ? 'tokens_cache_write' : '0 AS tokens_cache_write'},
					${hCols.has('cost_usd') ? 'cost_usd' : 'NULL AS cost_usd'},
					${hCols.has('effort_id') ? 'effort_id' : 'NULL AS effort_id'},
					${hCols.has('team_id') ? 'team_id' : 'NULL AS team_id'},
					${hCols.has('enclave_id') ? 'enclave_id' : 'NULL AS enclave_id'},
					${hCols.has('updated_at_ms') ? 'updated_at_ms' : '0 AS updated_at_ms'}
				FROM harness_sessions_cache ORDER BY updated_at_ms DESC LIMIT ?`;
				const rows = db.prepare(sql).all(rowLimit) as Array<Record<string, unknown>>;
				for (const r of rows) {
					if (!isCompartmentRowPermitted(r, hCols)) continue;
					const rawLabel = safeCleanString(r.workspace_label, 120);
					const rawEffortId =
						r.effort_id === null || r.effort_id === undefined
							? null
							: safeCleanString(r.effort_id, 120) || null;
					const rawWsHash =
						r.workspace_hash === null || r.workspace_hash === undefined
							? null
							: safeCleanString(r.workspace_hash, 64) || null;
					const resolvedWsHash =
						rawWsHash ?? (rawEffortId ? (effortWorkspaceHashById.get(rawEffortId) ?? null) : null);
					harnessSessionsCache.push({
						sessionKey: safeCleanString(r.session_key, 160),
						harnessType: safeCleanString(r.harness_type, 64),
						workspaceLabel: rawLabel ? path.basename(rawLabel) : 'Workspace',
						workspaceHash: resolvedWsHash,
						effortId: rawEffortId,
						attributedPersonas: parseJsonStringArray(r.attributed_personas_json),
						tokensInput: toFiniteNumber(r.tokens_input),
						tokensOutput: toFiniteNumber(r.tokens_output),
						tokensCacheRead: toFiniteNumber(r.tokens_cache_read),
						tokensCacheWrite: toFiniteNumber(r.tokens_cache_write),
						costUsd: toNullableFiniteNumber(r.cost_usd),
						updatedAtMs: parseTimestampMs(r.updated_at_ms),
					});
				}
			}

			return {
				ledgerStatus: 'connected',
				userVersion,
				activeEnclaveId,
				regulatedEffortsWithheldCount,
				withheldRegulatedWorkspaceHashes: Array.from(withheldRegulatedWorkspaceHashSet),
				teams,
				efforts,
				runs,
				personaRunStats,
				fastRuns,
				teamContributions,
				canonDecisions,
				effortReleases,
				harnessSessionsCache,
				queriedAtMs,
			};
		} catch (err) {
			if (isSqliteLockedOrBusy(err)) {
				return makeEmpty('busy', null, 'Crew ledger.db query timed out on lock');
			}
			return makeEmpty('error', null, err instanceof Error ? err.message : String(err));
		}
	}
}
