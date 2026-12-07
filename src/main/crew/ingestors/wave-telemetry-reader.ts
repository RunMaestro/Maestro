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
import { isSqliteBusyError } from '../../../shared/sqliteErrors';
import { sanitizeUntrustedText, validateSqliteDatabasePath } from '../path-safety';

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

function toFiniteNumber(value: unknown, fallback = 0): number {
	const n = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(value: unknown): number | null {
	if (value === null || value === undefined) return null;
	const n = typeof value === 'number' ? value : Number(value);
	return Number.isFinite(n) ? n : null;
}

function parseRecordedAtMs(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) return value;
	if (typeof value === 'string') {
		const n = Number(value);
		if (Number.isFinite(n)) return n;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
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

function isLockedOrBusy(err: unknown): boolean {
	if (isSqliteBusyError(err)) return true;
	const code = (err as { code?: unknown } | null)?.code;
	return (
		typeof code === 'string' && (code === 'SQLITE_LOCKED' || code.startsWith('SQLITE_LOCKED_'))
	);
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
	const validation = validateSqliteDatabasePath(dbPath, {
		allowedRoot: workspaceRoot,
		mustExist: true,
	});
	if (!validation.ok) {
		return {
			status: validation.reason === 'missing' ? 'missing' : 'unsafe_path',
			errorDetail: validation.detail,
			events: [],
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
		if (!tables.has('wave_events')) {
			return { status: 'ok', events: [] };
		}

		const cols = new Set(
			(db.prepare('PRAGMA table_info(wave_events)').all() as Array<{ name: string }>).map(
				(c) => c.name
			)
		);

		const whereParts: string[] = [];
		const params: unknown[] = [];
		if (options.flashmobSlug && cols.has('flashmob_slug')) {
			whereParts.push('flashmob_slug = ?');
			params.push(options.flashmobSlug);
		}
		const whereSql = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
		const limit = Math.max(
			1,
			Math.min(options.limit ?? SQLITE_MAX_QUERY_ROWS, SQLITE_MAX_QUERY_ROWS)
		);
		params.push(limit);

		const sql = `SELECT
			${cols.has('recorded_at') ? 'recorded_at' : '0 AS recorded_at'},
			${cols.has('flashmob_slug') ? 'flashmob_slug' : "'' AS flashmob_slug"},
			${cols.has('wave_number') ? 'wave_number' : '1 AS wave_number'},
			${cols.has('slice_id') ? 'slice_id' : "'' AS slice_id"},
			${cols.has('persona_id') ? 'persona_id' : "'' AS persona_id"},
			${cols.has('lane') ? 'lane' : "'' AS lane"},
			${cols.has('checker_handle') ? 'checker_handle' : 'NULL AS checker_handle'},
			${cols.has('worker_model_family') ? 'worker_model_family' : 'NULL AS worker_model_family'},
			${cols.has('checker_model_family') ? 'checker_model_family' : 'NULL AS checker_model_family'},
			${cols.has('latency_ms') ? 'latency_ms' : '0 AS latency_ms'},
			${cols.has('retry_count') ? 'retry_count' : '0 AS retry_count'},
			${cols.has('checker_verdict') ? 'checker_verdict' : "'unknown' AS checker_verdict"},
			${cols.has('input_tokens') ? 'input_tokens' : '0 AS input_tokens'},
			${cols.has('output_tokens') ? 'output_tokens' : '0 AS output_tokens'},
			${cols.has('cached_tokens') ? 'cached_tokens' : '0 AS cached_tokens'},
			${cols.has('estimated_cost_usd') ? 'estimated_cost_usd' : 'NULL AS estimated_cost_usd'},
			${cols.has('files_owned_count') ? 'files_owned_count' : '0 AS files_owned_count'}
		FROM wave_events
		${whereSql}
		ORDER BY ${cols.has('recorded_at') ? 'recorded_at DESC' : 'rowid DESC'}
		LIMIT ?`;

		const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
		const events: CrewWaveTelemetryEvent[] = [];

		for (const r of rows) {
			const recordedAtMs = parseRecordedAtMs(r.recorded_at);
			if (
				typeof options.sinceMs === 'number' &&
				recordedAtMs > 0 &&
				recordedAtMs < options.sinceMs
			) {
				continue;
			}
			events.push({
				recordedAtMs,
				flashmobSlug: sanitizeUntrustedText(String(r.flashmob_slug ?? ''), {
					preserveNewlines: false,
					maxChars: 128,
				}),
				waveNumber: Math.max(0, Math.floor(toFiniteNumber(r.wave_number, 1))),
				sliceId: sanitizeUntrustedText(String(r.slice_id ?? ''), {
					preserveNewlines: false,
					maxChars: 128,
				}),
				personaId: sanitizeUntrustedText(String(r.persona_id ?? '').toLowerCase(), {
					preserveNewlines: false,
					maxChars: 64,
				}),
				lane: sanitizeUntrustedText(String(r.lane ?? ''), {
					preserveNewlines: false,
					maxChars: 64,
				}),
				checkerHandle:
					r.checker_handle === null
						? null
						: sanitizeUntrustedText(String(r.checker_handle), {
								preserveNewlines: false,
								maxChars: 64,
							}) || null,
				workerModelFamily:
					r.worker_model_family === null
						? null
						: sanitizeUntrustedText(String(r.worker_model_family), {
								preserveNewlines: false,
								maxChars: 64,
							}) || null,
				checkerModelFamily:
					r.checker_model_family === null
						? null
						: sanitizeUntrustedText(String(r.checker_model_family), {
								preserveNewlines: false,
								maxChars: 64,
							}) || null,
				latencyMs: Math.max(0, toFiniteNumber(r.latency_ms)),
				retryCount: Math.max(0, Math.floor(toFiniteNumber(r.retry_count))),
				checkerVerdict: normalizeVerdict(r.checker_verdict),
				tokensInput: Math.max(0, Math.floor(toFiniteNumber(r.input_tokens))),
				tokensOutput: Math.max(0, Math.floor(toFiniteNumber(r.output_tokens))),
				tokensCacheRead: Math.max(0, Math.floor(toFiniteNumber(r.cached_tokens))),
				estimatedCostUsd: toNullableNumber(r.estimated_cost_usd),
				filesOwnedCount: Math.max(0, Math.floor(toFiniteNumber(r.files_owned_count))),
			});
		}

		return { status: 'ok', events };
	} catch (err) {
		if (isLockedOrBusy(err)) {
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
	}
}
