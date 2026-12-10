import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CREW_CACHE_SCHEMA_VERSION, CrewCacheDB } from '../../../main/crew/crew-cache-db';

describe('CrewCacheDB', () => {
	let tempDir: string;
	let dbPath: string;
	let cache: CrewCacheDB;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cache-db-'));
		dbPath = path.join(tempDir, 'crew-cache.sqlite');
		cache = new CrewCacheDB(dbPath);
	});

	afterEach(() => {
		cache.close();
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('has zero electron imports (Electron-free invariant)', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/crew-cache-db.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/from\s+['"]electron['"]/);
		expect(src).not.toMatch(/require\(['"]electron['"]\)/);
	});

	it('initializes RW WAL database with migrations, 0o600 POSIX permissions, and zero workspace_root_canonical columns', () => {
		const info = cache.initialize();
		expect(info.schemaVersion).toBe(CREW_CACHE_SCHEMA_VERSION);
		expect(info.wasRecoveredFromCorruption).toBe(false);
		expect(cache.isOpen()).toBe(true);

		const journalMode = cache.database.pragma('journal_mode', { simple: true }) as string;
		expect(journalMode.toLowerCase()).toBe('wal');

		if (process.platform !== 'win32') {
			const mode = fs.statSync(dbPath).mode & 0o777;
			expect(mode).toBe(0o600);
		}

		// Verify zero workspace_root_canonical columns across every table (INV-13)
		const tables = cache.database
			.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
			.all() as Array<{ name: string }>;
		for (const { name } of tables) {
			const cols = cache.database.prepare(`PRAGMA table_info(${name})`).all() as Array<{
				name: string;
			}>;
			expect(cols.map((c) => c.name)).not.toContain('workspace_root_canonical');
		}
	});

	it('enforces INV-CREW-FUN-01 zero foreign-key coupling on social tables', () => {
		cache.initialize();
		const commendFks = cache.database.pragma('foreign_key_list(crew_commendations)') as unknown[];
		const banterFks = cache.database.pragma('foreign_key_list(crew_banter_history)') as unknown[];
		expect(commendFks).toHaveLength(0);
		expect(banterFks).toHaveLength(0);

		const c = cache.insertCommendation({
			commendationId: 'comm-1',
			personaId: 'edgelord',
			workspaceHash: 'ws-1',
			taskId: null,
			note: 'Caught a symlink escape before ship',
			stampLabel: 'MVP',
			createdAtMs: 1700000001000,
		});
		expect(c.nonVvBadge).toBe(true);

		const b = cache.insertBanterEvent({
			banterId: 'banter-1',
			personaId: 'neckbeard',
			alterEgoId: 'ashy-larry',
			kind: 'roast',
			mode: 'deterministic',
			promptLabel: 'Diff Roast',
			reply: 'Zero retries and still complaining about tabs.',
			receiptRefsJson: '["ledger:stat:1"]',
			createdAtMs: 1700000002000,
		});
		expect(b.nonVvBadge).toBe(true);

		expect(cache.listCommendations('edgelord')).toHaveLength(1);
		expect(cache.listBanterHistory('neckbeard')).toHaveLength(1);
	});

	it('stores and retrieves local runs (with nullable cost_usd & tokens_cache_write), attributions, highlight cache, and roster prefs', () => {
		cache.initialize();

		cache.upsertLocalPersonaRun({
			localRunId: 'run-1',
			taskId: null,
			idempotencyKey: 'idem-1',
			personaId: 'neckbeard',
			workspaceHash: 'ws-1',
			workspaceLabel: 'Maestro',
			effortId: 'eff-1',
			effortLabel: 'Crew Plugin',
			flashmobSlug: 'maestro-crew-plugin',
			sliceId: 'slice-a',
			summary: 'Implemented bounded path reader',
			sourceTier: 'B',
			workflowMode: 'standard',
			acceptedBy: 'rainmaker',
			tokensInput: 1200,
			tokensOutput: 400,
			tokensCacheRead: 5000,
			tokensCacheWrite: 300,
			costUsd: null,
			durationMs: 4200,
			verifiedValueVv: 8.5,
			gatePassed: true,
			isRetryChurn: false,
			bloatCutUsd: 0,
			slicesVerified: 2,
			frictionRemoved: 0,
			vectorsBlocked: 1,
			invariantsLocked: 3,
			rootCausesResolved: 1,
			liveGlassProofs: 0,
			openCriticalRisks: 0,
			receiptsJson: '[]',
			createdAtMs: 1700000005000,
		});

		const runs = cache.listLocalPersonaRuns({ personaId: 'neckbeard' });
		expect(runs).toHaveLength(1);
		expect(runs[0].costUsd).toBeNull();
		expect(runs[0].tokensCacheWrite).toBe(300);
		expect(runs[0].acceptedBy).toBe('rainmaker');
		expect(runs[0].workflowMode).toBe('standard');
		expect(runs[0].sourceTier).toBe('B');

		cache.upsertSessionAttribution({
			attributionId: 'attr-1',
			sessionId: 'sess-1',
			tabId: 'tab-1',
			workspaceHash: 'ws-1',
			personaId: 'edgelord',
			source: 'wire_envelope',
			effectiveFromMs: 1700000000000,
			effectiveToMs: null,
			createdAtMs: 1700000000000,
		});
		expect(cache.listSessionAttributions({ sessionId: 'sess-1' })).toHaveLength(1);

		cache.upsertHighlightCache({
			personaId: 'neckbeard',
			horizon: 'week',
			windowMode: 'rolling',
			workspaceScope: 'ws-1',
			windowKey: '2026-12-07',
			fingerprintHash: 'sha256-abc',
			rubricVersion: 1,
			deterministicPayloadJson: '{"cisScore":88.5}',
			aiNarrativeJson: null,
			aiModelUsed: null,
			pinned: true,
			pinnedCandidateId: 'ledger:stat:99',
			computedAtMs: 1700000010000,
		});
		const cached = cache.getHighlightCache({
			personaId: 'neckbeard',
			horizon: 'week',
			windowMode: 'rolling',
			workspaceScope: 'ws-1',
			windowKey: '2026-12-07',
		});
		expect(cached?.pinned).toBe(true);
		expect(cached?.pinnedCandidateId).toBe('ledger:stat:99');

		cache.upsertRosterPref({
			scopeKey: 'ws-1',
			personaId: 'hipster',
			hired: true,
			alterEgoId: 'slick-sammy',
			nickname: 'Pixel Wizard',
			banterLevel: 'unhinged-lite',
			updatedAtMs: 1700000020000,
		});
		const pref = cache.getRosterPref('ws-1', 'hipster');
		expect(pref?.banterLevel).toBe('unhinged-lite');
		expect(pref?.nickname).toBe('Pixel Wizard');

		// Verify invalid legacy banter_level values are rejected by CHECK constraint
		expect(() =>
			cache.database
				.prepare(
					"INSERT INTO crew_roster_prefs (scope_key, persona_id, hired, banter_level, updated_at_ms) VALUES ('ws-1', 'bad', 1, 'spicy', 1)"
				)
				.run()
		).toThrow();
	});

	it('recovers automatically from a corrupted cache database file by quarantining it', () => {
		fs.writeFileSync(dbPath, 'this is definitely not a valid sqlite file', 'utf8');
		const info = cache.initialize();
		expect(info.wasRecoveredFromCorruption).toBe(true);
		expect(info.corruptedBackupPath).toBeTruthy();
		expect(info.corruptedBackupPath && fs.existsSync(info.corruptedBackupPath)).toBe(true);
		expect(cache.getSchemaVersion()).toBe(CREW_CACHE_SCHEMA_VERSION);
	});

	it('closes handle cleanly on migration failure and handles pre-existing v4 columns via PRAGMA table_info', () => {
		// Initialize normally, then simulate a concurrent Desktop+CLI migration race where v4 columns
		// already exist on crew_commendations while _migrations only recorded up to v3.
		cache.initialize();
		cache.database.prepare('DELETE FROM _migrations WHERE version = 4').run();
		cache.close();

		const secondHandle = new CrewCacheDB(dbPath);
		const info = secondHandle.initialize();
		expect(info.schemaVersion).toBe(CREW_CACHE_SCHEMA_VERSION);
		expect(secondHandle.isOpen()).toBe(true);
		secondHandle.close();

		// Force a migration failure (corrupt _migrations table name conflict) and verify handle is closed
		const brokenPath = path.join(tempDir, 'broken-migration.sqlite');
		const setupDb = new CrewCacheDB(brokenPath);
		setupDb.initialize();
		setupDb.database.exec(
			'DROP TABLE _migrations; CREATE VIEW _migrations AS SELECT 1 AS version;'
		);
		setupDb.close();

		const failingCache = new CrewCacheDB(brokenPath);
		expect(() => failingCache.initialize()).toThrow();
		expect(failingCache.isOpen()).toBe(false);
	});

	it('aggregates getPersonaVvuSummaryMap in SQL with bounded sparkline points, atomic cooldown increments, and batched local run upserts', () => {
		cache.initialize();

		const batch = Array.from({ length: 16 }, (_, idx) => ({
			localRunId: `batch-run-${idx}`,
			taskId: `ws-1:sprint-${idx}`,
			idempotencyKey: `batch-run-${idx}`,
			personaId: idx % 2 === 0 ? 'NeckBeard' : 'cipherpunk',
			workspaceHash: idx < 8 ? 'ws-1' : 'ws-2',
			workspaceLabel: idx < 8 ? 'Repo1' : 'Repo2',
			effortId: `eff-${idx}`,
			effortLabel: `Effort ${idx}`,
			flashmobSlug: `sprint-${idx}`,
			sliceId: `s-${idx}`,
			summary: `Run ${idx}`,
			sourceTier: 'B' as const,
			workflowMode: 'standard' as const,
			acceptedBy: 'rainmaker' as const,
			tokensInput: 100,
			tokensOutput: 50,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: 0.01,
			durationMs: 1000,
			verifiedValueVv: idx + 1,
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
			createdAtMs: 1_700_000_000_000 + idx * 1000,
		}));

		expect(cache.upsertLocalPersonaRunsBatch(batch)).toBe(16);

		const summaryAll = cache.getPersonaVvuSummaryMap({ maxSparklinePoints: 4 });
		// Even indices: 0,2,4,6,8,10,12,14 -> VV values 1,3,5,7,9,11,13,15 -> sum = 64, last 4 = [9,11,13,15]
		expect(summaryAll.neckbeard.runsCount).toBe(8);
		expect(summaryAll.neckbeard.totalVvu).toBe(64);
		expect(summaryAll.neckbeard.projectsCount).toBe(2);
		expect(summaryAll.neckbeard.sparkline).toEqual([9, 11, 13, 15]);
		expect(summaryAll.cipherpunk.runsCount).toBe(8);
		expect(summaryAll.cipherpunk.totalVvu).toBe(72);

		const summaryWs1 = cache.getPersonaVvuSummaryMap({
			workspaceHash: 'ws-1',
			maxSparklinePoints: 4,
		});
		expect(summaryWs1.neckbeard.runsCount).toBe(4);
		expect(summaryWs1.neckbeard.totalVvu).toBe(16);
		expect(summaryWs1.neckbeard.projectsCount).toBe(1);

		// Atomic SQL cooldown increment returns 0 when absent, then increments atomically
		expect(cache.incrementWatchdogCooldownTurns('neckbeard', 'ws-missing')).toBe(0);
		cache.upsertWatchdogCooldown({
			personaId: 'neckbeard',
			workspaceId: 'ws-1',
			lastAlertMs: 1_700_000_000_000,
			turnsSinceAlert: 0,
			lastRuleId: 'iqr_outlier',
			lastSeverity: 'warning',
			acknowledgedRunKey: null,
		});
		expect(cache.incrementWatchdogCooldownTurns('neckbeard', 'ws-1')).toBe(1);
		expect(cache.incrementWatchdogCooldownTurns('neckbeard', 'ws-1')).toBe(2);
		expect(cache.getWatchdogCooldown('neckbeard', 'ws-1')?.turnsSinceAlert).toBe(2);
	});
});
