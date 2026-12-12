import * as fs from 'fs';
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

	it('is 100% Electron-free and dash-clean', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/ingestors/flashmob-config-store.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/\bfrom\s+['"]electron['"]/);
		expect(src).not.toMatch(/require\(['"]electron['"]\)/);
		expect(src).not.toMatch(/[\u2013\u2014]/);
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

	it('fails closed on symlinks and oversized (> 16 KiB) config files on both read and write', () => {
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

		// Symlinked target file
		const outsideFile = path.join(tmpDir, 'outside.json');
		fs.writeFileSync(outsideFile, '{"schemaVersion":1,"default_quit":false}', 'utf8');
		fs.symlinkSync(outsideFile, path.join(configDir, 'turn-cap.json'));

		const readLink = readFlashMobRuntimeConfig(configDir, { env: {} });
		expect(readLink.warnings.some((w) => w.includes('turn-cap.json'))).toBe(true);
		expect(readLink.turnCap.default_quit).toBe(true);

		expect(() =>
			writeFlashMobRuntimeConfig(configDir, { turnCap: { default_quit: false } })
		).toThrow(/symlink/i);

		// Symlinked configDir
		const symlinkDir = path.join(tmpDir, 'link-dir');
		fs.symlinkSync(configDir, symlinkDir);
		const readDirLink = readFlashMobRuntimeConfig(symlinkDir, { env: {} });
		expect(readDirLink.warnings.some((w) => /symlink/i.test(w))).toBe(true);
		expect(() => writeFlashMobRuntimeConfig(symlinkDir, { turnCap: { maxCapTurns: 100 } })).toThrow(
			/symlink/i
		);
	});
});
