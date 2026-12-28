/**
 * Tests for CueEngine.saveSettings() - the path used by Settings → Encore
 * Features → Maestro Cue to persist global settings to every known cue.yaml
 * on disk and refresh in-memory engine state.
 *
 * Covers:
 *  - Dedupe by config root when two sessions share the same projectRoot
 *  - YAML round-trip preserves `subscriptions:` while merging `settings:`
 *  - In-memory mirror so getSettings() returns new values immediately
 *  - writtenRoots is empty when no sessions are registered (UI "no-targets")
 *  - readCueConfigFile returning null is tolerated per-root
 *  - Per-root write errors are isolated (one bad root doesn't block others)
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CueConfig } from '../../../main/cue/cue-types';
import * as yaml from 'js-yaml';

// Mock yaml loader so engine.start() can populate the session registry
// without hitting disk. Each test sets the next returned config.
const mockLoadCueConfig = vi.fn<(projectRoot: string) => CueConfig | null>();
type DetailedResult =
	| { ok: true; config: CueConfig; warnings: string[] }
	| { ok: false; reason: 'missing' }
	| { ok: false; reason: 'parse-error'; message: string }
	| { ok: false; reason: 'invalid'; errors: string[] };
const mockLoadCueConfigDetailed = vi.fn<(projectRoot: string) => DetailedResult>();
const mockWatchCueYaml = vi.fn<(projectRoot: string, onChange: () => void) => () => void>();
vi.mock('../../../main/cue/cue-yaml-loader', () => ({
	loadCueConfig: (...args: unknown[]) => mockLoadCueConfig(args[0] as string),
	loadCueConfigDetailed: (...args: unknown[]) => mockLoadCueConfigDetailed(args[0] as string),
	watchCueYaml: (...args: unknown[]) => mockWatchCueYaml(args[0] as string, args[1] as () => void),
}));

// Mock trigger source factories so registry init doesn't try to spawn watchers.
vi.mock('../../../main/cue/cue-file-watcher', () => ({
	createCueFileWatcher: vi.fn(() => () => {}),
}));
vi.mock('../../../main/cue/cue-github-poller', () => ({
	createCueGitHubPoller: vi.fn(() => () => {}),
}));
vi.mock('../../../main/cue/cue-task-scanner', () => ({
	createCueTaskScanner: vi.fn(() => () => {}),
}));

// Mock DB so initCueDb is a no-op.
// Mock the cross-process engine lock: acquireCueEngineLock/releaseCueEngineLock
// touch a REAL file under the real Maestro data directory (cue-engine-lock.ts is
// deliberately global-state, cross-process by design), which would make parallel
// test workers steal each other's lock and fail start() nondeterministically.
vi.mock('../../../main/cue/cue-engine-lock', () => ({
	acquireCueEngineLock: () => ({ acquired: true }),
	releaseCueEngineLock: () => {},
	touchCueEngineLock: () => 'held',
	CUE_ENGINE_LOCK_HEARTBEAT_MS: 30_000,
	readCueEngineLock: () => null,
}));

vi.mock('../../../main/cue/cue-db', () => ({
	initCueDb: vi.fn(),
	closeCueDb: vi.fn(),
	pruneCueEvents: vi.fn(),
	failOrphanedRunningEvents: vi.fn(() => 0),
	getCueFailureStreakRecords: vi.fn(() => []),
	isCueDbReady: () => true,
	recordCueEvent: vi.fn(),
	updateCueEventStatus: vi.fn(),
	safeRecordCueEvent: vi.fn(),
	safeUpdateCueEventStatus: vi.fn(),
	persistQueuedEvent: vi.fn(),
	removeQueuedEvent: vi.fn(),
	getQueuedEvents: vi.fn(() => []),
	clearPersistedQueue: vi.fn(),
	safePersistQueuedEvent: vi.fn(),
	safeRemoveQueuedEvent: vi.fn(),
	clearGitHubSeenForSubscription: vi.fn(),
}));

// Mock the config repository - saveSettings reads and writes through this.
const mockReadCueConfigFile = vi.fn<(root: string) => { filePath: string; raw: string } | null>();
const mockWriteCueConfigFile = vi.fn<(root: string, content: string) => string>();
vi.mock('../../../main/cue/config/cue-config-repository', () => ({
	readCueConfigFile: (...args: unknown[]) => mockReadCueConfigFile(args[0] as string),
	writeCueConfigFile: (...args: unknown[]) =>
		mockWriteCueConfigFile(args[0] as string, args[1] as string),
	// resolveCueConfigPath is consumed by cue-session-runtime-service to gate
	// which sessions get a cue.yaml watcher set up. Return a synthetic path so
	// every session passes the gate during engine.start().
	resolveCueConfigPath: (root: string) => `${root}/.maestro/cue.yaml`,
	watchCueConfigFile: vi.fn(() => () => {}),
	writeCuePromptFile: vi.fn(),
	deleteCueConfigFile: vi.fn(),
	pruneOrphanedPromptFiles: vi.fn(() => []),
	removeEmptyPromptsDir: vi.fn(() => false),
	removeEmptyMaestroDir: vi.fn(() => false),
}));

// The roots here are fake paths, so the cross-process lock under
// `<root>/.maestro/` cannot be created. Run the guarded section without it; the
// lock itself is covered on a real filesystem in cue-yaml-coordination.test.ts.
vi.mock('../../../shared/crossProcessLock', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/crossProcessLock')>()),
	withFileLockSync: <T>(_lockPath: string, fn: () => T): T => fn(),
}));

// Mock sentry so caught errors don't try to invoke the real exporter.
const mockCaptureException = vi.fn();
vi.mock('../../../main/utils/sentry', () => ({
	captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const mockWithCueYamlLock = vi.fn(
	async <T>(_root: string, work: () => T | Promise<T>): Promise<T> => work()
);
const mockWithCueYamlLocks = vi.fn(
	async <T>(roots: readonly string[], work: () => T | Promise<T>): Promise<T> => {
		const sorted = [...new Set(roots.filter(Boolean))].sort();
		const acquireAt = (index: number): Promise<T> =>
			index >= sorted.length
				? Promise.resolve().then(work)
				: mockWithCueYamlLock(sorted[index], () => acquireAt(index + 1));
		return acquireAt(0);
	}
);
vi.mock('../../../main/cue/config/cue-yaml-lock', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/cue/config/cue-yaml-lock')>()),
	withCueYamlLock: <T>(root: string, work: () => T | Promise<T>) => mockWithCueYamlLock(root, work),
	withCueYamlLocks: <T>(roots: readonly string[], work: () => T | Promise<T>) =>
		mockWithCueYamlLocks(roots, work),
}));

import { CueEngine } from '../../../main/cue/cue-engine';
import { createMockSession, createMockConfig, createMockDeps } from './cue-test-helpers';

beforeEach(() => {
	vi.clearAllMocks();
	mockLoadCueConfigDetailed.mockImplementation((projectRoot: string) => {
		const config = mockLoadCueConfig(projectRoot);
		return config ? { ok: true, config, warnings: [] } : { ok: false, reason: 'missing' };
	});
	mockWatchCueYaml.mockReturnValue(() => {});
	mockWriteCueConfigFile.mockReturnValue('/written');
	mockWithCueYamlLock.mockImplementation(
		async <T>(_root: string, work: () => T | Promise<T>): Promise<T> => work()
	);
	mockWithCueYamlLocks.mockImplementation(
		async <T>(roots: readonly string[], work: () => T | Promise<T>): Promise<T> => {
			const sorted = [...new Set(roots.filter(Boolean))].sort();
			const acquireAt = (index: number): Promise<T> =>
				index >= sorted.length
					? Promise.resolve().then(work)
					: mockWithCueYamlLock(sorted[index], () => acquireAt(index + 1));
			return acquireAt(0);
		}
	);
});

async function startEngineWithSessions(
	sessions: Array<{ id: string; projectRoot: string; config: CueConfig | null }>
) {
	const sessionInfos = sessions.map((s) =>
		createMockSession({ id: s.id, projectRoot: s.projectRoot })
	);
	const configByRoot = new Map(sessions.map((s) => [s.projectRoot, s.config]));
	mockLoadCueConfig.mockImplementation((root: string) => configByRoot.get(root) ?? null);
	const deps = createMockDeps({ getSessions: vi.fn(() => sessionInfos) });
	const engine = new CueEngine(deps);
	await engine.start();
	return engine;
}

describe('CueEngine.saveSettings', () => {
	it("leaves a cue.yaml that holds only another install's subscriptions untouched", async () => {
		// The file's settings belong to the machine that runs those
		// subscriptions; rewriting it here would change its bytes and its limits.
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/foreign', config: createMockConfig() },
			{ id: 's2', projectRoot: '/mixed', config: createMockConfig() },
		]);
		const foreignSub = {
			name: 'theirs',
			event: 'time.heartbeat',
			agent_id: 'agent-on-another-mac',
		};
		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw: yaml.dump({
				settings: { max_concurrent: 2 },
				subscriptions:
					root === '/foreign'
						? [foreignSub]
						: [foreignSub, { name: 'ours', event: 'time.heartbeat', agent_id: 's2' }],
			}),
		}));

		const result = await engine.saveSettings({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 4,
			queue_size: 10,
		});

		expect(result.writtenRoots).toEqual(['/mixed']);
		expect(result.failedRoots).toEqual([]);
		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
		const written = yaml.load(mockWriteCueConfigFile.mock.calls[0][1]) as {
			subscriptions: unknown[];
		};
		expect(written.subscriptions).toContainEqual(foreignSub);
	});

	it('writes the settings block to every unique config root', async () => {
		const cfg1 = createMockConfig();
		const cfg2 = createMockConfig();
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/proj1', config: cfg1 },
			{ id: 's2', projectRoot: '/proj2', config: cfg2 },
		]);

		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw: yaml.dump({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 1,
					queue_size: 10,
				},
				subscriptions: [],
			}),
		}));

		const result = await engine.saveSettings({
			timeout_minutes: 99,
			timeout_on_fail: 'continue',
			max_concurrent: 4,
			queue_size: 256,
		});

		expect(result.writtenRoots).toHaveLength(2);
		expect(result.writtenRoots).toEqual(expect.arrayContaining(['/proj1', '/proj2']));
		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(2);
	});

	it('dedupes when two sessions share the same projectRoot', async () => {
		const cfg = createMockConfig();
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/shared', config: cfg },
			{ id: 's2', projectRoot: '/shared', config: cfg },
		]);

		mockReadCueConfigFile.mockReturnValue({
			filePath: '/shared/.maestro/cue.yaml',
			raw: yaml.dump({ settings: {}, subscriptions: [] }),
		});

		const result = await engine.saveSettings({
			timeout_minutes: 45,
			timeout_on_fail: 'break',
			max_concurrent: 2,
			queue_size: 100,
		});

		expect(result.writtenRoots).toEqual(['/shared']);
		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
	});

	describe('max_concurrent_commands (command lane)', () => {
		const base = {
			timeout_minutes: 30,
			timeout_on_fail: 'break' as const,
			max_concurrent: 1,
			queue_size: 10,
		};

		function writtenSettings(callIndex: number): Record<string, unknown> {
			const written = yaml.load(mockWriteCueConfigFile.mock.calls[callIndex][1]) as {
				settings: Record<string, unknown>;
			};
			return written.settings;
		}

		it('writes the cap when set and clears it on an explicit 0', async () => {
			const cfg = createMockConfig();
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: cfg },
			]);
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({ settings: base, subscriptions: [] }),
			});

			await engine.saveSettings({ ...base, max_concurrent_commands: 6 });
			expect(writtenSettings(0).max_concurrent_commands).toBe(6);
			expect(engine.getSettings().max_concurrent_commands).toBe(6);

			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({ settings: writtenSettings(0), subscriptions: [] }),
			});
			await engine.saveSettings({ ...base, max_concurrent_commands: 0 });
			expect('max_concurrent_commands' in writtenSettings(1)).toBe(false);
			expect('max_concurrent_commands' in engine.getSettings()).toBe(false);
		});

		it("an absent key never wipes another root's lane (only an explicit 0 clears)", async () => {
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj1', config: createMockConfig() },
				{ id: 's2', projectRoot: '/proj2', config: createMockConfig() },
			]);
			// /proj1 has no lane (the panel reads this one); /proj2 opted in.
			mockReadCueConfigFile.mockImplementation((root: string) => ({
				filePath: `${root}/.maestro/cue.yaml`,
				raw: yaml.dump({
					settings: root === '/proj2' ? { ...base, max_concurrent_commands: 4 } : base,
					subscriptions: [],
				}),
			}));

			// Editing an unrelated field: the patch has no max_concurrent_commands.
			await engine.saveSettings({ ...base, queue_size: 99 });

			const byRoot = new Map(
				mockWriteCueConfigFile.mock.calls.map((call, i) => [call[0], writtenSettings(i)])
			);
			expect(byRoot.get('/proj2')?.max_concurrent_commands).toBe(4);
			expect(byRoot.get('/proj2')?.queue_size).toBe(99);
			expect('max_concurrent_commands' in (byRoot.get('/proj1') ?? {})).toBe(false);
		});

		it('drains queued runs after saving, so turning the lane on starts waiting commands', async () => {
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: createMockConfig() },
			]);
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({ settings: base, subscriptions: [] }),
			});
			const runManager = (engine as unknown as { runManager: { drainAllQueues: () => void } })
				.runManager;
			const drainSpy = vi.spyOn(runManager, 'drainAllQueues');

			await engine.saveSettings({ ...base, max_concurrent_commands: 2 });

			expect(drainSpy).toHaveBeenCalledTimes(1);
		});

		it('clears explicitly listed optional boundary keys while ignoring non-clearable keys', async () => {
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: createMockConfig() },
			]);
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({
					settings: {
						...base,
						owner_agent_id: 's1',
						max_runs_per_hour: 120,
						susfactor_fail_mode: 'open',
					},
					subscriptions: [],
				}),
			});

			await engine.saveSettings({ ...base }, [
				'max_runs_per_hour',
				'susfactor_fail_mode',
				'owner_agent_id' as never,
			]);

			const saved = writtenSettings(0);
			expect('max_runs_per_hour' in saved).toBe(false);
			expect('susfactor_fail_mode' in saved).toBe(false);
			expect(saved.owner_agent_id).toBe('s1');
		});

		it('rejects incompatible clearKeys (max_chain_depth > 10 with cleared max_chain_runs) without writing to disk or mutating live state', async () => {
			const initialSettings = {
				...base,
				max_chain_depth: 12,
				max_chain_runs: 50,
			};
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: createMockConfig({ settings: initialSettings }) },
			]);
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({
					settings: initialSettings,
					subscriptions: [],
				}),
			});
			mockCaptureException.mockClear();

			await expect(
				engine.saveSettings({ ...base, max_chain_depth: 12 }, ['max_chain_runs'])
			).rejects.toThrow(/max_chain_runs/);

			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
			expect(mockCaptureException).not.toHaveBeenCalled();
			expect(engine.getSettings()).toMatchObject({
				max_chain_depth: 12,
				max_chain_runs: 50,
			});

			// Hostile case: incoming patch omits max_chain_depth, but existing YAML still has max_chain_depth: 12.
			await expect(engine.saveSettings({ ...base }, ['max_chain_runs'])).rejects.toThrow(
				/max_chain_runs/
			);
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
			expect(engine.getSettings()).toMatchObject({
				max_chain_depth: 12,
				max_chain_runs: 50,
			});
		});

		it('allows clearing both max_chain_depth and max_chain_runs together', async () => {
			const initialSettings = {
				...base,
				max_chain_depth: 12,
				max_chain_runs: 50,
			};
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: createMockConfig({ settings: initialSettings }) },
			]);
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({
					settings: initialSettings,
					subscriptions: [],
				}),
			});

			const result = await engine.saveSettings({ ...base }, ['max_chain_depth', 'max_chain_runs']);

			expect(result.writtenRoots).toEqual(['/proj']);
			expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
			const saved = writtenSettings(0);
			expect('max_chain_depth' in saved).toBe(false);
			expect('max_chain_runs' in saved).toBe(false);
			expect('max_chain_depth' in engine.getSettings()).toBe(false);
			expect('max_chain_runs' in engine.getSettings()).toBe(false);
		});

		it('rejects non-positive or non-integer susfactor_max_chars without writing or mutating live state while allowing legacy values above 100000 (clamped at runtime)', async () => {
			const initialSettings = {
				...base,
				susfactor_max_chars: 20_000,
			};
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: createMockConfig({ settings: initialSettings }) },
			]);
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({
					settings: initialSettings,
					subscriptions: [],
				}),
			});
			mockCaptureException.mockClear();

			await expect(engine.saveSettings({ ...base, susfactor_max_chars: 0 })).rejects.toThrow(
				/susfactor_max_chars/
			);
			await expect(engine.saveSettings({ ...base, susfactor_max_chars: 10_000.5 })).rejects.toThrow(
				/susfactor_max_chars/
			);

			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
			expect(mockCaptureException).not.toHaveBeenCalled();
			expect(engine.getSettings().susfactor_max_chars).toBe(20_000);

			// Existing cue.yaml with legacy susfactor_max_chars > 100000 still saves cleanly
			// (runtime clamps above MAX_CONFIGURABLE_SCORED_CHARS instead of breaking config load/save).
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/proj/.maestro/cue.yaml',
				raw: yaml.dump({
					settings: { ...base, susfactor_max_chars: 150_000 },
					subscriptions: [],
				}),
			});
			const legacyResult = await engine.saveSettings({ ...base, queue_size: 42 });
			expect(legacyResult).toEqual({ writtenRoots: ['/proj'], failedRoots: [] });
			expect(writtenSettings(0).susfactor_max_chars).toBe(150_000);
		});

		it('validates all roots before writing any root so a failing second root leaves the first root untouched on disk and in live state', async () => {
			const rootASettings = {
				...base,
				max_concurrent: 1,
			};
			const rootBSettings = {
				...base,
				max_concurrent: 1,
				max_chain_depth: 12,
				max_chain_runs: 50,
			};
			const engine = await startEngineWithSessions([
				{ id: 'sa', projectRoot: '/root-a', config: createMockConfig({ settings: rootASettings }) },
				{ id: 'sb', projectRoot: '/root-b', config: createMockConfig({ settings: rootBSettings }) },
			]);
			mockReadCueConfigFile.mockImplementation((root: string) => ({
				filePath: `${root}/.maestro/cue.yaml`,
				raw: yaml.dump({
					settings: root === '/root-a' ? rootASettings : rootBSettings,
					subscriptions: [],
				}),
			}));
			mockCaptureException.mockClear();

			await expect(
				engine.saveSettings({ ...base, max_concurrent: 4 }, ['max_chain_runs'])
			).rejects.toThrow(/max_chain_runs/);

			// Two-phase validation must prevent writing /root-a before /root-b is validated.
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
			expect(mockCaptureException).not.toHaveBeenCalled();
			const registry = (
				engine as unknown as {
					registry: { get: (id: string) => { config: CueConfig } | undefined };
				}
			).registry;
			expect(registry.get('sa')?.config.settings.max_concurrent).toBe(1);
			expect(registry.get('sb')?.config.settings.max_concurrent).toBe(1);
			expect(registry.get('sb')?.config.settings.max_chain_depth).toBe(12);
			expect(registry.get('sb')?.config.settings.max_chain_runs).toBe(50);
		});

		it('fails closed on null, undefined, or non-object settings payloads', async () => {
			const engine = await startEngineWithSessions([
				{ id: 's1', projectRoot: '/proj', config: createMockConfig() },
			]);
			mockCaptureException.mockClear();

			await expect(engine.saveSettings(undefined as never)).rejects.toThrow(
				/"settings" must be an object/
			);
			await expect(engine.saveSettings(null as never)).rejects.toThrow(
				/"settings" must be an object/
			);
			await expect(engine.saveSettings([] as never)).rejects.toThrow(
				/"settings" must be an object/
			);
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
			expect(mockCaptureException).not.toHaveBeenCalled();
		});

		it('deduplicates symlink-aliased config roots and updates live state for all aliases', async () => {
			const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-save-symlink-'));
			const realRoot = path.join(tmpDir, 'real-repo');
			const symlinkRoot = path.join(tmpDir, 'link-repo');
			fs.mkdirSync(realRoot, { recursive: true });
			fs.symlinkSync(realRoot, symlinkRoot, process.platform === 'win32' ? 'junction' : 'dir');
			try {
				const engine = await startEngineWithSessions([
					{ id: 's-real', projectRoot: realRoot, config: createMockConfig() },
					{ id: 's-link', projectRoot: symlinkRoot, config: createMockConfig() },
				]);
				mockReadCueConfigFile.mockReturnValue({
					filePath: path.join(realRoot, '.maestro', 'cue.yaml'),
					raw: yaml.dump({ settings: { ...base, queue_size: 5 }, subscriptions: [] }),
				});

				const result = await engine.saveSettings({ ...base, queue_size: 77 });
				expect(result.failedRoots).toEqual([]);
				expect(result.writtenRoots).toHaveLength(1);
				expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);

				const registry = (
					engine as unknown as {
						registry: { get: (id: string) => { config: CueConfig } | undefined };
					}
				).registry;
				expect(registry.get('s-real')?.config.settings.queue_size).toBe(77);
				expect(registry.get('s-link')?.config.settings.queue_size).toBe(77);
			} finally {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		});

		it('mirrors validated per-root on-disk settings into live state after clearing overrides', async () => {
			const engine = await startEngineWithSessions([
				{
					id: 's1',
					projectRoot: '/root-a',
					config: createMockConfig({ settings: { ...base } }),
				},
				{
					id: 's2',
					projectRoot: '/root-b',
					config: createMockConfig({
						settings: { ...base, max_chain_depth: 12, max_chain_runs: 50 },
					}),
				},
			]);
			// On disk, root-b was edited to max_chain_depth: 5 before the watcher reloaded.
			mockReadCueConfigFile.mockImplementation((root: string) => ({
				filePath: `${root}/.maestro/cue.yaml`,
				raw: yaml.dump({
					settings:
						root === '/root-a' ? { ...base } : { ...base, max_chain_depth: 5, max_chain_runs: 50 },
					subscriptions: [],
				}),
			}));

			const result = await engine.saveSettings({ ...base }, ['max_chain_runs']);
			expect(result.failedRoots).toEqual([]);
			const registry = (
				engine as unknown as {
					registry: { get: (id: string) => { config: CueConfig } | undefined };
				}
			).registry;
			expect(registry.get('s2')?.config.settings.max_chain_depth).toBe(5);
			expect('max_chain_runs' in (registry.get('s2')?.config.settings ?? {})).toBe(false);
		});
	});

	it('preserves subscriptions: in the YAML round-trip and only mutates settings:', async () => {
		const cfg = createMockConfig();
		const engine = await startEngineWithSessions([{ id: 's1', projectRoot: '/proj', config: cfg }]);

		const existingYaml = yaml.dump({
			settings: {
				timeout_minutes: 30,
				max_concurrent: 1,
				queue_size: 10,
				timeout_on_fail: 'break',
			},
			subscriptions: [
				{ name: 'keep-me', event: 'time.heartbeat', prompt: 'do work', interval_minutes: 10 },
			],
			no_ancestor_fallback: true,
		});
		mockReadCueConfigFile.mockReturnValue({
			filePath: '/proj/.maestro/cue.yaml',
			raw: existingYaml,
		});

		await engine.saveSettings({
			timeout_minutes: 60,
			timeout_on_fail: 'continue',
			max_concurrent: 3,
			queue_size: 99,
		});

		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
		const writtenContent = mockWriteCueConfigFile.mock.calls[0][1];
		const reparsed = yaml.load(writtenContent) as Record<string, unknown>;
		expect(reparsed.settings).toMatchObject({
			timeout_minutes: 60,
			timeout_on_fail: 'continue',
			max_concurrent: 3,
			queue_size: 99,
		});
		expect(reparsed.subscriptions).toEqual([
			expect.objectContaining({ name: 'keep-me', event: 'time.heartbeat' }),
		]);
		expect(reparsed.no_ancestor_fallback).toBe(true);
	});

	it('never propagates owner_agent_id and preserves each root’s existing one', async () => {
		// Regression: owner_agent_id is per-root. Broadcasting an incoming
		// owner_agent_id into every cue.yaml flagged unrelated single-agent
		// projects with a bogus "does not match any agent" warning. saveSettings
		// must strip it from the incoming settings and leave each file's own
		// owner_agent_id untouched via the merge.
		const cfg = createMockConfig();
		const engine = await startEngineWithSessions([{ id: 's1', projectRoot: '/proj', config: cfg }]);

		const existingYaml = yaml.dump({
			settings: {
				timeout_minutes: 30,
				max_concurrent: 1,
				queue_size: 10,
				timeout_on_fail: 'break',
				owner_agent_id: 'this-roots-own-owner',
			},
			subscriptions: [
				{ name: 'keep-me', event: 'time.heartbeat', prompt: 'x', interval_minutes: 5 },
			],
		});
		mockReadCueConfigFile.mockReturnValue({
			filePath: '/proj/.maestro/cue.yaml',
			raw: existingYaml,
		});

		await engine.saveSettings({
			timeout_minutes: 60,
			timeout_on_fail: 'continue',
			max_concurrent: 3,
			queue_size: 99,
			// A foreign owner that must NOT be written into this root.
			owner_agent_id: 'some-other-agent-uuid',
		});

		const writtenContent = mockWriteCueConfigFile.mock.calls[0][1];
		const reparsed = yaml.load(writtenContent) as { settings: Record<string, unknown> };
		// Global fields updated...
		expect(reparsed.settings.timeout_minutes).toBe(60);
		// ...but the root keeps its OWN owner, not the foreign one we passed in.
		expect(reparsed.settings.owner_agent_id).toBe('this-roots-own-owner');
	});

	it('never propagates failure_alert_threshold, and writes none into a root that had none', async () => {
		// The Encore panel saves the whole settings object it read from the FIRST
		// agent. Broadcasting this per-project value would replace another
		// project's `0` opt-out with `3`.
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/opted-out', config: createMockConfig() },
			{ id: 's2', projectRoot: '/unset', config: createMockConfig() },
		]);
		const files: Record<string, string> = {
			'/opted-out': yaml.dump({ settings: { timeout_minutes: 30, failure_alert_threshold: 0 } }),
			'/unset': yaml.dump({ settings: { timeout_minutes: 30 } }),
		};
		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw: files[root],
		}));

		await engine.saveSettings({
			timeout_minutes: 45,
			timeout_on_fail: 'break',
			max_concurrent: 1,
			queue_size: 10,
			failure_alert_threshold: 3,
		});

		const written = Object.fromEntries(
			mockWriteCueConfigFile.mock.calls.map(([root, content]) => [
				root,
				(yaml.load(content) as { settings: Record<string, unknown> }).settings,
			])
		);
		expect(written['/opted-out']).toMatchObject({
			timeout_minutes: 45,
			failure_alert_threshold: 0,
		});
		expect(written['/unset'].timeout_minutes).toBe(45);
		expect(written['/unset']).not.toHaveProperty('failure_alert_threshold');
	});

	it('mirrors new settings into in-memory state so getSettings() returns them immediately', async () => {
		const cfg = createMockConfig({
			settings: {
				timeout_minutes: 30,
				timeout_on_fail: 'break',
				max_concurrent: 1,
				queue_size: 10,
			},
		});
		const engine = await startEngineWithSessions([{ id: 's1', projectRoot: '/proj', config: cfg }]);

		mockReadCueConfigFile.mockReturnValue({
			filePath: '/proj/.maestro/cue.yaml',
			raw: yaml.dump({ settings: {}, subscriptions: [] }),
		});

		await engine.saveSettings({
			timeout_minutes: 77,
			timeout_on_fail: 'continue',
			max_concurrent: 5,
			queue_size: 64,
		});

		expect(engine.getSettings()).toMatchObject({
			timeout_minutes: 77,
			timeout_on_fail: 'continue',
			max_concurrent: 5,
			queue_size: 64,
		});
	});

	it('keeps old in-memory settings for a root whose write was refused, and reports it', async () => {
		const old = {
			timeout_minutes: 30,
			timeout_on_fail: 'break' as const,
			max_concurrent: 1,
			queue_size: 10,
		};
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/ok', config: createMockConfig({ settings: { ...old } }) },
			{ id: 's2', projectRoot: '/edited', config: createMockConfig({ settings: { ...old } }) },
		]);
		// /edited changes on disk between saveSettings' read and the guarded
		// re-read, so the guard refuses its write with a conflict.
		let editedReads = 0;
		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw:
				root === '/edited' && ++editedReads > 1
					? yaml.dump({ settings: {}, subscriptions: [{ name: 'added-elsewhere' }] })
					: yaml.dump({ settings: {}, subscriptions: [] }),
		}));

		const result = await engine.saveSettings({ ...old, timeout_minutes: 77 });

		expect(result.writtenRoots).toEqual(['/ok']);
		expect(result.failedRoots).toEqual(['/edited']);
		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
		expect(mockWriteCueConfigFile).toHaveBeenCalledWith('/ok', expect.any(String));
		const states = (
			engine as unknown as {
				registry: { snapshot(): Map<string, { config: CueConfig }> };
			}
		).registry.snapshot();
		expect(states.get('s1')?.config.settings.timeout_minutes).toBe(77);
		expect(states.get('s2')?.config.settings.timeout_minutes).toBe(30);
	});

	it('returns an empty writtenRoots list when no sessions are registered', async () => {
		// Engine constructed but never started → registry empty.
		const deps = createMockDeps({ getSessions: vi.fn(() => []) });
		const engine = new CueEngine(deps);

		const result = await engine.saveSettings({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 1,
			queue_size: 10,
		});

		expect(result.writtenRoots).toEqual([]);
		expect(mockReadCueConfigFile).not.toHaveBeenCalled();
		expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
	});

	it('skips a root when readCueConfigFile returns null (no yaml on disk yet)', async () => {
		const cfg = createMockConfig();
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/has-yaml', config: cfg },
			{ id: 's2', projectRoot: '/no-yaml', config: cfg },
		]);

		mockReadCueConfigFile.mockImplementation((root: string) => {
			if (root === '/no-yaml') return null;
			return {
				filePath: `${root}/.maestro/cue.yaml`,
				raw: yaml.dump({ settings: {}, subscriptions: [] }),
			};
		});

		const result = await engine.saveSettings({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 1,
			queue_size: 10,
		});

		expect(result.writtenRoots).toEqual(['/has-yaml']);
		expect(result.failedRoots).toEqual([]);
		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
		expect(mockWriteCueConfigFile).toHaveBeenCalledWith('/has-yaml', expect.any(String));
	});

	it('isolates errors per root and reports the failure to sentry', async () => {
		const cfg = createMockConfig();
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/good', config: cfg },
			{ id: 's2', projectRoot: '/bad', config: cfg },
		]);

		mockReadCueConfigFile.mockImplementation((root: string) => {
			if (root === '/bad') throw new Error('EACCES: permission denied');
			return {
				filePath: `${root}/.maestro/cue.yaml`,
				raw: yaml.dump({ settings: {}, subscriptions: [] }),
			};
		});

		// Reset before exercising saveSettings - captureException may be called
		// during engine.start() bootstrap noise we don't care about here.
		mockCaptureException.mockClear();
		const result = await engine.saveSettings({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 1,
			queue_size: 10,
		});

		expect(result.writtenRoots).toEqual(['/good']);
		expect(result.failedRoots).toEqual(['/bad']);
		expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
		expect(mockCaptureException).toHaveBeenCalledTimes(1);
		const [err, ctx] = mockCaptureException.mock.calls[0];
		expect(err).toBeInstanceOf(Error);
		expect(ctx).toMatchObject({
			operation: 'cue.saveSettings',
			extra: { root: '/bad' },
		});
	});

	it('aborts the multi-root save without partial writes when YAML lock acquisition fails and reports to sentry', async () => {
		const lockedCfg = createMockConfig({
			settings: {
				timeout_minutes: 30,
				timeout_on_fail: 'break',
				max_concurrent: 1,
				queue_size: 10,
			},
		});
		const goodCfg = createMockConfig({
			settings: {
				timeout_minutes: 30,
				timeout_on_fail: 'break',
				max_concurrent: 1,
				queue_size: 10,
			},
		});
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/locked-root', config: lockedCfg },
			{ id: 's2', projectRoot: '/good-root', config: goodCfg },
		]);

		mockWithCueYamlLock.mockImplementation(async <T>(root: string, work: () => T | Promise<T>) => {
			if (root === '/locked-root') {
				throw new Error('Cue YAML lock timeout after 10000ms');
			}
			return work();
		});
		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw: yaml.dump({ settings: {}, subscriptions: [] }),
		}));

		mockCaptureException.mockClear();
		const result = await engine.saveSettings({
			timeout_minutes: 45,
			timeout_on_fail: 'break',
			max_concurrent: 2,
			queue_size: 10,
		});

		expect(result.writtenRoots).toEqual([]);
		expect(result.failedRoots).toEqual(['/locked-root', '/good-root']);
		expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		expect(mockCaptureException).toHaveBeenCalledTimes(1);
		const [err, ctx] = mockCaptureException.mock.calls[0];
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain('lock timeout');
		expect(ctx).toMatchObject({
			operation: 'cue.saveSettings',
			extra: { roots: ['/locked-root', '/good-root'] },
		});
		// All roots retain their prior live settings when multi-root lock acquisition fails.
		const registry = (
			engine as unknown as {
				registry: { get: (id: string) => { config: CueConfig } | undefined };
			}
		).registry;
		expect(registry.get('s1')?.config.settings.timeout_minutes).toBe(30);
		expect(registry.get('s1')?.config.settings.max_concurrent).toBe(1);
		expect(registry.get('s2')?.config.settings.timeout_minutes).toBe(30);
		expect(registry.get('s2')?.config.settings.max_concurrent).toBe(1);
	});

	it('updates the new live registry entry and drains queues when a session re-registers while awaiting the YAML lock', async () => {
		const initialCfg = createMockConfig({
			settings: {
				timeout_minutes: 30,
				timeout_on_fail: 'break',
				max_concurrent: 1,
				queue_size: 10,
				max_concurrent_commands: 4,
			},
		});
		const engine = await startEngineWithSessions([
			{ id: 's1', projectRoot: '/proj', config: initialCfg },
		]);

		mockReadCueConfigFile.mockReturnValue({
			filePath: '/proj/.maestro/cue.yaml',
			raw: yaml.dump({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 1,
					queue_size: 10,
					max_concurrent_commands: 4,
				},
				subscriptions: [],
			}),
		});

		let releaseLock!: () => void;
		let lockEntered!: () => void;
		const lockEnteredPromise = new Promise<void>((resolve) => {
			lockEntered = resolve;
		});
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		mockWithCueYamlLock.mockImplementation(async <T>(_root: string, work: () => T | Promise<T>) => {
			lockEntered();
			await lockGate;
			return work();
		});

		const registry = (
			engine as unknown as {
				registry: { get: (id: string) => { config: CueConfig } | undefined };
			}
		).registry;
		const runManager = (engine as unknown as { runManager: { drainAllQueues: () => void } })
			.runManager;

		const originalState = registry.get('s1');
		expect(originalState).toBeDefined();

		// Start saveSettings (absent max_concurrent_commands must preserve the root's lane).
		const savePromise = engine.saveSettings({
			timeout_minutes: 45,
			timeout_on_fail: 'break',
			max_concurrent: 2,
			queue_size: 10,
		});
		await lockEnteredPromise;

		// Simulate a session reload reading stale YAML before our write lands,
		// replacing the registry entry with a brand-new SessionState object.
		mockLoadCueConfig.mockImplementation(() =>
			createMockConfig({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 1,
					queue_size: 10,
					max_concurrent_commands: 4,
				},
			})
		);
		await engine.refreshSession('s1', '/proj');

		const liveState = registry.get('s1');
		expect(liveState).toBeDefined();
		expect(liveState).not.toBe(originalState);
		expect(liveState?.config.settings.max_concurrent).toBe(1);

		let maxConcurrentAtDrain: number | undefined;
		const drainSpy = vi.spyOn(runManager, 'drainAllQueues').mockImplementation(() => {
			maxConcurrentAtDrain = registry.get('s1')?.config.settings.max_concurrent;
		});

		releaseLock();
		const result = await savePromise;

		expect(result.writtenRoots).toEqual(['/proj']);
		expect(registry.get('s1')).toBe(liveState);
		expect(liveState?.config.settings.max_concurrent).toBe(2);
		expect(liveState?.config.settings.timeout_minutes).toBe(45);
		expect(liveState?.config.settings.max_concurrent_commands).toBe(4);
		// The detached pre-wait state object was not mutated.
		expect(originalState?.config.settings.max_concurrent).toBe(1);
		expect(drainSpy).toHaveBeenCalledTimes(1);
		expect(maxConcurrentAtDrain).toBe(2);
	});

	it('skips removed sessions and applies saved settings to sessions registered on a written root during the lock wait', async () => {
		const sessions = [createMockSession({ id: 's1', projectRoot: '/proj' })];
		mockLoadCueConfig.mockImplementation(() =>
			createMockConfig({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 1,
					queue_size: 10,
					max_concurrent_commands: 5,
				},
			})
		);
		const deps = createMockDeps({ getSessions: vi.fn(() => sessions) });
		const engine = new CueEngine(deps);
		await engine.start();

		mockReadCueConfigFile.mockReturnValue({
			filePath: '/proj/.maestro/cue.yaml',
			raw: yaml.dump({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 1,
					queue_size: 10,
					max_concurrent_commands: 5,
				},
				subscriptions: [],
			}),
		});

		let releaseLock!: () => void;
		let lockEntered!: () => void;
		const lockEnteredPromise = new Promise<void>((resolve) => {
			lockEntered = resolve;
		});
		const lockGate = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		mockWithCueYamlLock.mockImplementation(async <T>(_root: string, work: () => T | Promise<T>) => {
			lockEntered();
			await lockGate;
			return work();
		});

		const savePromise = engine.saveSettings({
			timeout_minutes: 60,
			timeout_on_fail: 'continue',
			max_concurrent: 3,
			queue_size: 20,
			max_concurrent_commands: 0,
		});
		await lockEnteredPromise;

		// Remove s1 and register a brand-new session s2 on the same root while waiting.
		sessions.splice(0, sessions.length, createMockSession({ id: 's2', projectRoot: '/proj' }));
		engine.removeSession('s1');
		await engine.refreshSession('s2', '/proj');

		releaseLock();
		const result = await savePromise;

		const registry = (
			engine as unknown as {
				registry: { get: (id: string) => { config: CueConfig } | undefined };
			}
		).registry;
		expect(result.writtenRoots).toEqual(['/proj']);
		expect(registry.get('s1')).toBeUndefined();
		expect(registry.get('s2')?.config.settings).toMatchObject({
			timeout_minutes: 60,
			timeout_on_fail: 'continue',
			max_concurrent: 3,
			queue_size: 20,
		});
		expect('max_concurrent_commands' in (registry.get('s2')?.config.settings ?? {})).toBe(false);
	});

	it('does not let an older save blocked on root Y overwrite root X after root X re-registers and a newer save writes root X', async () => {
		const initialSettings = {
			timeout_minutes: 30,
			timeout_on_fail: 'break' as const,
			max_concurrent: 1,
			queue_size: 10,
		};
		const engine = await startEngineWithSessions([
			{
				id: 'sx-anchor',
				projectRoot: '/root-x',
				config: createMockConfig({ settings: initialSettings }),
			},
			{ id: 'sx', projectRoot: '/root-x', config: createMockConfig({ settings: initialSettings }) },
			{ id: 'sy', projectRoot: '/root-y', config: createMockConfig({ settings: initialSettings }) },
		]);

		const yamlByRoot = new Map<string, string>([
			['/root-x', yaml.dump({ settings: initialSettings, subscriptions: [] })],
			['/root-y', yaml.dump({ settings: initialSettings, subscriptions: [] })],
		]);
		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw: yamlByRoot.get(root) ?? yaml.dump({ settings: initialSettings, subscriptions: [] }),
		}));
		mockWriteCueConfigFile.mockImplementation((root: string, content: string) => {
			yamlByRoot.set(root, content);
			return `${root}/.maestro/cue.yaml`;
		});

		// Block Save 1 on /root-y AFTER Save 1 finishes writing /root-x,
		// and pause Save 2 on /root-y so we can inspect live state right after Save 1 completes.
		let rootYSave1Blocked!: () => void;
		let releaseRootYSave1!: () => void;
		let releaseRootYSave2!: () => void;
		const rootYSave1BlockedPromise = new Promise<void>((resolve) => {
			rootYSave1Blocked = resolve;
		});
		const rootYSave1Gate = new Promise<void>((resolve) => {
			releaseRootYSave1 = resolve;
		});
		const rootYSave2Gate = new Promise<void>((resolve) => {
			releaseRootYSave2 = resolve;
		});
		let rootYLockCount = 0;
		const rootChains = new Map<string, Promise<unknown>>();
		mockWithCueYamlLock.mockImplementation(
			async <T>(root: string, work: () => T | Promise<T>): Promise<T> => {
				const prev = rootChains.get(root) ?? Promise.resolve();
				const next = prev.then(async () => {
					if (root === '/root-y') {
						rootYLockCount += 1;
						if (rootYLockCount === 1) {
							rootYSave1Blocked();
							await rootYSave1Gate;
						} else if (rootYLockCount === 2) {
							await rootYSave2Gate;
						}
					}
					return work();
				});
				rootChains.set(
					root,
					next.catch(() => undefined)
				);
				return next;
			}
		);

		const registry = (
			engine as unknown as {
				registry: { get: (id: string) => { config: CueConfig } | undefined };
			}
		).registry;

		// Save 1 acquires /root-x then blocks on /root-y before writing either root.
		const save1Promise = engine.saveSettings({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 2,
			queue_size: 10,
		});
		await rootYSave1BlockedPromise;
		// Two-phase all-roots lock has not written /root-x yet while waiting for /root-y.
		expect(registry.get('sx')?.config.settings.max_concurrent).toBe(1);

		// While Save 1 is blocked on /root-y, root X re-registers and Save 2 queues behind Save 1 on /root-x.
		mockLoadCueConfig.mockImplementation((root: string) => {
			const raw = yamlByRoot.get(root);
			if (!raw) return null;
			const parsed = yaml.load(raw) as { settings: CueConfig['settings'] };
			return createMockConfig({ settings: parsed.settings });
		});
		const preRefreshState = registry.get('sx');
		await engine.refreshSession('sx', '/root-x');
		expect(registry.get('sx')).not.toBe(preRefreshState);
		expect(registry.get('sx')?.config.settings.max_concurrent).toBe(1);

		// Save 2 sets max_concurrent: 5 and serializes cleanly behind Save 1.
		const save2Promise = engine.saveSettings({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 5,
			queue_size: 10,
		});

		// Release Save 1 on /root-y while Save 2 is still gated on /root-y.
		releaseRootYSave1();
		await save1Promise;

		// Save 1 updated both roots (including the refreshed sx) to 2 without Save 2 interleaving.
		expect(registry.get('sx')?.config.settings.max_concurrent).toBe(2);
		expect(registry.get('sx-anchor')?.config.settings.max_concurrent).toBe(2);
		expect(registry.get('sy')?.config.settings.max_concurrent).toBe(2);

		// Now release Save 2 on /root-y and verify both roots converge on 5.
		releaseRootYSave2();
		await save2Promise;
		expect(registry.get('sx')?.config.settings.max_concurrent).toBe(5);
		expect(registry.get('sx-anchor')?.config.settings.max_concurrent).toBe(5);
		expect(registry.get('sy')?.config.settings.max_concurrent).toBe(5);
	});

	it('reports write errors in failedRoots while preserving live settings for the failed root only', async () => {
		const initial = {
			timeout_minutes: 30,
			timeout_on_fail: 'break' as const,
			max_concurrent: 1,
			queue_size: 10,
		};
		const engine = await startEngineWithSessions([
			{
				id: 's1',
				projectRoot: '/ok-write',
				config: createMockConfig({ settings: { ...initial } }),
			},
			{
				id: 's2',
				projectRoot: '/disk-full',
				config: createMockConfig({ settings: { ...initial } }),
			},
		]);
		mockReadCueConfigFile.mockImplementation((root: string) => ({
			filePath: `${root}/.maestro/cue.yaml`,
			raw: yaml.dump({ settings: initial, subscriptions: [] }),
		}));
		mockWriteCueConfigFile.mockImplementation((root: string) => {
			if (root === '/disk-full') throw new Error('ENOSPC: no space left on device');
			return `${root}/.maestro/cue.yaml`;
		});

		mockCaptureException.mockClear();
		const result = await engine.saveSettings({ ...initial, max_concurrent: 4 });

		expect(result).toEqual({
			writtenRoots: ['/ok-write'],
			failedRoots: ['/disk-full'],
		});
		expect(mockCaptureException).toHaveBeenCalledTimes(1);
		const states = (
			engine as unknown as {
				registry: { snapshot(): Map<string, { config: CueConfig }> };
			}
		).registry.snapshot();
		expect(states.get('s1')?.config.settings.max_concurrent).toBe(4);
		expect(states.get('s2')?.config.settings.max_concurrent).toBe(1);
	});
});
