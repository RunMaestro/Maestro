import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	readCrewModelRuns,
	readCrewRawSessions,
	readCrewSessionFootprint,
	readUserModelProfiles,
	resetUserModelProfile,
	validateModelProfilePatch,
	writeUserModelProfilePatch,
} from '../../../main/crew/ingestors/model-efficacy-reader';
import {
	MODEL_RUNS_EXTENDED_37_DDL as EXTENDED_37_COL_DDL,
	MODEL_RUNS_LEGACY_26_DDL as LEGACY_26_COL_DDL,
	makeTempDir,
	openCrewSqliteDb,
	type SqliteLikeDb,
	type TempDirHandle,
} from '../../helpers/crewFixtures';
import { canCreateFileSymlink } from '../../helpers/symlink';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

function withDb(dbPath: string, ddl: string, fn: (db: SqliteLikeDb) => void): void {
	const db = openCrewSqliteDb<SqliteLikeDb>(dbPath);
	try {
		db.exec(ddl);
		fn(db);
	} finally {
		db.close();
	}
}

function insertRows(db: SqliteLikeDb, table: string, rows: unknown[][]): void {
	if (rows.length === 0) return;
	const stmt = db.prepare(
		`INSERT INTO ${table} VALUES (${Array(rows[0].length).fill('?').join(', ')})`
	);
	for (const row of rows) stmt.run(...row);
}

function writeStaleLock(lockPath: string, pid: number, token: string, ageMs = 60_000): Date {
	const past = new Date(Date.now() - ageMs);
	fs.writeFileSync(
		lockPath,
		JSON.stringify({ pid, token, acquiredAtMs: Date.now() - ageMs }),
		'utf8'
	);
	fs.utimesSync(lockPath, past, past);
	return past;
}

describe('ME-01-02: Read-Only crew-hq.sqlite Ingestor & Safe Atomic Profile Writer', () => {
	let tmp: TempDirHandle;
	let tempRoot: string;
	let configDir: string;
	let telemetryDir: string;

	beforeEach(() => {
		tmp = makeTempDir('crew-model-efficacy-reader-');
		tempRoot = tmp.dir;
		configDir = path.join(tempRoot, 'crew-config');
		telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
	});

	afterEach(() => {
		tmp.cleanup();
	});

	it('reads legacy 26-column crew-hq.sqlite cleanly and normalizes timeout, pricing, tokens, version & workDomain', () => {
		withDb(path.join(telemetryDir, 'crew-hq.sqlite'), LEGACY_26_COL_DDL, (db) => {
			insertRows(db, 'model_runs', [
				[
					'mr-legacy-to',
					'2026-12-08T23:02:49.780Z',
					'claude-fable-5-2',
					'claude-fable',
					'v5.2',
					'anthropic',
					'frontier',
					'claude',
					'single-slice-bugfix',
					'flashmob-guided',
					'guided',
					1,
					0,
					0,
					100,
					14,
					14,
					1.5,
					1,
					1,
					360306,
					0,
					0,
					0,
					0,
					'promptBytes=3324, turns=0, exit=143, TIMEOUT\u202E, boardPassed=false',
				],
				[
					'mr-legacy-pass',
					'2026-12-10T08:20:33.432Z',
					'claude-sonnet-4-6',
					'claude-sonnet',
					'',
					'anthropic',
					'frontier',
					'claude',
					'custom',
					'single-freehand',
					'lean',
					1,
					1,
					1,
					98,
					9,
					9,
					3.0,
					0,
					0,
					44375,
					12000,
					3500,
					80000,
					0.42,
					'source=crew-bench arm=crew-rainmaker-gated taskId=tier3-arch',
				],
			]);
		});

		const snap = readCrewModelRuns(configDir);
		expect(snap).toMatchObject({ status: 'ok', source: 'sqlite' });
		expect(snap.runs).toHaveLength(2);

		expect(snap.runs.find((r) => r.runId === 'mr-legacy-pass')).toMatchObject({
			success: true,
			firstPass: true,
			outcome: 'passed',
			timedOut: false,
			pricingKnown: true,
			tokensKnown: true,
			costUsd: 0.42,
			vvu: 3,
			modelVersion: '4.6',
			personaId: 'rainmaker',
			workDomain: 'architecture',
		});

		const toRun = snap.runs.find((r) => r.runId === 'mr-legacy-to')!;
		expect(toRun).toMatchObject({
			timedOut: true,
			outcome: 'timeout',
			success: false,
			firstPass: false,
			vvu: 0,
			pricingKnown: false,
			tokensKnown: false,
			modelVersion: '5.2',
			workDomain: 'software-dev',
			failureReason: 'timeout (exit=143)',
		});
		expect(toRun.notes).not.toContain('\u202E');
	});

	it('reads extended 37-column crew-hq.sqlite including open-string custom work_domain and sessions_cache footprint', () => {
		withDb(path.join(telemetryDir, 'crew-hq.sqlite'), EXTENDED_37_COL_DDL, (db) => {
			insertRows(db, 'model_runs', [
				[
					'mr-ext-1',
					'2026-12-10T10:00:00.000Z',
					'gpt-5-codex',
					'gpt-5',
					'5.4',
					'openai',
					'frontier',
					'codex',
					'refactor',
					'single-freehand',
					'lean',
					2,
					1,
					1,
					99,
					10,
					10,
					2.8,
					0,
					0,
					58000,
					40000,
					4200,
					29000,
					0.24,
					'clean custom domain run',
					1,
					1,
					'passed',
					0,
					'',
					'finops-budget-refactor',
					'bench-2026',
					'measureup',
					'analytics',
					0,
					'FinOps / Billing',
				],
			]);
			insertRows(db, 'sessions_cache', [
				[
					'claude:/Users/secret/private-repo/session-1.jsonl',
					'claude',
					1700000001000,
					4096,
					JSON.stringify({
						sessionId: 'sess_secret_1',
						harness: 'claude',
						project: '/Users/secret/private-repo',
						model: 'claude-sonnet-4-6',
						turns: 14,
						inputTokens: 12000,
						outputTokens: 3200,
						cacheReadTokens: 180000,
						costUsd: 0.85,
						cacheSavingsUsd: 1.4,
						agentComputeMs: 42000,
					}),
				],
				[
					'claude:/Users/secret/private-repo/session-2.jsonl',
					'claude',
					1700000002000,
					2048,
					JSON.stringify({
						sessionId: 'sess_secret_2',
						harness: 'claude',
						project: '/Users/secret/other-repo',
						model: 'claude-sonnet-4-6',
						turns: 6,
						inputTokens: 8000,
						outputTokens: 1800,
						cacheReadTokens: 20000,
						costUsd: 0.35,
						cacheSavingsUsd: 0.25,
						agentComputeMs: 18000,
					}),
				],
			]);
		});

		const runsSnap = readCrewModelRuns(configDir);
		expect(runsSnap).toMatchObject({ status: 'ok', source: 'sqlite' });
		expect(runsSnap.runs).toHaveLength(1);
		expect(runsSnap.runs[0]).toMatchObject({
			workDomain: 'finops-/-billing',
			taskLabel: 'finops-budget-refactor',
			benchmarkId: 'bench-2026',
			personaId: 'measureup',
			lane: 'analytics',
			pricingKnown: true,
			tokensKnown: true,
		});

		const footSnap = readCrewSessionFootprint(configDir);
		expect(footSnap).toMatchObject({ status: 'ok', source: 'sqlite' });
		expect(footSnap.entries).toEqual([
			{
				harness: 'claude',
				model: 'claude-sonnet-4-6',
				sessions: 2,
				turns: 20,
				inputTokens: 20000,
				outputTokens: 5000,
				cacheReadTokens: 200000,
				costUsd: 1.2,
				cacheSavingsUsd: 1.65,
				agentComputeMs: 60000,
			},
		]);
		expect(JSON.stringify(footSnap.entries)).not.toContain('private-repo');
		expect(JSON.stringify(footSnap.entries)).not.toContain('sess_secret');
	});

	it('falls back to model-runs.json and sessions-cache.json when SQLite is absent', () => {
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				schema: 'crew-flashmob.model-runs.v1',
				runs: [
					{
						runId: 'mr-json-1',
						recordedAt: '2026-12-10T09:00:00.000Z',
						modelId: 'gemini-4-antigravity',
						modelFamily: 'gemini-4',
						modelVersion: '4',
						provider: 'google',
						tier: 'frontier',
						harness: 'antigravity',
						taskType: 'ux-polish',
						topology: 'single-freehand',
						promptWeight: 'lean',
						sliceCount: 1,
						success: true,
						firstPass: true,
						score: 96,
						checksPassed: 8,
						checksTotal: 8,
						vvu: 2.5,
						retries: 0,
						rejections: 0,
						wallClockMs: 82000,
						inputTokens: 50000,
						outputTokens: 5200,
						cachedTokens: 32000,
						costUsd: 0.18,
						notes: 'json fallback ok',
					},
				],
			}),
			'utf8'
		);
		fs.writeFileSync(
			path.join(telemetryDir, 'sessions-cache.json'),
			JSON.stringify({
				'codex:s1': {
					mtimeMs: 1700000000000,
					sizeBytes: 1024,
					data: {
						harness: 'codex',
						model: 'gpt-5.4',
						turns: 11,
						inputTokens: 90000,
						outputTokens: 4000,
						cacheReadTokens: 60000,
						costUsd: 0.92,
						cacheSavingsUsd: 0.44,
						agentComputeMs: 25000,
					},
				},
			}),
			'utf8'
		);

		const runsSnap = readCrewModelRuns(configDir);
		expect(runsSnap).toMatchObject({ status: 'ok', source: 'json' });
		expect(runsSnap.runs).toHaveLength(1);
		expect(runsSnap.runs[0]).toMatchObject({ workDomain: 'ui-ux', pricingKnown: true });

		const footSnap = readCrewSessionFootprint(configDir);
		expect(footSnap).toMatchObject({ status: 'ok', source: 'json' });
		expect(footSnap.entries).toHaveLength(1);
		expect(footSnap.entries[0]).toMatchObject({ model: 'gpt-5.4', turns: 11 });
	});

	it.skipIf(!canCreateFileSymlink)(
		'rejects symlinks on crew-hq.sqlite, WAL sidecars, and model-profiles.json (fail-closed)',
		() => {
			const outsideDb = path.join(tempRoot, 'outside.sqlite');
			withDb(outsideDb, LEGACY_26_COL_DDL, () => {});

			const dbLink = path.join(telemetryDir, 'crew-hq.sqlite');
			fs.symlinkSync(outsideDb, dbLink);
			expect(readCrewModelRuns(configDir)).toMatchObject({ status: 'unsafe_path', runs: [] });
			fs.unlinkSync(dbLink);

			const realDbPath = path.join(telemetryDir, 'crew-hq.sqlite');
			withDb(realDbPath, LEGACY_26_COL_DDL, () => {});
			const outsideWal = path.join(tempRoot, 'evil.wal');
			fs.writeFileSync(outsideWal, 'evil', 'utf8');
			fs.symlinkSync(outsideWal, `${realDbPath}-wal`);
			expect(readCrewModelRuns(configDir)).toMatchObject({ status: 'unsafe_path', runs: [] });

			const outsideProfiles = path.join(tempRoot, 'outside-profiles.json');
			fs.writeFileSync(outsideProfiles, JSON.stringify({ profiles: {} }), 'utf8');
			fs.symlinkSync(outsideProfiles, path.join(configDir, 'model-profiles.json'));

			expect(readUserModelProfiles(configDir).status).toBe('unsafe_path');
			expect(() =>
				writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', { promptWeight: 'lean' })
			).toThrow(/symlink|unsafe/i);
			expect(() => resetUserModelProfile(configDir, 'claude-sonnet-4-6')).toThrow(
				/symlink|unsafe/i
			);
		}
	);

	it('degrades gracefully with status busy when crew-hq.sqlite holds an exclusive lock', () => {
		const writer = openCrewSqliteDb<SqliteLikeDb>(path.join(telemetryDir, 'crew-hq.sqlite'));
		writer.exec(EXTENDED_37_COL_DDL);
		writer.exec('BEGIN EXCLUSIVE;');
		try {
			expect(readCrewModelRuns(configDir)).toMatchObject({ status: 'busy', runs: [] });
			expect(readCrewSessionFootprint(configDir)).toMatchObject({ status: 'busy', entries: [] });
		} finally {
			writer.exec('ROLLBACK;');
			writer.close();
		}
	});

	it('rejects invalid model keys and out-of-allowlist profile patches fail-closed', () => {
		for (const badKey of ['../escape', '-leading-dash', 'foo..bar']) {
			expect(() => writeUserModelProfilePatch(configDir, badKey, { promptWeight: 'lean' })).toThrow(
				/Invalid model profile key/i
			);
		}

		const invalidPatches: Array<[Record<string, unknown>, RegExp]> = [
			[{ promptWeight: 'hyper' }, /promptWeight/],
			[{ preferSingleBelowSlices: 99 }, /preferSingleBelowSlices/],
			[{ preferSingleBelowSlices: 1.5 }, /preferSingleBelowSlices/],
			[{ boardCeremony: 'verbose' }, /boardCeremony/],
			[{ mcpTools: 'all' }, /mcpTools/],
			[{ verifierRatio: 0 }, /verifierRatio/],
			[{ preferredVerifierProvider: 'meta' }, /preferredVerifierProvider/],
			[{ maxSlicesPerWave: 32 }, /maxSlicesPerWave/],
			[{ effort: 'ultra' }, /effort/],
			[{ customGuidance: 'x'.repeat(241) }, /customGuidance/],
			[{ unknownField: true }, /Unknown/],
			[{}, /at least one valid field/],
		];
		for (const [patch, pattern] of invalidPatches) {
			expect(() => validateModelProfilePatch(patch)).toThrow(pattern);
		}
	});

	it('round-trips writeUserModelProfilePatch and resetUserModelProfile atomically with 0o600 permissions', () => {
		expect(readUserModelProfiles(configDir)).toMatchObject({ status: 'missing', profiles: {} });

		const receipt1 = writeUserModelProfilePatch(configDir, 'Claude-Sonnet-4-6', {
			promptWeight: 'lean',
			preferSingleBelowSlices: 3,
			boardCeremony: 'minimal',
			mcpTools: 'minimal',
			verifierRatio: 4,
			preferredVerifierProvider: 'openai',
			maxSlicesPerWave: 6,
			effort: 'high',
			customGuidance: 'Keep slices disjoint.\u202E',
		});
		expect(receipt1).toMatchObject({
			ok: true,
			action: 'update',
			modelKey: 'claude-sonnet-4-6',
			previousProfile: null,
			profile: { promptWeight: 'lean', customGuidance: 'Keep slices disjoint.' },
		});

		writeUserModelProfilePatch(configDir, 'gpt-5-codex', { promptWeight: 'guided', effort: null });

		const loaded = readUserModelProfiles(configDir);
		expect(loaded.status).toBe('ok');
		expect(Object.keys(loaded.profiles).sort()).toEqual(['claude-sonnet-4-6', 'gpt-5-codex']);
		expect(loaded.profiles['claude-sonnet-4-6'].preferredVerifierProvider).toBe('openai');
		expect(loaded.profiles['gpt-5-codex'].effort).toBeNull();

		if (process.platform !== 'win32') {
			expect(fs.statSync(path.join(configDir, 'model-profiles.json')).mode & 0o777).toBe(0o600);
		}
		expect(fs.readdirSync(configDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

		const resetReceipt = resetUserModelProfile(configDir, 'claude-sonnet-4-6');
		expect(resetReceipt).toMatchObject({
			ok: true,
			action: 'reset',
			removed: true,
			profile: null,
			previousProfile: { promptWeight: 'lean' },
		});

		const afterReset = readUserModelProfiles(configDir);
		expect(afterReset.status).toBe('ok');
		expect(afterReset.profiles['claude-sonnet-4-6']).toBeUndefined();
		expect(afterReset.profiles['gpt-5-codex']?.promptWeight).toBe('guided');
	});

	it('ME-05-01 adversarial: strips bidi overrides, bounds hostile SQLite fields, rejects symlinked telemetry dir, and enforces preferSingleBelowSlices range bounds', () => {
		withDb(path.join(telemetryDir, 'crew-hq.sqlite'), EXTENDED_37_COL_DDL, (db) => {
			insertRows(db, 'model_runs', [
				[
					'mr-adv-bidi-1',
					'2026-12-10T11:00:00.000Z',
					'claude-sonnet\u202E-4-6',
					'claude-sonnet',
					'4.6',
					'anthropic',
					'frontier',
					'claude',
					'security-audit',
					'single-freehand',
					'lean',
					1,
					0,
					0,
					100,
					10,
					10,
					0,
					1,
					1,
					360000,
					0,
					0,
					0,
					0,
					`<script>alert(1)</script> \u202E ${'z'.repeat(900)}`,
					0,
					0,
					'timeout',
					1,
					'timeout\u202E <img onerror=alert(1)>',
					'hostile\u202E-label',
					'bench-adv',
					'tinfoil',
					'audit',
					0,
					'DomainCraft Quant\u202E',
				],
			]);
		});

		const snap = readCrewModelRuns(configDir);
		expect(snap.status).toBe('ok');
		expect(snap.runs).toHaveLength(1);
		const run = snap.runs[0];
		expect(run.modelId).not.toContain('\u202E');
		expect(run.notes).not.toContain('\u202E');
		expect(run.notes.length).toBeLessThanOrEqual(512);
		expect(run.failureReason).not.toContain('\u202E');
		expect(run).toMatchObject({
			workDomain: 'domaincraft-quant',
			timedOut: true,
			success: false,
			pricingKnown: false,
		});

		for (const bad of [-1, -5, 13, 100, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => validateModelProfilePatch({ preferSingleBelowSlices: bad })).toThrow(
				/preferSingleBelowSlices/
			);
		}
		expect(validateModelProfilePatch({ preferSingleBelowSlices: 0 }).preferSingleBelowSlices).toBe(
			0
		);
		expect(validateModelProfilePatch({ preferSingleBelowSlices: 12 }).preferSingleBelowSlices).toBe(
			12
		);

		const outsideTelemetry = path.join(tempRoot, 'outside-telemetry');
		fs.mkdirSync(outsideTelemetry, { recursive: true });
		withDb(path.join(outsideTelemetry, 'crew-hq.sqlite'), LEGACY_26_COL_DDL, () => {});
		const linkedConfig = path.join(tempRoot, 'linked-config');
		fs.mkdirSync(linkedConfig, { recursive: true });
		fs.symlinkSync(outsideTelemetry, path.join(linkedConfig, 'telemetry'), 'junction');
		expect(readCrewModelRuns(linkedConfig)).toMatchObject({ status: 'unsafe_path', runs: [] });
	});

	it('reads 39-column in_progress/run_source/workspace_hash rows and extracts basenames before truncating long paths in readCrewRawSessions', () => {
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		withDb(dbPath, EXTENDED_37_COL_DDL, (db) => {
			db.exec(`
				ALTER TABLE model_runs ADD COLUMN run_source TEXT NOT NULL DEFAULT 'benchmark';
				ALTER TABLE model_runs ADD COLUMN workspace_hash TEXT NOT NULL DEFAULT '';
			`);
			insertRows(db, 'model_runs', [
				[
					'live-fm:aabbccddeeff0011:gatt-audit:slice-1',
					'2026-12-10T12:00:00.000Z',
					'claude-fable-5-2',
					'claude-fable',
					'5.2',
					'anthropic',
					'flagship',
					'claude',
					'security-audit',
					'flashmob-lean',
					'lean',
					2,
					0,
					0,
					0,
					2,
					3,
					5.5,
					0,
					0,
					18000,
					4000,
					1000,
					2000,
					0.18,
					'source=live_flashmob flashmob=gatt-audit workspace=aabbccddeeff0011',
					1,
					1,
					'in_progress',
					0,
					'',
					'gatt-audit',
					'',
					'tinfoil',
					'audit',
					0,
					'security',
					'live_flashmob',
					'aabbccddeeff0011',
				],
			]);
			insertRows(db, 'sessions_cache', [
				[
					'claude:sess-long-path',
					'claude',
					Date.parse('2026-12-10T12:05:00.000Z'),
					4096,
					JSON.stringify({
						harness: 'claude',
						project:
							'C:\\Users\\developer\\Documents\\VeryLongOrganizationFolderName\\NestedSubdirectory\\Worktrees\\FeatureBranch\\GattDamn',
						model: 'claude-fable-5-2',
						turns: 12,
						inputTokens: 25000,
						outputTokens: 5000,
						cacheReadTokens: 10000,
						costUsd: 0.75,
						startedAtUtc: '2026-12-10T11:55:00.000Z',
						endedAtUtc: '2026-12-10T12:05:00.000Z',
						personas: ['tinfoil'],
					}),
				],
			]);
		});

		const runsSnap = readCrewModelRuns(configDir);
		expect(runsSnap.status).toBe('ok');
		expect(runsSnap.runs).toHaveLength(1);
		expect(runsSnap.runs[0]).toMatchObject({
			outcome: 'in_progress',
			success: false,
			vvu: 0,
			runSource: 'live_flashmob',
			workspaceHash: 'aabbccddeeff0011',
		});

		const rawSessSnap = readCrewRawSessions(configDir);
		expect(rawSessSnap).toMatchObject({ status: 'ok', source: 'sqlite' });
		expect(rawSessSnap.sessions).toHaveLength(1);
		expect(rawSessSnap.sessions[0]).toMatchObject({
			project: 'GattDamn',
			model: 'claude-fable-5-2',
		});

		fs.unlinkSync(dbPath);
		fs.writeFileSync(
			path.join(telemetryDir, 'sessions-cache.json'),
			JSON.stringify({
				'claude:json-1': {
					mtimeMs: Date.parse('2026-12-10T12:10:00.000Z'),
					data: {
						harness: 'claude',
						project:
							'/Users/dev/very/deep/nested/worktree/path/exceeding/ninety/six/characters/in/total/length/Maestro',
						model: 'claude-opus-4-6',
						turns: 4,
						inputTokens: 1000,
						outputTokens: 200,
						costUsd: 0.04,
					},
				},
			}),
			'utf8'
		);
		const jsonSessSnap = readCrewRawSessions(configDir);
		expect(jsonSessSnap).toMatchObject({ status: 'ok', source: 'json' });
		expect(jsonSessSnap.sessions).toHaveLength(1);
		expect(jsonSessSnap.sessions[0].project).toBe('Maestro');
		expect(jsonSessSnap.sessions[0].workspaceHash).toMatch(/^[a-f0-9]{16}$/);
	});

	it('bounds sessions_cache SQL payload bytes, enforces MAX_MODEL_PROFILES_BYTES on write, and supports replace + expectedUpdatedAt concurrency', () => {
		withDb(path.join(telemetryDir, 'crew-hq.sqlite'), EXTENDED_37_COL_DDL, (db) => {
			insertRows(db, 'sessions_cache', [
				[
					'claude:oversized',
					'claude',
					Date.parse('2026-12-10T12:00:00.000Z'),
					200_000,
					JSON.stringify({
						harness: 'claude',
						model: 'claude-oversized',
						turns: 99,
						costUsd: 99.0,
						blob: 'x'.repeat(80_000),
					}),
				],
				[
					'claude:normal',
					'claude',
					Date.parse('2026-12-10T12:01:00.000Z'),
					512,
					JSON.stringify({
						harness: 'claude',
						project: '/tmp/bounded-workspace',
						model: 'claude-sonnet-4-6',
						turns: 5,
						costUsd: 0.4,
					}),
				],
			]);
		});

		const boundedFoot = readCrewSessionFootprint(configDir);
		expect(boundedFoot.status).toBe('ok');
		expect(boundedFoot.entries).toHaveLength(1);
		expect(boundedFoot.entries[0].model).toBe('claude-sonnet-4-6');

		const boundedRaw = readCrewRawSessions(configDir);
		expect(boundedRaw.status).toBe('ok');
		expect(boundedRaw.sessions).toHaveLength(1);
		expect(boundedRaw.sessions[0].model).toBe('claude-sonnet-4-6');
		expect(boundedRaw.sessions[0].workspaceHash).toMatch(/^[a-f0-9]{16}$/);

		const r1 = writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', {
			promptWeight: 'guided',
		});
		expect(r1.ok).toBe(true);
		const r2 = writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', {
			boardCeremony: 'minimal',
		});
		expect(r2).toMatchObject({
			ok: true,
			profile: { promptWeight: 'guided', boardCeremony: 'minimal' },
		});

		const staleAttempt = writeUserModelProfilePatch(
			configDir,
			'claude-sonnet-4-6',
			{ promptWeight: 'lean' },
			{ replace: true, expectedUpdatedAt: r1.updatedAt }
		);
		expect(staleAttempt).toMatchObject({
			ok: false,
			error: 'Profile was modified by another edit',
		});
		expect(readUserModelProfiles(configDir).profiles['claude-sonnet-4-6']?.boardCeremony).toBe(
			'minimal'
		);

		const replaceRes = writeUserModelProfilePatch(
			configDir,
			'claude-sonnet-4-6',
			{ promptWeight: 'guided' },
			{ replace: true, expectedUpdatedAt: r2.updatedAt }
		);
		expect(replaceRes).toMatchObject({ ok: true, profile: { promptWeight: 'guided' } });
		expect(replaceRes.profile?.boardCeremony).toBeUndefined();
		const afterReplace = readUserModelProfiles(configDir);
		expect(afterReplace.profiles['claude-sonnet-4-6']?.promptWeight).toBe('guided');
		expect(afterReplace.profiles['claude-sonnet-4-6']?.boardCeremony).toBeUndefined();

		const hugeProfiles: Record<string, unknown> = {};
		const guidance230 = 'g'.repeat(230);
		for (let i = 0; i < 780; i += 1) {
			hugeProfiles[`model-bulk-${String(i).padStart(4, '0')}`] = {
				promptWeight: 'lean',
				customGuidance: guidance230,
				updatedAt: '2026-12-10T12:00:00.000Z',
			};
		}
		const compactSeed = `${JSON.stringify({ schema: 'crew-flashmob.model-profiles.v1', updatedAt: '2026-12-10T12:00:00.000Z', profiles: hugeProfiles })}\n`;
		expect(Buffer.byteLength(compactSeed, 'utf8')).toBeLessThanOrEqual(262_144);
		fs.writeFileSync(path.join(configDir, 'model-profiles.json'), compactSeed, 'utf8');

		expect(
			writeUserModelProfilePatch(configDir, 'model-bulk-0780', {
				promptWeight: 'lean',
				customGuidance: guidance230,
			}).ok
		).toBe(true);
		expect(readUserModelProfiles(configDir).status).toBe('ok');

		let rejected = false;
		for (let i = 781; i < 850; i += 1) {
			try {
				writeUserModelProfilePatch(configDir, `model-bulk-${String(i).padStart(4, '0')}`, {
					promptWeight: 'lean',
					customGuidance: guidance230,
				});
			} catch (err) {
				if (err instanceof Error && /exceeds maximum allowed size/i.test(err.message)) {
					rejected = true;
					break;
				}
				throw err;
			}
		}
		expect(rejected).toBe(true);
		expect(readUserModelProfiles(configDir).status).toBe('ok');
	});

	it('advances updatedAt strictly on same-millisecond edits and rejects stale replace/reset calls under a frozen clock', () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
		try {
			const edit1 = writeUserModelProfilePatch(configDir, 'claude-opus-4-6', {
				promptWeight: 'lean',
			});
			expect(edit1.ok).toBe(true);

			const edit2 = writeUserModelProfilePatch(
				configDir,
				'claude-opus-4-6',
				{ boardCeremony: 'minimal' },
				{ expectedUpdatedAt: edit1.updatedAt }
			);
			expect(edit2.ok).toBe(true);
			expect(edit2.updatedAt > edit1.updatedAt).toBe(true);

			const staleReplace = writeUserModelProfilePatch(
				configDir,
				'claude-opus-4-6',
				{ promptWeight: 'guided' },
				{ replace: true, expectedUpdatedAt: edit1.updatedAt }
			);
			expect(staleReplace.ok).toBe(false);
			expect(staleReplace.error).toMatch(/modified/i);
			expect(readUserModelProfiles(configDir).profiles['claude-opus-4-6']?.boardCeremony).toBe(
				'minimal'
			);

			const staleReset = resetUserModelProfile(configDir, 'claude-opus-4-6', {
				expectedUpdatedAt: edit1.updatedAt,
			});
			expect(staleReset).toMatchObject({ ok: false, removed: false });
			expect(readUserModelProfiles(configDir).profiles['claude-opus-4-6']?.boardCeremony).toBe(
				'minimal'
			);

			const validReset = resetUserModelProfile(configDir, 'claude-opus-4-6', {
				expectedUpdatedAt: edit2.updatedAt,
			});
			expect(validReset).toMatchObject({ ok: true, removed: true });
			expect(readUserModelProfiles(configDir).profiles['claude-opus-4-6']).toBeUndefined();

			const recreated = writeUserModelProfilePatch(configDir, 'claude-opus-4-6', {
				promptWeight: 'guided',
			});
			expect(recreated.ok).toBe(true);
			expect(recreated.updatedAt).not.toBe(edit1.updatedAt);
			expect(recreated.updatedAt).not.toBe(edit2.updatedAt);
			expect(recreated.updatedAt > validReset.updatedAt).toBe(true);
			expect(
				resetUserModelProfile(configDir, 'claude-opus-4-6', { expectedUpdatedAt: edit1.updatedAt })
					.ok
			).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('serializes cross-process profile writes via file lock, recovers stale locks safely under contention, and honors EACCES/deadline', async () => {
		const { spawn } = await import('child_process');
		const esbuild = await import('esbuild');
		const lockPath = path.join(configDir, '.model-profiles.json.lock');
		const reclaimLockPath = path.join(configDir, '.model-profiles.json.lock.reclaim');

		const past = writeStaleLock(lockPath, 999999999, 'stale-token', 30_000);
		expect(
			writeUserModelProfilePatch(configDir, 'claude-opus-4-6', { promptWeight: 'lean' }).ok
		).toBe(true);
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(fs.existsSync(reclaimLockPath)).toBe(false);

		const bundledReaderPath = path.join(tempRoot, 'model-efficacy-reader.bundle.cjs');
		esbuild.buildSync({
			entryPoints: [
				path.resolve(__dirname, '../../../main/crew/ingestors/model-efficacy-reader.ts'),
			],
			bundle: true,
			platform: 'node',
			format: 'cjs',
			outfile: bundledReaderPath,
			external: ['better-sqlite3'],
		});

		const runChild = (key: string, weight: 'lean' | 'guided') =>
			new Promise<{ code: number; stderr: string }>((resolveResult, reject) => {
				const script = `
					const { writeUserModelProfilePatch } = require(${JSON.stringify(bundledReaderPath)});
					const res = writeUserModelProfilePatch(${JSON.stringify(configDir)}, ${JSON.stringify(key)}, { promptWeight: ${JSON.stringify(weight)} });
					if (!res.ok) { console.error('writeUserModelProfilePatch returned ok:false:', JSON.stringify(res)); process.exit(2); }
				`;
				const child = spawn(process.execPath, ['-e', script], {
					stdio: ['ignore', 'pipe', 'pipe'],
					env: { ...process.env, NODE_PATH: path.resolve('node_modules') },
				});
				let stderr = '';
				child.stderr?.on('data', (chunk: Buffer) => {
					stderr += chunk.toString('utf8');
				});
				child.on('error', reject);
				child.on('exit', (code) => resolveResult({ code: code ?? 1, stderr }));
			});

		const modelKeys = ['claude-opus-4-6', 'gpt-5-4', 'gemini-3-1-pro', 'claude-sonnet-4-6'];
		const results = await Promise.all(modelKeys.map((k) => runChild(k, 'guided')));
		for (const [idx, res] of results.entries()) {
			expect(res.code, `child ${modelKeys[idx]} failed: ${res.stderr}`).toBe(0);
		}
		const merged = readUserModelProfiles(configDir);
		for (const k of modelKeys) expect(merged.profiles[k]?.promptWeight).toBe('guided');
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(fs.existsSync(reclaimLockPath)).toBe(false);

		writeStaleLock(lockPath, 999999998, 'contended-stale', 30_000);
		const staleRaceKeys = ['openai-o3', 'deepseek-r1'];
		const staleRaceResults = await Promise.all(staleRaceKeys.map((k) => runChild(k, 'lean')));
		for (const [idx, res] of staleRaceResults.entries()) {
			expect(res.code, `stale-race child ${staleRaceKeys[idx]} failed: ${res.stderr}`).toBe(0);
		}
		const afterRace = readUserModelProfiles(configDir);
		expect(afterRace.profiles['openai-o3']?.promptWeight).toBe('lean');
		expect(afterRace.profiles['deepseek-r1']?.promptWeight).toBe('lean');
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(fs.existsSync(reclaimLockPath)).toBe(false);

		if (
			process.platform !== 'win32' &&
			typeof process.getuid === 'function' &&
			process.getuid() !== 0
		) {
			const roConfigDir = path.join(tempRoot, 'ro-config-dir');
			fs.mkdirSync(roConfigDir, { recursive: true });
			const roLockPath = path.join(roConfigDir, '.model-profiles.json.lock');
			fs.writeFileSync(
				roLockPath,
				JSON.stringify({ pid: 999999997, token: 'ro-stale', acquiredAtMs: Date.now() - 60_000 }),
				'utf8'
			);
			fs.utimesSync(roLockPath, past, past);
			fs.chmodSync(roConfigDir, 0o555);
			const startMs = Date.now();
			try {
				expect(() =>
					writeUserModelProfilePatch(roConfigDir, 'claude-opus-4-6', { promptWeight: 'lean' })
				).toThrow(/EACCES|EPERM|permission|Timed out/i);
				expect(Date.now() - startMs).toBeLessThan(2_000);
			} finally {
				fs.chmodSync(roConfigDir, 0o755);
			}
		}
	});

	it.skipIf(!canCreateFileSymlink)('rejects symlink locks', () => {
		const lockPath = path.join(configDir, '.model-profiles.json.lock');
		const outsideTarget = path.join(tempRoot, 'outside-lock-target');
		fs.writeFileSync(outsideTarget, 'do-not-touch', 'utf8');
		fs.symlinkSync(outsideTarget, lockPath);
		expect(() =>
			writeUserModelProfilePatch(configDir, 'gpt-5-4', { boardCeremony: 'minimal' })
		).toThrow(/lock|unsafe/i);
		expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('do-not-touch');
		fs.unlinkSync(lockPath);
	});

	it('accepts promptWeight strict and default model profile key on both write and read', () => {
		expect(
			validateModelProfilePatch({
				promptWeight: 'strict',
				boardCeremony: 'full',
				preferSingleBelowSlices: 4,
			}).promptWeight
		).toBe('strict');

		const writeRes = writeUserModelProfilePatch(configDir, 'default', {
			promptWeight: 'strict',
			preferSingleBelowSlices: 4,
			boardCeremony: 'minimal',
		});
		expect(writeRes).toMatchObject({
			ok: true,
			modelKey: 'default',
			profile: { promptWeight: 'strict' },
		});

		const snap = readUserModelProfiles(configDir);
		expect(snap.status).toBe('ok');
		expect(snap.profiles.default).toMatchObject({
			promptWeight: 'strict',
			preferSingleBelowSlices: 4,
		});
	});

	it('never reclaims an aged model-profiles lock owned by a live PID, while reclaiming corrupt stale locks', () => {
		const lockPath = path.join(configDir, '.model-profiles.json.lock');
		const liveToken = 'live-profile-lock-token';
		const past = writeStaleLock(lockPath, process.pid, liveToken, 60_000);

		const realNow = Date.now();
		let nowCalls = 0;
		const nowSpy = vi
			.spyOn(Date, 'now')
			.mockImplementation(() => (++nowCalls <= 2 ? realNow : realNow + 10_000));
		try {
			expect(() =>
				writeUserModelProfilePatch(configDir, 'claude-opus-4-6', { promptWeight: 'lean' })
			).toThrow(/Timed out acquiring model-profiles\.json lock/i);
		} finally {
			nowSpy.mockRestore();
		}
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(liveToken);

		fs.writeFileSync(lockPath, 'corrupt-lock-bytes', 'utf8');
		fs.utimesSync(lockPath, past, past);
		expect(
			writeUserModelProfilePatch(configDir, 'claude-opus-4-6', { promptWeight: 'lean' }).ok
		).toBe(true);
		expect(fs.existsSync(lockPath)).toBe(false);
	});
});
