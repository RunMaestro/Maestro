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

import type Database from 'better-sqlite3';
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
	createSafeSqliteReadSnapshot,
	createSafeSqliteReadSnapshotAsync,
	isSqliteLockedOrBusy,
	sanitizeUntrustedText,
	sqliteSourceIdentityEquals,
	statSqliteSourceIdentity,
	type SqliteSourceFileIdentity,
	validateSqliteDatabasePath,
} from '../path-safety';
import { openReadOnlySqliteConnection, probeRollbackExclusiveLock } from '../sqlite-reader-helpers';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Highest Crew ledger `PRAGMA user_version` known to this reader before degrading to `'schema-newer'`. */
export const MAX_SUPPORTED_LEDGER_USER_VERSION = 20;

/** Compliance postures that MUST be isolated behind the regulated enclave compartment wall. */
export const REGULATED_COMPLIANCE_POSTURES: ReadonlySet<string> =
	CREW_REGULATED_COMPLIANCE_POSTURES;

/** Maximum length permitted for identity columns before rejecting the row rather than truncating. */
const MAX_IDENTITY_CHARS = 256;
/** Maximum length permitted for effort / team / enclave authorization IDs (never truncated). */
const MAX_AUTH_IDENTITY_CHARS = 128;
/** Sentinel returned by SQL CASE when an identity column exceeds MAX_IDENTITY_CHARS. */
const OVERSIZED_ID_SENTINEL = '__CREW_OVERSIZED_ID__';
/** Internal sentinel for present-but-invalid enclave IDs (contains NUL so it can never match a caller enclave). */
const INVALID_ENCLAVE_SENTINEL = '\u0000__invalid_enclave__\u0000';
/** Control and bidi/zero-width characters that must never pass raw authorization checks. */
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
/** Bounded scan cap when streaming ordered rows to satisfy `rowLimit` after compartment filtering. */
const MAX_COMPARTMENT_SCAN_ROWS = Math.max(SQLITE_MAX_QUERY_ROWS * 10, 10_000);
/** Aggregate character budget for materialized display text per ledger snapshot (4 MiB). */
const MAX_SNAPSHOT_TEXT_BUDGET_CHARS = 4 * 1024 * 1024;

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
	/**
	 * Explicit 16-char workspace hash from the ledger (`efforts.workspace_hash` or team hash).
	 * Empty string `''` when the ledger schema supplies no workspace hash (never a basename hash).
	 */
	workspaceHash: string;
	/** True when `workspaceHash` was supplied by the ledger; false when workspace identity is unresolved. */
	workspaceHashResolved?: boolean;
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
	if (typeof compliancePosture === 'string' && CONTROL_OR_BIDI_RE.test(compliancePosture)) {
		return true;
	}
	if (typeof enclaveId === 'string' && enclaveId.length > 0 && CONTROL_OR_BIDI_RE.test(enclaveId)) {
		return true;
	}
	return isRegulatedEnclaveValues(compliancePosture, enclaveId, { posturePresent: true });
}

function isRawPostureRegulated(rawPosture: unknown): boolean {
	if (typeof rawPosture !== 'string') return true;
	if (CONTROL_OR_BIDI_RE.test(rawPosture)) return true;
	return isRegulatedEnclaveValues(rawPosture, null, { posturePresent: true });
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

function boundedTextExpr(colExpr: string, alias: string, maxChars: number): string {
	return `CASE WHEN ${colExpr} IS NULL THEN NULL ELSE SUBSTR(CAST(${colExpr} AS TEXT), 1, ${maxChars}) END AS ${alias}`;
}

function boundedIdExpr(
	colExpr: string,
	alias: string,
	maxChars: number = MAX_IDENTITY_CHARS
): string {
	return `CASE WHEN ${colExpr} IS NULL THEN NULL WHEN LENGTH(CAST(${colExpr} AS TEXT)) <= ${maxChars} THEN ${colExpr} ELSE '${OVERSIZED_ID_SENTINEL}' END AS ${alias}`;
}

function isOversizedId(value: unknown): boolean {
	return value === OVERSIZED_ID_SENTINEL;
}

/**
 * Extract an exact, unmodified ledger identity for authorization and joins.
 * Rejects oversized (`> maxChars`) or non-primitive values instead of truncating or redacting,
 * preventing distinct commercial and regulated IDs from colliding on a shared prefix or placeholder.
 */
function extractExactLedgerId(
	value: unknown,
	maxChars: number = MAX_AUTH_IDENTITY_CHARS
): string | null {
	if (value === null || value === undefined || isOversizedId(value)) return null;
	if (typeof value !== 'string' && typeof value !== 'number') return null;
	const raw = typeof value === 'string' ? value : String(value);
	if (raw.length === 0 || raw.length > maxChars) return null;
	return raw;
}

/**
 * Extract an exact, unmodified enclave ID for compartment authorization.
 * Returns `null` only for NULL/undefined or empty/ASCII-whitespace-only strings.
 * Returns `INVALID_ENCLAVE_SENTINEL` for non-string, control/bidi-containing, or oversized values
 * so callers fail closed without relying on display sanitization.
 */
function extractExactEnclaveId(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (isOversizedId(value) || typeof value !== 'string') return INVALID_ENCLAVE_SENTINEL;
	if (value.length === 0) return null;
	if (CONTROL_OR_BIDI_RE.test(value)) return INVALID_ENCLAVE_SENTINEL;
	if (value.trim().length === 0) return null;
	const exact = extractExactLedgerId(value, MAX_AUTH_IDENTITY_CHARS);
	return exact ?? INVALID_ENCLAVE_SENTINEL;
}

function formatDisplayEnclaveId(exactEnclaveId: string | null): string | null {
	if (!exactEnclaveId || exactEnclaveId === INVALID_ENCLAVE_SENTINEL) return null;
	return safeCleanString(exactEnclaveId, 128) || null;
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
	private snapshotCleanup: (() => void) | null = null;
	private openedFileIdentity: SqliteSourceFileIdentity | null = null;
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
				this.openedFileIdentity = null;
			}
		} else {
			this.openedFileIdentity = null;
		}
		if (this.snapshotCleanup) {
			try {
				this.snapshotCleanup();
			} catch {
				// Best-effort cleanup
			}
			this.snapshotCleanup = null;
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

	private makeEmptySnapshot(
		activeEnclaveId: string | null,
		queriedAtMs: number,
		ledgerStatus: CrewLedgerStatus,
		userVersion: number | null = null,
		errorDetail?: string
	): CrewLedgerSnapshot {
		return {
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
		};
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
		): CrewLedgerSnapshot =>
			this.makeEmptySnapshot(activeEnclaveId, queriedAtMs, ledgerStatus, userVersion, errorDetail);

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
			const currentIdentity = statSqliteSourceIdentity(validation.resolvedPath);
			if (
				this.db &&
				this.db.open &&
				(!currentIdentity || !sqliteSourceIdentityEquals(this.openedFileIdentity, currentIdentity))
			) {
				// Underlying ledger.db or its -wal sidecar changed/rotated; reopen cleanly from a fresh snapshot.
				this.close();
			}

			if (!this.db || !this.db.open) {
				const snap = createSafeSqliteReadSnapshot(this.ledgerPath, {
					allowedRoot: this.allowedRoot,
					probeExclusiveLock: probeRollbackExclusiveLock,
				});
				if (!snap.ok) {
					this.close();
					if (snap.reason === 'missing') {
						return makeEmpty('not-installed', null, snap.detail);
					}
					if (snap.reason === 'busy') {
						return makeEmpty('busy', null, 'Crew ledger.db is busy or locked');
					}
					return makeEmpty('unsafe-path', null, snap.detail);
				}
				try {
					db = openReadOnlySqliteConnection(snap.snapshotDbPath, {
						timeoutMs: SQLITE_BUSY_TIMEOUT_MS,
						isPrivateSnapshot: true,
					});
				} catch (openErr) {
					snap.cleanup();
					throw openErr;
				}
				this.db = db;
				this.snapshotCleanup = snap.cleanup;
				this.openedFileIdentity = snap.sourceIdentity;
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

		return this.queryOpenSnapshot(db, options, activeEnclaveId, rowLimit, queriedAtMs);
	}

	/**
	 * Non-blocking async variant of {@link readSnapshot}. Copies large `ledger.db` files
	 * off the main event loop via `createSafeSqliteReadSnapshotAsync`.
	 */
	async readSnapshotAsync(options: CrewLedgerQueryOptions = {}): Promise<CrewLedgerSnapshot> {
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
		): CrewLedgerSnapshot =>
			this.makeEmptySnapshot(activeEnclaveId, queriedAtMs, ledgerStatus, userVersion, errorDetail);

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
			const currentIdentity = statSqliteSourceIdentity(validation.resolvedPath);
			if (
				this.db &&
				this.db.open &&
				(!currentIdentity || !sqliteSourceIdentityEquals(this.openedFileIdentity, currentIdentity))
			) {
				this.close();
			}

			if (!this.db || !this.db.open) {
				const snap = await createSafeSqliteReadSnapshotAsync(this.ledgerPath, {
					allowedRoot: this.allowedRoot,
					probeExclusiveLock: probeRollbackExclusiveLock,
				});
				if (!snap.ok) {
					this.close();
					if (snap.reason === 'missing') {
						return makeEmpty('not-installed', null, snap.detail);
					}
					if (snap.reason === 'busy') {
						return makeEmpty('busy', null, 'Crew ledger.db is busy or locked');
					}
					return makeEmpty('unsafe-path', null, snap.detail);
				}
				try {
					db = openReadOnlySqliteConnection(snap.snapshotDbPath, {
						timeoutMs: SQLITE_BUSY_TIMEOUT_MS,
						isPrivateSnapshot: true,
					});
				} catch (openErr) {
					await snap.cleanupAsync();
					throw openErr;
				}
				this.db = db;
				this.snapshotCleanup = snap.cleanup;
				this.openedFileIdentity = snap.sourceIdentity;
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

		return this.queryOpenSnapshot(db, options, activeEnclaveId, rowLimit, queriedAtMs);
	}

	private queryOpenSnapshot(
		db: Database.Database,
		options: CrewLedgerQueryOptions,
		activeEnclaveId: string | null,
		rowLimit: number,
		queriedAtMs: number
	): CrewLedgerSnapshot {
		const makeEmpty = (
			ledgerStatus: CrewLedgerStatus,
			userVersion: number | null = null,
			errorDetail?: string
		): CrewLedgerSnapshot =>
			this.makeEmptySnapshot(activeEnclaveId, queriedAtMs, ledgerStatus, userVersion, errorDetail);

		let inReadTx = false;
		try {
			db.exec('BEGIN DEFERRED');
			inReadTx = true;

			const userVersion = Number(db.pragma('user_version', { simple: true }) ?? 0);
			if (userVersion > this.maxSupportedUserVersion) {
				db.exec('ROLLBACK');
				inReadTx = false;
				this.close();
				return makeEmpty(
					'schema-newer',
					userVersion,
					`Crew ledger schema user_version=${userVersion} exceeds max supported ${this.maxSupportedUserVersion}`
				);
			}

			let remainingTextBudget = MAX_SNAPSHOT_TEXT_BUDGET_CHARS;
			const consumeTextBudget = (chars: number): boolean => {
				if (chars <= 0) return remainingTextBudget > 0;
				remainingTextBudget -= chars;
				return remainingTextBudget >= 0;
			};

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

			// 1. Teams (display list is bounded; policy lookups and regulated-existence checks are UNCAPPED)
			const teamsById = new Map<string, CrewLedgerTeamRow>();
			const teamPolicyCache = new Map<
				string,
				{ isRegulated: boolean; enclaveId: string | null; workspaceHash: string } | null
			>();
			const teamPolicyBySlugCache = new Map<
				string,
				{ isRegulated: boolean; enclaveId: string | null; workspaceHash: string } | null
			>();
			const teams: CrewLedgerTeamRow[] = [];
			const hasTeamsTable = tables.has('teams');
			const tCols = hasTeamsTable ? getColumns('teams') : new Set<string>();
			let hasRegulatedTeams = false;

			if (hasTeamsTable) {
				// Uncapped existence check for ANY regulated team in the ledger (independent of rowLimit).
				const regClauses: string[] = [];
				if (tCols.has('enclave_id')) {
					regClauses.push(
						"(enclave_id IS NOT NULL AND (typeof(enclave_id) != 'text' OR TRIM(enclave_id) <> ''))"
					);
				}
				if (tCols.has('compliance_posture')) {
					regClauses.push(
						"(compliance_posture IS NULL OR typeof(compliance_posture) != 'text' OR LOWER(TRIM(compliance_posture)) <> 'commercial')"
					);
				}
				if (regClauses.length > 0) {
					const regHit = db
						.prepare(`SELECT 1 AS hit FROM teams WHERE ${regClauses.join(' OR ')} LIMIT 1`)
						.get() as { hit: number } | undefined;
					hasRegulatedTeams = regHit !== undefined;
				}

				const sql = `SELECT
					${tCols.has('team_id') ? boundedIdExpr('team_id', 'team_id', MAX_AUTH_IDENTITY_CHARS) : "'' AS team_id"},
					${tCols.has('display_name') ? boundedTextExpr('display_name', 'display_name', 320) : "'' AS display_name"},
					${tCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : "'commercial' AS compliance_posture"},
					${tCols.has('member_persona_ids_json') ? boundedTextExpr('member_persona_ids_json', 'member_persona_ids_json', 16384) : "'[]' AS member_persona_ids_json"},
					${tCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'},
					${tCols.has('workspace_hash') ? boundedIdExpr('workspace_hash', 'workspace_hash', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS workspace_hash'}
				FROM teams LIMIT ?`;
				const teamRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of teamRows) {
					if (
						isOversizedId(r.team_id) ||
						isOversizedId(r.enclave_id) ||
						isOversizedId(r.workspace_hash)
					) {
						continue;
					}
					const rawTeamId = extractExactLedgerId(r.team_id, MAX_AUTH_IDENTITY_CHARS);
					if (!rawTeamId) continue;
					const rawPosture = tCols.has('compliance_posture') ? r.compliance_posture : 'commercial';
					const rawEnclaveId = tCols.has('enclave_id') ? r.enclave_id : null;
					const exactEnclaveId = tCols.has('enclave_id')
						? extractExactEnclaveId(rawEnclaveId)
						: null;
					const teamWsHash =
						typeof r.workspace_hash === 'string' && r.workspace_hash.trim()
							? safeCleanString(r.workspace_hash, 64).toLowerCase().slice(0, 16)
							: '';
					const regulated = isTeamRegulated(rawPosture, rawEnclaveId) || exactEnclaveId !== null;
					const policy = {
						isRegulated: regulated,
						enclaveId: exactEnclaveId,
						workspaceHash: teamWsHash,
					};
					// Key policy caches strictly on exact raw ledger IDs (never display-normalized strings).
					teamPolicyCache.set(rawTeamId, policy);
					teamPolicyBySlugCache.set(rawTeamId.toLowerCase(), policy);

					// Compartment authorization using exact raw enclave ID before display formatting
					const permitted =
						activeEnclaveId === null
							? !regulated
							: exactEnclaveId !== INVALID_ENCLAVE_SENTINEL && exactEnclaveId === activeEnclaveId;
					const displayTeamId = safeCleanString(rawTeamId, 128);
					const displayName = safeCleanString(r.display_name, 160);
					const posture = typeof rawPosture === 'string' ? safeCleanString(rawPosture, 64) : '';
					const team: CrewLedgerTeamRow = {
						teamId: displayTeamId,
						displayName,
						compliancePosture: posture,
						enclaveId: formatDisplayEnclaveId(exactEnclaveId),
						isRegulated: regulated,
						memberPersonaIds: parseJsonStringArray(r.member_persona_ids_json),
					};
					if (!consumeTextBudget(team.teamId.length + team.displayName.length)) break;
					teamsById.set(rawTeamId, team);
					if (permitted) {
						teams.push(team);
						if (teams.length >= rowLimit) break;
					}
				}
			}

			// Prepared uncapped policy lookup by team_id (never limited by display rowLimit)
			const lookupTeamPolicyStmt =
				hasTeamsTable && tCols.has('team_id')
					? db.prepare(
							`SELECT
								${tCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : "'commercial' AS compliance_posture"},
								${tCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'},
								${tCols.has('workspace_hash') ? boundedIdExpr('workspace_hash', 'workspace_hash', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS workspace_hash'}
							FROM teams WHERE team_id = ? LIMIT 1`
						)
					: null;

			const resolveTeamPolicy = (
				teamId: string
			): { isRegulated: boolean; enclaveId: string | null; workspaceHash: string } | null => {
				if (teamPolicyCache.has(teamId)) {
					return teamPolicyCache.get(teamId) ?? null;
				}
				if (!lookupTeamPolicyStmt) {
					teamPolicyCache.set(teamId, null);
					return null;
				}
				const r = lookupTeamPolicyStmt.get(teamId) as Record<string, unknown> | undefined;
				if (!r || isOversizedId(r.enclave_id) || isOversizedId(r.workspace_hash)) {
					teamPolicyCache.set(teamId, null);
					return null;
				}
				const rawPosture = tCols.has('compliance_posture') ? r.compliance_posture : 'commercial';
				const rawEnclaveId = tCols.has('enclave_id') ? r.enclave_id : null;
				const exactEnclaveId = tCols.has('enclave_id') ? extractExactEnclaveId(rawEnclaveId) : null;
				const teamWsHash =
					typeof r.workspace_hash === 'string' && r.workspace_hash.trim()
						? safeCleanString(r.workspace_hash, 64).toLowerCase().slice(0, 16)
						: '';
				const policy = {
					isRegulated: isTeamRegulated(rawPosture, rawEnclaveId) || exactEnclaveId !== null,
					enclaveId: exactEnclaveId,
					workspaceHash: teamWsHash,
				};
				teamPolicyCache.set(teamId, policy);
				teamPolicyBySlugCache.set(teamId.toLowerCase(), policy);
				return policy;
			};

			const slugMatchClauses: string[] = [];
			if (tCols.has('team_id')) slugMatchClauses.push('LOWER(team_id) = ?');
			if (tCols.has('team_slug')) slugMatchClauses.push('LOWER(team_slug) = ?');
			if (tCols.has('slug')) slugMatchClauses.push('LOWER(slug) = ?');
			const lookupTeamPolicyBySlugStmt =
				hasTeamsTable && slugMatchClauses.length > 0
					? db.prepare(
							`SELECT
								${tCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : "'commercial' AS compliance_posture"},
								${tCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'},
								${tCols.has('workspace_hash') ? boundedIdExpr('workspace_hash', 'workspace_hash', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS workspace_hash'}
							FROM teams WHERE ${slugMatchClauses.join(' OR ')} LIMIT 1`
						)
					: null;

			const resolveTeamPolicyBySlugOrId = (
				slugOrId: string
			): { isRegulated: boolean; enclaveId: string | null; workspaceHash: string } | null => {
				const lowered = slugOrId.trim().toLowerCase();
				if (!lowered) return null;
				if (teamPolicyBySlugCache.has(lowered)) {
					return teamPolicyBySlugCache.get(lowered) ?? null;
				}
				if (!lookupTeamPolicyBySlugStmt) {
					teamPolicyBySlugCache.set(lowered, null);
					return null;
				}
				const bindArgs = slugMatchClauses.map(() => lowered);
				const r = lookupTeamPolicyBySlugStmt.get(...bindArgs) as
					| Record<string, unknown>
					| undefined;
				if (!r || isOversizedId(r.enclave_id) || isOversizedId(r.workspace_hash)) {
					teamPolicyBySlugCache.set(lowered, null);
					return null;
				}
				const rawPosture = tCols.has('compliance_posture') ? r.compliance_posture : 'commercial';
				const rawEnclaveId = tCols.has('enclave_id') ? r.enclave_id : null;
				const exactEnclaveId = tCols.has('enclave_id') ? extractExactEnclaveId(rawEnclaveId) : null;
				const teamWsHash =
					typeof r.workspace_hash === 'string' && r.workspace_hash.trim()
						? safeCleanString(r.workspace_hash, 64).toLowerCase().slice(0, 16)
						: '';
				const policy = {
					isRegulated: isTeamRegulated(rawPosture, rawEnclaveId) || exactEnclaveId !== null,
					enclaveId: exactEnclaveId,
					workspaceHash: teamWsHash,
				};
				teamPolicyBySlugCache.set(lowered, policy);
				return policy;
			};

			// 2. Efforts (INV-13 HARD FLOOR: NEVER SELECT workspace_root_canonical)
			const allowedEffortIds = new Set<string>();
			const rawEffortWorkspaceHashById = new Map<string, string>();
			let regulatedEffortsWithheldCount = 0;
			const withheldRegulatedWorkspaceHashSet = new Set<string>();

			// Uncapped regulated-workspace classification for teams with explicit workspace_hash
			// (independent of the 1,000-row display limit so older regulated workspaces cannot be treated as commercial).
			if (hasTeamsTable && tCols.has('workspace_hash')) {
				const teamWsSql = `SELECT DISTINCT
					${boundedIdExpr('workspace_hash', 'workspace_hash', MAX_AUTH_IDENTITY_CHARS)},
					${tCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : "'commercial' AS compliance_posture"},
					${tCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'}
				FROM teams
				WHERE workspace_hash IS NOT NULL AND TRIM(CAST(workspace_hash AS TEXT)) <> ''`;
				const teamWsRows = db.prepare(teamWsSql).iterate() as IterableIterator<
					Record<string, unknown>
				>;
				for (const tr of teamWsRows) {
					if (isOversizedId(tr.workspace_hash)) continue;
					const teamWsHash =
						typeof tr.workspace_hash === 'string' && tr.workspace_hash.trim()
							? safeCleanString(tr.workspace_hash, 64).toLowerCase().slice(0, 16)
							: '';
					if (!teamWsHash) continue;
					if (isOversizedId(tr.enclave_id)) {
						withheldRegulatedWorkspaceHashSet.add(teamWsHash);
						continue;
					}
					const rawPosture = tCols.has('compliance_posture') ? tr.compliance_posture : 'commercial';
					const rawEnclaveId = tCols.has('enclave_id') ? tr.enclave_id : null;
					const teamEnclaveId = tCols.has('enclave_id')
						? extractExactEnclaveId(rawEnclaveId)
						: null;
					const regulated = isTeamRegulated(rawPosture, rawEnclaveId) || teamEnclaveId !== null;
					if (
						regulated &&
						(activeEnclaveId === null ||
							teamEnclaveId === INVALID_ENCLAVE_SENTINEL ||
							teamEnclaveId !== activeEnclaveId)
					) {
						withheldRegulatedWorkspaceHashSet.add(teamWsHash);
					}
				}
			}

			const efforts: CrewLedgerEffortRow[] = [];
			if (tables.has('efforts')) {
				const eCols = getColumns('efforts');

				// Uncapped regulated-workspace classification across ALL efforts (independent of rowLimit).
				// Guarantees a workspace whose only regulated effort is older than row 1,000 is still
				// recorded in withheldRegulatedWorkspaceHashes and never leaks into commercial analytics.
				const effortCompartmentWhere: string[] = [];
				if (eCols.has('team_id')) effortCompartmentWhere.push('team_id IS NOT NULL');
				if (eCols.has('enclave_id')) effortCompartmentWhere.push('enclave_id IS NOT NULL');
				if (eCols.has('compliance_posture')) {
					effortCompartmentWhere.push('compliance_posture IS NOT NULL');
				}
				if (eCols.has('compliance_regime')) {
					effortCompartmentWhere.push('compliance_regime IS NOT NULL');
				}
				if (
					effortCompartmentWhere.length > 0 &&
					(eCols.has('workspace_hash') || eCols.has('team_id'))
				) {
					const uncappedWsSql = `SELECT DISTINCT
						${eCols.has('workspace_hash') ? boundedIdExpr('workspace_hash', 'workspace_hash', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS workspace_hash'},
						${eCols.has('team_id') ? boundedIdExpr('team_id', 'team_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS team_id'},
						${eCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'},
						${eCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : 'NULL AS compliance_posture'},
						${eCols.has('compliance_regime') ? boundedTextExpr('compliance_regime', 'compliance_regime', 128) : 'NULL AS compliance_regime'}
					FROM efforts
					WHERE ${effortCompartmentWhere.join(' OR ')}`;
					const wsRows = db.prepare(uncappedWsSql).iterate() as IterableIterator<
						Record<string, unknown>
					>;
					for (const wr of wsRows) {
						if (isOversizedId(wr.workspace_hash)) continue;
						const explicitWsHash =
							typeof wr.workspace_hash === 'string' && wr.workspace_hash.trim()
								? safeCleanString(wr.workspace_hash, 64).toLowerCase().slice(0, 16)
								: '';
						if (isOversizedId(wr.team_id) || isOversizedId(wr.enclave_id)) {
							if (explicitWsHash) {
								withheldRegulatedWorkspaceHashSet.add(explicitWsHash);
							}
							continue;
						}
						const rawTeamId =
							wr.team_id === null || wr.team_id === undefined
								? null
								: extractExactLedgerId(wr.team_id, MAX_AUTH_IDENTITY_CHARS);
						const hasRawTeam = wr.team_id !== null && wr.team_id !== undefined;
						const teamPolicy = rawTeamId ? resolveTeamPolicy(rawTeamId) : null;
						const resolvedWsHash = explicitWsHash || teamPolicy?.workspaceHash || '';
						if (!resolvedWsHash) continue;

						if (hasRawTeam && teamPolicy === null) {
							withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
							continue;
						}

						const rowEnclaveId = eCols.has('enclave_id')
							? extractExactEnclaveId(wr.enclave_id)
							: null;
						const rowPostureRegulated =
							(eCols.has('compliance_posture') &&
								wr.compliance_posture !== null &&
								wr.compliance_posture !== undefined &&
								isRawPostureRegulated(wr.compliance_posture)) ||
							(eCols.has('compliance_regime') &&
								wr.compliance_regime !== null &&
								wr.compliance_regime !== undefined &&
								isRawPostureRegulated(wr.compliance_regime));

						if (teamPolicy?.enclaveId && rowEnclaveId && teamPolicy.enclaveId !== rowEnclaveId) {
							withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
							continue;
						}
						const effortEnclaveId = rowEnclaveId ?? teamPolicy?.enclaveId ?? null;
						const regulated =
							Boolean(teamPolicy?.isRegulated) || rowPostureRegulated || effortEnclaveId !== null;
						if (
							regulated &&
							(activeEnclaveId === null ||
								effortEnclaveId === INVALID_ENCLAVE_SENTINEL ||
								effortEnclaveId !== activeEnclaveId)
						) {
							withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
						}
					}
				}

				const sql = `SELECT
					${eCols.has('effort_id') ? boundedIdExpr('effort_id', 'effort_id', MAX_AUTH_IDENTITY_CHARS) : "'' AS effort_id"},
					${eCols.has('title') ? boundedTextExpr('title', 'title', 512) : "'' AS title"},
					${eCols.has('domain') ? boundedTextExpr('domain', 'domain', 160) : "'' AS domain"},
					${eCols.has('status') ? boundedTextExpr('status', 'status', 128) : "'active' AS status"},
					${eCols.has('north_star') ? boundedTextExpr('north_star', 'north_star', 640) : "'' AS north_star"},
					${eCols.has('workspace_label') ? boundedTextExpr('workspace_label', 'workspace_label', 512) : "'' AS workspace_label"},
					${eCols.has('workspace_hash') ? boundedIdExpr('workspace_hash', 'workspace_hash', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS workspace_hash'},
					${eCols.has('budget_cap_usd') ? 'budget_cap_usd' : 'NULL AS budget_cap_usd'},
					${eCols.has('spent_usd') ? 'spent_usd' : 'NULL AS spent_usd'},
					${eCols.has('tokens_input') ? 'tokens_input' : '0 AS tokens_input'},
					${eCols.has('tokens_output') ? 'tokens_output' : '0 AS tokens_output'},
					${eCols.has('tokens_cache_read') ? 'tokens_cache_read' : '0 AS tokens_cache_read'},
					${eCols.has('cache_savings_usd') ? 'cache_savings_usd' : 'NULL AS cache_savings_usd'},
					${eCols.has('verified_value_vv') ? 'verified_value_vv' : '0.0 AS verified_value_vv'},
					${eCols.has('active_persona') ? boundedTextExpr('active_persona', 'active_persona', 128) : 'NULL AS active_persona'},
					${eCols.has('active_harness') ? boundedTextExpr('active_harness', 'active_harness', 128) : 'NULL AS active_harness'},
					${eCols.has('latest_release_version') ? boundedTextExpr('latest_release_version', 'latest_release_version', 128) : 'NULL AS latest_release_version'},
					${eCols.has('latest_release_verdict') ? boundedTextExpr('latest_release_verdict', 'latest_release_verdict', 128) : 'NULL AS latest_release_verdict'},
					${eCols.has('team_id') ? boundedIdExpr('team_id', 'team_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS team_id'},
					${eCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'},
					${eCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : 'NULL AS compliance_posture'},
					${eCols.has('compliance_regime') ? boundedTextExpr('compliance_regime', 'compliance_regime', 128) : 'NULL AS compliance_regime'},
					${eCols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms'},
					${eCols.has('updated_at_ms') ? 'updated_at_ms' : '0 AS updated_at_ms'}
				FROM efforts ORDER BY updated_at_ms DESC LIMIT ?`;
				const effortRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of effortRows) {
					if (
						isOversizedId(r.effort_id) ||
						isOversizedId(r.team_id) ||
						isOversizedId(r.workspace_hash) ||
						isOversizedId(r.enclave_id)
					) {
						if (isOversizedId(r.team_id) || isOversizedId(r.enclave_id)) {
							regulatedEffortsWithheldCount += 1;
						}
						continue;
					}
					const rawEffortId = extractExactLedgerId(r.effort_id, MAX_AUTH_IDENTITY_CHARS);
					if (!rawEffortId) continue;
					const hasRawTeamId = r.team_id !== null && r.team_id !== undefined;
					const rawTeamId = hasRawTeamId
						? extractExactLedgerId(r.team_id, MAX_AUTH_IDENTITY_CHARS)
						: null;
					const teamPolicy = rawTeamId ? resolveTeamPolicy(rawTeamId) : null;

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
					const resolvedWsHash = explicitWsHash || teamPolicy?.workspaceHash || '';
					const workspaceHashResolved = resolvedWsHash.length > 0;

					// Fail closed: withhold any effort tagged with a team_id whose team cannot be resolved.
					if (hasRawTeamId && teamPolicy === null) {
						regulatedEffortsWithheldCount += 1;
						if (workspaceHashResolved) {
							withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
						}
						continue;
					}

					const rowEnclaveId = eCols.has('enclave_id') ? extractExactEnclaveId(r.enclave_id) : null;
					const rowPostureRegulated =
						(eCols.has('compliance_posture') &&
							r.compliance_posture !== null &&
							r.compliance_posture !== undefined &&
							isRawPostureRegulated(r.compliance_posture)) ||
						(eCols.has('compliance_regime') &&
							r.compliance_regime !== null &&
							r.compliance_regime !== undefined &&
							isRawPostureRegulated(r.compliance_regime));

					// Reject contradictory team vs row enclave tags fail-closed
					if (teamPolicy?.enclaveId && rowEnclaveId && teamPolicy.enclaveId !== rowEnclaveId) {
						regulatedEffortsWithheldCount += 1;
						if (workspaceHashResolved) {
							withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
						}
						continue;
					}

					const effortEnclaveId = rowEnclaveId ?? teamPolicy?.enclaveId ?? null;
					const regulated =
						Boolean(teamPolicy?.isRegulated) || rowPostureRegulated || effortEnclaveId !== null;

					// Enforce Regulated Enclave Compartment Wall
					if (activeEnclaveId === null) {
						if (regulated) {
							regulatedEffortsWithheldCount += 1;
							if (workspaceHashResolved) {
								withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
							}
							continue;
						}
					} else if (
						effortEnclaveId === INVALID_ENCLAVE_SENTINEL ||
						effortEnclaveId !== activeEnclaveId
					) {
						if (regulated) {
							regulatedEffortsWithheldCount += 1;
							if (workspaceHashResolved) {
								withheldRegulatedWorkspaceHashSet.add(resolvedWsHash);
							}
						}
						continue;
					}

					const title = safeCleanString(r.title, 240);
					const northStar = safeCleanString(r.north_star, 300);
					if (!consumeTextBudget(title.length + northStar.length + workspaceLabel.length)) {
						break;
					}

					// Authorize using the exact, unmodified ledger effort ID (never truncated or redacted).
					allowedEffortIds.add(rawEffortId);
					if (resolvedWsHash) {
						rawEffortWorkspaceHashById.set(rawEffortId, resolvedWsHash);
					}
					const effortId = safeCleanString(rawEffortId, 128);
					const teamId = rawTeamId === null ? null : safeCleanString(rawTeamId, 128) || null;
					efforts.push({
						effortId,
						title,
						domain: safeCleanString(r.domain, 80),
						status: safeCleanString(r.status, 64),
						northStar,
						workspaceLabel,
						workspaceHash: resolvedWsHash,
						workspaceHashResolved,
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
						enclaveId: formatDisplayEnclaveId(effortEnclaveId),
						createdAtMs: parseTimestampMs(r.created_at_ms),
						updatedAtMs: parseTimestampMs(r.updated_at_ms),
					});
					if (efforts.length >= rowLimit) break;
				}
			}

			const hasEffortsTable = tables.has('efforts');
			const isEffortPermitted = (effortId: string | null): boolean => {
				if (!hasEffortsTable) return activeEnclaveId === null && !hasRegulatedTeams;
				if (!effortId) return activeEnclaveId === null && !hasRegulatedTeams;
				return allowedEffortIds.has(effortId);
			};

			const isCompartmentRowPermitted = (
				row: Record<string, unknown>,
				cols: Set<string>,
				effortColName: string = 'effort_id'
			): boolean => {
				let hasExplicitTag = false;
				let hasPositiveEnclaveMatch = false;

				if (
					cols.has(effortColName) &&
					row[effortColName] !== null &&
					row[effortColName] !== undefined
				) {
					const rawEffortId = extractExactLedgerId(row[effortColName], MAX_AUTH_IDENTITY_CHARS);
					if (!rawEffortId) return false;
					hasExplicitTag = true;
					if (!isEffortPermitted(rawEffortId)) return false;
					if (activeEnclaveId !== null) hasPositiveEnclaveMatch = true;
				}

				if (cols.has('team_id') && row.team_id !== null && row.team_id !== undefined) {
					const rawTeamId = extractExactLedgerId(row.team_id, MAX_AUTH_IDENTITY_CHARS);
					if (!rawTeamId) return false;
					hasExplicitTag = true;
					const team = resolveTeamPolicy(rawTeamId);
					if (!team) return false;
					if (activeEnclaveId === null) {
						if (team.isRegulated) return false;
					} else {
						if (team.enclaveId !== activeEnclaveId) return false;
						hasPositiveEnclaveMatch = true;
					}
				}

				if (cols.has('enclave_id') && row.enclave_id !== null && row.enclave_id !== undefined) {
					const rowEnc = extractExactEnclaveId(row.enclave_id);
					if (rowEnc === INVALID_ENCLAVE_SENTINEL) return false;
					if (rowEnc !== null) {
						hasExplicitTag = true;
						if (activeEnclaveId === null || rowEnc !== activeEnclaveId) return false;
						hasPositiveEnclaveMatch = true;
					}
				}

				for (const postureCol of ['compliance_posture', 'compliance_regime'] as const) {
					if (cols.has(postureCol) && row[postureCol] !== null && row[postureCol] !== undefined) {
						if (typeof row[postureCol] !== 'string') return false;
						const rawPosture = row[postureCol];
						if (rawPosture.length > 0) {
							hasExplicitTag = true;
							if (CONTROL_OR_BIDI_RE.test(rawPosture)) return false;
							const rowRegulated = isRawPostureRegulated(rawPosture);
							if (activeEnclaveId === null && rowRegulated) return false;
						}
					}
				}

				if (hasExplicitTag) {
					if (activeEnclaveId !== null && !hasPositiveEnclaveMatch) return false;
					return true;
				}

				// Untagged row: fail closed whenever regulated teams exist or querying a specific enclave
				return activeEnclaveId === null && !hasRegulatedTeams;
			};

			// 3. Runs
			const runs: CrewLedgerRunRow[] = [];
			if (tables.has('runs')) {
				const rCols = getColumns('runs');
				const sql = `SELECT
					${rCols.has('run_id') ? boundedIdExpr('run_id', 'run_id') : "'' AS run_id"},
					${rCols.has('effort_id') ? boundedIdExpr('effort_id', 'effort_id') : "'' AS effort_id"},
					${rCols.has('persona_id') ? boundedTextExpr('persona_id', 'persona_id', 128) : "'' AS persona_id"},
					${rCols.has('harness_type') ? boundedTextExpr('harness_type', 'harness_type', 128) : "'' AS harness_type"},
					${rCols.has('harness_session_ref') ? boundedIdExpr('harness_session_ref', 'harness_session_ref') : 'NULL AS harness_session_ref'},
					${rCols.has('slice_id') ? boundedIdExpr('slice_id', 'slice_id') : 'NULL AS slice_id'},
					${rCols.has('status') ? boundedTextExpr('status', 'status', 128) : "'' AS status"},
					${rCols.has('started_at_ms') ? 'started_at_ms' : '0 AS started_at_ms'},
					${rCols.has('ended_at_ms') ? 'ended_at_ms' : 'NULL AS ended_at_ms'},
					${rCols.has('exit_code') ? 'exit_code' : 'NULL AS exit_code'},
					${rCols.has('workflow_mode') ? "COALESCE(SUBSTR(CAST(workflow_mode AS TEXT), 1, 32), 'standard') AS workflow_mode" : "'standard' AS workflow_mode"}
				FROM runs ORDER BY started_at_ms DESC LIMIT ?`;
				const runRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of runRows) {
					if (
						isOversizedId(r.run_id) ||
						isOversizedId(r.effort_id) ||
						isOversizedId(r.harness_session_ref) ||
						isOversizedId(r.slice_id)
					) {
						continue;
					}
					const rawEffortId = extractExactLedgerId(r.effort_id, MAX_AUTH_IDENTITY_CHARS);
					if (!isEffortPermitted(rawEffortId)) continue;
					const effortId = rawEffortId ? safeCleanString(rawEffortId, 128) : '';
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
					if (runs.length >= rowLimit) break;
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
						? "COALESCE(SUBSTR(CAST(r.workflow_mode AS TEXT), 1, 32), 'standard')"
						: "'standard'";
				const rawSliceSql =
					canJoinRuns && rCols.has('slice_id') && sCols.has('slice_id')
						? "CASE WHEN s.slice_id IS NOT NULL AND TRIM(CAST(s.slice_id AS TEXT)) <> '' THEN s.slice_id ELSE r.slice_id END"
						: sCols.has('slice_id')
							? 's.slice_id'
							: canJoinRuns && rCols.has('slice_id')
								? 'r.slice_id'
								: null;
				const sliceExpr = rawSliceSql ? boundedIdExpr(rawSliceSql, 'slice_id') : 'NULL AS slice_id';

				const whereConditions = [`${workflowExpr} != 'fast'`];
				const statParams: unknown[] = [];
				if (typeof options.sinceMs === 'number' && sCols.has('created_at_ms')) {
					whereConditions.push('s.created_at_ms >= ?');
					statParams.push(options.sinceMs);
				}
				statParams.push(MAX_COMPARTMENT_SCAN_ROWS);

				const sql = `SELECT
					${sCols.has('stat_id') ? 's.stat_id' : '0 AS stat_id'},
					${sCols.has('idempotency_key') ? boundedIdExpr('s.idempotency_key', 'idempotency_key') : 'NULL AS idempotency_key'},
					${sCols.has('effort_id') ? boundedIdExpr('s.effort_id', 'effort_id') : "'' AS effort_id"},
					${sCols.has('run_id') ? boundedIdExpr('s.run_id', 'run_id') : 'NULL AS run_id'},
					${sCols.has('persona_id') ? boundedTextExpr('s.persona_id', 'persona_id', 128) : "'' AS persona_id"},
					${sCols.has('harness_type') ? boundedTextExpr('s.harness_type', 'harness_type', 128) : "'' AS harness_type"},
					${sCols.has('milestone_id') ? boundedIdExpr('s.milestone_id', 'milestone_id') : 'NULL AS milestone_id'},
					${sCols.has('current_focus') ? boundedTextExpr('s.current_focus', 'current_focus', 512) : "'' AS current_focus"},
					${sliceExpr},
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
					${sCols.has('accepted_by') ? boundedTextExpr('s.accepted_by', 'accepted_by', 64) : 'NULL AS accepted_by'},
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

				const statRows = db.prepare(sql).iterate(...statParams) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of statRows) {
					if (
						isOversizedId(r.effort_id) ||
						isOversizedId(r.run_id) ||
						isOversizedId(r.idempotency_key) ||
						isOversizedId(r.milestone_id) ||
						isOversizedId(r.slice_id)
					) {
						continue;
					}
					const rawEffortId = extractExactLedgerId(r.effort_id, MAX_AUTH_IDENTITY_CHARS);
					if (!isEffortPermitted(rawEffortId)) continue;
					const effortId = rawEffortId ? safeCleanString(rawEffortId, 128) : '';

					const currentFocus = safeCleanString(r.current_focus, 240);
					if (!consumeTextBudget(currentFocus.length + effortId.length)) break;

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
						currentFocus,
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
					if (personaRunStats.length >= rowLimit) break;
				}
			}

			// 5. Fast Runs (optional table, strictly 0.0 VV; compartment-gated even when effort_id is NULL)
			const fastRuns: CrewLedgerFastRunRow[] = [];
			if (tables.has('fast_runs')) {
				const fCols = getColumns('fast_runs');
				const sql = `SELECT
					${fCols.has('fast_run_id') ? boundedIdExpr('fast_run_id', 'fast_run_id') : fCols.has('id') ? boundedIdExpr('id', 'fast_run_id') : "'' AS fast_run_id"},
					${fCols.has('effort_id') ? boundedIdExpr('effort_id', 'effort_id') : 'NULL AS effort_id'},
					${fCols.has('run_id') ? boundedIdExpr('run_id', 'run_id') : 'NULL AS run_id'},
					${fCols.has('persona_id') ? boundedTextExpr('persona_id', 'persona_id', 128) : 'NULL AS persona_id'},
					${fCols.has('route') ? boundedTextExpr('route', 'route', 128) : "'go_fast' AS route"},
					${fCols.has('adoption_state') ? boundedTextExpr('adoption_state', 'adoption_state', 128) : 'NULL AS adoption_state'},
					${fCols.has('budget_spent_usd') ? 'budget_spent_usd' : 'NULL AS budget_spent_usd'},
					${fCols.has('team_id') ? boundedIdExpr('team_id', 'team_id') : 'NULL AS team_id'},
					${fCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id') : 'NULL AS enclave_id'},
					${fCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : 'NULL AS compliance_posture'},
					${fCols.has('compliance_regime') ? boundedTextExpr('compliance_regime', 'compliance_regime', 128) : 'NULL AS compliance_regime'},
					${fCols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms'}
				FROM fast_runs ORDER BY created_at_ms DESC LIMIT ?`;
				const fastRunRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of fastRunRows) {
					if (
						isOversizedId(r.fast_run_id) ||
						isOversizedId(r.effort_id) ||
						isOversizedId(r.run_id)
					) {
						continue;
					}
					if (!isCompartmentRowPermitted(r, fCols, 'effort_id')) continue;
					const effortId = r.effort_id === null ? null : safeCleanString(r.effort_id, 128) || null;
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
					if (fastRuns.length >= rowLimit) break;
				}
			}

			// 6. Team Contributions (kept strictly as Team/Fleet rollups; BOTH source team & destination effort gated)
			const teamContributions: CrewLedgerTeamContributionRow[] = [];
			if (tables.has('team_contributions')) {
				const cCols = getColumns('team_contributions');
				const sql = `SELECT
					${cCols.has('contrib_id') ? boundedIdExpr('contrib_id', 'contrib_id') : "'' AS contrib_id"},
					${cCols.has('from_team_slug') ? boundedIdExpr('from_team_slug', 'from_team_slug') : "'' AS from_team_slug"},
					${cCols.has('to_project_slug') ? boundedTextExpr('to_project_slug', 'to_project_slug', 256) : "'' AS to_project_slug"},
					${cCols.has('to_effort_id') ? boundedIdExpr('to_effort_id', 'to_effort_id') : 'NULL AS to_effort_id'},
					${cCols.has('canon_or_deliverable') ? boundedTextExpr('canon_or_deliverable', 'canon_or_deliverable', 512) : "'' AS canon_or_deliverable"},
					${cCols.has('kind') ? boundedTextExpr('kind', 'kind', 128) : "'' AS kind"},
					${cCols.has('vv_contributed') ? 'vv_contributed' : '0.0 AS vv_contributed'},
					${cCols.has('est_hours_saved') ? 'est_hours_saved' : '0.0 AS est_hours_saved'},
					${cCols.has('est_budget_saved_usd') ? 'est_budget_saved_usd' : '0.0 AS est_budget_saved_usd'},
					${cCols.has('tokens_used') ? 'tokens_used' : '0 AS tokens_used'},
					${cCols.has('status') ? boundedTextExpr('status', 'status', 64) : "'pending' AS status"},
					${cCols.has('team_id') ? boundedIdExpr('team_id', 'team_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS team_id'},
					${cCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id', MAX_AUTH_IDENTITY_CHARS) : 'NULL AS enclave_id'},
					${cCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : 'NULL AS compliance_posture'},
					${cCols.has('compliance_regime') ? boundedTextExpr('compliance_regime', 'compliance_regime', 128) : 'NULL AS compliance_regime'},
					${cCols.has('created_at') ? 'created_at' : cCols.has('created_at_ms') ? 'created_at_ms AS created_at' : '0 AS created_at'}
				FROM team_contributions LIMIT ?`;
				const contribRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of contribRows) {
					if (
						isOversizedId(r.contrib_id) ||
						isOversizedId(r.from_team_slug) ||
						isOversizedId(r.to_effort_id)
					) {
						continue;
					}
					const rawToEffortId =
						r.to_effort_id === null || r.to_effort_id === undefined
							? null
							: extractExactLedgerId(r.to_effort_id, MAX_AUTH_IDENTITY_CHARS);
					if (r.to_effort_id !== null && r.to_effort_id !== undefined && !rawToEffortId) {
						continue;
					}
					const rawFromTeamSlug =
						r.from_team_slug === null || r.from_team_slug === undefined
							? ''
							: (extractExactLedgerId(r.from_team_slug, MAX_AUTH_IDENTITY_CHARS) ?? '');
					const toEffortId =
						rawToEffortId === null ? null : safeCleanString(rawToEffortId, 128) || null;
					const fromTeamSlug = safeCleanString(rawFromTeamSlug, 128);

					// Check destination effort & any explicit compartment columns on the contribution row
					if (rawToEffortId !== null) {
						if (!isCompartmentRowPermitted(r, cCols, 'to_effort_id')) continue;
					} else {
						// Unlinked contribution (to_effort_id IS NULL):
						// In an enclave view, withhold unless explicit enclave/team column matches activeEnclaveId
						// AND the source team also belongs to activeEnclaveId.
						if (activeEnclaveId !== null) {
							const hasExplicitMatchingEnclave =
								cCols.has('enclave_id') && extractExactEnclaveId(r.enclave_id) === activeEnclaveId;
							if (!hasExplicitMatchingEnclave) continue;
							if (!isCompartmentRowPermitted(r, cCols, 'to_effort_id')) continue;
						} else if (!isCompartmentRowPermitted(r, cCols, 'to_effort_id')) {
							continue;
						}
					}

					// Check source team compartment (uncapped lookup using exact raw team slug/ID, fail closed)
					if (hasTeamsTable) {
						const sourceTeam = rawFromTeamSlug
							? resolveTeamPolicyBySlugOrId(rawFromTeamSlug)
							: null;
						if (sourceTeam !== null) {
							if (activeEnclaveId === null) {
								if (sourceTeam.isRegulated) continue;
							} else if (sourceTeam.enclaveId !== activeEnclaveId) {
								continue;
							}
						} else {
							// Source team cannot be resolved in teams table
							if (activeEnclaveId !== null || hasRegulatedTeams) {
								continue;
							}
						}
					} else if (activeEnclaveId !== null) {
						continue;
					}

					const canonOrDeliverable = safeCleanString(r.canon_or_deliverable, 240);
					if (!consumeTextBudget(canonOrDeliverable.length + fromTeamSlug.length)) break;

					const status = safeCleanString(r.status, 32).toLowerCase();
					const rawVv = toFiniteNumber(r.vv_contributed, 0);
					// INV-14: pending/rejected cross-team contributions strictly yield 0.0 VV
					const vvContributed =
						(status === 'verified' || status === 'accepted') && rawVv > 0 ? rawVv : 0.0;
					teamContributions.push({
						contribId: safeCleanString(r.contrib_id, 128),
						fromTeamSlug,
						toProjectSlug: safeCleanString(r.to_project_slug, 128),
						toEffortId,
						canonOrDeliverable,
						kind: safeCleanString(r.kind, 64),
						vvContributed,
						estHoursSaved: toFiniteNumber(r.est_hours_saved),
						estBudgetSavedUsd: toFiniteNumber(r.est_budget_saved_usd),
						tokensUsed: toFiniteNumber(r.tokens_used),
						status,
						createdAtMs: parseTimestampMs(r.created_at),
					});
					if (teamContributions.length >= rowLimit) break;
				}
			}

			// 7. Canon Decisions (matched via owner_slug, gated by enclave compartment)
			const canonDecisions: CrewLedgerCanonDecisionRow[] = [];
			if (tables.has('canon_decisions')) {
				const dCols = getColumns('canon_decisions');
				const sql = `SELECT
					${dCols.has('canon_id') ? boundedIdExpr('canon_id', 'canon_id') : "'' AS canon_id"},
					${dCols.has('title') ? boundedTextExpr('title', 'title', 400) : "'' AS title"},
					${dCols.has('owner_slug') ? boundedTextExpr('owner_slug', 'owner_slug', 128) : "'' AS owner_slug"},
					${dCols.has('summary') ? boundedTextExpr('summary', 'summary', 640) : "'' AS summary"},
					${dCols.has('status') ? boundedTextExpr('status', 'status', 128) : "'' AS status"},
					${dCols.has('effort_id') ? boundedIdExpr('effort_id', 'effort_id') : 'NULL AS effort_id'},
					${dCols.has('team_id') ? boundedIdExpr('team_id', 'team_id') : 'NULL AS team_id'},
					${dCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id') : 'NULL AS enclave_id'},
					${dCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : 'NULL AS compliance_posture'},
					${dCols.has('compliance_regime') ? boundedTextExpr('compliance_regime', 'compliance_regime', 128) : 'NULL AS compliance_regime'},
					${dCols.has('updated_at') ? 'updated_at' : dCols.has('updated_at_ms') ? 'updated_at_ms AS updated_at' : '0 AS updated_at'}
				FROM canon_decisions LIMIT ?`;
				const canonRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of canonRows) {
					if (isOversizedId(r.canon_id)) continue;
					if (!isCompartmentRowPermitted(r, dCols)) continue;
					const title = safeCleanString(r.title, 200);
					const summary = safeCleanString(r.summary, 300);
					if (!consumeTextBudget(title.length + summary.length)) break;
					canonDecisions.push({
						canonId: safeCleanString(r.canon_id, 128),
						title,
						ownerSlug: safeCleanString(r.owner_slug, 64).toLowerCase(),
						summary,
						status: safeCleanString(r.status, 64),
						updatedAtMs: parseTimestampMs(r.updated_at),
					});
					if (canonDecisions.length >= rowLimit) break;
				}
			}

			// 8. Effort Releases
			const effortReleases: CrewLedgerReleaseRow[] = [];
			if (tables.has('effort_releases')) {
				const relCols = getColumns('effort_releases');
				const sql = `SELECT
					${relCols.has('release_id') ? boundedIdExpr('release_id', 'release_id') : "'' AS release_id"},
					${relCols.has('effort_id') ? boundedIdExpr('effort_id', 'effort_id') : "'' AS effort_id"},
					${relCols.has('version_label') ? boundedTextExpr('version_label', 'version_label', 128) : "'' AS version_label"},
					${relCols.has('target_surface') ? boundedTextExpr('target_surface', 'target_surface', 128) : "'' AS target_surface"},
					${relCols.has('verdict') ? boundedTextExpr('verdict', 'verdict', 128) : "'' AS verdict"},
					${relCols.has('vibes_seal_verified') ? 'vibes_seal_verified' : '0 AS vibes_seal_verified'},
					${relCols.has('vv_shipped') ? 'vv_shipped' : '0.0 AS vv_shipped'},
					${relCols.has('notes') ? boundedTextExpr('notes', 'notes', 640) : "'' AS notes"},
					${relCols.has('created_at_ms') ? 'created_at_ms' : '0 AS created_at_ms'}
				FROM effort_releases ORDER BY created_at_ms DESC LIMIT ?`;
				const releaseRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of releaseRows) {
					if (isOversizedId(r.release_id) || isOversizedId(r.effort_id)) continue;
					const rawEffortId = extractExactLedgerId(r.effort_id, MAX_AUTH_IDENTITY_CHARS);
					if (!isEffortPermitted(rawEffortId)) continue;
					const effortId = rawEffortId ? safeCleanString(rawEffortId, 128) : '';
					const notes = safeCleanString(r.notes, 300);
					if (!consumeTextBudget(notes.length + effortId.length)) break;
					effortReleases.push({
						releaseId: safeCleanString(r.release_id, 128),
						effortId,
						versionLabel: safeCleanString(r.version_label, 64),
						targetSurface: safeCleanString(r.target_surface, 64),
						verdict: safeCleanString(r.verdict, 64),
						vibesSealVerified: Number(r.vibes_seal_verified) === 1,
						vvShipped: Math.max(0, toFiniteNumber(r.vv_shipped)),
						notes,
						createdAtMs: parseTimestampMs(r.created_at_ms),
					});
					if (effortReleases.length >= rowLimit) break;
				}
			}

			// 9. Harness Sessions Cache (INV-13: NEVER SELECT workspace_root_canonical; gated by enclave compartment)
			const harnessSessionsCache: CrewLedgerHarnessSessionCacheRow[] = [];
			if (tables.has('harness_sessions_cache')) {
				const effortWorkspaceHashById = new Map<string, string>();
				for (const eff of efforts) {
					if (eff.workspaceHash) {
						effortWorkspaceHashById.set(eff.effortId, eff.workspaceHash);
					}
				}
				const hCols = getColumns('harness_sessions_cache');
				const sql = `SELECT
					${hCols.has('session_key') ? boundedIdExpr('session_key', 'session_key') : "'' AS session_key"},
					${hCols.has('harness_type') ? boundedTextExpr('harness_type', 'harness_type', 128) : "'' AS harness_type"},
					${hCols.has('workspace_label') ? boundedTextExpr('workspace_label', 'workspace_label', 512) : "'' AS workspace_label"},
					${hCols.has('workspace_hash') ? boundedIdExpr('workspace_hash', 'workspace_hash', 128) : 'NULL AS workspace_hash'},
					${hCols.has('attributed_personas_json') ? boundedTextExpr('attributed_personas_json', 'attributed_personas_json', 16384) : "'[]' AS attributed_personas_json"},
					${hCols.has('tokens_input') ? 'tokens_input' : '0 AS tokens_input'},
					${hCols.has('tokens_output') ? 'tokens_output' : '0 AS tokens_output'},
					${hCols.has('tokens_cache_read') ? 'tokens_cache_read' : '0 AS tokens_cache_read'},
					${hCols.has('tokens_cache_write') ? 'tokens_cache_write' : '0 AS tokens_cache_write'},
					${hCols.has('cost_usd') ? 'cost_usd' : 'NULL AS cost_usd'},
					${hCols.has('effort_id') ? boundedIdExpr('effort_id', 'effort_id') : 'NULL AS effort_id'},
					${hCols.has('team_id') ? boundedIdExpr('team_id', 'team_id') : 'NULL AS team_id'},
					${hCols.has('enclave_id') ? boundedIdExpr('enclave_id', 'enclave_id') : 'NULL AS enclave_id'},
					${hCols.has('compliance_posture') ? boundedTextExpr('compliance_posture', 'compliance_posture', 128) : 'NULL AS compliance_posture'},
					${hCols.has('compliance_regime') ? boundedTextExpr('compliance_regime', 'compliance_regime', 128) : 'NULL AS compliance_regime'},
					${hCols.has('updated_at_ms') ? 'updated_at_ms' : '0 AS updated_at_ms'}
				FROM harness_sessions_cache ORDER BY updated_at_ms DESC LIMIT ?`;
				const sessionRows = db.prepare(sql).iterate(MAX_COMPARTMENT_SCAN_ROWS) as IterableIterator<
					Record<string, unknown>
				>;
				for (const r of sessionRows) {
					if (isOversizedId(r.session_key) || isOversizedId(r.workspace_hash)) continue;
					if (!isCompartmentRowPermitted(r, hCols)) continue;
					const rawLabel = safeCleanString(r.workspace_label, 120);
					const exactEffortId =
						r.effort_id === null || r.effort_id === undefined
							? null
							: extractExactLedgerId(r.effort_id, MAX_AUTH_IDENTITY_CHARS);
					const displayEffortId = exactEffortId
						? safeCleanString(exactEffortId, 128) || null
						: null;
					const hasRawWsHash =
						r.workspace_hash !== null &&
						r.workspace_hash !== undefined &&
						(typeof r.workspace_hash !== 'string' || r.workspace_hash.trim().length > 0);
					const rawWsHash =
						r.workspace_hash === null || r.workspace_hash === undefined
							? null
							: safeCleanString(r.workspace_hash, 64) || null;
					if (hasRawWsHash && !rawWsHash) continue;
					const resolvedWsHash =
						rawWsHash ??
						(exactEffortId ? (rawEffortWorkspaceHashById.get(exactEffortId) ?? null) : null);
					const normalizedResolvedWsHash = resolvedWsHash
						? resolvedWsHash.toLowerCase().slice(0, 16)
						: null;
					if (
						normalizedResolvedWsHash &&
						withheldRegulatedWorkspaceHashSet.has(normalizedResolvedWsHash)
					) {
						continue;
					}
					if (!consumeTextBudget(rawLabel.length + 128)) break;
					harnessSessionsCache.push({
						sessionKey: safeCleanString(r.session_key, 160),
						harnessType: safeCleanString(r.harness_type, 64),
						workspaceLabel: rawLabel ? path.basename(rawLabel) : 'Workspace',
						workspaceHash: resolvedWsHash,
						effortId: displayEffortId,
						attributedPersonas: parseJsonStringArray(r.attributed_personas_json),
						tokensInput: toFiniteNumber(r.tokens_input),
						tokensOutput: toFiniteNumber(r.tokens_output),
						tokensCacheRead: toFiniteNumber(r.tokens_cache_read),
						tokensCacheWrite: toFiniteNumber(r.tokens_cache_write),
						costUsd: toNullableFiniteNumber(r.cost_usd),
						updatedAtMs: parseTimestampMs(r.updated_at_ms),
					});
					if (harnessSessionsCache.length >= rowLimit) break;
				}
			}

			db.exec('COMMIT');
			inReadTx = false;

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
		} finally {
			if (inReadTx) {
				try {
					if (db.open) {
						db.exec('ROLLBACK');
					}
				} catch {
					// Best-effort rollback on read error
				}
			}
		}
	}
}
