import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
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

const LEGACY_26_COL_DDL = `
CREATE TABLE model_runs (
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

const EXTENDED_37_COL_DDL = `
CREATE TABLE model_runs (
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
CREATE TABLE sessions_cache (
	session_key TEXT PRIMARY KEY NOT NULL,
	harness TEXT NOT NULL,
	mtime_ms INTEGER NOT NULL,
	size_bytes INTEGER NOT NULL,
	payload_json TEXT NOT NULL
);
`;

describe('ME-01-02: Read-Only crew-hq.sqlite Ingestor & Safe Atomic Profile Writer', () => {
	let tempRoot: string;
	let configDir: string;
	let telemetryDir: string;

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-model-efficacy-reader-'));
		configDir = path.join(tempRoot, 'crew-config');
		telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
	});

	afterEach(() => {
		try {
			fs.rmSync(tempRoot, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup
		}
	});

	it('remains 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(
			path.resolve('src/main/crew/ingestors/model-efficacy-reader.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
	});

	it('reads legacy 26-column crew-hq.sqlite cleanly and normalizes timeout, pricing, tokens, version & workDomain', () => {
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const db = new Database(dbPath);
		db.exec(LEGACY_26_COL_DDL);
		const ins = db.prepare(`
			INSERT INTO model_runs VALUES (
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
			)
		`);

		// Row 1: Timed-out run with score=100% and vvu=1.5 in legacy DB -> MUST normalize to success=false, timedOut=true, vvu=0, pricingKnown=false
		ins.run(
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
			'promptBytes=3324, turns=0, exit=143, TIMEOUT\u202E, boardPassed=false'
		);

		// Row 2: Clean passing priced run with rainmaker hint in notes -> infers architecture workDomain
		ins.run(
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
			'source=crew-bench arm=crew-rainmaker-gated taskId=tier3-arch'
		);
		db.close();

		const snap = readCrewModelRuns(configDir);
		expect(snap.status).toBe('ok');
		expect(snap.source).toBe('sqlite');
		expect(snap.runs).toHaveLength(2);

		const passRun = snap.runs.find((r) => r.runId === 'mr-legacy-pass')!;
		expect(passRun.success).toBe(true);
		expect(passRun.firstPass).toBe(true);
		expect(passRun.outcome).toBe('passed');
		expect(passRun.timedOut).toBe(false);
		expect(passRun.pricingKnown).toBe(true);
		expect(passRun.tokensKnown).toBe(true);
		expect(passRun.costUsd).toBe(0.42);
		expect(passRun.vvu).toBe(3);
		expect(passRun.modelVersion).toBe('4.6');
		expect(passRun.personaId).toBe('rainmaker');
		expect(passRun.workDomain).toBe('architecture');

		const toRun = snap.runs.find((r) => r.runId === 'mr-legacy-to')!;
		expect(toRun.timedOut).toBe(true);
		expect(toRun.outcome).toBe('timeout');
		expect(toRun.success).toBe(false);
		expect(toRun.firstPass).toBe(false);
		expect(toRun.vvu).toBe(0);
		expect(toRun.pricingKnown).toBe(false);
		expect(toRun.tokensKnown).toBe(false);
		expect(toRun.modelVersion).toBe('5.2');
		expect(toRun.workDomain).toBe('software-dev');
		expect(toRun.failureReason).toBe('timeout (exit=143)');
		// Bidi override U+202E stripped by sanitizeUntrustedText
		expect(toRun.notes).not.toContain('\u202E');
	});

	it('reads extended 37-column crew-hq.sqlite including open-string custom work_domain and sessions_cache footprint', () => {
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const db = new Database(dbPath);
		db.exec(EXTENDED_37_COL_DDL);
		db.prepare(
			`
			INSERT INTO model_runs VALUES (
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
			)
		`
		).run(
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
			'FinOps / Billing'
		);

		db.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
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
			})
		);
		db.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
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
			})
		);
		db.close();

		const runsSnap = readCrewModelRuns(configDir);
		expect(runsSnap.status).toBe('ok');
		expect(runsSnap.source).toBe('sqlite');
		expect(runsSnap.runs).toHaveLength(1);
		expect(runsSnap.runs[0].workDomain).toBe('finops-/-billing');
		expect(runsSnap.runs[0].taskLabel).toBe('finops-budget-refactor');
		expect(runsSnap.runs[0].benchmarkId).toBe('bench-2026');
		expect(runsSnap.runs[0].personaId).toBe('measureup');
		expect(runsSnap.runs[0].lane).toBe('analytics');
		expect(runsSnap.runs[0].pricingKnown).toBe(true);
		expect(runsSnap.runs[0].tokensKnown).toBe(true);

		const footSnap = readCrewSessionFootprint(configDir);
		expect(footSnap.status).toBe('ok');
		expect(footSnap.source).toBe('sqlite');
		expect(footSnap.entries).toHaveLength(1);
		expect(footSnap.entries[0]).toEqual({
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
		});
		// Privacy guarantee: no raw paths or session IDs present on rollup DTO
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
		expect(runsSnap.status).toBe('ok');
		expect(runsSnap.source).toBe('json');
		expect(runsSnap.runs).toHaveLength(1);
		expect(runsSnap.runs[0].workDomain).toBe('ui-ux');
		expect(runsSnap.runs[0].pricingKnown).toBe(true);

		const footSnap = readCrewSessionFootprint(configDir);
		expect(footSnap.status).toBe('ok');
		expect(footSnap.source).toBe('json');
		expect(footSnap.entries).toHaveLength(1);
		expect(footSnap.entries[0].model).toBe('gpt-5.4');
		expect(footSnap.entries[0].turns).toBe(11);
	});

	it('rejects symlinks on crew-hq.sqlite, WAL sidecars, and model-profiles.json (fail-closed)', () => {
		// 1. Symlinked SQLite DB
		const outsideDb = path.join(tempRoot, 'outside.sqlite');
		const db = new Database(outsideDb);
		db.exec(LEGACY_26_COL_DDL);
		db.close();

		const dbLink = path.join(telemetryDir, 'crew-hq.sqlite');
		fs.symlinkSync(outsideDb, dbLink);
		const dbRes = readCrewModelRuns(configDir);
		expect(dbRes.status).toBe('unsafe_path');
		expect(dbRes.runs).toEqual([]);
		fs.unlinkSync(dbLink);

		// 2. Real SQLite DB with symlinked -wal sidecar
		const realDbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const realDb = new Database(realDbPath);
		realDb.exec(LEGACY_26_COL_DDL);
		realDb.close();
		const outsideWal = path.join(tempRoot, 'evil.wal');
		fs.writeFileSync(outsideWal, 'evil', 'utf8');
		fs.symlinkSync(outsideWal, `${realDbPath}-wal`);

		const walRes = readCrewModelRuns(configDir);
		expect(walRes.status).toBe('unsafe_path');
		expect(walRes.runs).toEqual([]);

		// 3. Symlinked model-profiles.json rejected for both read and write
		const outsideProfiles = path.join(tempRoot, 'outside-profiles.json');
		fs.writeFileSync(outsideProfiles, JSON.stringify({ profiles: {} }), 'utf8');
		const profilesLink = path.join(configDir, 'model-profiles.json');
		fs.symlinkSync(outsideProfiles, profilesLink);

		const readProf = readUserModelProfiles(configDir);
		expect(readProf.status).toBe('unsafe_path');

		expect(() =>
			writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', { promptWeight: 'lean' })
		).toThrow(/symlink|unsafe/i);
		expect(() => resetUserModelProfile(configDir, 'claude-sonnet-4-6')).toThrow(/symlink|unsafe/i);
	});

	it('degrades gracefully with status busy when crew-hq.sqlite holds an exclusive lock', () => {
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const writer = new Database(dbPath);
		writer.exec(EXTENDED_37_COL_DDL);
		writer.exec('BEGIN EXCLUSIVE;');
		try {
			const runsSnap = readCrewModelRuns(configDir);
			expect(runsSnap.status).toBe('busy');
			expect(runsSnap.runs).toEqual([]);

			const footSnap = readCrewSessionFootprint(configDir);
			expect(footSnap.status).toBe('busy');
			expect(footSnap.entries).toEqual([]);
		} finally {
			writer.exec('ROLLBACK;');
			writer.close();
		}
	});

	it('rejects invalid model keys and out-of-allowlist profile patches fail-closed', () => {
		expect(() =>
			writeUserModelProfilePatch(configDir, '../escape', { promptWeight: 'lean' })
		).toThrow(/Invalid model profile key/i);
		expect(() =>
			writeUserModelProfilePatch(configDir, '-leading-dash', { promptWeight: 'lean' })
		).toThrow(/Invalid model profile key/i);
		expect(() =>
			writeUserModelProfilePatch(configDir, 'foo..bar', { promptWeight: 'lean' })
		).toThrow(/Invalid model profile key/i);

		expect(() => validateModelProfilePatch({ promptWeight: 'hyper' })).toThrow(/promptWeight/);
		expect(() => validateModelProfilePatch({ preferSingleBelowSlices: 99 })).toThrow(
			/preferSingleBelowSlices/
		);
		expect(() => validateModelProfilePatch({ preferSingleBelowSlices: 1.5 })).toThrow(
			/preferSingleBelowSlices/
		);
		expect(() => validateModelProfilePatch({ boardCeremony: 'verbose' })).toThrow(/boardCeremony/);
		expect(() => validateModelProfilePatch({ mcpTools: 'all' })).toThrow(/mcpTools/);
		expect(() => validateModelProfilePatch({ verifierRatio: 0 })).toThrow(/verifierRatio/);
		expect(() => validateModelProfilePatch({ preferredVerifierProvider: 'meta' })).toThrow(
			/preferredVerifierProvider/
		);
		expect(() => validateModelProfilePatch({ maxSlicesPerWave: 32 })).toThrow(/maxSlicesPerWave/);
		expect(() => validateModelProfilePatch({ effort: 'ultra' })).toThrow(/effort/);
		expect(() => validateModelProfilePatch({ customGuidance: 'x'.repeat(241) })).toThrow(
			/customGuidance/
		);
		expect(() => validateModelProfilePatch({ unknownField: true })).toThrow(/Unknown/);
		expect(() => validateModelProfilePatch({})).toThrow(/at least one valid field/);
	});

	it('round-trips writeUserModelProfilePatch and resetUserModelProfile atomically with 0o600 permissions', () => {
		const initial = readUserModelProfiles(configDir);
		expect(initial.status).toBe('missing');
		expect(initial.profiles).toEqual({});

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
		expect(receipt1.ok).toBe(true);
		expect(receipt1.action).toBe('update');
		expect(receipt1.modelKey).toBe('claude-sonnet-4-6');
		expect(receipt1.previousProfile).toBeNull();
		expect(receipt1.profile?.promptWeight).toBe('lean');
		expect(receipt1.profile?.customGuidance).toBe('Keep slices disjoint.');

		// Write second sibling profile to confirm merge preserves existing keys
		writeUserModelProfilePatch(configDir, 'gpt-5-codex', {
			promptWeight: 'guided',
			effort: null,
		});

		const loaded = readUserModelProfiles(configDir);
		expect(loaded.status).toBe('ok');
		expect(Object.keys(loaded.profiles).sort()).toEqual(['claude-sonnet-4-6', 'gpt-5-codex']);
		expect(loaded.profiles['claude-sonnet-4-6'].preferredVerifierProvider).toBe('openai');
		expect(loaded.profiles['gpt-5-codex'].effort).toBeNull();

		// Confirm 0o600 permissions on POSIX and zero leftover temp files
		const targetFile = path.join(configDir, 'model-profiles.json');
		if (process.platform !== 'win32') {
			const mode = fs.statSync(targetFile).mode & 0o777;
			expect(mode).toBe(0o600);
		}
		const filesInConfig = fs.readdirSync(configDir);
		expect(filesInConfig.filter((f) => f.endsWith('.tmp'))).toEqual([]);

		// Reset claude-sonnet-4-6 while preserving gpt-5-codex
		const resetReceipt = resetUserModelProfile(configDir, 'claude-sonnet-4-6');
		expect(resetReceipt.ok).toBe(true);
		expect(resetReceipt.action).toBe('reset');
		expect(resetReceipt.removed).toBe(true);
		expect(resetReceipt.profile).toBeNull();
		expect(resetReceipt.previousProfile?.promptWeight).toBe('lean');

		const afterReset = readUserModelProfiles(configDir);
		expect(afterReset.status).toBe('ok');
		expect(afterReset.profiles['claude-sonnet-4-6']).toBeUndefined();
		expect(afterReset.profiles['gpt-5-codex']?.promptWeight).toBe('guided');
	});

	it('ME-05-01 adversarial: strips bidi overrides, bounds hostile SQLite fields, rejects symlinked telemetry dir, and enforces preferSingleBelowSlices range bounds', () => {
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const db = new Database(dbPath);
		db.exec(EXTENDED_37_COL_DDL);
		db.prepare(
			`
			INSERT INTO model_runs VALUES (
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
				?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
			)
		`
		).run(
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
			`timeout\u202E <img onerror=alert(1)>`,
			'hostile\u202E-label',
			'bench-adv',
			'tinfoil',
			'audit',
			0,
			'DomainCraft Quant\u202E'
		);
		db.close();

		const snap = readCrewModelRuns(configDir);
		expect(snap.status).toBe('ok');
		expect(snap.runs).toHaveLength(1);
		const run = snap.runs[0];
		expect(run.modelId).not.toContain('\u202E');
		expect(run.notes).not.toContain('\u202E');
		expect(run.notes.length).toBeLessThanOrEqual(512);
		expect(run.failureReason).not.toContain('\u202E');
		expect(run.workDomain).toBe('domaincraft-quant');
		expect(run.timedOut).toBe(true);
		expect(run.success).toBe(false);
		expect(run.pricingKnown).toBe(false);

		// Out-of-range preferSingleBelowSlices boundaries (valid integer 0..12) fail closed
		for (const bad of [-1, -5, 13, 100, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => validateModelProfilePatch({ preferSingleBelowSlices: bad })).toThrow(
				/preferSingleBelowSlices/
			);
		}
		// Valid integer boundaries [0..12] succeed
		expect(validateModelProfilePatch({ preferSingleBelowSlices: 0 }).preferSingleBelowSlices).toBe(
			0
		);
		expect(validateModelProfilePatch({ preferSingleBelowSlices: 12 }).preferSingleBelowSlices).toBe(
			12
		);

		// Symlinked telemetry directory fails closed
		const outsideTelemetry = path.join(tempRoot, 'outside-telemetry');
		fs.mkdirSync(outsideTelemetry, { recursive: true });
		const outsideDb = path.join(outsideTelemetry, 'crew-hq.sqlite');
		const db2 = new Database(outsideDb);
		db2.exec(LEGACY_26_COL_DDL);
		db2.close();

		const linkedConfig = path.join(tempRoot, 'linked-config');
		fs.mkdirSync(linkedConfig, { recursive: true });
		fs.symlinkSync(outsideTelemetry, path.join(linkedConfig, 'telemetry'));
		const escapedSnap = readCrewModelRuns(linkedConfig);
		expect(escapedSnap.status).toBe('unsafe_path');
		expect(escapedSnap.runs).toEqual([]);
	});

	it('reads 39-column in_progress/run_source/workspace_hash rows and extracts basenames before truncating long paths in readCrewRawSessions', () => {
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const db = new Database(dbPath);
		db.exec(EXTENDED_37_COL_DDL);
		db.exec(`
			ALTER TABLE model_runs ADD COLUMN run_source TEXT NOT NULL DEFAULT 'benchmark';
			ALTER TABLE model_runs ADD COLUMN workspace_hash TEXT NOT NULL DEFAULT '';
		`);
		db.prepare(`INSERT INTO model_runs VALUES (${Array(39).fill('?').join(', ')})`).run(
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
			'aabbccddeeff0011'
		);

		const longWinPath =
			'C:\\Users\\developer\\Documents\\VeryLongOrganizationFolderName\\NestedSubdirectory\\Worktrees\\FeatureBranch\\GattDamn';
		db.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
			'claude:sess-long-path',
			'claude',
			Date.parse('2026-12-10T12:05:00.000Z'),
			4096,
			JSON.stringify({
				harness: 'claude',
				project: longWinPath,
				model: 'claude-fable-5-2',
				turns: 12,
				inputTokens: 25000,
				outputTokens: 5000,
				cacheReadTokens: 10000,
				costUsd: 0.75,
				startedAtUtc: '2026-12-10T11:55:00.000Z',
				endedAtUtc: '2026-12-10T12:05:00.000Z',
				personas: ['tinfoil'],
			})
		);
		db.close();

		const runsSnap = readCrewModelRuns(configDir);
		expect(runsSnap.status).toBe('ok');
		expect(runsSnap.runs).toHaveLength(1);
		expect(runsSnap.runs[0].outcome).toBe('in_progress');
		expect(runsSnap.runs[0].success).toBe(false);
		expect(runsSnap.runs[0].vvu).toBe(0);
		expect(runsSnap.runs[0].runSource).toBe('live_flashmob');
		expect(runsSnap.runs[0].workspaceHash).toBe('aabbccddeeff0011');

		const rawSessSnap = readCrewRawSessions(configDir);
		expect(rawSessSnap.status).toBe('ok');
		expect(rawSessSnap.source).toBe('sqlite');
		expect(rawSessSnap.sessions).toHaveLength(1);
		expect(rawSessSnap.sessions[0].project).toBe('GattDamn');
		expect(rawSessSnap.sessions[0].model).toBe('claude-fable-5-2');

		// Verify JSON fallback when sqlite DB is removed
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
		expect(jsonSessSnap.status).toBe('ok');
		expect(jsonSessSnap.source).toBe('json');
		expect(jsonSessSnap.sessions).toHaveLength(1);
		expect(jsonSessSnap.sessions[0].project).toBe('Maestro');
		expect(jsonSessSnap.sessions[0].workspaceHash).toMatch(/^[a-f0-9]{16}$/);
	});

	it('bounds sessions_cache SQL payload bytes, enforces MAX_MODEL_PROFILES_BYTES on write, and supports replace + expectedUpdatedAt concurrency', () => {
		// 1. Oversized sessions_cache payload_json (> 65536 chars) is rejected in SQL while normal rows succeed
		const dbPath = path.join(telemetryDir, 'crew-hq.sqlite');
		const db = new Database(dbPath);
		db.exec(EXTENDED_37_COL_DDL);
		db.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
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
			})
		);
		db.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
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
			})
		);
		db.close();

		const boundedFoot = readCrewSessionFootprint(configDir);
		expect(boundedFoot.status).toBe('ok');
		expect(boundedFoot.entries).toHaveLength(1);
		expect(boundedFoot.entries[0].model).toBe('claude-sonnet-4-6');

		const boundedRaw = readCrewRawSessions(configDir);
		expect(boundedRaw.status).toBe('ok');
		expect(boundedRaw.sessions).toHaveLength(1);
		expect(boundedRaw.sessions[0].model).toBe('claude-sonnet-4-6');
		expect(boundedRaw.sessions[0].workspaceHash).toMatch(/^[a-f0-9]{16}$/);

		// 2. replace: true removes keys omitted from patch, and expectedUpdatedAt rejects stale edits
		const r1 = writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', {
			promptWeight: 'guided',
		});
		expect(r1.ok).toBe(true);
		const r2 = writeUserModelProfilePatch(configDir, 'claude-sonnet-4-6', {
			boardCeremony: 'minimal',
		});
		expect(r2.ok).toBe(true);
		expect(r2.profile?.promptWeight).toBe('guided');
		expect(r2.profile?.boardCeremony).toBe('minimal');

		// Stale expectedUpdatedAt (using r1.updatedAt after r2 wrote) MUST be rejected without mutating disk
		const staleAttempt = writeUserModelProfilePatch(
			configDir,
			'claude-sonnet-4-6',
			{ promptWeight: 'lean' },
			{ replace: true, expectedUpdatedAt: r1.updatedAt }
		);
		expect(staleAttempt.ok).toBe(false);
		expect(staleAttempt.error).toBe('Profile was modified by another edit');
		const afterStale = readUserModelProfiles(configDir);
		expect(afterStale.profiles['claude-sonnet-4-6']?.boardCeremony).toBe('minimal');

		// Matching expectedUpdatedAt + replace: true restores previous partial profile and removes boardCeremony
		const replaceRes = writeUserModelProfilePatch(
			configDir,
			'claude-sonnet-4-6',
			{ promptWeight: 'guided' },
			{ replace: true, expectedUpdatedAt: r2.updatedAt }
		);
		expect(replaceRes.ok).toBe(true);
		expect(replaceRes.profile?.promptWeight).toBe('guided');
		expect(replaceRes.profile?.boardCeremony).toBeUndefined();
		const afterReplace = readUserModelProfiles(configDir);
		expect(afterReplace.profiles['claude-sonnet-4-6']?.promptWeight).toBe('guided');
		expect(afterReplace.profiles['claude-sonnet-4-6']?.boardCeremony).toBeUndefined();

		// 3. Reject profile writes whose serialized JSON exceeds MAX_MODEL_PROFILES_BYTES even compact
		const hugeProfiles: Record<string, unknown> = {};
		const guidance230 = 'g'.repeat(230);
		for (let i = 0; i < 780; i += 1) {
			hugeProfiles[`model-bulk-${String(i).padStart(4, '0')}`] = {
				promptWeight: 'lean',
				customGuidance: guidance230,
				updatedAt: '2026-12-10T12:00:00.000Z',
			};
		}
		const targetFile = path.join(configDir, 'model-profiles.json');
		const compactSeed = `${JSON.stringify({ schema: 'crew-flashmob.model-profiles.v1', updatedAt: '2026-12-10T12:00:00.000Z', profiles: hugeProfiles })}\n`;
		expect(Buffer.byteLength(compactSeed, 'utf8')).toBeLessThanOrEqual(262_144);
		fs.writeFileSync(targetFile, compactSeed, 'utf8');

		// First write succeeds via compact fallback even though pretty-printed output would exceed 262,144 bytes
		const compactFallback = writeUserModelProfilePatch(configDir, 'model-bulk-0780', {
			promptWeight: 'lean',
			customGuidance: guidance230,
		});
		expect(compactFallback.ok).toBe(true);
		expect(readUserModelProfiles(configDir).status).toBe('ok');

		// Adding profiles until compact size exceeds 262,144 bytes must throw and preserve readable file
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
		// File on disk must STILL remain readable by readUserModelProfiles!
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

			// Second edit in the exact same frozen millisecond MUST produce a strictly distinct updatedAt
			const edit2 = writeUserModelProfilePatch(
				configDir,
				'claude-opus-4-6',
				{ boardCeremony: 'minimal' },
				{ expectedUpdatedAt: edit1.updatedAt }
			);
			expect(edit2.ok).toBe(true);
			expect(edit2.updatedAt).not.toBe(edit1.updatedAt);
			expect(edit2.updatedAt > edit1.updatedAt).toBe(true);

			// Stale replace using edit1.updatedAt MUST be rejected without clobbering edit2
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

			// Stale reset using edit1.updatedAt MUST be rejected without deleting edit2
			const staleReset = resetUserModelProfile(configDir, 'claude-opus-4-6', {
				expectedUpdatedAt: edit1.updatedAt,
			});
			expect(staleReset.ok).toBe(false);
			expect(staleReset.removed).toBe(false);
			expect(readUserModelProfiles(configDir).profiles['claude-opus-4-6']?.boardCeremony).toBe(
				'minimal'
			);

			// Reset with current edit2.updatedAt succeeds and removes the override
			const validReset = resetUserModelProfile(configDir, 'claude-opus-4-6', {
				expectedUpdatedAt: edit2.updatedAt,
			});
			expect(validReset.ok).toBe(true);
			expect(validReset.removed).toBe(true);
			expect(readUserModelProfiles(configDir).profiles['claude-opus-4-6']).toBeUndefined();

			// Recreating the same key under the exact same frozen clock MUST advance updatedAt past reset
			const recreated = writeUserModelProfilePatch(configDir, 'claude-opus-4-6', {
				promptWeight: 'guided',
			});
			expect(recreated.ok).toBe(true);
			expect(recreated.updatedAt).not.toBe(edit1.updatedAt);
			expect(recreated.updatedAt).not.toBe(edit2.updatedAt);
			expect(recreated.updatedAt > validReset.updatedAt).toBe(true);
			// A stale reset referencing the pre-reset edit1 revision MUST be rejected
			const staleUndoAfterRecreate = resetUserModelProfile(configDir, 'claude-opus-4-6', {
				expectedUpdatedAt: edit1.updatedAt,
			});
			expect(staleUndoAfterRecreate.ok).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it('serializes cross-process profile writes via file lock, recovers stale locks safely under contention, honors EACCES/deadline, and rejects symlink locks', async () => {
		const { spawn } = await import('child_process');
		const esbuild = await import('esbuild');
		const lockPath = path.join(configDir, '.model-profiles.json.lock');
		const reclaimLockPath = path.join(configDir, '.model-profiles.json.lock.reclaim');

		// 1. Stale lock (old mtime + dead pid) is recovered automatically
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999999999, token: 'stale-token', acquiredAtMs: Date.now() - 60_000 }),
			'utf8'
		);
		const past = new Date(Date.now() - 30_000);
		fs.utimesSync(lockPath, past, past);

		const afterStale = writeUserModelProfilePatch(configDir, 'claude-opus-4-6', {
			promptWeight: 'lean',
		});
		expect(afterStale.ok).toBe(true);
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(fs.existsSync(reclaimLockPath)).toBe(false);

		// Bundle model-efficacy-reader once via esbuild so multi-process child tests run
		// deterministically without relying on an external tsx loader.
		const readerAbsPath = path.resolve(
			__dirname,
			'../../../main/crew/ingestors/model-efficacy-reader.ts'
		);
		const bundledReaderPath = path.join(tempRoot, 'model-efficacy-reader.bundle.cjs');
		esbuild.buildSync({
			entryPoints: [readerAbsPath],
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
					if (!res.ok) {
						console.error('writeUserModelProfilePatch returned ok:false:', JSON.stringify(res));
						process.exit(2);
					}
				`;
				const child = spawn(process.execPath, ['-e', script], {
					stdio: ['ignore', 'pipe', 'pipe'],
					env: {
						...process.env,
						NODE_PATH: path.resolve('node_modules'),
					},
				});
				let stderr = '';
				child.stderr?.on('data', (chunk: Buffer) => {
					stderr += chunk.toString('utf8');
				});
				child.on('error', reject);
				child.on('exit', (code) => resolveResult({ code: code ?? 1, stderr }));
			});

		// 2. Concurrent child processes writing distinct model keys MUST all succeed and preserve every key
		const modelKeys = ['claude-opus-4-6', 'gpt-5-4', 'gemini-3-1-pro', 'claude-sonnet-4-6'];
		const results = await Promise.all(modelKeys.map((k) => runChild(k, 'guided')));
		for (const [idx, res] of results.entries()) {
			expect(res.code, `child ${modelKeys[idx]} failed: ${res.stderr}`).toBe(0);
		}
		const merged = readUserModelProfiles(configDir);
		for (const k of modelKeys) {
			expect(merged.profiles[k]?.promptWeight).toBe('guided');
		}
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(fs.existsSync(reclaimLockPath)).toBe(false);

		// 3. Two writers competing simultaneously to recover the SAME stale lock MUST NOT drop either edit
		fs.writeFileSync(
			lockPath,
			JSON.stringify({
				pid: 999999998,
				token: 'contended-stale',
				acquiredAtMs: Date.now() - 60_000,
			}),
			'utf8'
		);
		fs.utimesSync(lockPath, past, past);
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

		// 4. Non-removable stale lock (read-only directory on non-root POSIX) fails cleanly without spinning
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

		// 5. Symlinked lock file fails closed without following the link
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
		const validated = validateModelProfilePatch({
			promptWeight: 'strict',
			boardCeremony: 'full',
			preferSingleBelowSlices: 4,
		});
		expect(validated.promptWeight).toBe('strict');

		const writeRes = writeUserModelProfilePatch(configDir, 'default', {
			promptWeight: 'strict',
			preferSingleBelowSlices: 4,
			boardCeremony: 'minimal',
		});
		expect(writeRes.ok).toBe(true);
		expect(writeRes.modelKey).toBe('default');
		expect(writeRes.profile?.promptWeight).toBe('strict');

		const snap = readUserModelProfiles(configDir);
		expect(snap.status).toBe('ok');
		expect(snap.profiles.default?.promptWeight).toBe('strict');
		expect(snap.profiles.default?.preferSingleBelowSlices).toBe(4);
	});

	it('never reclaims an aged model-profiles lock owned by a live PID, while reclaiming corrupt stale locks', () => {
		const lockPath = path.join(configDir, '.model-profiles.json.lock');
		const liveToken = 'live-profile-lock-token';
		const past = new Date(Date.now() - 60_000);
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: process.pid, token: liveToken, acquiredAtMs: Date.now() - 60_000 }),
			'utf8'
		);
		fs.utimesSync(lockPath, past, past);

		const realNow = Date.now();
		let nowCalls = 0;
		const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
			nowCalls += 1;
			return nowCalls <= 2 ? realNow : realNow + 10_000;
		});
		try {
			expect(() =>
				writeUserModelProfilePatch(configDir, 'claude-opus-4-6', { promptWeight: 'lean' })
			).toThrow(/Timed out acquiring model-profiles\.json lock/i);
		} finally {
			nowSpy.mockRestore();
		}
		// Live owner's lock file MUST remain intact
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(liveToken);

		// Corrupt metadata past stale grace is reclaimed cleanly
		fs.writeFileSync(lockPath, 'corrupt-lock-bytes', 'utf8');
		fs.utimesSync(lockPath, past, past);
		const res = writeUserModelProfilePatch(configDir, 'claude-opus-4-6', { promptWeight: 'lean' });
		expect(res.ok).toBe(true);
		expect(fs.existsSync(lockPath)).toBe(false);
	});
});
