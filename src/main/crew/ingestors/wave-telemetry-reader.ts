/**
 * Source B2 Ingestor: Strictly Read-Only `.local/wave-telemetry.sqlite` Reader.
 *
 * Enforces EdgeLord Hard Floor #1 (board.md Post #11 & Post #18):
 * - 100% Electron-free.
 * - Validates DB and `-wal`/`-shm`/`-journal` sidecars strictly inside `workspaceRoot`.
 * - Opens `{ readonly: true, fileMustExist: true, timeout: 1500 }`, immediately runs
 *   `PRAGMA query_only = ON;` and `PRAGMA temp_store = MEMORY;`.
 * - Bounded query (`LIMIT <= 1000`), immediate `db.close()` in `finally`.
 * - NEVER creates, checkpoints, VACUUMs, or unlinks sidecars.
 */

import Database from 'better-sqlite3';
import * as path from 'path';
import { SQLITE_BUSY_TIMEOUT_MS, SQLITE_MAX_QUERY_ROWS } from '../../../shared/crew/constants';
import {
	createSafeSqliteReadSnapshot,
	isSqliteLockedOrBusy,
	sanitizeUntrustedText,
} from '../path-safety';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type WaveTelemetryStatus = 'ok' | 'missing' | 'busy' | 'unsafe_path' | 'error';

export interface CrewWaveTelemetryEvent {
	recordedAtMs: number;
	flashmobSlug: string;
	waveNumber: number;
	sliceId: string;
	personaId: string;
	lane: string;
	checkerHandle: string | null;
	workerModelFamily: string | null;
	checkerModelFamily: string | null;
	latencyMs: number;
	retryCount: number;
	checkerVerdict: 'pass' | 'reject' | 'error' | 'skipped' | 'unknown';
	tokensInput: number;
	tokensOutput: number;
	tokensCacheRead: number;
	estimatedCostUsd: number | null;
	filesOwnedCount: number;
}

export interface WaveTelemetrySnapshot {
	status: WaveTelemetryStatus;
	errorDetail?: string;
	events: CrewWaveTelemetryEvent[];
}

export interface ReadWaveTelemetryOptions {
	flashmobSlug?: string;
	sinceMs?: number;
	limit?: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_WAVE_SLUG_CHARS = 128;
const MAX_WAVE_ID_CHARS = 64;
const MAX_WAVE_VERDICT_CHARS = 32;
const MAX_WAVE_TELEMETRY_TOTAL_BYTES = 512 * 1024;
const EPOCH_SECONDS_CUTOFF = 100_000_000_000;

function toFiniteNumber(value: unknown, fallback = 0): number {
	if (typeof value === 'number') return Number.isFinite(value) ? value : fallback;
	if (typeof value === 'string' && value.trim().length > 0) {
		const n = Number(value);
		return Number.isFinite(n) ? n : fallback;
	}
	return fallback;
}

function toNullableNonNegNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
	if (typeof value === 'string' && value.trim().length > 0) {
		const n = Number(value);
		return Number.isFinite(n) && n >= 0 ? n : null;
	}
	return null;
}

function sqlBoundedText(col: string, maxChars: number, fallbackSql: string): string {
	return `CASE WHEN typeof(${col}) = 'text' AND length(${col}) <= ${maxChars} THEN SUBSTR(${col}, 1, ${maxChars}) ELSE ${fallbackSql} END AS ${col}`;
}

function sqlOversizedFlag(col: string, maxChars: number, alias: string): string {
	return `CASE WHEN ${col} IS NOT NULL AND ((typeof(${col}) = 'text' AND length(${col}) > ${maxChars}) OR typeof(${col}) = 'blob') THEN 1 ELSE 0 END AS ${alias}`;
}

function sqlBoundedNumber(col: string, fallbackSql: string): string {
	return `CASE WHEN typeof(${col}) IN ('integer', 'real') THEN ${col} WHEN typeof(${col}) = 'text' AND length(${col}) <= 32 THEN SUBSTR(${col}, 1, 32) ELSE ${fallbackSql} END AS ${col}`;
}

function sqlBoundedTimestamp(col: string): string {
	return `CASE WHEN typeof(${col}) IN ('integer', 'real') THEN ${col} WHEN typeof(${col}) = 'text' AND length(${col}) <= 64 THEN SUBSTR(${col}, 1, 64) ELSE 0 END AS ${col}`;
}

/**
 * Normalize a `recorded_at` column holding mixed numeric epoch-ms, epoch-s, numeric text,
 * or ISO-8601 text (including fractional seconds and timezone offsets) into a single
 * chronological epoch-ms numeric expression for `WHERE` and `ORDER BY ... DESC LIMIT ?`.
 */
function sqlNormalizedTimestampMs(col: string): string {
	return `(CASE
		WHEN typeof(${col}) IN ('integer', 'real') THEN
			CASE
				WHEN ${col} <= 0 THEN 0.0
				WHEN ${col} < ${EPOCH_SECONDS_CUTOFF} THEN CAST(${col} AS REAL) * 1000.0
				ELSE CAST(${col} AS REAL)
			END
		WHEN typeof(${col}) = 'text' AND length(${col}) <= 64 THEN
			CASE
				WHEN length(trim(${col})) > 0
					AND trim(${col}) != '.'
					AND trim(${col}) NOT GLOB '*[^0-9.]*'
					AND (length(trim(${col})) - length(replace(trim(${col}), '.', ''))) <= 1
				THEN
					CASE
						WHEN CAST(trim(${col}) AS REAL) <= 0 THEN 0.0
						WHEN CAST(trim(${col}) AS REAL) < ${EPOCH_SECONDS_CUTOFF} THEN CAST(trim(${col}) AS REAL) * 1000.0
						ELSE CAST(trim(${col}) AS REAL)
					END
				ELSE
					CASE
						WHEN julianday(trim(${col})) IS NOT NULL
							AND ROUND((julianday(trim(${col})) - 2440587.5) * 86400000.0) > 0
						THEN ROUND((julianday(trim(${col})) - 2440587.5) * 86400000.0)
						ELSE 0.0
					END
			END
		ELSE 0.0
	END)`;
}

function normalizeEpochNumberToMs(n: number): number {
	if (!Number.isFinite(n) || n <= 0) return 0;
	return n < EPOCH_SECONDS_CUTOFF ? n * 1000 : n;
}

function parseRecordedAtMs(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return normalizeEpochNumberToMs(value);
	}
	if (typeof value === 'string') {
		const trimmed = value.trim();
		if (trimmed.length === 0) return 0;
		const n = Number(trimmed);
		if (Number.isFinite(n)) {
			return normalizeEpochNumberToMs(n);
		}
		const parsed = Date.parse(trimmed);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return 0;
}

function normalizeVerdict(value: unknown): CrewWaveTelemetryEvent['checkerVerdict'] {
	if (typeof value !== 'string') return 'unknown';
	const v = value.trim().toLowerCase();
	if (v === 'pass' || v === 'approved') return 'pass';
	if (v === 'reject' || v === 'rejected' || v === 'changes_requested') return 'reject';
	if (v === 'error' || v === 'fail' || v === 'failed') return 'error';
	if (v === 'skipped') return 'skipped';
	return 'unknown';
}

// ---------------------------------------------------------------------------
// Main Reader
// ---------------------------------------------------------------------------

/**
 * Read `<workspaceRoot>/.local/wave-telemetry.sqlite` strictly read-only with immediate close.
 */
export function readWorkspaceWaveTelemetry(
	workspaceRoot: string,
	options: ReadWaveTelemetryOptions = {}
): WaveTelemetrySnapshot {
	const dbPath = path.join(workspaceRoot, '.local', 'wave-telemetry.sqlite');
	const snapshot = createSafeSqliteReadSnapshot(dbPath, {
		allowedRoot: workspaceRoot,
		probeExclusiveLock: (targetPath) => {
			const probe = new Database(targetPath, {
				readonly: true,
				fileMustExist: true,
				timeout: SQLITE_BUSY_TIMEOUT_MS,
			});
			try {
				probe.pragma('user_version', { simple: true });
			} finally {
				probe.close();
			}
		},
	});
	if (!snapshot.ok) {
		return {
			status:
				snapshot.reason === 'missing'
					? 'missing'
					: snapshot.reason === 'busy'
						? 'busy'
						: 'unsafe_path',
			errorDetail: snapshot.detail,
			events: [],
		};
	}

	let db: Database.Database | null = null;
	try {
		db = new Database(snapshot.snapshotDbPath, {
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
		if (!tables.has('wave_events')) {
			return { status: 'ok', events: [] };
		}

		const cols = new Set(
			(db.prepare('PRAGMA table_info(wave_events)').all() as Array<{ name: string }>).map(
				(c) => c.name
			)
		);

		const hasRecordedAt = cols.has('recorded_at');
		const normalizedTsExpr = hasRecordedAt ? sqlNormalizedTimestampMs('recorded_at') : null;
		const whereParts: string[] = [];
		const params: unknown[] = [];
		if (options.flashmobSlug) {
			if (!cols.has('flashmob_slug')) {
				return { status: 'ok', events: [] };
			}
			whereParts.push('flashmob_slug = ?');
			params.push(options.flashmobSlug);
		}
		if (
			typeof options.sinceMs === 'number' &&
			Number.isFinite(options.sinceMs) &&
			options.sinceMs > 0
		) {
			if (!normalizedTsExpr) {
				return { status: 'ok', events: [] };
			}
			whereParts.push(`${normalizedTsExpr} >= ?`);
			params.push(options.sinceMs);
		}
		const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
		const limit = Math.max(
			1,
			Math.min(options.limit ?? SQLITE_MAX_QUERY_ROWS, SQLITE_MAX_QUERY_ROWS)
		);
		params.push(limit);

		const sql = `SELECT
			${hasRecordedAt ? sqlBoundedTimestamp('recorded_at') : '0 AS recorded_at'},
			${cols.has('flashmob_slug') ? sqlBoundedText('flashmob_slug', MAX_WAVE_SLUG_CHARS, "''") : "'' AS flashmob_slug"},
			${cols.has('flashmob_slug') ? sqlOversizedFlag('flashmob_slug', MAX_WAVE_SLUG_CHARS, 'oversized_slug') : '0 AS oversized_slug'},
			${cols.has('wave_number') ? sqlBoundedNumber('wave_number', '1') : '1 AS wave_number'},
			${cols.has('slice_id') ? sqlBoundedText('slice_id', MAX_WAVE_SLUG_CHARS, "''") : "'' AS slice_id"},
			${cols.has('slice_id') ? sqlOversizedFlag('slice_id', MAX_WAVE_SLUG_CHARS, 'oversized_slice') : '0 AS oversized_slice'},
			${cols.has('persona_id') ? sqlBoundedText('persona_id', MAX_WAVE_ID_CHARS, "''") : "'' AS persona_id"},
			${cols.has('persona_id') ? sqlOversizedFlag('persona_id', MAX_WAVE_ID_CHARS, 'oversized_persona') : '0 AS oversized_persona'},
			${cols.has('lane') ? sqlBoundedText('lane', MAX_WAVE_ID_CHARS, "''") : "'' AS lane"},
			${cols.has('lane') ? sqlOversizedFlag('lane', MAX_WAVE_ID_CHARS, 'oversized_lane') : '0 AS oversized_lane'},
			${cols.has('checker_handle') ? sqlBoundedText('checker_handle', MAX_WAVE_ID_CHARS, 'NULL') : 'NULL AS checker_handle'},
			${cols.has('worker_model_family') ? sqlBoundedText('worker_model_family', MAX_WAVE_ID_CHARS, 'NULL') : 'NULL AS worker_model_family'},
			${cols.has('checker_model_family') ? sqlBoundedText('checker_model_family', MAX_WAVE_ID_CHARS, 'NULL') : 'NULL AS checker_model_family'},
			${cols.has('latency_ms') ? sqlBoundedNumber('latency_ms', '0') : '0 AS latency_ms'},
			${cols.has('retry_count') ? sqlBoundedNumber('retry_count', '0') : '0 AS retry_count'},
			${cols.has('checker_verdict') ? sqlBoundedText('checker_verdict', MAX_WAVE_VERDICT_CHARS, "'unknown'") : "'unknown' AS checker_verdict"},
			${cols.has('input_tokens') ? sqlBoundedNumber('input_tokens', '0') : '0 AS input_tokens'},
			${cols.has('output_tokens') ? sqlBoundedNumber('output_tokens', '0') : '0 AS output_tokens'},
			${cols.has('cached_tokens') ? sqlBoundedNumber('cached_tokens', '0') : '0 AS cached_tokens'},
			${cols.has('estimated_cost_usd') ? sqlBoundedNumber('estimated_cost_usd', 'NULL') : 'NULL AS estimated_cost_usd'},
			${cols.has('files_owned_count') ? sqlBoundedNumber('files_owned_count', '0') : '0 AS files_owned_count'}
		FROM wave_events
		${whereSql}
		ORDER BY ${normalizedTsExpr ? `${normalizedTsExpr} DESC, rowid DESC` : 'rowid DESC'}
		LIMIT ?`;

		const stmt = db.prepare(sql);
		const events: CrewWaveTelemetryEvent[] = [];
		let cumulativeBytes = 0;

		for (const rawRow of stmt.iterate(...params)) {
			const r = rawRow as Record<string, unknown>;
			// Reject rows whose core identifiers exceed max length rather than merging truncated keys
			if (
				r.oversized_slug === 1 ||
				r.oversized_slice === 1 ||
				r.oversized_persona === 1 ||
				r.oversized_lane === 1
			) {
				continue;
			}
			const recordedAtMs = parseRecordedAtMs(r.recorded_at);
			if (
				typeof options.sinceMs === 'number' &&
				options.sinceMs > 0 &&
				(recordedAtMs <= 0 || recordedAtMs < options.sinceMs)
			) {
				continue;
			}
			const rowBytes =
				(typeof r.flashmob_slug === 'string' ? Buffer.byteLength(r.flashmob_slug, 'utf8') : 0) +
				(typeof r.slice_id === 'string' ? Buffer.byteLength(r.slice_id, 'utf8') : 0) +
				(typeof r.persona_id === 'string' ? Buffer.byteLength(r.persona_id, 'utf8') : 0) +
				(typeof r.lane === 'string' ? Buffer.byteLength(r.lane, 'utf8') : 0) +
				(typeof r.checker_handle === 'string' ? Buffer.byteLength(r.checker_handle, 'utf8') : 0) +
				(typeof r.worker_model_family === 'string'
					? Buffer.byteLength(r.worker_model_family, 'utf8')
					: 0) +
				(typeof r.checker_model_family === 'string'
					? Buffer.byteLength(r.checker_model_family, 'utf8')
					: 0) +
				128;
			if (cumulativeBytes + rowBytes > MAX_WAVE_TELEMETRY_TOTAL_BYTES) {
				break;
			}
			cumulativeBytes += rowBytes;

			events.push({
				recordedAtMs,
				flashmobSlug: sanitizeUntrustedText(
					typeof r.flashmob_slug === 'string' ? r.flashmob_slug : '',
					{
						preserveNewlines: false,
						maxChars: MAX_WAVE_SLUG_CHARS,
					}
				),
				waveNumber: Math.max(0, Math.floor(toFiniteNumber(r.wave_number, 1))),
				sliceId: sanitizeUntrustedText(typeof r.slice_id === 'string' ? r.slice_id : '', {
					preserveNewlines: false,
					maxChars: MAX_WAVE_SLUG_CHARS,
				}),
				personaId: sanitizeUntrustedText(
					typeof r.persona_id === 'string' ? r.persona_id.toLowerCase() : '',
					{
						preserveNewlines: false,
						maxChars: MAX_WAVE_ID_CHARS,
					}
				),
				lane: sanitizeUntrustedText(typeof r.lane === 'string' ? r.lane : '', {
					preserveNewlines: false,
					maxChars: MAX_WAVE_ID_CHARS,
				}),
				checkerHandle:
					typeof r.checker_handle !== 'string'
						? null
						: sanitizeUntrustedText(r.checker_handle, {
								preserveNewlines: false,
								maxChars: MAX_WAVE_ID_CHARS,
							}) || null,
				workerModelFamily:
					typeof r.worker_model_family !== 'string'
						? null
						: sanitizeUntrustedText(r.worker_model_family, {
								preserveNewlines: false,
								maxChars: MAX_WAVE_ID_CHARS,
							}) || null,
				checkerModelFamily:
					typeof r.checker_model_family !== 'string'
						? null
						: sanitizeUntrustedText(r.checker_model_family, {
								preserveNewlines: false,
								maxChars: MAX_WAVE_ID_CHARS,
							}) || null,
				latencyMs: Math.max(0, toFiniteNumber(r.latency_ms)),
				retryCount: Math.max(0, Math.floor(toFiniteNumber(r.retry_count))),
				checkerVerdict: normalizeVerdict(r.checker_verdict),
				tokensInput: Math.max(0, Math.floor(toFiniteNumber(r.input_tokens))),
				tokensOutput: Math.max(0, Math.floor(toFiniteNumber(r.output_tokens))),
				tokensCacheRead: Math.max(0, Math.floor(toFiniteNumber(r.cached_tokens))),
				estimatedCostUsd: toNullableNonNegNumber(r.estimated_cost_usd),
				filesOwnedCount: Math.max(0, Math.floor(toFiniteNumber(r.files_owned_count))),
			});
		}

		return { status: 'ok', events };
	} catch (err) {
		if (isSqliteLockedOrBusy(err)) {
			return { status: 'busy', errorDetail: 'wave-telemetry.sqlite is busy or locked', events: [] };
		}
		return {
			status: 'error',
			errorDetail: err instanceof Error ? err.message : String(err),
			events: [],
		};
	} finally {
		if (db) {
			try {
				db.close();
			} catch {
				// Best-effort immediate close
			}
		}
		snapshot.cleanup();
	}
}
