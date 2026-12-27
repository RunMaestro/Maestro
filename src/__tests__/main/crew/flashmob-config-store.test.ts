import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	isEnclaveBlockedAutoUpdate,
	readFlashMobRuntimeConfig,
	validateFlashMobRuntimeConfigPatch,
	writeFlashMobRuntimeConfig,
} from '../../../main/crew/ingestors/flashmob-config-store';
import { CREW_FLASHMOB_CONFIG_MAX_BYTES } from '../../../shared/crew/constants';
import { canCreateFileSymlink } from '../../helpers/symlink';

describe('CrewFlashMob v0.8.4-v0.8.11 Runtime Config Store', () => {
	let tmpDir: string;
	let configDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-fm-config-test-'));
		configDir = path.join(tmpDir, 'crew-config');
		fs.mkdirSync(configDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('returns canonical defaults when config directory or files are absent (userStyle defaults disabled)', () => {
		const missingDir = path.join(tmpDir, 'does-not-exist');
		const cfg = readFlashMobRuntimeConfig(missingDir, { env: {} });

		expect(cfg.warnings).toEqual([]);
		expect(cfg.enclaveBlockedAutoUpdate).toBe(false);
		expect(cfg.turnCap).toEqual({
			schemaVersion: 1,
			default_quit: true,
			promptTimeoutSeconds: 60,
			raiseStepTurns: 30,
			maxCapTurns: 500,
		});
		expect(cfg.autoUpdate).toEqual({
			schemaVersion: 1,
			enabled: true,
			updatePersonas: true,
			intervalHours: 8,
			installedVersion: null,
			latestVersion: null,
			lastCheckedAt: null,
			lastCheckStatus: null,
		});
		expect(cfg.userStyle).toEqual({
			schemaVersion: 1,
			enabled: false,
			scope: {
				thinking: 'all',
				voice: 'comms',
			},
			maxDirectiveBytes: 480,
			thinkingStyle: {
				depth: 'balanced',
				skepticism: 'medium',
				heuristics: [],
			},
			writingVoice: {
				tone: '',
				useContractions: true,
				useBullets: true,
				useEmoji: false,
				useExclamation: false,
				avoid: [],
			},
		});
	});

	it('honors turn-cap env overrides and enclave auto-update block flags on read without baking env into disk writes', () => {
		const env: NodeJS.ProcessEnv = {
			CREW_TURN_CAP_DEFAULT_QUIT: 'false',
			CREW_TURN_CAP_TIMEOUT_SEC: '120',
			CREW_TURN_CAP_RAISE_STEP: '45',
			CREW_ENCLAVE: '1',
		};
		expect(isEnclaveBlockedAutoUpdate(env)).toBe(true);
		expect(isEnclaveBlockedAutoUpdate({ CREW_NO_NETWORK: 'true' })).toBe(true);
		expect(isEnclaveBlockedAutoUpdate({ CREW_ENCLAVE: '0', CREW_NO_NETWORK: 'false' })).toBe(false);

		const readWithEnv = readFlashMobRuntimeConfig(configDir, { env });
		expect(readWithEnv.enclaveBlockedAutoUpdate).toBe(true);
		expect(readWithEnv.turnCap).toEqual({
			schemaVersion: 1,
			default_quit: false,
			promptTimeoutSeconds: 120,
			raiseStepTurns: 45,
			maxCapTurns: 500,
		});

		// Invalid env overrides are ignored cleanly
		const readInvalidEnv = readFlashMobRuntimeConfig(configDir, {
			env: {
				CREW_TURN_CAP_DEFAULT_QUIT: 'maybe',
				CREW_TURN_CAP_TIMEOUT_SEC: '9999',
				CREW_TURN_CAP_RAISE_STEP: '1',
			},
		});
		expect(readInvalidEnv.turnCap).toEqual({
			schemaVersion: 1,
			default_quit: true,
			promptTimeoutSeconds: 60,
			raiseStepTurns: 30,
			maxCapTurns: 500,
		});

		// Partial write only updates maxCapTurns on disk (does not bake transient env into disk file)
		writeFlashMobRuntimeConfig(configDir, { turnCap: { maxCapTurns: 300 } }, { env });
		const rawOnDisk = JSON.parse(
			fs.readFileSync(path.join(configDir, 'turn-cap.json'), 'utf8')
		) as Record<string, unknown>;
		expect(rawOnDisk).toEqual({
			schemaVersion: 1,
			default_quit: true,
			promptTimeoutSeconds: 60,
			raiseStepTurns: 30,
			maxCapTurns: 300,
		});
	});

	it('writes atomically at 0o600 and preserves read-only auto-update status and user-style learned metadata', () => {
		const initialAutoUpdate = {
			schemaVersion: 1,
			enabled: true,
			updatePersonas: true,
			intervalHours: 8,
			installedVersion: '0.8.11',
			latestVersion: '0.8.11',
			lastCheckedAt: '2026-12-12T10:00:00.000Z',
			lastCheckStatus: 'up_to_date',
			lastUpdatedAt: '2026-12-11T08:00:00.000Z',
			lastUpdatedFrom: '0.8.10',
			lastPersonasUpdatedAt: '2026-12-11T08:05:00.000Z',
			lastPersonasUpdated: ['cipherpunk', 'edgelord'],
			lastPersonasCheckedCount: 16,
			lastHarness: 'claude',
			lastError: null,
			sourceRepo: 'openasocket/CrewFlashMob',
		};
		fs.writeFileSync(
			path.join(configDir, 'auto-update.json'),
			JSON.stringify(initialAutoUpdate, null, 2),
			'utf8'
		);

		const initialUserStyle = {
			schemaVersion: 1,
			enabled: true,
			scope: { thinking: 'all', voice: 'comms' },
			maxDirectiveBytes: 480,
			thinkingStyle: {
				depth: 'balanced',
				skepticism: 'high',
				heuristics: ['verify assumptions'],
			},
			writingVoice: {
				tone: 'direct',
				useContractions: true,
				useBullets: true,
				useEmoji: false,
				useExclamation: false,
				avoid: ['delve'],
				avgWordsPerSentence: 14,
				signaturePhrases: ['show the diff'],
				exemplars: ['Keep it concrete.'],
			},
			stats: { sampleCount: 42, wordCount: 8400 },
			exemplars: ['Top-level exemplar'],
			signaturePhrases: ['zero fluff'],
			updatedAt: '2026-12-12T09:00:00.000Z',
		};
		fs.writeFileSync(
			path.join(configDir, 'user-style.json'),
			JSON.stringify(initialUserStyle, null, 2),
			'utf8'
		);

		const updated = writeFlashMobRuntimeConfig(
			configDir,
			{
				turnCap: {
					default_quit: false,
					promptTimeoutSeconds: 90,
					raiseStepTurns: 25,
					maxCapTurns: 250,
				},
				autoUpdate: { intervalHours: 24, updatePersonas: false },
				userStyle: {
					enabled: true,
					scope: { thinking: ['neckbeard', 'edgelord'], voice: 'all' },
					maxDirectiveBytes: 640,
					thinkingStyle: { depth: 'deep', heuristics: ['prove edge cases', 'measure first'] },
					writingVoice: { tone: 'crisp technical', useEmoji: false, avoid: ['synergy', 'delve'] },
				},
			},
			{ env: {} }
		);

		expect(updated.turnCap).toEqual({
			schemaVersion: 1,
			default_quit: false,
			promptTimeoutSeconds: 90,
			raiseStepTurns: 25,
			maxCapTurns: 250,
		});
		expect(updated.autoUpdate).toEqual({
			schemaVersion: 1,
			enabled: true,
			updatePersonas: false,
			intervalHours: 24,
			installedVersion: '0.8.11',
			latestVersion: '0.8.11',
			lastCheckedAt: '2026-12-12T10:00:00.000Z',
			lastCheckStatus: 'up_to_date',
		});
		expect(updated.userStyle).toEqual({
			schemaVersion: 1,
			enabled: true,
			scope: { thinking: ['neckbeard', 'edgelord'], voice: 'all' },
			maxDirectiveBytes: 640,
			thinkingStyle: {
				depth: 'deep',
				skepticism: 'high',
				heuristics: ['prove edge cases', 'measure first'],
			},
			writingVoice: {
				tone: 'crisp technical',
				useContractions: true,
				useBullets: true,
				useEmoji: false,
				useExclamation: false,
				avoid: ['synergy', 'delve'],
			},
		});

		// Verify all read-only / learned fields survived on disk intact
		const savedAu = JSON.parse(
			fs.readFileSync(path.join(configDir, 'auto-update.json'), 'utf8')
		) as Record<string, unknown>;
		expect(savedAu.lastUpdatedFrom).toBe('0.8.10');
		expect(savedAu.lastPersonasUpdated).toEqual(['cipherpunk', 'edgelord']);
		expect(savedAu.lastPersonasCheckedCount).toBe(16);
		expect(savedAu.lastHarness).toBe('claude');
		expect(savedAu.sourceRepo).toBe('openasocket/CrewFlashMob');

		const savedUs = JSON.parse(
			fs.readFileSync(path.join(configDir, 'user-style.json'), 'utf8')
		) as Record<string, unknown>;
		expect(savedUs.stats).toEqual({ sampleCount: 42, wordCount: 8400 });
		expect(savedUs.exemplars).toEqual(['Top-level exemplar']);
		expect(savedUs.signaturePhrases).toEqual(['zero fluff']);
		expect(savedUs.updatedAt).toBe('2026-12-12T09:00:00.000Z');
		const savedVoice = savedUs.writingVoice as Record<string, unknown>;
		expect(savedVoice.avgWordsPerSentence).toBe(14);
		expect(savedVoice.signaturePhrases).toEqual(['show the diff']);
		expect(savedVoice.exemplars).toEqual(['Keep it concrete.']);

		// Check 0o600 permissions and clean lock/tmp cleanup on POSIX
		if (process.platform !== 'win32') {
			for (const file of ['turn-cap.json', 'auto-update.json', 'user-style.json']) {
				const mode = fs.statSync(path.join(configDir, file)).mode & 0o777;
				expect(mode).toBe(0o600);
			}
		}
		const leftovers = fs
			.readdirSync(configDir)
			.filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
		expect(leftovers).toEqual([]);
	});

	it('rejects out-of-bounds values, invalid types, unknown keys, and prototype-pollution keys atomically', () => {
		expect(() =>
			validateFlashMobRuntimeConfigPatch({ turnCap: { promptTimeoutSeconds: 0 } })
		).toThrow(/promptTimeoutSeconds/);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({ turnCap: { promptTimeoutSeconds: 601 } })
		).toThrow(/promptTimeoutSeconds/);
		expect(() => validateFlashMobRuntimeConfigPatch({ turnCap: { raiseStepTurns: 4 } })).toThrow(
			/raiseStepTurns/
		);
		expect(() => validateFlashMobRuntimeConfigPatch({ turnCap: { maxCapTurns: 501 } })).toThrow(
			/maxCapTurns/
		);
		expect(() => validateFlashMobRuntimeConfigPatch({ autoUpdate: { intervalHours: 0 } })).toThrow(
			/intervalHours/
		);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({ autoUpdate: { intervalHours: 169 } })
		).toThrow(/intervalHours/);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({ autoUpdate: { installedVersion: '9.9.9' } as never })
		).toThrow(/Unknown or disallowed field/);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({ userStyle: { maxDirectiveBytes: 159 } })
		).toThrow(/maxDirectiveBytes/);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({ userStyle: { maxDirectiveBytes: 1025 } })
		).toThrow(/maxDirectiveBytes/);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({
				userStyle: { scope: { thinking: ['../evil'] } },
			})
		).toThrow(/Invalid persona ID/);
		expect(() =>
			validateFlashMobRuntimeConfigPatch({
				userStyle: { thinkingStyle: { depth: 'extreme' as never } },
			})
		).toThrow(/depth/);

		// Prototype pollution keys rejected cleanly at top or nested levels
		const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
		expect(() => validateFlashMobRuntimeConfigPatch(protoPayload)).toThrow(/prototype-pollution/i);
		const nestedProto = JSON.parse('{"turnCap":{"constructor":{"polluted":true}}}') as unknown;
		expect(() => validateFlashMobRuntimeConfigPatch(nestedProto)).toThrow(/prototype-pollution/i);

		// Atomic validation: bad userStyle prevents turnCap from being written
		expect(() =>
			writeFlashMobRuntimeConfig(configDir, {
				turnCap: { maxCapTurns: 100 },
				userStyle: { maxDirectiveBytes: 99999 },
			})
		).toThrow(/maxDirectiveBytes/);
		expect(fs.existsSync(path.join(configDir, 'turn-cap.json'))).toBe(false);
	});

	it.skipIf(!canCreateFileSymlink)(
		'fails closed on symlinked config files on both read and write',
		() => {
			const outsideFile = path.join(tmpDir, 'outside.json');
			fs.writeFileSync(outsideFile, '{"schemaVersion":1,"default_quit":false}', 'utf8');
			fs.symlinkSync(outsideFile, path.join(configDir, 'turn-cap.json'));

			const readLink = readFlashMobRuntimeConfig(configDir, { env: {} });
			expect(readLink.warnings.some((w) => w.includes('turn-cap.json'))).toBe(true);
			expect(readLink.turnCap.default_quit).toBe(true);

			expect(() =>
				writeFlashMobRuntimeConfig(configDir, { turnCap: { default_quit: false } })
			).toThrow(/symlink/i);
		}
	);

	it('fails closed on symlinked config directories and oversized (> 16 KiB) config files on both read and write', () => {
		// Oversized file > 16 KiB
		const bigPayload = JSON.stringify({
			schemaVersion: 1,
			enabled: true,
			blob: 'x'.repeat(CREW_FLASHMOB_CONFIG_MAX_BYTES + 512),
		});
		fs.writeFileSync(path.join(configDir, 'auto-update.json'), bigPayload, 'utf8');

		const readBig = readFlashMobRuntimeConfig(configDir, { env: {} });
		expect(readBig.warnings.some((w) => w.includes('auto-update.json'))).toBe(true);
		expect(readBig.autoUpdate.enabled).toBe(true);

		expect(() => writeFlashMobRuntimeConfig(configDir, { autoUpdate: { enabled: false } })).toThrow(
			/exceeds/
		);

		// Symlinked configDir
		const symlinkDir = path.join(tmpDir, 'link-dir');
		fs.symlinkSync(configDir, symlinkDir, 'junction');
		const readDirLink = readFlashMobRuntimeConfig(symlinkDir, { env: {} });
		expect(readDirLink.warnings.some((w) => /symlink/i.test(w))).toBe(true);
		expect(() => writeFlashMobRuntimeConfig(symlinkDir, { turnCap: { maxCapTurns: 100 } })).toThrow(
			/symlink/i
		);
	});

	it('recovers stale locks safely under concurrent writers and fails cleanly on non-removable stale locks', async () => {
		const { spawn } = await import('child_process');
		const esbuild = await import('esbuild');
		const lockPath = path.join(configDir, '.flashmob-config.lock');
		const reclaimLockPath = path.join(configDir, '.flashmob-config.lock.reclaim');
		const past = new Date(Date.now() - 30_000);

		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999999996, token: 'stale-fm-lock', acquiredAtMs: Date.now() - 60_000 }),
			'utf8'
		);
		fs.utimesSync(lockPath, past, past);

		const storeAbsPath = path.resolve(
			__dirname,
			'../../../main/crew/ingestors/flashmob-config-store.ts'
		);
		const bundledStorePath = path.join(tmpDir, 'flashmob-config-store.bundle.cjs');
		esbuild.buildSync({
			entryPoints: [storeAbsPath],
			bundle: true,
			platform: 'node',
			format: 'cjs',
			outfile: bundledStorePath,
		});

		const runPatchChild = (patchObj: Record<string, unknown>) =>
			new Promise<{ code: number; stderr: string }>((resolveResult, reject) => {
				const script = `
					const { writeFlashMobRuntimeConfig } = require(${JSON.stringify(bundledStorePath)});
					writeFlashMobRuntimeConfig(${JSON.stringify(configDir)}, ${JSON.stringify(patchObj)});
				`;
				const child = spawn(process.execPath, ['-e', script], {
					stdio: ['ignore', 'pipe', 'pipe'],
				});
				let stderr = '';
				child.stderr?.on('data', (chunk: Buffer) => {
					stderr += chunk.toString('utf8');
				});
				child.on('error', reject);
				child.on('exit', (code) => resolveResult({ code: code ?? 1, stderr }));
			});

		const results = await Promise.all([
			runPatchChild({ turnCap: { maxCapTurns: 140 } }),
			runPatchChild({ autoUpdate: { intervalHours: 12 } }),
		]);
		for (const res of results) {
			expect(res.code, `child failed: ${res.stderr}`).toBe(0);
		}
		const after = readFlashMobRuntimeConfig(configDir, { env: {} });
		expect(after.turnCap.maxCapTurns).toBe(140);
		expect(after.autoUpdate.intervalHours).toBe(12);
		expect(fs.existsSync(lockPath)).toBe(false);
		expect(fs.existsSync(reclaimLockPath)).toBe(false);

		// Non-removable stale lock (read-only directory on non-root POSIX) fails cleanly without spinning
		if (
			process.platform !== 'win32' &&
			typeof process.getuid === 'function' &&
			process.getuid() !== 0
		) {
			const roDir = path.join(tmpDir, 'ro-fm-dir');
			fs.mkdirSync(roDir, { recursive: true });
			const roLock = path.join(roDir, '.flashmob-config.lock');
			fs.writeFileSync(
				roLock,
				JSON.stringify({ pid: 999999995, token: 'ro-fm-stale', acquiredAtMs: Date.now() - 60_000 }),
				'utf8'
			);
			fs.utimesSync(roLock, past, past);
			fs.chmodSync(roDir, 0o555);
			const startMs = Date.now();
			try {
				expect(() => writeFlashMobRuntimeConfig(roDir, { turnCap: { maxCapTurns: 100 } })).toThrow(
					/EACCES|EPERM|permission|Timed out/i
				);
				expect(Date.now() - startMs).toBeLessThan(2_000);
			} finally {
				fs.chmodSync(roDir, 0o755);
			}
		}
	});

	it('never reclaims an aged lock owned by a live PID, while reclaiming corrupt stale locks', () => {
		const lockPath = path.join(configDir, '.flashmob-config.lock');
		const liveToken = 'live-writer-token-123';
		const past = new Date(Date.now() - 60_000);
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: process.pid, token: liveToken, acquiredAtMs: Date.now() - 60_000 }),
			'utf8'
		);
		fs.utimesSync(lockPath, past, past);

		// Fast-forward lock deadline via Date.now spy without stalling the suite for 5s
		const realNow = Date.now();
		let nowCalls = 0;
		const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
			nowCalls += 1;
			return nowCalls <= 2 ? realNow : realNow + 10_000;
		});
		try {
			expect(() =>
				writeFlashMobRuntimeConfig(configDir, { turnCap: { maxCapTurns: 110 } })
			).toThrow(/Timed out acquiring FlashMob config lock/i);
		} finally {
			nowSpy.mockRestore();
		}
		// Live owner's lock file MUST remain untouched
		expect(fs.existsSync(lockPath)).toBe(true);
		expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(liveToken);

		// Replace with corrupt/unparseable metadata aged past stale grace -> reclaimed cleanly
		fs.writeFileSync(lockPath, '{not-valid-json', 'utf8');
		fs.utimesSync(lockPath, past, past);
		const updated = writeFlashMobRuntimeConfig(configDir, { turnCap: { maxCapTurns: 110 } });
		expect(updated.turnCap.maxCapTurns).toBe(110);
		expect(fs.existsSync(lockPath)).toBe(false);
	});

	it('performs all-or-nothing multi-section saves without mutating earlier files when a later section is malformed or a directory', () => {
		writeFlashMobRuntimeConfig(configDir, {
			turnCap: { maxCapTurns: 90 },
			userStyle: { enabled: true },
		});
		const turnCapPath = path.join(configDir, 'turn-cap.json');
		const autoUpdatePath = path.join(configDir, 'auto-update.json');
		const beforeTurnCapRaw = fs.readFileSync(turnCapPath, 'utf8');

		// Case 1: Malformed JSON in auto-update.json must prevent turn-cap.json from being mutated
		fs.writeFileSync(autoUpdatePath, '{malformed json', 'utf8');
		expect(() =>
			writeFlashMobRuntimeConfig(configDir, {
				turnCap: { maxCapTurns: 150 },
				autoUpdate: { enabled: true, intervalHours: 12 },
				userStyle: { enabled: false },
			})
		).toThrow();
		expect(fs.readFileSync(turnCapPath, 'utf8')).toBe(beforeTurnCapRaw);
		// No leftover staged temp files
		expect(fs.readdirSync(configDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

		// Case 2: Later target is a directory -> earlier turn-cap.json stays untouched
		fs.unlinkSync(autoUpdatePath);
		fs.mkdirSync(autoUpdatePath);
		expect(() =>
			writeFlashMobRuntimeConfig(configDir, {
				turnCap: { maxCapTurns: 160 },
				autoUpdate: { enabled: true },
			})
		).toThrow();
		expect(fs.readFileSync(turnCapPath, 'utf8')).toBe(beforeTurnCapRaw);
		expect(fs.readdirSync(configDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
	});

	it('waits out a lock Windows is still deleting, and still fails on a refusal that lasts', async () => {
		const { withFileLock } = await import('../../../main/crew/lockfile');
		const realDir = fs.realpathSync(configDir);
		const lockPath = path.join(realDir, '.busy-test.lock');
		const lock = (platform: NodeJS.Platform, timeoutMs: number) =>
			withFileLock(
				{ realDir, lockFilename: '.busy-test.lock', label: 'busy-test', platform, timeoutMs },
				() => 'done'
			);

		// Windows refuses to open a file that is unlinked but still open elsewhere.
		const realOpen = fs.openSync;
		let refusals = 0;
		let opens = 0;
		const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
			if (args[0] !== lockPath) return realOpen(...args);
			opens += 1;
			if (opens > refusals) return realOpen(...args);
			throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
		});
		// lockfile.ts reads `fs` as a namespace, which a spy reaches only after a sync.
		syncBuiltinESMExports();
		try {
			refusals = 3;
			expect(lock('win32', 5_000)).toBe('done');
			expect(opens).toBe(4);
			expect(fs.existsSync(lockPath)).toBe(false);

			refusals = Infinity;
			opens = 0;
			expect(() => lock('win32', 60)).toThrow(/EPERM/);
			expect(opens).toBeGreaterThan(1);

			// Elsewhere the same code is a permission problem: no wait.
			opens = 0;
			expect(() => lock('linux', 5_000)).toThrow(/EPERM/);
			expect(opens).toBe(1);
		} finally {
			openSpy.mockRestore();
			syncBuiltinESMExports();
		}
	});

	it('recovers from failed lock release via bounded retries and self-orphan token tracking without relaxing live-PID protection (CodeRabbit I23)', async () => {
		const { withFileLock } = await import('../../../main/crew/lockfile');
		const realDir = fs.realpathSync(configDir);
		const lockPath = path.join(realDir, '.orphan-test.lock');

		if (process.platform !== 'win32') {
			// 1. Make directory read-only inside the critical section so ALL release unlink retries fail with EACCES,
			//    leaving a real orphan lockfile owned by process.pid on disk.
			try {
				const first = withFileLock(
					{
						realDir,
						lockFilename: '.orphan-test.lock',
						label: 'orphan-test',
						releaseRetryCount: 2,
					},
					() => {
						fs.chmodSync(realDir, 0o500);
						return 'first-done';
					}
				);
				expect(first).toBe('first-done');
				expect(fs.existsSync(lockPath)).toBe(true);
			} finally {
				fs.chmodSync(realDir, 0o700);
			}

			// 2. Restore directory permissions -> next acquire in this process proves it already released that exact token and reclaims it!
			const second = withFileLock(
				{
					realDir,
					lockFilename: '.orphan-test.lock',
					label: 'orphan-test',
					timeoutMs: 1_000,
				},
				() => 'second-done'
			);
			expect(second).toBe('second-done');
			expect(fs.existsSync(lockPath)).toBe(false);
		}

		// 3. Untracked same-PID lock (e.g., an active critical section or unknown token) MUST NOT be reclaimed
		try {
			fs.writeFileSync(
				lockPath,
				JSON.stringify({
					pid: process.pid,
					token: 'untracked-active-token',
					acquiredAtMs: Date.now(),
				}),
				'utf8'
			);
			const old = new Date(Date.now() - 60_000);
			fs.utimesSync(lockPath, old, old);
			expect(() =>
				withFileLock(
					{
						realDir,
						lockFilename: '.orphan-test.lock',
						label: 'orphan-test',
						timeoutMs: 120,
						staleLockMs: 50,
						deadPidMinAgeMs: 10,
					},
					() => 'should-not-run'
				)
			).toThrow(/Timed out acquiring orphan-test lock/);
		} finally {
			try {
				fs.unlinkSync(lockPath);
			} catch {
				// Best-effort cleanup
			}
		}
	});
});
