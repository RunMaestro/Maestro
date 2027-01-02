/**
 * Lean SQLite WAL + FTS5 memory store for Pianola Memory v2.
 *
 * Replaces the 56KB sqlite-vec + 130MB ONNX CPU embedding store with an instant
 * sub-5ms FTS5 BM25 + path/scope/support/recency scorer. Zero cold-start delay,
 * zero ONNX RAM, and automatic lossless migration from legacy pianola-memory.sqlite.
 */

import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
	ContextualMemory,
	MemoryConfig,
	MemoryListCategory,
	MemoryProgress,
	MemoryRecallIntent,
	MemorySource,
	MemoryStatus,
} from '../../shared/pianola/memory';
import { isAbsolutePath } from '../../shared/formatters';
import {
	isHistoryExcluded,
	sourceHash,
	type HistoricalScope,
	type HistoryExclusions,
} from '../storage/historical-inventory';
import {
	memoryIsEligible,
	mergeMemoryDuplicate,
	outdatedOf,
	validateMemoryRecallIntent,
} from './memory-lifecycle';

export const MEMORY_ENGINE_SPACE = 'fts5-bm25-signal-v2';

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/** Resolve symlinks and Windows 8.3 short paths while preserving case on case-sensitive filesystems. */
export function canonicalRootPath(target: string): string {
	let resolved: string;
	try {
		resolved = (fs.realpathSync.native ?? fs.realpathSync)(target);
	} catch {
		resolved = path.resolve(target);
	}
	return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

const STOPWORDS = new Set([
	'a',
	'an',
	'and',
	'are',
	'as',
	'at',
	'be',
	'by',
	'can',
	'do',
	'for',
	'from',
	'have',
	'how',
	'i',
	'if',
	'in',
	'into',
	'is',
	'it',
	'its',
	'me',
	'my',
	'of',
	'on',
	'or',
	'our',
	'please',
	'should',
	'so',
	'that',
	'the',
	'their',
	'them',
	'then',
	'there',
	'these',
	'they',
	'this',
	'to',
	'us',
	'was',
	'we',
	'what',
	'when',
	'where',
	'which',
	'who',
	'why',
	'will',
	'with',
	'would',
	'you',
	'your',
]);

/** Unicode-aware canonical fingerprint preserving non-Latin letters and technical punctuation. */
export function canonicalFingerprint(kind: ContextualMemory['kind'], text: string): string {
	const normalized = text
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_./+-]+/gu, ' ')
		.trim();
	return crypto.createHash('sha256').update(`${kind}:${normalized}`).digest('hex').slice(0, 32);
}

/** Legacy v1 suppression hash checked alongside v2 fingerprints so prior forgets stay suppressed. */
function legacyV1TextHash(text: string): string {
	return sourceHash(text.trim().toLowerCase());
}

function extractPaths(text: string): string[] {
	return (
		text.match(
			/(?:[a-zA-Z]:)?(?:[\p{L}\p{N}_.-]*[/\\])+[\p{L}\p{N}_.-]*|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.[\p{L}][\p{L}\p{N}_-]*/gu
		) ?? []
	)
		.map((p) => p.replace(/\\/g, '/').replace(/\.+$/, '').toLowerCase())
		.filter((p) => isAbsolutePath(p) || p.endsWith('/') || /\.[a-z][a-z0-9_-]*$/i.test(p));
}

function buildFtsQuery(query: string): string {
	const rawTokens = query
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_./-]+/gu, ' ')
		.split(/\s+/)
		.flatMap((tok) => tok.split(/[./_-]+/))
		.filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
	const unique = [...new Set(rawTokens)].slice(0, 18);
	if (unique.length === 0) return '';
	return unique.map((t) => `"${t.replace(/"/g, '')}"*`).join(' OR ');
}

export class MemoryStore {
	readonly db: Database.Database;
	private reservedTokensCount = 0;
	private reservedDollarsAmount = 0;

	constructor(file: string) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		this.db = new Database(file);
		try {
			this.initialize();
		} catch (err) {
			this.db.close();
			throw err;
		}
	}

	private initialize(): void {
		this.db.pragma('journal_mode = WAL');
		this.db.pragma('synchronous = NORMAL');
		this.db.pragma('foreign_keys = ON');
		this.db.pragma('busy_timeout = 5000');

		this.db.exec(`
			CREATE TABLE IF NOT EXISTS metadata (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS sources (
				id TEXT PRIMARY KEY,
				user_id TEXT,
				project_id TEXT NOT NULL,
				revision TEXT NOT NULL,
				cursor INTEGER NOT NULL DEFAULT 0,
				state TEXT NOT NULL,
				excluded INTEGER NOT NULL DEFAULT 0,
				data TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS evidence (
				id TEXT PRIMARY KEY,
				user_id TEXT NOT NULL,
				source_id TEXT NOT NULL,
				message_id TEXT NOT NULL,
				data TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS memories (
				id INTEGER PRIMARY KEY,
				uuid TEXT UNIQUE NOT NULL,
				user_id TEXT NOT NULL,
				project_id TEXT NOT NULL,
				project_path TEXT,
				kind TEXT NOT NULL,
				text TEXT NOT NULL,
				canonical TEXT NOT NULL,
				state TEXT NOT NULL,
				valid_from TEXT,
				valid_to TEXT,
				excluded INTEGER NOT NULL DEFAULT 0,
				data TEXT NOT NULL
			);
			CREATE INDEX IF NOT EXISTS memory_scope ON memories(user_id, project_id, state);
			CREATE INDEX IF NOT EXISTS memory_duplicate ON memories(user_id, project_id, kind, canonical);
			CREATE TABLE IF NOT EXISTS memory_evidence (
				memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
				evidence_id TEXT NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
				PRIMARY KEY(memory_id, evidence_id)
			);
			CREATE TABLE IF NOT EXISTS suppression (
				user_id TEXT NOT NULL,
				fingerprint TEXT NOT NULL,
				PRIMARY KEY(user_id, fingerprint)
			);
			CREATE TABLE IF NOT EXISTS usage_totals (
				key TEXT PRIMARY KEY,
				input_tokens INTEGER NOT NULL DEFAULT 0,
				output_tokens INTEGER NOT NULL DEFAULT 0,
				dollars REAL NOT NULL DEFAULT 0,
				skipped_low_signal INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS processed_windows (
				source_id TEXT NOT NULL,
				window_hash TEXT NOT NULL,
				PRIMARY KEY(source_id, window_hash)
			);
			CREATE TABLE IF NOT EXISTS processed_turns (
				source_id TEXT NOT NULL,
				evidence_id TEXT NOT NULL,
				PRIMARY KEY(source_id, evidence_id)
			);
		`);

		this.ensureColumn('sources', 'excluded', 'INTEGER NOT NULL DEFAULT 0');
		this.ensureColumn('memories', 'excluded', 'INTEGER NOT NULL DEFAULT 0');
		this.ensureColumn('memories', 'project_path', 'TEXT');
		this.ensureColumn('memories', 'pinned', 'INTEGER NOT NULL DEFAULT 0');
		this.ensureColumn('memories', 'quarantined', 'INTEGER NOT NULL DEFAULT 0');

		this.db.exec(`
			CREATE INDEX IF NOT EXISTS memory_visibility ON memories(user_id, excluded, project_id, state);
			CREATE INDEX IF NOT EXISTS memory_pinned
			ON memories(user_id, project_id, id DESC)
			WHERE excluded = 0 AND state = 'current' AND pinned = 1;
		`);

		if (this.get<number>('memoryV2PinnedIndex') !== 1) {
			this.db.transaction(() => {
				this.db.exec(
					"UPDATE memories SET pinned = 1 WHERE pinned = 0 AND json_extract(data, '$.pinned') = 1"
				);
				this.set('memoryV2PinnedIndex', 1);
			})();
		}

		// Preserve legacy v1 quarantine state, hydrate normalized memory_evidence into memory JSON,
		// and migrate historical committed usage totals before cleaning up dead v1 tables.
		if (this.get<number>('memoryV2HydrateVersion') !== 1) {
			this.db.transaction(() => {
				const tableNames = new Set(
					(
						this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
							name: string;
						}>
					).map((r) => r.name)
				);

				if (tableNames.has('memory_quarantine')) {
					this.db.exec(
						`UPDATE memories SET excluded = 1, quarantined = 1
						WHERE uuid IN (SELECT memory_id FROM memory_quarantine WHERE released_at IS NULL)`
					);
				}

				if (tableNames.has('usage')) {
					const legacyUsage = this.db
						.prepare(
							`SELECT
								COALESCE(SUM(CASE WHEN state IN ('settled', 'committed') THEN input_tokens ELSE reserved_tokens END), 0) AS inp,
								COALESCE(SUM(CASE WHEN state IN ('settled', 'committed') THEN output_tokens ELSE 0 END), 0) AS outp,
								COALESCE(SUM(CASE WHEN state IN ('settled', 'committed') THEN dollars ELSE reserved_dollars END), 0) AS usd
							FROM usage WHERE state IN ('settled', 'committed', 'reserved', 'uncertain')`
						)
						.get() as { inp: number; outp: number; usd: number } | undefined;
					if (legacyUsage && (legacyUsage.inp > 0 || legacyUsage.outp > 0 || legacyUsage.usd > 0)) {
						this.addUsage(legacyUsage.inp, legacyUsage.outp, legacyUsage.usd);
					}
					this.set('memoryV2SettledUsageMigrated', 1);
				}

				const rowsNeedingEvidence = this.db
					.prepare(
						`SELECT id, kind, text, data FROM memories
						WHERE json_array_length(COALESCE(json_extract(data, '$.evidence'), '[]')) = 0`
					)
					.all() as Array<{
					id: number;
					kind: ContextualMemory['kind'];
					text: string;
					data: string;
				}>;
				const fetchEv = this.db.prepare(
					`SELECT e.data FROM memory_evidence me
					JOIN evidence e ON e.id = me.evidence_id
					WHERE me.memory_id = ?`
				);
				const updateMem = this.db.prepare(
					'UPDATE memories SET data = ?, canonical = ? WHERE id = ?'
				);
				for (const row of rowsNeedingEvidence) {
					const evRows = fetchEv.all(row.id) as Array<{ data: string }>;
					if (evRows.length === 0) continue;
					const parsed = JSON.parse(row.data) as ContextualMemory;
					parsed.evidence = evRows.map((e) => JSON.parse(e.data));
					updateMem.run(JSON.stringify(parsed), canonicalFingerprint(row.kind, row.text), row.id);
				}

				this.set('memoryV2HydrateVersion', 1);
			})();
		}

		// Backfill v1 'settled' usage rows for banks that ran an earlier hydrate pass.
		if (this.get<number>('memoryV2SettledUsageMigrated') !== 1) {
			const hasUsageTable = Boolean(
				this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get()
			);
			if (hasUsageTable) {
				this.db.transaction(() => {
					const settledUsage = this.db
						.prepare(
							`SELECT
								COALESCE(SUM(input_tokens), 0) AS inp,
								COALESCE(SUM(output_tokens), 0) AS outp,
								COALESCE(SUM(dollars), 0) AS usd
							FROM usage WHERE state = 'settled'`
						)
						.get() as { inp: number; outp: number; usd: number } | undefined;
					if (
						settledUsage &&
						(settledUsage.inp > 0 || settledUsage.outp > 0 || settledUsage.usd > 0)
					) {
						this.addUsage(settledUsage.inp, settledUsage.outp, settledUsage.usd);
					}
					this.set('memoryV2SettledUsageMigrated', 1);
				})();
			} else {
				this.set('memoryV2SettledUsageMigrated', 1);
			}
		}

		// Drop obsolete plain-SQLite v1 tables on upgrade (keeps memory_vectors untouched since vec0 is unloaded).
		if (this.get<number>('memoryV2CleanupVersion') !== 1) {
			this.db.transaction(() => {
				this.db.exec(`
					DROP VIEW IF EXISTS usable_memories;
					DROP TABLE IF EXISTS ingestion_work;
					DROP TABLE IF EXISTS ingestion_queue;
					DROP TABLE IF EXISTS memory_transport_legacy_jobs;
					DROP TABLE IF EXISTS episodes;
					DROP TABLE IF EXISTS processed_events;
					DROP TABLE IF EXISTS quarantined_extractions;
					DROP TABLE IF EXISTS memory_quarantine;
					DROP TABLE IF EXISTS extraction_quarantine;
					DROP TABLE IF EXISTS relationships;
				`);
				this.set('memoryV2CleanupVersion', 1);
			})();
		}

		// Remove stale failed OMP sidecar rows (`changes.jsonl` and nested subagent files) discovered before depth filtering.
		if (this.get<number>('memoryV2PruneOmpArtifactsVersion') !== 1) {
			this.db.transaction(() => {
				this.db.exec(`
					DELETE FROM sources
					WHERE state = 'failed'
						AND json_extract(data, '$.provider') = 'omp'
						AND (
							json_extract(data, '$.filePath') LIKE '%\\changes.jsonl'
							OR json_extract(data, '$.filePath') LIKE '%/changes.jsonl'
							OR json_extract(data, '$.error') = 'Historical project metadata is unavailable within the 1 MiB discovery prefix'
						);
				`);
				this.set('memoryV2PruneOmpArtifactsVersion', 1);
			})();
		}

		// Migrate FTS table to porter unicode61 for better recall across word forms (e.g. commit/commits).
		if (this.get<number>('memoryV2FtsVersion') !== 2) {
			this.db.transaction(() => {
				this.db.exec(`
					DROP TABLE IF EXISTS memory_fts;
					CREATE VIRTUAL TABLE memory_fts USING fts5(
						text,
						rationale,
						scope,
						tokenize='porter unicode61'
					);
					INSERT INTO memory_fts(rowid, text, rationale, scope)
					SELECT
						m.id,
						m.text,
						COALESCE(json_extract(m.data, '$.rationale'), ''),
						m.user_id || ':' || m.project_id
					FROM memories m;
				`);
				this.set('memoryV2FtsVersion', 2);
				this.set('embeddingSpace', MEMORY_ENGINE_SPACE);
			})();
		}
	}

	private ensureColumn(table: string, column: string, definition: string): void {
		const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
		if (!cols.some((c) => c.name === column)) {
			this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
		}
	}

	close(): void {
		this.db.close();
	}

	get<T>(key: string): T | undefined {
		const row = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as
			| { value: string }
			| undefined;
		return row ? (JSON.parse(row.value) as T) : undefined;
	}

	set(key: string, value: unknown): void {
		this.db
			.prepare(
				'INSERT INTO metadata(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
			)
			.run(key, JSON.stringify(value));
	}

	config(): MemoryConfig {
		return (
			this.get<MemoryConfig>('config') ?? {
				enabled: false,
				userId: crypto.randomUUID(),
				roots: [],
				exclusions: [],
				mode: 'local',
				hostedProvider: 'openai',
				endpoint: 'http://127.0.0.1:11434',
				model: 'qwen3:8b',
				hostedConsent: false,
				inputPrice: 0.75,
				outputPrice: 4.5,
				tokenBudget: 1_000_000,
				dollarBudget: 5,
				ongoing: true,
			}
		);
	}

	addUsage(inputTokens: number, outputTokens: number, dollars: number): void {
		this.db
			.prepare(
				`INSERT INTO usage_totals(key, input_tokens, output_tokens, dollars, skipped_low_signal)
				VALUES('total', ?, ?, ?, 0)
				ON CONFLICT(key) DO UPDATE SET
					input_tokens = input_tokens + excluded.input_tokens,
					output_tokens = output_tokens + excluded.output_tokens,
					dollars = dollars + excluded.dollars`
			)
			.run(Math.max(0, inputTokens), Math.max(0, outputTokens), Math.max(0, dollars));
	}

	incrementSkippedLowSignal(): void {
		this.db
			.prepare(
				`INSERT INTO usage_totals(key, input_tokens, output_tokens, dollars, skipped_low_signal)
				VALUES('total', 0, 0, 0, 1)
				ON CONFLICT(key) DO UPDATE SET skipped_low_signal = skipped_low_signal + 1`
			)
			.run();
	}

	/** Atomically reserve estimated tokens/dollars before concurrent LLM submission. */
	reserveBudget(
		estTokens: number,
		estDollars: number,
		config: MemoryConfig
	): { tokens: number; dollars: number } | null {
		if (config.mode === 'local' || config.mode === 'cli') {
			return { tokens: 0, dollars: 0 };
		}
		const u = this.usage();
		const nextTokens = u.inputTokens + u.outputTokens + this.reservedTokensCount + estTokens;
		const nextDollars = u.dollars + this.reservedDollarsAmount + estDollars;
		if (config.tokenBudget > 0 && nextTokens > config.tokenBudget) {
			return null;
		}
		if (nextDollars > config.dollarBudget) {
			return null;
		}
		this.reservedTokensCount += Math.max(0, estTokens);
		this.reservedDollarsAmount += Math.max(0, estDollars);
		return { tokens: Math.max(0, estTokens), dollars: Math.max(0, estDollars) };
	}

	releaseBudget(reservation: { tokens: number; dollars: number }): void {
		this.reservedTokensCount = Math.max(0, this.reservedTokensCount - reservation.tokens);
		this.reservedDollarsAmount = Math.max(0, this.reservedDollarsAmount - reservation.dollars);
	}

	usage(): {
		inputTokens: number;
		outputTokens: number;
		dollars: number;
		skippedLowSignal: number;
	} {
		const row = this.db
			.prepare(
				"SELECT input_tokens, output_tokens, dollars, skipped_low_signal FROM usage_totals WHERE key = 'total'"
			)
			.get() as
			| {
					input_tokens: number;
					output_tokens: number;
					dollars: number;
					skipped_low_signal: number;
			  }
			| undefined;
		return {
			inputTokens: row?.input_tokens ?? 0,
			outputTokens: row?.output_tokens ?? 0,
			dollars: row?.dollars ?? 0,
			skippedLowSignal: row?.skipped_low_signal ?? 0,
		};
	}

	hasProcessedWindow(sourceId: string, windowHash: string): boolean {
		return Boolean(
			this.db
				.prepare('SELECT 1 FROM processed_windows WHERE source_id = ? AND window_hash = ?')
				.get(sourceId, windowHash)
		);
	}

	markProcessedWindow(sourceId: string, windowHash: string): void {
		this.db
			.prepare('INSERT OR IGNORE INTO processed_windows(source_id, window_hash) VALUES(?, ?)')
			.run(sourceId, windowHash);
	}

	hasProcessedTurn(sourceId: string, evidenceId: string): boolean {
		return Boolean(
			this.db
				.prepare('SELECT 1 FROM processed_turns WHERE source_id = ? AND evidence_id = ?')
				.get(sourceId, evidenceId)
		);
	}

	markProcessedTurns(sourceId: string, evidenceIds: readonly string[]): void {
		if (evidenceIds.length === 0) return;
		const stmt = this.db.prepare(
			'INSERT OR IGNORE INTO processed_turns(source_id, evidence_id) VALUES(?, ?)'
		);
		this.db.transaction(() => {
			for (const id of evidenceIds) stmt.run(sourceId, id);
		})();
	}

	upsertSource(source: MemorySource): void {
		const existing = this.db
			.prepare('SELECT revision, cursor, state, excluded, data FROM sources WHERE id = ?')
			.get(source.id) as
			| {
					revision: string;
					cursor: number;
					state: MemorySource['state'];
					excluded: number;
					data: string;
			  }
			| undefined;
		if (!existing) {
			this.db
				.prepare(
					'INSERT INTO sources(id, user_id, project_id, revision, cursor, state, excluded, data) VALUES(?, ?, ?, ?, ?, ?, 0, ?)'
				)
				.run(
					source.id,
					source.userId,
					source.projectId,
					source.revision,
					source.cursor,
					source.state,
					JSON.stringify(source)
				);
			return;
		}
		const prevSource = JSON.parse(existing.data) as MemorySource;
		const authorshipChanged = prevSource.authorship !== source.authorship;
		const changed = existing.revision !== source.revision || authorshipChanged;
		if (authorshipChanged) {
			this.db.prepare('DELETE FROM processed_windows WHERE source_id = ?').run(source.id);
			this.db.prepare('DELETE FROM processed_turns WHERE source_id = ?').run(source.id);
		}
		const nextState: MemorySource['state'] = changed
			? 'pending'
			: existing.state === 'excluded'
				? 'pending'
				: existing.state;
		// Always restart from byte 0 when a transcript revision or attribution changes so rewritten
		// files never land mid-record or skip new turns; `processed_windows` skips unchanged windows with 0 LLM calls.
		const nextCursor = changed ? 0 : existing.cursor;
		const updated: MemorySource = {
			...source,
			cursor: nextCursor,
			state: nextState,
			error: changed ? undefined : source.error,
		};
		this.db
			.prepare(
				'UPDATE sources SET user_id = ?, project_id = ?, revision = ?, cursor = ?, state = ?, excluded = 0, data = ? WHERE id = ?'
			)
			.run(
				updated.userId,
				updated.projectId,
				updated.revision,
				updated.cursor,
				updated.state,
				JSON.stringify(updated),
				updated.id
			);
	}

	source(id: string): MemorySource | null {
		const row = this.db
			.prepare('SELECT data, cursor, state, excluded FROM sources WHERE id = ?')
			.get(id) as
			| { data: string; cursor: number; state: MemorySource['state']; excluded: number }
			| undefined;
		if (!row) return null;
		const parsed = JSON.parse(row.data) as MemorySource;
		return {
			...parsed,
			cursor: row.cursor,
			state: row.excluded ? 'excluded' : row.state,
			error: row.excluded ? undefined : parsed.error,
		};
	}

	sourceList(userId?: string): MemorySource[] {
		const rows = (
			userId
				? this.db
						.prepare(
							'SELECT data, cursor, state, excluded FROM sources WHERE user_id = ? ORDER BY rowid DESC'
						)
						.all(userId)
				: this.db.prepare('SELECT data, cursor, state, excluded FROM sources').all()
		) as Array<{ data: string; cursor: number; state: MemorySource['state']; excluded: number }>;
		return rows.map((row) => {
			const parsed = JSON.parse(row.data) as MemorySource;
			return {
				...parsed,
				cursor: row.cursor,
				state: row.excluded ? 'excluded' : row.state,
				error: row.excluded ? undefined : parsed.error,
			};
		});
	}

	sourceState(id: string, cursor: number, state: MemorySource['state'], error?: string): void {
		const existing = this.source(id);
		if (!existing) return;
		const next: MemorySource = { ...existing, cursor, state, error };
		this.db
			.prepare('UPDATE sources SET cursor = ?, state = ?, data = ? WHERE id = ?')
			.run(cursor, state, JSON.stringify(next), id);
	}

	resetFailedSources(): void {
		const failed = this.db
			.prepare("SELECT id, data FROM sources WHERE state = 'failed' AND excluded = 0")
			.all() as Array<{ id: string; data: string }>;
		this.db.transaction(() => {
			for (const row of failed) {
				const parsed = JSON.parse(row.data) as MemorySource;
				const next: MemorySource = { ...parsed, state: 'pending', error: undefined };
				this.db
					.prepare("UPDATE sources SET state = 'pending', data = ? WHERE id = ?")
					.run(JSON.stringify(next), row.id);
			}
		})();
	}

	scopes(): Array<HistoricalScope & { memoryId?: number }> {
		const srcScopes = this.db
			.prepare(
				"SELECT project_id projectId, json_extract(data, '$.projectPath') projectPath FROM sources WHERE json_extract(data, '$.projectPath') IS NOT NULL"
			)
			.all() as Array<{ projectId: string; projectPath: string }>;
		const memScopes = this.db
			.prepare(
				'SELECT id memoryId, project_id projectId, project_path projectPath FROM memories WHERE project_path IS NOT NULL'
			)
			.all() as Array<{ memoryId: number; projectId: string; projectPath: string }>;
		return [...srcScopes, ...memScopes];
	}

	applyExclusions(policy: HistoryExclusions, config: MemoryConfig): void {
		const roots = config.roots
			.filter((r) => r.enabled && r.userId === config.userId)
			.map((r) => ({ provider: r.provider, path: canonicalRootPath(r.path) }));

		this.db.transaction(() => {
			const sources = this.db.prepare('SELECT id, data FROM sources').all() as Array<{
				id: string;
				data: string;
			}>;
			const excludedSourceIds = new Set<string>();
			for (const row of sources) {
				const src = JSON.parse(row.data) as MemorySource;
				const inRoot = roots.some(
					(r) => r.provider === src.provider && r.path === canonicalRootPath(src.root)
				);
				const excluded =
					src.userId !== config.userId ||
					!inRoot ||
					policy.excludesPath(src.filePath) ||
					isHistoryExcluded(src.filePath, config.exclusions) ||
					policy.excludesProjectMetadata(src.projectPath, src.projectId);
				if (excluded) excludedSourceIds.add(src.id);
				this.db
					.prepare('UPDATE sources SET excluded = ? WHERE id = ?')
					.run(excluded ? 1 : 0, row.id);
			}

			// Also resolve any memory whose linked evidence originates from an excluded source
			// so global preferences learned from excluded chats are hidden as well.
			const memEvidenceLinks = this.db
				.prepare(
					`SELECT me.memory_id AS memoryId, e.source_id AS sourceId
					FROM memory_evidence me
					JOIN evidence e ON e.id = me.evidence_id`
				)
				.all() as Array<{ memoryId: number; sourceId: string }>;
			const excludedByEvidence = new Set<number>();
			for (const link of memEvidenceLinks) {
				if (excludedSourceIds.has(link.sourceId)) {
					excludedByEvidence.add(link.memoryId);
				}
			}

			const memories = this.db
				.prepare('SELECT id, user_id, project_id, project_path, quarantined FROM memories')
				.all() as Array<{
				id: number;
				user_id: string;
				project_id: string;
				project_path: string | null;
				quarantined: number;
			}>;
			for (const mem of memories) {
				const excluded =
					mem.quarantined === 1 ||
					mem.user_id !== config.userId ||
					excludedByEvidence.has(mem.id) ||
					(mem.project_path
						? policy.excludesProjectMetadata(mem.project_path, mem.project_id || undefined)
						: false);
				this.db
					.prepare('UPDATE memories SET excluded = ? WHERE id = ?')
					.run(excluded ? 1 : 0, mem.id);
			}
		})();
	}

	isSuppressed(userId: string, fingerprint: string): boolean {
		return !!this.db
			.prepare('SELECT 1 FROM suppression WHERE user_id = ? AND fingerprint = ?')
			.get(userId, fingerprint);
	}

	suppress(userId: string, fingerprint: string): void {
		this.db
			.prepare('INSERT OR IGNORE INTO suppression(user_id, fingerprint) VALUES(?, ?)')
			.run(userId, fingerprint);
	}

	find(uuid: string, userId?: string): ContextualMemory | null {
		const row = (
			userId
				? this.db
						.prepare('SELECT data FROM memories WHERE uuid = ? AND user_id = ? AND excluded = 0')
						.get(uuid, userId)
				: this.db.prepare('SELECT data FROM memories WHERE uuid = ? AND excluded = 0').get(uuid)
		) as { data: string } | undefined;
		return row ? (JSON.parse(row.data) as ContextualMemory) : null;
	}

	/** Store or deduplicate a batch of memories in one atomic SQLite transaction. */
	storeMany(memories: readonly ContextualMemory[]): ContextualMemory[] {
		if (memories.length === 0) return [];
		const saved: ContextualMemory[] = [];
		this.db.transaction(() => {
			for (const incoming of memories) {
				const fp = canonicalFingerprint(incoming.kind, incoming.text);
				const legacyHash = legacyV1TextHash(incoming.text);
				if (
					this.isSuppressed(incoming.userId, fp) ||
					this.isSuppressed(incoming.userId, legacyHash) ||
					incoming.evidence.some(
						(e) =>
							this.isSuppressed(incoming.userId, sourceHash(e.text)) ||
							this.isSuppressed(incoming.userId, `evidence:${e.id}`)
					)
				) {
					continue;
				}

				const projectKey = incoming.projectId ?? '';
				const isProposed = incoming.status === 'proposed' ? 1 : 0;
				const existingRow = this.db
					.prepare(
						`SELECT id, data FROM memories
						WHERE user_id = ? AND project_id = ? AND kind = ? AND canonical = ?
							AND excluded = 0 AND state != 'superseded' AND (state = 'proposed') = ?
						LIMIT 1`
					)
					.get(incoming.userId, projectKey, incoming.kind, fp, isProposed) as
					| { id: number; data: string }
					| undefined;

				const retireSuperseded = (replacement: ContextualMemory, replacementId: string): void => {
					if (!replacement.supersedes || replacement.status === 'proposed') return;
					if (replacement.supersedes === replacementId) return;
					const prevRow = this.db
						.prepare(
							'SELECT id, data FROM memories WHERE uuid = ? AND user_id = ? AND excluded = 0'
						)
						.get(replacement.supersedes, replacement.userId) as
						| { id: number; data: string }
						| undefined;
					if (!prevRow) return;
					const prev = JSON.parse(prevRow.data) as ContextualMemory;
					const isDirectHumanEdit = replacement.evidence.some(
						(e) =>
							e.sourceId.startsWith('explicit:') &&
							e.authorship === 'human' &&
							e.attribution === 'human'
					);
					const sameScope = (prev.projectId ?? null) === (replacement.projectId ?? null);
					const sameKind = prev.kind === replacement.kind;
					const canSupersede =
						isDirectHumanEdit ||
						(sameScope && sameKind && outdatedOf(prev, replacement)?.id === prev.id);
					if (!canSupersede) return;
					const nextPrev: ContextualMemory = {
						...prev,
						status: 'superseded',
						validTo: prev.validTo ?? replacement.validFrom ?? new Date().toISOString(),
					};
					this.db
						.prepare(
							"UPDATE memories SET state = 'superseded', valid_to = ?, data = ? WHERE id = ?"
						)
						.run(nextPrev.validTo, JSON.stringify(nextPrev), prevRow.id);
				};

				if (existingRow) {
					const existing = JSON.parse(existingRow.data) as ContextualMemory;
					const merged = mergeMemoryDuplicate(existing, incoming);
					this.db
						.prepare(
							'UPDATE memories SET state = ?, valid_from = ?, valid_to = ?, pinned = ?, data = ? WHERE id = ?'
						)
						.run(
							merged.status,
							merged.validFrom,
							merged.validTo,
							merged.pinned ? 1 : 0,
							JSON.stringify(merged),
							existingRow.id
						);
					this.upsertEvidence(existingRow.id, merged);
					this.syncFts(existingRow.id, merged);
					retireSuperseded(incoming, merged.id);
					saved.push(merged);
					continue;
				}

				retireSuperseded(incoming, incoming.id);

				const info = this.db
					.prepare(
						`INSERT INTO memories(uuid, user_id, project_id, project_path, kind, text, canonical, state, valid_from, valid_to, excluded, pinned, data)
						VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
					)
					.run(
						incoming.id,
						incoming.userId,
						projectKey,
						incoming.projectPath ?? null,
						incoming.kind,
						incoming.text,
						fp,
						incoming.status,
						incoming.validFrom,
						incoming.validTo,
						incoming.pinned ? 1 : 0,
						JSON.stringify(incoming)
					);
				const rowId = Number(info.lastInsertRowid);
				this.upsertEvidence(rowId, incoming);
				this.syncFts(rowId, incoming);
				saved.push(incoming);
			}
		})();
		return saved;
	}

	private upsertEvidence(memoryRowId: number, memory: ContextualMemory): void {
		for (const ev of memory.evidence) {
			this.db
				.prepare(
					'INSERT OR IGNORE INTO evidence(id, user_id, source_id, message_id, data) VALUES(?, ?, ?, ?, ?)'
				)
				.run(ev.id, memory.userId, ev.sourceId, ev.messageId, JSON.stringify(ev));
			this.db
				.prepare('INSERT OR IGNORE INTO memory_evidence(memory_id, evidence_id) VALUES(?, ?)')
				.run(memoryRowId, ev.id);
		}
	}

	private syncFts(memoryRowId: number, memory: ContextualMemory): void {
		const scope = `${memory.userId}:${memory.projectId ?? ''}`;
		const text = [memory.text, ...(memory.alternatives ?? [])].join(' ');
		this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(memoryRowId);
		this.db
			.prepare('INSERT INTO memory_fts(rowid, text, rationale, scope) VALUES(?, ?, ?, ?)')
			.run(memoryRowId, text, memory.rationale ?? '', scope);
	}

	pin(userId: string, uuid: string, pinned: boolean): ContextualMemory {
		const row = this.db
			.prepare('SELECT id, data FROM memories WHERE uuid = ? AND user_id = ? AND excluded = 0')
			.get(uuid, userId) as { id: number; data: string } | undefined;
		if (!row) throw new Error('Memory not found');
		const next: ContextualMemory = { ...(JSON.parse(row.data) as ContextualMemory), pinned };
		this.db
			.prepare('UPDATE memories SET pinned = ?, data = ? WHERE id = ?')
			.run(pinned ? 1 : 0, JSON.stringify(next), row.id);
		return next;
	}

	/** Promote a proposed or contested memory to current using its full stored text and clear surviving conflicts. */
	approve(userId: string, uuid: string): ContextualMemory {
		return this.db.transaction(() => {
			const row = this.db
				.prepare(
					'SELECT id, project_id, kind, canonical, data FROM memories WHERE uuid = ? AND user_id = ? AND excluded = 0'
				)
				.get(uuid, userId) as
				| { id: number; project_id: string; kind: string; canonical: string; data: string }
				| undefined;
			if (!row) throw new Error('Memory not found');
			const existing = JSON.parse(row.data) as ContextualMemory;
			if (existing.status === 'superseded') {
				throw new Error('Cannot approve an outdated memory');
			}

			// If approving a proposal whose canonical claim already exists as an active memory,
			// merge evidence into the existing active row instead of leaving two identical current rows.
			const duplicate = this.db
				.prepare(
					`SELECT id, data FROM memories
					WHERE user_id = ? AND project_id = ? AND kind = ? AND canonical = ?
						AND excluded = 0 AND state IN ('current', 'contested') AND id != ?
					LIMIT 1`
				)
				.get(userId, row.project_id, row.kind, row.canonical, row.id) as
				| { id: number; data: string }
				| undefined;

			if (duplicate) {
				const target = JSON.parse(duplicate.data) as ContextualMemory;
				const evMap = new Map(target.evidence.map((e) => [e.id, e]));
				for (const e of existing.evidence) evMap.set(e.id, e);
				const merged: ContextualMemory = {
					...target,
					status: 'current',
					support: 'explicit',
					validTo: null,
					pinned: target.pinned || existing.pinned,
					learnedAt: Math.max(target.learnedAt, existing.learnedAt),
					alternatives: [...new Set([...target.alternatives, ...existing.alternatives])],
					evidence: [...evMap.values()],
					related: [],
					conflicts: undefined,
				};
				this.db
					.prepare(
						"UPDATE memories SET state = 'current', valid_to = NULL, pinned = ?, data = ? WHERE id = ?"
					)
					.run(merged.pinned ? 1 : 0, JSON.stringify(merged), duplicate.id);
				this.upsertEvidence(duplicate.id, merged);
				this.syncFts(duplicate.id, merged);
				this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(row.id);
				this.db.prepare('DELETE FROM memories WHERE id = ?').run(row.id);
				return merged;
			}

			const next: ContextualMemory = {
				...existing,
				status: 'current',
				support: 'explicit',
				validTo: null,
				related: [],
				conflicts: undefined,
			};
			this.db
				.prepare("UPDATE memories SET state = 'current', valid_to = NULL, data = ? WHERE id = ?")
				.run(JSON.stringify(next), row.id);
			this.syncFts(row.id, next);
			return next;
		})();
	}

	forget(userId: string, uuid: string): boolean {
		const row = this.db
			.prepare(
				'SELECT id, kind, text, data FROM memories WHERE uuid = ? AND user_id = ? AND excluded = 0'
			)
			.get(uuid, userId) as
			| { id: number; kind: ContextualMemory['kind']; text: string; data: string }
			| undefined;
		if (!row) return false;
		const fp = canonicalFingerprint(row.kind, row.text);
		const legacyHash = legacyV1TextHash(row.text);
		const mem = JSON.parse(row.data) as ContextualMemory;
		this.db.transaction(() => {
			this.suppress(userId, fp);
			this.suppress(userId, legacyHash);
			const deleteIds = new Set<number>([row.id]);
			for (const ev of mem.evidence) {
				this.suppress(userId, sourceHash(ev.text));
				this.suppress(userId, `evidence:${ev.id}`);
				const shared = this.db
					.prepare(
						`SELECT m.id FROM memories m
						JOIN memory_evidence me ON me.memory_id = m.id
						JOIN evidence e ON e.id = me.evidence_id
						WHERE m.user_id = ? AND (e.id = ? OR (json_extract(e.data, '$.sourceId') = ? AND json_extract(e.data, '$.messageId') = ? AND json_extract(e.data, '$.text') = ?))`
					)
					.all(userId, ev.id, ev.sourceId, ev.messageId, ev.text) as Array<{ id: number }>;
				for (const s of shared) deleteIds.add(s.id);
			}
			for (const id of deleteIds) {
				this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(id);
				this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
			}
			// Remove orphaned raw evidence rows no remaining memory references (CWE-459).
			for (const ev of mem.evidence) {
				this.db
					.prepare(
						'DELETE FROM evidence WHERE id = ? AND user_id = ? AND NOT EXISTS (SELECT 1 FROM memory_evidence WHERE evidence_id = ?)'
					)
					.run(ev.id, userId, ev.id);
			}
		})();
		return true;
	}

	listAll(userId: string): ContextualMemory[] {
		const rows = this.db
			.prepare('SELECT data FROM memories WHERE user_id = ? AND excluded = 0 ORDER BY id DESC')
			.all(userId) as Array<{ data: string }>;
		return rows.map((r) => JSON.parse(r.data) as ContextualMemory);
	}

	list(
		userId: string,
		projectId?: string | null,
		options:
			| boolean
			| {
					includeHistory?: boolean;
					includeProposed?: boolean;
					category?: MemoryListCategory;
					limit?: number;
			  } = false
	): ContextualMemory[] {
		const opts = typeof options === 'boolean' ? { includeHistory: options } : options;
		const includeHistory = opts.includeHistory ?? false;
		const includeProposed = opts.includeProposed ?? true;
		const category = opts.category ?? 'all';
		const limit = Math.min(Math.max(Math.floor(opts.limit ?? 300), 1), 1000);

		const allowedStates: MemoryStatus[] = ['current', 'contested'];
		if (includeProposed) allowedStates.push('proposed');
		if (includeHistory) allowedStates.push('superseded');
		const statePlaceholders = allowedStates.map(() => '?').join(', ');
		const stateClause = `AND state IN (${statePlaceholders})`;

		let categoryClause = '';
		if (category === 'pinned') {
			categoryClause = 'AND pinned = 1';
		} else if (category === 'preference') {
			categoryClause = "AND kind IN ('preference', 'commitment')";
		} else if (category === 'decision') {
			categoryClause = "AND kind = 'decision'";
		} else if (category === 'project') {
			categoryClause = "AND kind IN ('project', 'context', 'episode')";
		}

		const rows = (
			projectId
				? this.db
						.prepare(
							`SELECT data FROM memories WHERE user_id = ? AND excluded = 0 AND project_id IN ('', ?) ${stateClause} ${categoryClause} ORDER BY pinned DESC, id DESC LIMIT ?`
						)
						.all(userId, projectId, ...allowedStates, limit)
				: this.db
						.prepare(
							`SELECT data FROM memories WHERE user_id = ? AND excluded = 0 ${stateClause} ${categoryClause} ORDER BY pinned DESC, id DESC LIMIT ?`
						)
						.all(userId, ...allowedStates, limit)
		) as Array<{ data: string }>;
		const parsed = rows.map((r) => JSON.parse(r.data) as ContextualMemory);
		return parsed.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.learnedAt - a.learnedAt);
	}

	/**
	 * Sub-5ms hybrid lexical recall: SQLite FTS5 BM25 + exact path match + project scope
	 * + explicit/pinned boost + recency decay. Zero ONNX, zero LLM calls.
	 */
	private categorySql(category: MemoryListCategory | undefined, alias = ''): string {
		const col = (name: string) => (alias ? `${alias}.${name}` : name);
		if (category === 'pinned') return `AND ${col('pinned')} = 1`;
		if (category === 'preference') return `AND ${col('kind')} IN ('preference', 'commitment')`;
		if (category === 'decision') return `AND ${col('kind')} = 'decision'`;
		if (category === 'project') return `AND ${col('kind')} IN ('project', 'context', 'episode')`;
		return '';
	}

	recall(
		userId: string,
		projectId: string | null,
		query: string,
		intent: MemoryRecallIntent = { mode: 'current' },
		limit = 10,
		allProjects = false,
		states?: readonly MemoryStatus[],
		category?: MemoryListCategory
	): Array<{ memory: ContextualMemory; score: number }> {
		const normalizedIntent = validateMemoryRecallIntent(intent);
		const validStates =
			states && states.length > 0
				? [
						...new Set(
							states.filter((s): s is MemoryStatus =>
								['current', 'proposed', 'contested', 'superseded'].includes(s)
							)
						),
					]
				: null;
		const ftsCategoryClause = this.categorySql(category, 'm');
		const plainCategoryClause = this.categorySql(category);
		const ftsQuery = buildFtsQuery(query);
		const wantedPaths = extractPaths(query);
		const now = Date.now();
		const atIso =
			normalizedIntent.mode === 'as-of' ? normalizedIntent.at : new Date(now).toISOString();

		// Projectless recall defaults to global scope (project_id = '') so unrelated project facts
		// never leak into chats without a workspace; callers can explicitly pass allProjects=true for UI search.
		const scopeClause = projectId
			? "AND m.project_id IN ('', ?)"
			: allProjects
				? ''
				: "AND m.project_id = ''";
		const scopeParams = projectId ? [projectId] : [];
		const plainScopeClause = projectId
			? "AND project_id IN ('', ?)"
			: allProjects
				? ''
				: "AND project_id = ''";

		// Push status and validity bounds into SQL before LIMIT 80 so superseded/expired/proposed
		// rows can never crowd out eligible current facts.
		let intentSql: string;
		let intentParams: string[];
		if (normalizedIntent.mode === 'history') {
			if (validStates && validStates.length > 0) {
				const placeholders = validStates.map(() => '?').join(', ');
				intentSql = `(m.valid_from IS NULL OR m.valid_from <= ?) AND m.state IN (${placeholders})`;
				intentParams = [atIso, ...validStates];
			} else {
				intentSql = '(m.valid_from IS NULL OR m.valid_from <= ?)';
				intentParams = [atIso];
			}
		} else if (normalizedIntent.mode === 'previous') {
			intentSql =
				"(m.valid_from IS NULL OR m.valid_from <= ?) AND (m.state = 'superseded' OR (m.state = 'current' AND m.valid_to IS NOT NULL AND m.valid_to <= ?))";
			intentParams = [atIso, atIso];
		} else if (normalizedIntent.mode === 'as-of') {
			intentSql =
				"(m.state = 'current' OR (m.state = 'superseded' AND m.valid_to IS NOT NULL)) AND (m.valid_from IS NULL OR m.valid_from <= ?) AND (m.valid_to IS NULL OR m.valid_to > ?)";
			intentParams = [atIso, atIso];
		} else {
			intentSql =
				'm.state = ? AND (m.valid_from IS NULL OR m.valid_from <= ?) AND (m.valid_to IS NULL OR m.valid_to > ?)';
			intentParams = [normalizedIntent.mode, atIso, atIso];
		}

		const candidates = new Map<number, { memory: ContextualMemory; bm25: number }>();

		if (ftsQuery) {
			let ftsRows: Array<{ id: number; data: string; score: number }> = [];
			try {
				ftsRows = this.db
					.prepare(
						`SELECT m.id, m.data, bm25(memory_fts, 2.5, 1.0, 0.0) AS score
						FROM memory_fts
						JOIN memories m ON m.id = memory_fts.rowid
						WHERE memory_fts MATCH ?
							AND m.user_id = ?
							AND m.excluded = 0
							${scopeClause}
							${ftsCategoryClause}
							AND ${intentSql}
						ORDER BY score
						LIMIT 80`
					)
					.all(ftsQuery, userId, ...scopeParams, ...intentParams) as Array<{
					id: number;
					data: string;
					score: number;
				}>;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (!/fts5:\s*syntax error|malformed MATCH|unterminated string/i.test(msg)) {
					throw err;
				}
			}
			for (const row of ftsRows) {
				candidates.set(row.id, {
					memory: JSON.parse(row.data) as ContextualMemory,
					bm25: row.score,
				});
			}
		}

		// Always include pinned rules via the partial index (O(pinned), zero JSON scan).
		if (!validStates || validStates.includes('current')) {
			const pinnedRows = this.db
				.prepare(
					`SELECT id, data FROM memories
					WHERE user_id = ? AND excluded = 0 ${plainScopeClause} ${plainCategoryClause} AND state = 'current' AND pinned = 1
					ORDER BY id DESC LIMIT 40`
				)
				.all(userId, ...scopeParams) as Array<{ id: number; data: string }>;

			for (const row of pinnedRows) {
				if (!candidates.has(row.id)) {
					candidates.set(row.id, { memory: JSON.parse(row.data) as ContextualMemory, bm25: 0 });
				}
			}
		}

		// When browsing without a lexical query, also include the most recent matching rows.
		if (!ftsQuery) {
			const browseStates =
				validStates && validStates.length > 0 ? validStates : (['current'] as MemoryStatus[]);
			const browsePlaceholders = browseStates.map(() => '?').join(', ');
			const recentRows = this.db
				.prepare(
					`SELECT id, data FROM memories
					WHERE user_id = ? AND excluded = 0 ${plainScopeClause} ${plainCategoryClause} AND state IN (${browsePlaceholders})
					ORDER BY pinned DESC, id DESC LIMIT 40`
				)
				.all(userId, ...scopeParams, ...browseStates) as Array<{ id: number; data: string }>;

			for (const row of recentRows) {
				if (!candidates.has(row.id)) {
					candidates.set(row.id, { memory: JSON.parse(row.data) as ContextualMemory, bm25: 0 });
				}
			}
		}

		const scored: Array<{ memory: ContextualMemory; score: number }> = [];

		for (const { memory, bm25 } of candidates.values()) {
			if (!memoryIsEligible(memory, normalizedIntent, now)) continue;
			if (validStates && !validStates.includes(memory.status)) continue;

			// BM25 is negative (more negative = better match). Convert to positive [0, 1].
			const lexical = bm25 < 0 ? Math.min(1, -bm25 / (-bm25 + 3)) : 0;
			const scopeBoost = projectId && memory.projectId === projectId ? 0.18 : 0;
			const pinnedBoost = memory.pinned ? 0.2 : 0;
			const supportBoost =
				memory.support === 'explicit' ? 0.12 : memory.support === 'observed' ? 0.06 : 0;
			const kindBoost = memory.kind === 'preference' || memory.kind === 'decision' ? 0.06 : 0;

			let pathBoost = 0;
			if (wantedPaths.length > 0) {
				const memPaths = extractPaths(`${memory.text} ${memory.rationale}`);
				if (wantedPaths.some((wp) => memPaths.some((mp) => mp === wp || mp.endsWith('/' + wp)))) {
					pathBoost = 0.25;
				}
			}

			const ts = memory.validFrom ? Date.parse(memory.validFrom) : memory.learnedAt;
			const ageDays = Math.max(
				0,
				(now - (Number.isFinite(ts) ? ts : memory.learnedAt)) / 86_400_000
			);
			const recencyBoost = 0.05 / (1 + ageDays / 30);

			const score =
				lexical + scopeBoost + pinnedBoost + supportBoost + kindBoost + pathBoost + recencyBoost;
			if (ftsQuery && lexical === 0 && !memory.pinned && pathBoost === 0) continue;
			scored.push({ memory, score });
		}

		scored.sort((a, b) => b.score - a.score || b.memory.learnedAt - a.memory.learnedAt);

		// Deduplicate only identical canonical claims when recalling current mode,
		// never collapsing distinct facts that share the same kind and project.
		const picked: Array<{ memory: ContextualMemory; score: number }> = [];
		const seenCanonical = new Set<string>();
		for (const item of scored) {
			const key = `${item.memory.projectId ?? ''}:${canonicalFingerprint(item.memory.kind, item.memory.text)}`;
			if (intent.mode === 'current' && seenCanonical.has(key)) {
				continue;
			}
			seenCanonical.add(key);
			picked.push(item);
			if (picked.length >= limit) break;
		}
		return picked;
	}

	progress(running: boolean, phase: string, error: string | null): MemoryProgress {
		const counts = this.db
			.prepare(
				`SELECT
					COUNT(*) total,
					SUM(CASE WHEN excluded = 0 AND state = 'complete' THEN 1 ELSE 0 END) completed,
					SUM(CASE WHEN excluded = 0 AND state = 'failed' THEN 1 ELSE 0 END) failed,
					SUM(CASE WHEN excluded = 1 OR state = 'excluded' THEN 1 ELSE 0 END) excluded,
					SUM(CASE WHEN excluded = 0 AND state = 'pending' THEN 1 ELSE 0 END) pending
				FROM sources`
			)
			.get() as {
			total: number;
			completed: number | null;
			failed: number | null;
			excluded: number | null;
			pending: number | null;
		};
		const memCounts = this.db
			.prepare(
				`SELECT
					SUM(CASE WHEN excluded = 0 AND state != 'superseded' THEN 1 ELSE 0 END) total,
					SUM(CASE WHEN excluded = 0 AND state IN ('current', 'contested') THEN 1 ELSE 0 END) active,
					SUM(CASE WHEN excluded = 0 AND state = 'proposed' THEN 1 ELSE 0 END) proposed
				FROM memories`
			)
			.get() as { total: number | null; active: number | null; proposed: number | null };
		const usage = this.usage();
		return {
			running,
			paused: this.get<boolean>('paused') ?? false,
			phase:
				usage.skippedLowSignal > 0 && phase === 'up to date'
					? `up to date (${usage.skippedLowSignal} low-signal chats skipped)`
					: phase,
			sources: counts.total ?? 0,
			completed: counts.completed ?? 0,
			failed: counts.failed ?? 0,
			excluded: counts.excluded ?? 0,
			pending: counts.pending ?? 0,
			memories: memCounts.total ?? 0,
			activeMemories: memCounts.active ?? 0,
			proposedMemories: memCounts.proposed ?? 0,
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			reservedTokens: this.reservedTokensCount,
			dollars: usage.dollars,
			error,
			embeddingSpace: MEMORY_ENGINE_SPACE,
		};
	}

	exportAll(userId: string): {
		version: 2;
		exportedAt: string;
		memories: ContextualMemory[];
		sources: MemorySource[];
		usage: {
			inputTokens: number;
			outputTokens: number;
			dollars: number;
			skippedLowSignal: number;
		};
	} {
		return {
			version: 2,
			exportedAt: new Date().toISOString(),
			memories: this.listAll(userId),
			sources: this.sourceList(userId),
			usage: this.usage(),
		};
	}
}
