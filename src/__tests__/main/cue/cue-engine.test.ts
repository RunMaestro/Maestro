/**
 * Tests for the Cue Engine core.
 *
 * Tests cover:
 * - Engine lifecycle (start, stop, isEnabled)
 * - Session initialization from YAML configs
 * - Timer-based subscriptions (time.heartbeat)
 * - File watcher subscriptions (file.changed)
 * - Agent completion subscriptions (agent.completed)
 * - Fan-in tracking for multi-source agent.completed
 * - Active run tracking and stopping
 * - Activity log ring buffer
 * - Session refresh and removal
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as yaml from 'js-yaml';
import type { CueConfig, CueEvent, CueRunResult } from '../../../main/cue/cue-types';
import type { LoadCueConfigDetailedResult } from '../../../main/cue/cue-yaml-loader';
import type { CueFailureStreakRecord } from '../../../main/cue/cue-db';
import { ORPHANED_RUN_MESSAGE } from '../../../main/cue/cue-recovery-service';

// Mock the yaml loader
const mockLoadCueConfig = vi.fn<(projectRoot: string) => CueConfig | null>();
const mockLoadCueConfigDetailed = vi.fn<(projectRoot: string) => LoadCueConfigDetailedResult>();
const mockWatchCueYaml = vi.fn<(projectRoot: string, onChange: () => void) => () => void>();
// Fake project roots: the cross-process cue.yaml lock under `<root>/.maestro/`
// cannot be created, so run the guarded section without it. The lock is
// covered on a real filesystem in cue-yaml-coordination.test.ts.
vi.mock('../../../shared/crossProcessLock', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/crossProcessLock')>()),
	withFileLockSync: <T>(_lockPath: string, fn: () => T): T => fn(),
}));

vi.mock('../../../main/cue/cue-yaml-loader', () => ({
	loadCueConfig: (...args: unknown[]) => mockLoadCueConfig(args[0] as string),
	loadCueConfigDetailed: (...args: unknown[]) => mockLoadCueConfigDetailed(args[0] as string),
	watchCueYaml: (...args: unknown[]) => mockWatchCueYaml(args[0] as string, args[1] as () => void),
}));

// Mock the file watcher
const mockCreateCueFileWatcher = vi.fn<(config: unknown) => () => void>();
vi.mock('../../../main/cue/cue-file-watcher', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../main/cue/cue-file-watcher')>();
	return {
		...actual,
		createCueFileWatcher: (...args: unknown[]) => mockCreateCueFileWatcher(args[0]),
	};
});

// Mock the GitHub poller
const mockCreateCueGitHubPoller = vi.fn<(config: unknown) => () => void>();
vi.mock('../../../main/cue/cue-github-poller', () => ({
	createCueGitHubPoller: (...args: unknown[]) => mockCreateCueGitHubPoller(args[0]),
}));

// Mock the task scanner. `scanTaskFilesNow` is mocked so manual task.pending
// triggers can be exercised without touching the filesystem; the real
// `buildTaskPendingPayload` is reused so the asserted payload shape is genuine.
const mockCreateCueTaskScanner = vi.fn<(config: unknown) => () => void>();
const mockScanTaskFilesNow = vi.fn<
	(
		projectRoot: string,
		watchGlob: string
	) => import('../../../main/cue/cue-task-scanner').ScannedTaskFile[]
>(() => []);
vi.mock('../../../main/cue/cue-task-scanner', async () => {
	const actual = await vi.importActual<typeof import('../../../main/cue/cue-task-scanner')>(
		'../../../main/cue/cue-task-scanner'
	);
	return {
		createCueTaskScanner: (...args: unknown[]) => mockCreateCueTaskScanner(args[0]),
		scanTaskFilesNow: (projectRoot: string, watchGlob: string) =>
			mockScanTaskFilesNow(projectRoot, watchGlob),
		scanTaskFilesNowDetailed: (projectRoot: string, watchGlob: string) => ({
			files: mockScanTaskFilesNow(projectRoot, watchGlob),
			truncated: false,
		}),
		buildTaskPendingPayload: actual.buildTaskPendingPayload,
	};
});

// Mock the database
const mockInitCueDb = vi.fn();
const mockCloseCueDb = vi.fn();
const mockPruneCueEvents = vi.fn();
const mockClearPersistedQueue = vi.fn();
const mockUpdateHeartbeat = vi.fn();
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

const mockGetCueFailureStreakRecords = vi.fn<(orphanedMessage: string) => CueFailureStreakRecord[]>(
	() => []
);
vi.mock('../../../main/cue/cue-db', () => ({
	initCueDb: (...args: unknown[]) => mockInitCueDb(...args),
	closeCueDb: () => mockCloseCueDb(),
	pruneCueEvents: (...args: unknown[]) => mockPruneCueEvents(...args),
	updateHeartbeat: () => mockUpdateHeartbeat(),
	getCueFailureStreakRecords: (orphanedMessage: string) =>
		mockGetCueFailureStreakRecords(orphanedMessage),
	getCueRuntimeGuardHistory: () => ({ usageSamples: [], firingEvents: [] }),
	failOrphanedRunningEvents: () => 0,
	isCueDbReady: () => true,
	recordCueEvent: vi.fn(),
	updateCueEventStatus: vi.fn(),
	safeRecordCueEvent: vi.fn(),
	safeUpdateCueEventStatus: vi.fn(),
	persistQueuedEvent: vi.fn(),
	removeQueuedEvent: vi.fn(),
	getQueuedEvents: vi.fn(() => []),
	clearPersistedQueue: () => mockClearPersistedQueue(),
	safePersistQueuedEvent: vi.fn(),
	safeRemoveQueuedEvent: vi.fn(),
	clearGitHubSeenForSubscription: vi.fn(),
}));

// Mock crypto
vi.mock('crypto', () => ({
	randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2, 8)}`),
}));

// Mock the cue-config-repository so `setSubscriptionEnabled`'s YAML
// read/write path can be exercised without touching the real filesystem.
const mockReadCueConfigFile =
	vi.fn<(projectRoot: string) => { filePath: string; raw: string } | null>();
const mockWriteCueConfigFile = vi.fn<(projectRoot: string, content: string) => string>();
// Null means "fall through to the real resolver" (file absent in tests).
const mockResolveCueConfigPath = vi.fn<(projectRoot: string) => string | null>(() => null);
vi.mock('../../../main/cue/config/cue-config-repository', async () => {
	const actual = await vi.importActual<
		typeof import('../../../main/cue/config/cue-config-repository')
	>('../../../main/cue/config/cue-config-repository');
	return {
		...actual,
		readCueConfigFile: (projectRoot: string) => mockReadCueConfigFile(projectRoot),
		writeCueConfigFile: (projectRoot: string, content: string) =>
			mockWriteCueConfigFile(projectRoot, content),
		resolveCueConfigPath: (projectRoot: string) =>
			mockResolveCueConfigPath(projectRoot) ?? actual.resolveCueConfigPath(projectRoot),
	};
});

import { CueEngine, type CueEngineDeps } from '../../../main/cue/cue-engine';
import type { CueEngineLease } from '../../../main/cue/cue-engine-lease';
// `calculateNextScheduledTime` moved to triggers/cue-schedule-utils as part of
// the Phase 4 trigger source isolation. cue-subscription-setup.ts is gone.
import { calculateNextScheduledTime } from '../../../main/cue/triggers/cue-schedule-utils';
import { createMockSession, createMockConfig, createMockDeps } from './cue-test-helpers';

describe('CueEngine', () => {
	let yamlWatcherCleanup: ReturnType<typeof vi.fn>;
	let fileWatcherCleanup: ReturnType<typeof vi.fn>;

	let gitHubPollerCleanup: ReturnType<typeof vi.fn>;
	let taskScannerCleanup: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		vi.clearAllMocks();
		vi.useFakeTimers();

		yamlWatcherCleanup = vi.fn();
		mockWatchCueYaml.mockReturnValue(yamlWatcherCleanup);

		// Default loadCueConfigDetailed: derive from loadCueConfig for tests that
		// only configure mockLoadCueConfig. Tests that need to inject warnings or
		// load failures can override mockLoadCueConfigDetailed directly.
		mockLoadCueConfigDetailed.mockImplementation((projectRoot: string) => {
			const config = mockLoadCueConfig(projectRoot);
			return config ? { ok: true, config, warnings: [] } : { ok: false, reason: 'missing' };
		});

		fileWatcherCleanup = vi.fn();
		mockCreateCueFileWatcher.mockReturnValue(fileWatcherCleanup);

		gitHubPollerCleanup = vi.fn();
		mockCreateCueGitHubPoller.mockReturnValue(gitHubPollerCleanup);

		taskScannerCleanup = vi.fn();
		mockCreateCueTaskScanner.mockReturnValue(taskScannerCleanup);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('lifecycle', () => {
		it('does not finish an obsolete start after stop and restart', async () => {
			mockLoadCueConfig.mockReturnValue(createMockConfig());
			const engine = new CueEngine(createMockDeps());
			const heartbeat = vi.spyOn((engine as any).heartbeat, 'start');
			const reconcile = vi.spyOn((engine as any).recoveryService, 'detectSleepAndReconcile');
			const firstStart = engine.start();
			engine.stop();
			const secondStart = engine.start();
			await Promise.all([firstStart, secondStart]);
			expect(reconcile).toHaveBeenCalledTimes(1);
			expect(heartbeat).toHaveBeenCalledTimes(1);
			engine.stop();
		});

		it('rolls back a rejected session initialization and allows a retry', async () => {
			mockLoadCueConfig.mockReturnValue(createMockConfig());
			mockWatchCueYaml.mockImplementationOnce(() => {
				throw new Error('watch failed');
			});
			const engine = new CueEngine(createMockDeps());
			await expect(engine.start()).rejects.toThrow('watch failed');
			expect(engine.isEnabled()).toBe(false);
			expect((engine as any).registry.size()).toBe(0);
			await engine.start();
			expect(engine.getStatus()).toHaveLength(1);
			engine.stop();
		});

		it('starts as disabled', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(engine.isEnabled()).toBe(false);
		});

		it('becomes enabled after start()', async () => {
			mockLoadCueConfig.mockReturnValue(null);
			const engine = new CueEngine(createMockDeps());
			await engine.start();
			expect(engine.isEnabled()).toBe(true);
		});

		it('becomes disabled after stop()', async () => {
			mockLoadCueConfig.mockReturnValue(null);
			const engine = new CueEngine(createMockDeps());
			await engine.start();
			engine.stop();
			expect(engine.isEnabled()).toBe(false);
		});

		it('logs start and stop events', async () => {
			mockLoadCueConfig.mockReturnValue(null);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			engine.stop();

			expect(deps.onLog).toHaveBeenCalledWith('cue', expect.stringContaining('started'), {
				type: 'engineStarted',
			});
			expect(deps.onLog).toHaveBeenCalledWith('cue', expect.stringContaining('stopped'), {
				type: 'engineStopped',
			});
		});

		it('does not enable when initCueDb throws', async () => {
			mockInitCueDb.mockImplementation(() => {
				throw new Error('DB corrupted');
			});
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			expect(engine.isEnabled()).toBe(false);
		});

		it('logs error when initCueDb throws', async () => {
			mockInitCueDb.mockImplementation(() => {
				throw new Error('DB corrupted');
			});
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			expect(deps.onLog).toHaveBeenCalledWith(
				'error',
				expect.stringContaining('Failed to initialize Cue database')
			);
		});

		it('does not initialize sessions when initCueDb throws', async () => {
			mockInitCueDb.mockImplementation(() => {
				throw new Error('DB corrupted');
			});
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			expect(mockLoadCueConfig).not.toHaveBeenCalled();
		});

		it('does not start heartbeat when initCueDb throws', async () => {
			mockInitCueDb.mockImplementation(() => {
				throw new Error('DB corrupted');
			});
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			// Engine is not enabled, so getStatus should return empty
			expect(engine.getStatus()).toEqual([]);
		});

		it('can retry start after DB failure', async () => {
			mockInitCueDb
				.mockImplementationOnce(() => {
					throw new Error('DB corrupted');
				})
				.mockImplementation(() => {});
			mockLoadCueConfig.mockReturnValue(null);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);

			await engine.start();
			expect(engine.isEnabled()).toBe(false);

			await engine.start();
			expect(engine.isEnabled()).toBe(true);
		});
	});

	describe('session initialization', () => {
		it('scans all sessions on start', async () => {
			const sessions = [
				createMockSession({ id: 's1', projectRoot: '/proj1' }),
				createMockSession({ id: 's2', projectRoot: '/proj2' }),
			];
			mockLoadCueConfig.mockReturnValue(null);
			const deps = createMockDeps({ getSessions: vi.fn(() => sessions) });
			const engine = new CueEngine(deps);
			await engine.start();

			expect(mockLoadCueConfig).toHaveBeenCalledWith('/proj1');
			expect(mockLoadCueConfig).toHaveBeenCalledWith('/proj2');
		});

		it('skips sessions without a cue config', async () => {
			mockLoadCueConfig.mockReturnValue(null);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			expect(engine.getStatus()).toHaveLength(0);
		});

		it('initializes sessions with valid config', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 10,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].subscriptionCount).toBe(1);
		});

		it('sets up YAML file watcher for config changes', async () => {
			mockLoadCueConfig.mockReturnValue(createMockConfig());
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockWatchCueYaml).toHaveBeenCalled();
		});
	});

	describe('time.heartbeat subscriptions', () => {
		it('fires immediately on setup', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'periodic',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'Run check',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Should fire immediately
			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					prompt: 'Run check',
					timeoutMs: 30 * 60 * 1000,
					event: expect.objectContaining({ type: 'time.heartbeat', triggerName: 'periodic' }),
				})
			);
		});

		it('fires on the interval', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'periodic',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'Run check',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Flush microtasks to let the initial run complete and free the concurrency slot
			await vi.advanceTimersByTimeAsync(0);
			vi.clearAllMocks();

			// Advance 5 minutes
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// Advance another 5 minutes
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(2);

			engine.stop();
		});

		it('skips disabled subscriptions', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'disabled',
						event: 'time.heartbeat',
						enabled: false,
						prompt: 'noop',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			expect(deps.onCueRun).not.toHaveBeenCalled();
			engine.stop();
		});

		it('clears timers on stop', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'periodic',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 1,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			engine.stop();

			vi.advanceTimersByTime(60 * 1000);
			expect(deps.onCueRun).not.toHaveBeenCalled();
		});
	});

	describe('file.changed subscriptions', () => {
		it('creates a file watcher with correct config', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'watch-src',
						event: 'file.changed',
						enabled: true,
						prompt: 'lint',
						watch: 'src/**/*.ts',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueFileWatcher).toHaveBeenCalledWith(
				expect.objectContaining({
					watchGlob: 'src/**/*.ts',
					projectRoot: '/projects/test',
					debounceMs: 5000,
					triggerName: 'watch-src',
				})
			);

			engine.stop();
		});

		it('cleans up file watcher on stop', async () => {
			const config = createMockConfig({
				subscriptions: [
					{ name: 'watch', event: 'file.changed', enabled: true, prompt: 'test', watch: '**/*.ts' },
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();
			engine.stop();

			expect(fileWatcherCleanup).toHaveBeenCalled();
		});
	});

	describe('agent.completed subscriptions', () => {
		it('fires for single source_session match', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'on-done',
						event: 'agent.completed',
						enabled: true,
						prompt: 'follow up',
						source_session: 'agent-a',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			engine.notifyAgentCompleted('agent-a');

			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					prompt: 'follow up',
					event: expect.objectContaining({
						type: 'agent.completed',
						triggerName: 'on-done',
					}),
				})
			);
		});

		it('does not fire for non-matching session', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'on-done',
						event: 'agent.completed',
						enabled: true,
						prompt: 'follow up',
						source_session: 'agent-a',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			engine.notifyAgentCompleted('agent-b');

			expect(deps.onCueRun).not.toHaveBeenCalled();
		});

		it('tracks fan-in completions', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'all-done',
						event: 'agent.completed',
						enabled: true,
						prompt: 'aggregate',
						source_session: ['agent-a', 'agent-b'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();

			// First completion - should not fire
			engine.notifyAgentCompleted('agent-a');
			expect(deps.onCueRun).not.toHaveBeenCalled();

			// Second completion - should fire
			engine.notifyAgentCompleted('agent-b');
			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					prompt: 'aggregate',
					event: expect.objectContaining({
						type: 'agent.completed',
						triggerName: 'all-done',
					}),
				})
			);
		});

		it('resets fan-in tracker after firing', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'all-done',
						event: 'agent.completed',
						enabled: true,
						prompt: 'aggregate',
						source_session: ['agent-a', 'agent-b'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();

			engine.notifyAgentCompleted('agent-a');
			engine.notifyAgentCompleted('agent-b');
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			vi.clearAllMocks();

			// Start again - should need both to fire again
			engine.notifyAgentCompleted('agent-a');
			expect(deps.onCueRun).not.toHaveBeenCalled();
		});
	});

	describe('session management', () => {
		it('removeSession tears down subscriptions', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			engine.removeSession('session-1');
			// Session still appears in getSessions() + config still on disk → shows as dormant
			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].enabled).toBe(false);
			expect(yamlWatcherCleanup).toHaveBeenCalled();
		});

		it('refreshSession re-reads config', async () => {
			const config1 = createMockConfig({
				subscriptions: [
					{
						name: 'old',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			const config2 = createMockConfig({
				subscriptions: [
					{
						name: 'new-1',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 10,
					},
					{
						name: 'new-2',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test2',
						interval_minutes: 15,
					},
				],
			});
			mockLoadCueConfig.mockReturnValueOnce(config1).mockReturnValue(config2);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].subscriptionCount).toBe(2);
		});
	});

	describe('YAML hot reload', () => {
		it('logs "Config reloaded" with subscription count when config changes', async () => {
			const config1 = createMockConfig({
				subscriptions: [
					{
						name: 'old-sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			const config2 = createMockConfig({
				subscriptions: [
					{
						name: 'new-sub-1',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 10,
					},
					{
						name: 'new-sub-2',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test2',
						interval_minutes: 15,
					},
				],
			});
			mockLoadCueConfig.mockReturnValueOnce(config1).mockReturnValue(config2);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			expect(deps.onLog).toHaveBeenCalledWith(
				'cue',
				expect.stringContaining('Config reloaded for "Test Session" (2 subscriptions)'),
				expect.objectContaining({ type: 'configReloaded', sessionId: 'session-1' })
			);
		});

		it('passes data to onLog for IPC push on config reload', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			// Verify data parameter is passed (triggers cue:activityUpdate in main process)
			const reloadCall = (deps.onLog as ReturnType<typeof vi.fn>).mock.calls.find(
				(call: unknown[]) => typeof call[1] === 'string' && call[1].includes('Config reloaded')
			);
			expect(reloadCall).toBeDefined();
			expect(reloadCall![2]).toEqual(
				expect.objectContaining({ type: 'configReloaded', sessionId: 'session-1' })
			);

			engine.stop();
		});

		it('refreshes with the root getSessions resolves, not the root the caller passed', async () => {
			// An SSH agent's renderer-side root is a remote path; Cue reads the remote
			// through its host mount, which getSessions() resolves. A refresh request
			// carrying the raw remote path must not make the engine read a path that is
			// not there and tear the config down.
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockImplementation((projectRoot: string) =>
				projectRoot === '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app' ? config : null
			);
			const session = createMockSession({
				id: 'session-1',
				projectRoot: '\\\\wsl.localhost\\Ubuntu\\home\\dev\\app',
			});
			const deps = createMockDeps({ getSessions: vi.fn(() => [session]) });
			const engine = new CueEngine(deps);
			await engine.start();
			try {
				expect(engine.getStatus()).toHaveLength(1);
				vi.clearAllMocks();
				{
					const refresh = engine.refreshSession('session-1', '/home/dev/app');
					await vi.advanceTimersByTimeAsync(450);
					await refresh;
				}
				expect(engine.getStatus()).toHaveLength(1);
				expect(deps.onLog).not.toHaveBeenCalledWith(
					'cue',
					expect.stringContaining('Config removed'),
					expect.anything()
				);
			} finally {
				mockLoadCueConfig.mockReset();
				engine.stop();
			}
		});

		it('keeps a config whose file reads as missing for an instant but is still there', async () => {
			// A UNC or 9P root (a WSL distro) can drop one stat under load; the engine
			// re-checks the path before it tears a previously-good config down.
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig
				.mockReturnValueOnce(config)
				.mockReturnValueOnce(null)
				.mockReturnValue(config);
			mockResolveCueConfigPath.mockReturnValue('/projects/test/.maestro/cue.yaml');
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			try {
				vi.clearAllMocks();
				mockResolveCueConfigPath.mockReturnValue('/projects/test/.maestro/cue.yaml');
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
				expect(engine.getStatus()).toEqual([
					expect.objectContaining({
						sessionId: 'session-1',
						subscriptionCount: 1,
						enabled: true,
					}),
				]);
				expect(deps.onLog).not.toHaveBeenCalledWith(
					'cue',
					expect.stringContaining('Config removed'),
					expect.anything()
				);
			} finally {
				mockResolveCueConfigPath.mockReturnValue(null);
				engine.stop();
			}
		});

		it('reloads changed subscriptions and schedules when a missing config reappears', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));
			const original = createMockConfig({
				subscriptions: [
					{ name: 'A', event: 'time.scheduled', prompt: 'old', schedule_times: ['09:00'] },
				],
			});
			const replacement = createMockConfig({
				subscriptions: [
					{ name: 'B', event: 'time.scheduled', prompt: 'new', schedule_times: ['10:00'] },
				],
			});
			mockLoadCueConfig
				.mockReturnValueOnce(original)
				.mockReturnValueOnce(null)
				.mockReturnValue(replacement);
			mockResolveCueConfigPath.mockReturnValue('/projects/test/.maestro/cue.yaml');
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			try {
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(150);
				await refresh;
				expect(engine.getStatus()).toEqual([
					expect.objectContaining({
						sessionId: 'session-1',
						subscriptionCount: 1,
						enabled: true,
						nextTrigger: new Date('2026-03-09T10:00:00').toISOString(),
					}),
				]);
				expect(engine.getGraphData()[0].subscriptions.map((sub) => sub.name)).toEqual(['B']);
				expect(deps.onLog).toHaveBeenCalledWith(
					'cue',
					expect.stringContaining('Config reloaded'),
					expect.objectContaining({ type: 'configReloaded', sessionId: 'session-1' })
				);
				await vi.advanceTimersByTimeAsync(61 * 60_000);
				expect(deps.onCueRun).toHaveBeenCalledExactlyOnceWith(
					expect.objectContaining({ subscriptionName: 'B', prompt: 'new' })
				);
			} finally {
				mockResolveCueConfigPath.mockReturnValue(null);
				engine.stop();
			}
		});

		it('logs "Config removed" when YAML file is deleted', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			// First call returns config (initial load), second returns null (file deleted)
			mockLoadCueConfig.mockReturnValueOnce(config).mockReturnValue(null);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			expect(deps.onLog).toHaveBeenCalledWith(
				'cue',
				expect.stringContaining('Config removed for "Test Session"'),
				expect.objectContaining({ type: 'configRemoved', sessionId: 'session-1' })
			);
			expect(engine.getStatus()).toHaveLength(0);
		});

		it('retains the yaml watcher after config deletion for re-creation', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValueOnce(config).mockReturnValue(null);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const initialWatchCalls = mockWatchCueYaml.mock.calls.length;
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			// Keep the original watcher alive for deletion, re-creation and read retries.
			expect(mockWatchCueYaml.mock.calls.length).toBe(initialWatchCalls);
			expect(yamlWatcherCleanup).not.toHaveBeenCalled();
		});

		it('recovers when config file is re-created after deletion', async () => {
			const config1 = createMockConfig({
				subscriptions: [
					{
						name: 'original',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			const config2 = createMockConfig({
				subscriptions: [
					{
						name: 'recreated',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test2',
						interval_minutes: 10,
					},
				],
			});
			// 1st: initial init, 2nd: refreshSession (delete), 3rd: getStatus dormant check (still no file), 4th+: re-created
			mockLoadCueConfig
				.mockReturnValueOnce(config1)
				.mockReturnValueOnce(null)
				.mockReturnValueOnce(null)
				.mockReturnValue(config2);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Delete config
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}
			expect(engine.getStatus()).toHaveLength(0);

			// Capture the pending yaml watcher callback
			const lastWatchCall = mockWatchCueYaml.mock.calls[mockWatchCueYaml.mock.calls.length - 1];
			const pendingOnChange = lastWatchCall[1] as () => void;

			// Simulate file re-creation by invoking the watcher callback
			pendingOnChange();

			// Session should be re-initialized with the new config
			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].subscriptionCount).toBe(1);
		});

		it('cleans up pending yaml watchers on engine stop', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValueOnce(config).mockReturnValue(null);
			mockWatchCueYaml.mockReturnValue(yamlWatcherCleanup);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Delete config - the original watcher now waits for re-creation.
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			// Stop engine - should clean up pending watcher
			engine.stop();
			expect(yamlWatcherCleanup).toHaveBeenCalledTimes(1);
		});

		it('cleans up pending yaml watchers on removeSession', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValueOnce(config).mockReturnValue(null);
			mockWatchCueYaml.mockReturnValue(yamlWatcherCleanup);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Delete config - the original watcher now waits for re-creation.
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			// Remove session - should clean up pending watcher
			engine.removeSession('session-1');
			expect(yamlWatcherCleanup).toHaveBeenCalledTimes(1);
		});

		it('triggers refresh via yaml watcher callback on file change', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Capture the yaml watcher callback
			const watchCall = mockWatchCueYaml.mock.calls[0];
			const onChange = watchCall[1] as () => void;

			vi.clearAllMocks();
			mockLoadCueConfig.mockReturnValue(config);
			mockWatchCueYaml.mockReturnValue(vi.fn());

			// Simulate file change by invoking the watcher callback
			onChange();
			await vi.advanceTimersByTimeAsync(0);

			// refreshSession should have been called (loadCueConfig invoked for re-init)
			expect(mockLoadCueConfig).toHaveBeenCalledWith('/projects/test');
			expect(deps.onLog).toHaveBeenCalledWith(
				'cue',
				expect.stringContaining('Config reloaded'),
				expect.any(Object)
			);
		});

		it('does not log "Config removed" when session never had config', async () => {
			mockLoadCueConfig.mockReturnValue(null);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			// Session never had a config, so refreshSession with null should not log "Config removed"
			{
				const refresh = engine.refreshSession('session-1', '/projects/test');
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			const removedCall = (deps.onLog as ReturnType<typeof vi.fn>).mock.calls.find(
				(call: unknown[]) => typeof call[1] === 'string' && call[1].includes('Config removed')
			);
			expect(removedCall).toBeUndefined();
		});
	});

	describe('activity log', () => {
		it('records completed runs', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'periodic',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Wait for the async run to complete
			await vi.advanceTimersByTimeAsync(100);

			const log = engine.getActivityLog();
			expect(log.length).toBeGreaterThan(0);
			expect(log[0].subscriptionName).toBe('periodic');
		});

		it('respects limit parameter', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'periodic',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 1,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Run multiple intervals
			await vi.advanceTimersByTimeAsync(1 * 60 * 1000);
			await vi.advanceTimersByTimeAsync(1 * 60 * 1000);

			const limited = engine.getActivityLog(1);
			expect(limited).toHaveLength(1);

			engine.stop();
		});
	});

	describe('setSubscriptionGate', () => {
		// Sets or removes `gate` / `gate_on_unavailable` in the owning session's
		// cue.yaml. Backs `set_cue_subscription_gate` (`maestro-cli cue gate`),
		// the CLI half of the Gate field on a trigger node in the editor.
		const fanOutYaml = [
			'subscriptions:',
			'  - name: Triage',
			'    event: github.issue',
			'    repo: org/repo',
			'    prompt: triage it',
			'    pipeline_name: Triage',
			'  - name: Triage-cmd-a',
			'    event: github.issue',
			'    repo: org/repo',
			'    action: command',
			'    pipeline_name: Triage',
			'  - name: Triage-chain-1',
			'    event: agent.completed',
			'    source_session: Test Session',
			'    prompt: follow up',
			'    pipeline_name: Triage',
			'  - name: Other',
			'    event: github.issue',
			'    repo: org/repo',
			'    prompt: other',
			'    pipeline_name: Other',
		].join('\n');
		const fanOutSubs = [
			{
				name: 'Triage',
				event: 'github.issue' as const,
				enabled: true,
				repo: 'org/repo',
				prompt: 'triage it',
				pipeline_name: 'Triage',
			},
			{
				name: 'Triage-cmd-a',
				event: 'github.issue' as const,
				enabled: true,
				repo: 'org/repo',
				prompt: '',
				action: 'command' as const,
				pipeline_name: 'Triage',
			},
			{
				name: 'Triage-chain-1',
				event: 'agent.completed' as const,
				enabled: true,
				source_session: 'Test Session',
				prompt: 'follow up',
				pipeline_name: 'Triage',
			},
			{
				name: 'Other',
				event: 'github.issue' as const,
				enabled: true,
				repo: 'org/repo',
				prompt: 'other',
				pipeline_name: 'Other',
			},
		];
		const writtenSubs = () =>
			(
				yaml.load(mockWriteCueConfigFile.mock.calls[0][1] as string) as {
					subscriptions: Array<Record<string, unknown>>;
				}
			).subscriptions;

		beforeEach(() => {
			mockReadCueConfigFile.mockReset();
			mockWriteCueConfigFile.mockReset();
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: fanOutYaml,
			});
			mockWriteCueConfigFile.mockReturnValue('/projects/test/.maestro/cue.yaml');
		});

		it('refuses a malformed id and a condition that cannot be saved, without touching the file', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(
				await engine.setSubscriptionGate('no-separator', { condition: 'a bug' })
			).toMatchObject({ ok: false });
			const blank = await engine.setSubscriptionGate('session-1::Triage::Triage', {
				condition: '   ',
			});
			expect(blank).toEqual({ ok: false, error: expect.stringMatching(/needs a condition/) });
			expect(mockReadCueConfigFile).not.toHaveBeenCalled();
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('reports an unknown agent and an unknown subscription instead of writing', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(
				await engine.setSubscriptionGate('nobody::Triage::Triage', { condition: 'a bug' })
			).toMatchObject({ ok: false, error: expect.stringMatching(/No agent owns/) });
			expect(
				await engine.setSubscriptionGate('session-1::Triage::Missing', { condition: 'a bug' })
			).toMatchObject({ ok: false, error: expect.stringMatching(/was not found in cue.yaml/) });
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('gates every branch of the trigger, and nothing else', async () => {
			mockLoadCueConfig.mockReturnValue(createMockConfig({ subscriptions: fanOutSubs }));
			const engine = new CueEngine(createMockDeps());
			engine.start();

			const result = await engine.setSubscriptionGate('session-1::Triage::Triage', {
				condition: '  the issue reports a bug  ',
				onUnavailable: 'skip',
			});
			engine.stop();

			expect(result).toEqual({ ok: true, updated: ['Triage', 'Triage-cmd-a'] });
			const subs = writtenSubs();
			const byName = (name: string) => subs.find((sub) => sub.name === name)!;
			for (const name of ['Triage', 'Triage-cmd-a']) {
				expect(byName(name)).toMatchObject({
					gate: 'the issue reports a bug',
					gate_on_unavailable: 'skip',
				});
			}
			// The chain step is fed by an agent, not by this trigger, and the
			// other pipeline's identical trigger is a different trigger.
			expect(byName('Triage-chain-1')).not.toHaveProperty('gate');
			expect(byName('Other')).not.toHaveProperty('gate');
		});

		it('re-reads and writes again when another writer changed cue.yaml after the read', async () => {
			const editedElsewhere = `${fanOutYaml}\n# edited by another writer`;
			// The first attempt reads the old text; the guard then sees the edit.
			mockReadCueConfigFile
				.mockReturnValueOnce({ filePath: '/projects/test/.maestro/cue.yaml', raw: fanOutYaml })
				.mockReturnValue({ filePath: '/projects/test/.maestro/cue.yaml', raw: editedElsewhere });
			const engine = new CueEngine(createMockDeps());

			const result = await engine.setSubscriptionGate('session-1::Triage::Triage', {
				condition: 'the issue reports a bug',
			});

			expect(result).toEqual({ ok: true, updated: ['Triage'] });
			expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
			expect(writtenSubs().find((sub) => sub.name === 'Triage')).toMatchObject({
				gate: 'the issue reports a bug',
			});
		});

		it('reports a failed write, without writing, when cue.yaml keeps changing under it', async () => {
			let reads = 0;
			// Every read sees different text, so every guarded write is refused.
			mockReadCueConfigFile.mockImplementation(() => ({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: `${fanOutYaml}\n# read ${++reads}`,
			}));
			const engine = new CueEngine(createMockDeps());

			const result = await engine.setSubscriptionGate('session-1::Triage::Triage', {
				condition: 'the issue reports a bug',
			});

			expect(result).toEqual({ ok: false, error: expect.stringMatching(/kept changing/) });
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('writes only the named subscription when the engine has not loaded the config', async () => {
			const engine = new CueEngine(createMockDeps());
			const result = await engine.setSubscriptionGate('session-1::Triage::Triage', {
				condition: 'the issue reports a bug',
			});

			expect(result).toEqual({ ok: true, updated: ['Triage'] });
			const triage = writtenSubs().find((sub) => sub.name === 'Triage')!;
			expect(triage.gate).toBe('the issue reports a bug');
			// The default policy is not spelled out.
			expect(triage).not.toHaveProperty('gate_on_unavailable');
		});

		it('removes the gate and its policy with a null gate', async () => {
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: [
					'subscriptions:',
					'  - name: Triage',
					'    event: github.issue',
					'    repo: org/repo',
					'    prompt: triage it',
					'    pipeline_name: Triage',
					'    gate: the issue reports a bug',
					'    gate_on_unavailable: skip',
				].join('\n'),
			});
			const engine = new CueEngine(createMockDeps());

			expect(await engine.setSubscriptionGate('session-1::Triage::Triage', null)).toEqual({
				ok: true,
				updated: ['Triage'],
			});
			const triage = writtenSubs()[0];
			expect(triage).not.toHaveProperty('gate');
			expect(triage).not.toHaveProperty('gate_on_unavailable');
			expect(triage.prompt).toBe('triage it');
		});
	});

	describe('setSubscriptionInjectionScreen', () => {
		// Sets `screen_injection` / `injection_threshold` in the owning session's
		// cue.yaml. Backs `set_cue_subscription_injection_screen`
		// (`maestro-cli cue screen`), the CLI half of the screen field on a
		// trigger node in the editor.
		const triggerYaml = [
			'subscriptions:',
			'  - name: Triage',
			'    event: github.issue',
			'    repo: org/repo',
			'    prompt: triage it',
			'    pipeline_name: Triage',
			'  - name: Triage-cmd-a',
			'    event: github.issue',
			'    repo: org/repo',
			'    action: command',
			'    pipeline_name: Triage',
			'  - name: Other',
			'    event: github.issue',
			'    repo: org/repo',
			'    prompt: other',
			'    pipeline_name: Other',
		].join('\n');
		const triggerSubs = [
			{
				name: 'Triage',
				event: 'github.issue' as const,
				enabled: true,
				repo: 'org/repo',
				prompt: 'triage it',
				pipeline_name: 'Triage',
			},
			{
				name: 'Triage-cmd-a',
				event: 'github.issue' as const,
				enabled: true,
				repo: 'org/repo',
				prompt: '',
				action: 'command' as const,
				pipeline_name: 'Triage',
			},
			{
				name: 'Other',
				event: 'github.issue' as const,
				enabled: true,
				repo: 'org/repo',
				prompt: 'other',
				pipeline_name: 'Other',
			},
		];
		const writtenSubs = () =>
			(
				yaml.load(mockWriteCueConfigFile.mock.calls.at(-1)![1] as string) as {
					subscriptions: Array<Record<string, unknown>>;
				}
			).subscriptions;

		beforeEach(() => {
			mockReadCueConfigFile.mockReset();
			mockWriteCueConfigFile.mockReset();
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: triggerYaml,
			});
			mockWriteCueConfigFile.mockReturnValue('/projects/test/.maestro/cue.yaml');
		});

		it('refuses a malformed id and a threshold that cannot be saved, without touching the file', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(
				await engine.setSubscriptionInjectionScreen('no-separator', { mode: 'on' })
			).toMatchObject({ ok: false });
			expect(
				await engine.setSubscriptionInjectionScreen('session-1::Triage::Triage', {
					mode: 'on',
					threshold: 3,
				})
			).toEqual({ ok: false, error: expect.stringMatching(/above 0 and at most 1/) });
			expect(mockReadCueConfigFile).not.toHaveBeenCalled();
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('reports an unknown agent and an unknown subscription instead of writing', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(
				await engine.setSubscriptionInjectionScreen('nobody::Triage::Triage', { mode: 'on' })
			).toMatchObject({ ok: false, error: expect.stringMatching(/No agent owns/) });
			expect(
				await engine.setSubscriptionInjectionScreen('session-1::Triage::Missing', { mode: 'on' })
			).toMatchObject({ ok: false, error: expect.stringMatching(/was not found in cue.yaml/) });
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('sets the screen on every branch of the trigger, and nothing else', async () => {
			mockLoadCueConfig.mockReturnValue(createMockConfig({ subscriptions: triggerSubs }));
			const engine = new CueEngine(createMockDeps());
			engine.start();

			const result = await engine.setSubscriptionInjectionScreen('session-1::Triage::Triage', {
				mode: 'on',
				threshold: 0.6,
			});
			engine.stop();

			expect(result).toEqual({ ok: true, updated: ['Triage', 'Triage-cmd-a'] });
			const byName = (name: string) => writtenSubs().find((sub) => sub.name === name)!;
			for (const name of ['Triage', 'Triage-cmd-a']) {
				expect(byName(name)).toMatchObject({ screen_injection: true, injection_threshold: 0.6 });
			}
			// The other pipeline's identical trigger is a different trigger.
			expect(byName('Other')).not.toHaveProperty('screen_injection');
		});

		it('writes off as false, and the default as no keys', async () => {
			const engine = new CueEngine(createMockDeps());

			await engine.setSubscriptionInjectionScreen('session-1::Triage::Triage', { mode: 'off' });
			expect(writtenSubs()[0]).toMatchObject({ screen_injection: false });
			expect(writtenSubs()[0]).not.toHaveProperty('injection_threshold');

			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: `${triggerYaml.split('\n').slice(0, 6).join('\n')}\n    screen_injection: true\n    injection_threshold: 0.6`,
			});
			await engine.setSubscriptionInjectionScreen('session-1::Triage::Triage', {
				mode: 'auto',
				threshold: 0.8,
			});
			const triage = writtenSubs()[0];
			expect(triage).not.toHaveProperty('screen_injection');
			expect(triage).not.toHaveProperty('injection_threshold');
			expect(triage.prompt).toBe('triage it');
		});
	});

	describe('setSubscriptionEnabled', () => {
		// Flips the `enabled` flag on a single subscription in the owning
		// session's cue.yaml and refreshes the session. Backs the web-server
		// `setToggleCueSubscriptionCallback` (and the web UI's per-row toggle).
		// Subscription ids follow `${sessionId}::${pipeline}::${name}` so two
		// pipelines under one session that share a sub name don't collide.
		beforeEach(async () => {
			mockReadCueConfigFile.mockReset();
			mockWriteCueConfigFile.mockReset();
		});

		it('rejects malformed subscription ids without touching the filesystem', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(await engine.setSubscriptionEnabled('no-separator', false)).toBe(false);
			expect(await engine.setSubscriptionEnabled('only::two', false)).toBe(false);
			expect(await engine.setSubscriptionEnabled('::empty::session', false)).toBe(false);
			expect(await engine.setSubscriptionEnabled('sess::::name', false)).toBe(false);
			expect(await engine.setSubscriptionEnabled('sess::pipeline::', false)).toBe(false);
			expect(mockReadCueConfigFile).not.toHaveBeenCalled();
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('returns false when the sessionId does not resolve to a live session', async () => {
			const deps = createMockDeps({
				getSessions: vi.fn(() => [createMockSession({ id: 'session-1' })]),
			});
			const engine = new CueEngine(deps);
			expect(
				await engine.setSubscriptionEnabled('unknown-session::My Pipeline::Digest Script', false)
			).toBe(false);
			expect(mockReadCueConfigFile).not.toHaveBeenCalled();
		});

		it('returns false when no cue.yaml exists for the session', async () => {
			mockReadCueConfigFile.mockReturnValue(null);
			const engine = new CueEngine(createMockDeps());
			expect(
				await engine.setSubscriptionEnabled('session-1::My Pipeline::Digest Script', false)
			).toBe(false);
			expect(mockReadCueConfigFile).toHaveBeenCalledWith('/projects/test');
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('returns false when the named subscription is absent from the YAML', async () => {
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: [
					'subscriptions:',
					'  - name: Other Script',
					'    event: time.scheduled',
					'    enabled: true',
					'    prompt: ""',
					'    schedule_times: ["07:00"]',
					'    pipeline_name: My Pipeline',
				].join('\n'),
			});
			const engine = new CueEngine(createMockDeps());
			expect(
				await engine.setSubscriptionEnabled('session-1::My Pipeline::Digest Script', false)
			).toBe(false);
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('returns false when the name matches but the pipeline does not (no silent cross-pipeline toggle)', async () => {
			// CodeRabbit #983 (major): without the pipeline discriminator,
			// two same-named subs in different pipelines under one session
			// would have indistinguishable ids and the first-match heuristic
			// could silently toggle the wrong row. Now the engine requires
			// BOTH pipeline AND name to match.
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: [
					'subscriptions:',
					'  - name: Foo',
					'    event: time.heartbeat',
					'    enabled: true',
					'    prompt: ""',
					'    interval_minutes: 5',
					'    pipeline_name: Pipeline A',
				].join('\n'),
			});
			const engine = new CueEngine(createMockDeps());
			// Caller asked to toggle a sub in Pipeline B, but only the
			// Pipeline-A row exists → no match.
			expect(await engine.setSubscriptionEnabled('session-1::Pipeline B::Foo', false)).toBe(false);
			expect(mockWriteCueConfigFile).not.toHaveBeenCalled();
		});

		it('toggles the correct row when two pipelines in one session share a sub name', async () => {
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: [
					'subscriptions:',
					'  - name: Foo',
					'    event: time.heartbeat',
					'    enabled: true',
					'    prompt: ""',
					'    interval_minutes: 5',
					'    pipeline_name: Pipeline A',
					'  - name: Foo',
					'    event: time.heartbeat',
					'    enabled: true',
					'    prompt: ""',
					'    interval_minutes: 10',
					'    pipeline_name: Pipeline B',
				].join('\n'),
			});
			mockWriteCueConfigFile.mockReturnValue('/projects/test/.maestro/cue.yaml');
			mockLoadCueConfig.mockReturnValue(createMockConfig({ subscriptions: [] }));

			const engine = new CueEngine(createMockDeps());
			expect(await engine.setSubscriptionEnabled('session-1::Pipeline B::Foo', false)).toBe(true);
			expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
			const written = mockWriteCueConfigFile.mock.calls[0][1] as string;
			// Pipeline B's row must be the one flipped to false; Pipeline A
			// must remain true. Round-trip through js-yaml to verify by
			// structure rather than regex, since the dumper's field order
			// is an implementation detail of the library.
			const reparsed = yaml.load(written) as {
				subscriptions: Array<{ pipeline_name: string; enabled: boolean }>;
			};
			const a = reparsed.subscriptions.find((s) => s.pipeline_name === 'Pipeline A');
			const b = reparsed.subscriptions.find((s) => s.pipeline_name === 'Pipeline B');
			expect(a?.enabled).toBe(true);
			expect(b?.enabled).toBe(false);
		});

		it('flips the enabled flag, serialises back, and refreshes the session', async () => {
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: [
					'subscriptions:',
					'  - name: Digest Script',
					'    event: time.scheduled',
					'    enabled: true',
					'    prompt: ""',
					'    schedule_times: ["07:00"]',
					'    pipeline_name: My Pipeline',
				].join('\n'),
			});
			mockWriteCueConfigFile.mockReturnValue('/projects/test/.maestro/cue.yaml');
			mockLoadCueConfig.mockReturnValue(
				createMockConfig({
					subscriptions: [
						{
							name: 'Digest Script',
							event: 'time.scheduled',
							enabled: false,
							prompt: '',
							schedule_times: ['07:00'],
							pipeline_name: 'My Pipeline',
						},
					],
				})
			);
			const engine = new CueEngine(createMockDeps());
			await engine.start();
			mockReadCueConfigFile.mockClear();
			mockWriteCueConfigFile.mockClear();
			mockReadCueConfigFile.mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: [
					'subscriptions:',
					'  - name: Digest Script',
					'    event: time.scheduled',
					'    enabled: true',
					'    prompt: ""',
					'    schedule_times: ["07:00"]',
					'    pipeline_name: My Pipeline',
				].join('\n'),
			});

			expect(
				await engine.setSubscriptionEnabled('session-1::My Pipeline::Digest Script', false)
			).toBe(true);

			expect(mockWriteCueConfigFile).toHaveBeenCalledTimes(1);
			const written = mockWriteCueConfigFile.mock.calls[0][1] as string;
			expect(written).toMatch(/enabled:\s*false/);
			expect(written).toMatch(/name:\s*Digest Script/);
		});

		it('serialises concurrent toggles for the same projectRoot (no lost-write race)', async () => {
			// Greptile #983 P2: the read → mutate → write cycle is not
			// atomic on the filesystem. Two simultaneous toggles for subs in
			// the same project would otherwise let whichever write lands
			// second silently discard the first's `enabled` flip. The engine
			// now chains pending writes per `projectRoot` so both flips
			// observe each other and land in order.
			//
			// We model this with read-call ordering: the second call must
			// `readCueConfigFile` AFTER the first call's `writeCueConfigFile`
			// - i.e. it sees the first toggle's output as input.
			const callLog: string[] = [];
			mockReadCueConfigFile.mockImplementation(() => {
				callLog.push('read');
				return {
					filePath: '/projects/test/.maestro/cue.yaml',
					raw: [
						'subscriptions:',
						'  - name: First',
						'    event: time.heartbeat',
						'    enabled: true',
						'    prompt: ""',
						'    interval_minutes: 5',
						'    pipeline_name: P',
						'  - name: Second',
						'    event: time.heartbeat',
						'    enabled: true',
						'    prompt: ""',
						'    interval_minutes: 5',
						'    pipeline_name: P',
					].join('\n'),
				};
			});
			mockWriteCueConfigFile.mockImplementation((_root: string) => {
				callLog.push('write');
				return '/projects/test/.maestro/cue.yaml';
			});
			mockLoadCueConfig.mockReturnValue(createMockConfig({ subscriptions: [] }));

			const engine = new CueEngine(createMockDeps());
			const [a, b] = await Promise.all([
				engine.setSubscriptionEnabled('session-1::P::First', false),
				engine.setSubscriptionEnabled('session-1::P::Second', false),
			]);
			expect(a).toBe(true);
			expect(b).toBe(true);
			// Strict alternation - the second toggle's reads happen AFTER the
			// first write. Each toggle reads twice: once to mutate, once for the
			// stale-read check right before its write (`assertCueYamlUnchanged`).
			// Interleaved reads before the first write would surface a
			// regression of the unguarded race window.
			expect(callLog).toEqual(['read', 'read', 'write', 'read', 'read', 'write']);
		});
	});

	describe('run management', () => {
		it('stopRun returns false for non-existent run', async () => {
			const engine = new CueEngine(createMockDeps());
			expect(engine.stopRun('nonexistent')).toBe(false);
		});

		it('stopRun signals the executor callback for active runs', async () => {
			const deps = createMockDeps({
				onCueRun: vi.fn(() => new Promise<CueRunResult>(() => {})),
			});
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(10);

			const activeRun = engine.getActiveRuns()[0];
			expect(activeRun).toBeDefined();
			expect(engine.stopRun(activeRun.runId)).toBe(true);
			expect(deps.onStopCueRun).toHaveBeenCalledWith(activeRun.runId);

			engine.stop();
		});

		it('stopRun adds the stopped run to the activity log', async () => {
			const deps = createMockDeps({
				onCueRun: vi.fn(() => new Promise<CueRunResult>(() => {})),
			});
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(10);

			const activeRun = engine.getActiveRuns()[0];
			expect(activeRun).toBeDefined();
			engine.stopRun(activeRun.runId);

			const log = engine.getActivityLog();
			expect(log).toHaveLength(1);
			expect(log[0].runId).toBe(activeRun.runId);
			expect(log[0].status).toBe('stopped');

			engine.stop();
		});

		it('stopAll clears all active runs', async () => {
			// Use a slow-resolving onCueRun to keep runs active
			const deps = createMockDeps({
				onCueRun: vi.fn(() => new Promise<CueRunResult>(() => {})), // Never resolves
			});
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(deps);
			await engine.start();

			// Allow async execution to start
			await vi.advanceTimersByTimeAsync(10);

			expect(engine.getActiveRuns().length).toBeGreaterThan(0);
			engine.stopAll();
			expect(engine.getActiveRuns()).toHaveLength(0);
			expect(deps.onStopCueRun).toHaveBeenCalled();

			engine.stop();
		});
	});

	describe('github.pull_request / github.issue subscriptions', () => {
		it('github.pull_request subscription creates a GitHub poller with correct config', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'pr-watcher',
						event: 'github.pull_request',
						enabled: true,
						prompt: 'review PR',
						repo: 'owner/repo',
						poll_minutes: 10,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueGitHubPoller).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: 'github.pull_request',
					repo: 'owner/repo',
					pollMinutes: 10,
					projectRoot: '/projects/test',
					triggerName: 'pr-watcher',
					subscriptionId: 'session-1:pr-watcher',
				})
			);

			engine.stop();
		});

		it('github.issue subscription creates a GitHub poller', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'issue-watcher',
						event: 'github.issue',
						enabled: true,
						prompt: 'triage issue',
						repo: 'owner/repo',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueGitHubPoller).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: 'github.issue',
					pollMinutes: 5, // default
					triggerName: 'issue-watcher',
					subscriptionId: 'session-1:issue-watcher',
				})
			);

			engine.stop();
		});

		it('cleanup function is called on session teardown', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'pr-watcher',
						event: 'github.pull_request',
						enabled: true,
						prompt: 'review',
						repo: 'owner/repo',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			engine.removeSession('session-1');

			expect(gitHubPollerCleanup).toHaveBeenCalled();
		});

		it('passes gh_state to GitHub poller config', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'merged-prs',
						event: 'github.pull_request',
						enabled: true,
						prompt: 'review merged PR',
						gh_state: 'merged',
						repo: 'owner/repo',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueGitHubPoller).toHaveBeenCalledWith(
				expect.objectContaining({
					eventType: 'github.pull_request',
					ghState: 'merged',
					triggerName: 'merged-prs',
				})
			);

			engine.stop();
		});

		it('disabled github subscription is skipped', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'pr-watcher',
						event: 'github.pull_request',
						enabled: false,
						prompt: 'review',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueGitHubPoller).not.toHaveBeenCalled();

			engine.stop();
		});
	});

	describe('task.pending subscriptions', () => {
		it('creates a task scanner with correct config', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'task-queue',
						event: 'task.pending',
						enabled: true,
						prompt: 'process tasks',
						watch: 'tasks/**/*.md',
						poll_minutes: 2,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueTaskScanner).toHaveBeenCalledWith(
				expect.objectContaining({
					watchGlob: 'tasks/**/*.md',
					pollMinutes: 2,
					projectRoot: '/projects/test',
					triggerName: 'task-queue',
				})
			);

			engine.stop();
		});

		it('defaults poll_minutes to 1 when not specified', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'task-queue',
						event: 'task.pending',
						enabled: true,
						prompt: 'process tasks',
						watch: 'tasks/**/*.md',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueTaskScanner).toHaveBeenCalledWith(
				expect.objectContaining({
					pollMinutes: 1,
				})
			);

			engine.stop();
		});

		it('cleanup function is called on session teardown', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'task-queue',
						event: 'task.pending',
						enabled: true,
						prompt: 'process tasks',
						watch: 'tasks/**/*.md',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			engine.removeSession('session-1');

			expect(taskScannerCleanup).toHaveBeenCalled();
		});

		it('disabled task.pending subscription is skipped', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'task-queue',
						event: 'task.pending',
						enabled: false,
						prompt: 'process tasks',
						watch: 'tasks/**/*.md',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const engine = new CueEngine(createMockDeps());
			await engine.start();

			expect(mockCreateCueTaskScanner).not.toHaveBeenCalled();

			engine.stop();
		});
	});

	describe('getStatus', () => {
		it('returns correct status for active sessions', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
					{
						name: 'disabled',
						event: 'time.heartbeat',
						enabled: false,
						prompt: 'noop',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].sessionId).toBe('session-1');
			expect(status[0].sessionName).toBe('Test Session');
			expect(status[0].subscriptionCount).toBe(1); // Only enabled ones
			expect(status[0].enabled).toBe(true);

			engine.stop();
		});

		it('returns sessions with cue configs when engine is disabled', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			// Engine never started - getStatus should still find configs on disk

			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].sessionId).toBe('session-1');
			expect(status[0].sessionName).toBe('Test Session');
			expect(status[0].enabled).toBe(false);
			expect(status[0].subscriptionCount).toBe(1);
			expect(status[0].activeRuns).toBe(0);
		});

		it('returns sessions with enabled=false after engine is stopped', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// While running, enabled is true
			expect(engine.getStatus()[0].enabled).toBe(true);

			engine.stop();

			// After stopping, sessions should still appear but with enabled=false
			const status = engine.getStatus();
			expect(status).toHaveLength(1);
			expect(status[0].enabled).toBe(false);
		});
	});

	describe('output_prompt execution', () => {
		it('executes output prompt after successful main task', async () => {
			const mainResult: CueRunResult = {
				runId: 'run-1',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'timer',
				event: {} as CueEvent,
				status: 'completed',
				stdout: 'main task output',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const outputResult: CueRunResult = {
				...mainResult,
				runId: 'run-2',
				stdout: 'formatted output for downstream',
			};
			const onCueRun = vi
				.fn()
				.mockResolvedValueOnce(mainResult)
				.mockResolvedValueOnce(outputResult);

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format results',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			// onCueRun called twice: main task + output prompt
			expect(onCueRun).toHaveBeenCalledTimes(2);

			// First call is the main prompt
			expect(onCueRun.mock.calls[0][0].prompt).toBe('do work');

			// Second call is the output prompt with context appended
			expect(onCueRun.mock.calls[1][0].prompt).toContain('format results');
			expect(onCueRun.mock.calls[1][0].prompt).toContain('main task output');

			// Activity log should have the output prompt's stdout
			const log = engine.getActivityLog();
			expect(log[0].stdout).toBe('formatted output for downstream');

			engine.stop();
		});

		it('skips output prompt when main task fails', async () => {
			const failedResult: CueRunResult = {
				runId: 'run-1',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'timer',
				event: {} as CueEvent,
				status: 'failed',
				stdout: '',
				stderr: 'error',
				exitCode: 1,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const onCueRun = vi.fn().mockResolvedValue(failedResult);

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format results',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			// Only called once - output prompt skipped
			expect(onCueRun).toHaveBeenCalledTimes(1);

			engine.stop();
		});

		it('falls back to main output when output prompt fails', async () => {
			const mainResult: CueRunResult = {
				runId: 'run-1',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'timer',
				event: {} as CueEvent,
				status: 'completed',
				stdout: 'main task output',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const failedOutputResult: CueRunResult = {
				...mainResult,
				runId: 'run-2',
				status: 'failed',
				stdout: '',
				stderr: 'output prompt error',
			};
			const onCueRun = vi
				.fn()
				.mockResolvedValueOnce(mainResult)
				.mockResolvedValueOnce(failedOutputResult);

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format results',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			// Both calls made
			expect(onCueRun).toHaveBeenCalledTimes(2);

			// Activity log should retain main task output (fallback)
			const log = engine.getActivityLog();
			expect(log[0].stdout).toBe('main task output');

			engine.stop();
		});

		it('does not execute output prompt when none is configured', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			// Only one call - no output prompt
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			engine.stop();
		});
	});

	describe('getGraphData', () => {
		it('returns graph data for active sessions', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const graph = engine.getGraphData();
			expect(graph).toHaveLength(1);
			expect(graph[0].sessionId).toBe('session-1');
			expect(graph[0].subscriptions).toHaveLength(1);

			engine.stop();
		});

		it('returns graph data from disk configs when engine is disabled', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			// Never started

			const graph = engine.getGraphData();
			expect(graph).toHaveLength(1);
			expect(graph[0].sessionId).toBe('session-1');
			expect(graph[0].sessionName).toBe('Test Session');
			expect(graph[0].subscriptions).toHaveLength(1);
		});

		it('returns graph data after engine is stopped', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			engine.stop();

			const graph = engine.getGraphData();
			expect(graph).toHaveLength(1);
			expect(graph[0].sessionId).toBe('session-1');
		});

		it('filters out subscriptions whose agent_id targets a different session', async () => {
			// getGraphData reports only subscriptions that belong to each session
			// (agent_id matches, or agent_id absent) so the pipeline editor never
			// sees a subscription under an unrelated session.
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'step-a',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do A',
						interval_minutes: 5,
					},
					{
						name: 'step-b',
						event: 'agent.completed',
						enabled: true,
						prompt: 'do B',
						agent_id: 'other-session-99',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const graph = engine.getGraphData();
			expect(graph).toHaveLength(1);
			// Only step-a (no agent_id, so unbound) is reported - step-b targets a
			// different session.
			expect(graph[0].subscriptions.map((s) => s.name)).toEqual(['step-a']);

			engine.stop();
		});

		it('filters foreign-agent_id subscriptions when loading from disk (engine disabled)', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'trigger',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'start',
						interval_minutes: 10,
					},
					{
						name: 'downstream',
						event: 'agent.completed',
						enabled: true,
						prompt: 'continue',
						agent_id: 'closed-agent-id',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			// Engine never started - simulates disabled path

			const graph = engine.getGraphData();
			expect(graph).toHaveLength(1);
			// Only `trigger` (unbound) is reported - `downstream` is bound to a
			// session that doesn't exist in this view.
			expect(graph[0].subscriptions.map((s) => s.name)).toEqual(['trigger']);
		});

		it('scopes subscriptions to their owning session when multiple sessions share a config', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'step-a',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do A',
						interval_minutes: 5,
						agent_id: 'session-1',
					},
					{
						name: 'step-b',
						event: 'agent.completed',
						enabled: true,
						prompt: 'do B',
						agent_id: 'session-2',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const session1 = createMockSession({ id: 'session-1', name: 'Agent A' });
			const session2 = createMockSession({ id: 'session-2', name: 'Agent B' });
			const deps = createMockDeps({
				getSessions: vi.fn(() => [session1, session2]),
			});
			const engine = new CueEngine(deps);
			await engine.start();

			const graph = engine.getGraphData();
			expect(graph).toHaveLength(2);
			// Each session reports only its own subscriptions (agent_id match).
			const byId = new Map(graph.map((g) => [g.sessionId, g]));
			expect(byId.get('session-1')!.subscriptions.map((s) => s.name)).toEqual(['step-a']);
			expect(byId.get('session-2')!.subscriptions.map((s) => s.name)).toEqual(['step-b']);

			engine.stop();
		});
	});

	describe('calculateNextScheduledTime', () => {
		it('returns null for empty times array', async () => {
			expect(calculateNextScheduledTime([])).toBeNull();
		});

		it('returns next occurrence today if time is ahead', async () => {
			// Monday 2026-03-09 at 08:00
			vi.setSystemTime(new Date('2026-03-09T08:00:00'));
			const result = calculateNextScheduledTime(['09:00']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			expect(date.getHours()).toBe(9);
			expect(date.getMinutes()).toBe(0);
			expect(date.getDate()).toBe(9); // same day
		});

		it('returns next occurrence tomorrow if time has passed', async () => {
			// Monday 2026-03-09 at 10:00
			vi.setSystemTime(new Date('2026-03-09T10:00:00'));
			const result = calculateNextScheduledTime(['09:00']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			expect(date.getHours()).toBe(9);
			expect(date.getMinutes()).toBe(0);
			expect(date.getDate()).toBe(10); // next day
		});

		it('picks earliest matching time', async () => {
			// Monday 2026-03-09 at 08:00
			vi.setSystemTime(new Date('2026-03-09T08:00:00'));
			const result = calculateNextScheduledTime(['14:00', '09:00']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			expect(date.getHours()).toBe(9);
			expect(date.getMinutes()).toBe(0);
		});

		it('respects days filter - skips non-matching days', async () => {
			// Monday 2026-03-09 at 10:00
			vi.setSystemTime(new Date('2026-03-09T10:00:00'));
			const result = calculateNextScheduledTime(['09:00'], ['wed']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			// Wednesday is 2026-03-11
			expect(date.getDay()).toBe(3); // Wednesday
			expect(date.getHours()).toBe(9);
		});

		it('returns null for invalid time strings', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:00:00'));
			const result = calculateNextScheduledTime(['25:99']);
			// Out-of-bounds hour (25) and minute (99) must be rejected - the function
			// validates bounds before calling setHours, so no Date rollover occurs.
			expect(result).toBeNull();
		});

		it('handles midnight crossing', async () => {
			// Monday 2026-03-09 at 23:30
			vi.setSystemTime(new Date('2026-03-09T23:30:00'));
			const result = calculateNextScheduledTime(['00:15']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			expect(date.getDate()).toBe(10); // next day
			expect(date.getHours()).toBe(0);
			expect(date.getMinutes()).toBe(15);
		});

		it('handles all days when no days filter provided', async () => {
			// Monday 2026-03-09 at 08:00
			vi.setSystemTime(new Date('2026-03-09T08:00:00'));
			const result = calculateNextScheduledTime(['09:00']);
			expect(result).not.toBeNull();
			// Should be today since no day restriction
			const date = new Date(result!);
			expect(date.getDate()).toBe(9);
		});

		it('wraps around week boundary', async () => {
			// Saturday 2026-03-14 at 10:00
			vi.setSystemTime(new Date('2026-03-14T10:00:00'));
			const result = calculateNextScheduledTime(['09:00'], ['mon']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			// Next Monday is 2026-03-16
			expect(date.getDay()).toBe(1); // Monday
			expect(date.getDate()).toBe(16);
		});

		// Regression for d85290c51: when a single-day schedule's slot has
		// already passed today, the next occurrence is exactly 7 days out.
		// The original loop bound (`dayOffset < 7`) excluded offset 7 and
		// the function returned null, leaving the schedule silently dead
		// until the user toggled Cue or restarted. The fix bumped the
		// bound to `<= 7` so weekly schedules always resolve.
		it("resolves to same day next week when today's slot has passed", async () => {
			// Monday 2026-03-09 at 09:01 - schedule for Monday 09:00 has
			// already passed by one minute. Without the fix, this returned null.
			vi.setSystemTime(new Date('2026-03-09T09:01:00'));
			const result = calculateNextScheduledTime(['09:00'], ['mon']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			expect(date.getDay()).toBe(1); // Monday
			// Next Monday is 2026-03-16 - exactly 7 days later
			expect(date.getDate()).toBe(16);
			expect(date.getHours()).toBe(9);
			expect(date.getMinutes()).toBe(0);
		});

		it('resolves to same day next week with multi-day filter when today is the only matching day past its slot', async () => {
			// Wednesday 2026-03-11 at 23:59 - schedule fires Wed/Fri at 09:00.
			// Wednesday's slot is past, Friday is offset 2 → that's the next
			// fire, NOT next Wednesday. Verifies the picks-earliest semantic
			// still holds with the extended bound.
			vi.setSystemTime(new Date('2026-03-11T23:59:00'));
			const result = calculateNextScheduledTime(['09:00'], ['wed', 'fri']);
			expect(result).not.toBeNull();
			const date = new Date(result!);
			expect(date.getDay()).toBe(5); // Friday
			expect(date.getDate()).toBe(13);
		});
	});

	describe('time.scheduled subscriptions', () => {
		it('fires when current time matches schedule_times', async () => {
			// Set to Monday 2026-03-09 at 08:59:00 - interval fires at 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'daily-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'run daily check',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Advance past the 60s check interval - time becomes 09:00
			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					sessionId: 'session-1',
					prompt: 'run daily check',
					subscriptionName: 'daily-check',
					event: expect.objectContaining({
						type: 'time.scheduled',
					}),
				})
			);

			engine.stop();
		});

		it('does not fire when current time does not match', async () => {
			// Set to Monday 2026-03-09 at 09:01:30 - neither the immediate check nor
			// the first interval tick (at 09:02:30) matches the '09:00' schedule slot.
			vi.setSystemTime(new Date('2026-03-09T09:01:30'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'daily-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'run daily check',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).not.toHaveBeenCalled();

			engine.stop();
		});

		it('respects schedule_days filter - skips non-matching days', async () => {
			// Saturday 2026-03-14 at 08:59:00 - interval fires at 09:00
			vi.setSystemTime(new Date('2026-03-14T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'weekday-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'run weekday check',
						schedule_times: ['09:00'],
						schedule_days: ['mon', 'tue', 'wed', 'thu', 'fri'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).not.toHaveBeenCalled();

			engine.stop();
		});

		it('fires when day matches schedule_days', async () => {
			// Monday 2026-03-09 at 08:59:00 - interval fires at 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'monday-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'monday task',
						schedule_times: ['09:00'],
						schedule_days: ['mon'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			engine.stop();
		});

		it('skips when schedule_times is empty', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'no-times',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'should not run',
						schedule_times: [],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// No interval should be created, no run triggered
			expect(deps.onCueRun).not.toHaveBeenCalled();

			engine.stop();
		});

		it('does not fire when engine is disabled', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'daily-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'run check',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			engine.stop(); // Disable

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).not.toHaveBeenCalled();
		});

		it('applies filter before firing', async () => {
			// Monday at 08:59 - fires at 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'filtered-schedule',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'filtered task',
						schedule_times: ['09:00'],
						filter: { matched_day: 'tue' }, // Won't match - today is Monday
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).not.toHaveBeenCalled();
			expect(deps.onLog).toHaveBeenCalledWith('cue', expect.stringContaining('filter not matched'));

			engine.stop();
		});

		it('event payload includes matched_time and matched_day', async () => {
			// Monday at 08:59 - fires at 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'payload-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'check payload',
						schedule_times: ['09:00'],
						schedule_days: ['mon'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					event: expect.objectContaining({
						type: 'time.scheduled',
						triggerName: 'payload-check',
						payload: expect.objectContaining({
							matched_time: '09:00',
							matched_day: 'mon',
							schedule_times: ['09:00'],
							schedule_days: ['mon'],
						}),
					}),
				})
			);

			engine.stop();
		});

		it('tracks nextTriggers via calculateNextScheduledTime', async () => {
			// Monday 2026-03-09 at 08:00 - next trigger should be 09:00 today
			vi.setSystemTime(new Date('2026-03-09T08:00:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'tracked-schedule',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'check',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const status = engine.getStatus();
			const sessionStatus = status.find((s) => s.sessionId === 'session-1');
			expect(sessionStatus).toBeDefined();
			expect(sessionStatus!.subscriptionCount).toBe(1);
			expect(sessionStatus!.nextTrigger).toBeDefined();

			engine.stop();
		});

		it('refreshes nextTriggers after time.scheduled fires', async () => {
			// Monday 2026-03-09 at 08:59 - next trigger should be 09:00 today
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'refresh-schedule',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'check',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const statusBefore = engine.getStatus();
			const subBefore = statusBefore.find((s) => s.sessionId === 'session-1');
			const nextBefore = subBefore!.nextTrigger!;
			// nextTrigger should be pointing at 09:00 today (ISO string)
			const nextBeforeDate = new Date(nextBefore);
			expect(nextBeforeDate.getHours()).toBe(9);
			expect(nextBeforeDate.getMinutes()).toBe(0);

			// Advance to 09:00 - the subscription fires
			vi.advanceTimersByTime(60_000);
			await vi.advanceTimersByTimeAsync(10);

			// After firing, nextTrigger should have advanced to a future time (tomorrow 09:00)
			const statusAfter = engine.getStatus();
			const subAfter = statusAfter.find((s) => s.sessionId === 'session-1');
			expect(subAfter!.nextTrigger).toBeDefined();
			expect(new Date(subAfter!.nextTrigger!).getTime()).toBeGreaterThan(nextBeforeDate.getTime());

			engine.stop();
		});

		it('uses hydrated prompt content from materialized config', async () => {
			// Monday at 08:59 - fires at 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			// As of the Phase 2 cleanup, prompt_file no longer exists on the runtime
			// CueSubscription contract - the normalizer resolves it into `prompt` at
			// load time. This test confirms that hydrated content flows through to
			// onCueRun unchanged.
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'file-prompt',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'hydrated prompt content',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					prompt: 'hydrated prompt content',
				})
			);

			engine.stop();
		});

		it('passes output_prompt through', async () => {
			// Monday at 08:59 - fires at 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'with-output',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'main task',
						output_prompt: 'summarize results',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			let runCount = 0;
			const deps = createMockDeps({
				onCueRun: vi.fn(async (request) => {
					runCount++;
					return {
						runId: `run-${runCount}`,
						sessionId: 'session-1',
						sessionName: 'Test Session',
						subscriptionName: request.subscriptionName,
						event: request.event,
						status: 'completed' as const,
						stdout: 'task output',
						stderr: '',
						exitCode: 0,
						durationMs: 100,
						startedAt: new Date().toISOString(),
						endedAt: new Date().toISOString(),
					};
				}),
			});

			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(60_000);

			// Main run + output prompt run = 2 calls
			expect(deps.onCueRun).toHaveBeenCalledTimes(2);
			// Second call should be the output prompt
			expect(deps.onCueRun).toHaveBeenLastCalledWith(
				expect.objectContaining({
					prompt: expect.stringContaining('summarize results'),
				})
			);

			engine.stop();
		});

		it('clears timers on stop', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:00:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer-cleanup',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'test',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			engine.stop();

			// After stop, advancing to 08:59 then 60s more = 09:00
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));
			vi.advanceTimersByTime(60_000);

			expect(deps.onCueRun).not.toHaveBeenCalled();
		});

		it('skips disabled subscriptions', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'disabled-schedule',
						event: 'time.scheduled',
						enabled: false,
						prompt: 'should not run',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.advanceTimersByTime(60_000);

			expect(deps.onCueRun).not.toHaveBeenCalled();

			engine.stop();
		});

		it('does not double-fire when config is refreshed within the same minute', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'morning-check',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'Run morning check',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const session = createMockSession();
			const deps = createMockDeps({ getSessions: vi.fn(() => [session]) });
			const engine = new CueEngine(deps);
			await engine.start();

			// Advance to 09:00 - should fire once
			vi.advanceTimersByTime(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// Simulate config refresh within the same minute (e.g., YAML hot reload)
			{
				const refresh = engine.refreshSession(session.id, session.projectRoot);
				await vi.advanceTimersByTimeAsync(450);
				await refresh;
			}

			// The new timer fires again in the same 09:00 minute - should NOT double-fire
			vi.advanceTimersByTime(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			engine.stop();
		});

		it('fires the next-minute schedule after refresh and prunes older dedup keys', async () => {
			vi.setSystemTime(new Date('2026-03-09T09:00:00'));
			mockLoadCueConfig.mockReturnValue(
				createMockConfig({
					subscriptions: [
						{
							name: 'two-minutes',
							event: 'time.scheduled',
							prompt: 'Run',
							schedule_times: ['09:00', '09:01'],
						},
					],
				})
			);
			const session = createMockSession();
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);
			await engine.refreshSession(session.id, session.projectRoot);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(60_000);
			// If 09:00 survived the non-matching 09:02 tick, this would return false.
			expect((engine as any).registry.markScheduledFired(session.id, 'two-minutes', '09:00')).toBe(
				true
			);
			engine.stop();
		});

		it('fires again in a new minute after the guard key is evicted', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'multi-time',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'Run',
						schedule_times: ['09:00', '09:02'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Advance to 09:00 - fires
			await vi.advanceTimersByTimeAsync(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// 09:01 - no match, stale key for 09:00 is evicted
			await vi.advanceTimersByTimeAsync(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// 09:02 - fires for the second scheduled time
			await vi.advanceTimersByTimeAsync(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(2);

			engine.stop();
		});

		it('clears scheduled fired keys when engine is stopped and restarted', async () => {
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'restart-test',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'Run',
						schedule_times: ['09:00'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);

			// First start: fire at 09:00
			await engine.start();
			vi.advanceTimersByTime(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// Stop and restart - keys should be cleared
			engine.stop();
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));
			await engine.start();
			vi.advanceTimersByTime(60_000);

			// Should fire again because the engine was stopped (keys cleared)
			expect(deps.onCueRun).toHaveBeenCalledTimes(2);

			engine.stop();
		});
	});

	describe('output prompt separate runId (Fix 5)', () => {
		it('output prompt uses a different runId from main run', async () => {
			const mainResult: CueRunResult = {
				runId: 'run-main',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'timer',
				event: {} as CueEvent,
				status: 'completed',
				stdout: 'main output',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const outputResult: CueRunResult = {
				...mainResult,
				runId: 'run-output',
				stdout: 'formatted output',
			};
			const onCueRun = vi
				.fn()
				.mockResolvedValueOnce(mainResult)
				.mockResolvedValueOnce(outputResult);

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format results',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			expect(onCueRun).toHaveBeenCalledTimes(2);
			const firstRunId = onCueRun.mock.calls[0][0].runId;
			const secondRunId = onCueRun.mock.calls[1][0].runId;
			expect(firstRunId).not.toBe(secondRunId);

			engine.stop();
		});

		it('output prompt timeout falls back to main output', async () => {
			const mainResult: CueRunResult = {
				runId: 'run-main',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'timer',
				event: {} as CueEvent,
				status: 'completed',
				stdout: 'main-output',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const timeoutResult: CueRunResult = {
				...mainResult,
				runId: 'run-output',
				status: 'timeout',
				stdout: '',
			};
			const onCueRun = vi
				.fn()
				.mockResolvedValueOnce(mainResult)
				.mockResolvedValueOnce(timeoutResult);

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format results',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			// Activity log entry should have the main output (fallback)
			const log = engine.getActivityLog();
			expect(log[0].stdout).toBe('main-output');

			engine.stop();
		});

		it('output prompt event includes outputPromptPhase: true', async () => {
			const mainResult: CueRunResult = {
				runId: 'run-main',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'timer',
				event: {} as CueEvent,
				status: 'completed',
				stdout: 'main output',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const outputResult: CueRunResult = {
				...mainResult,
				runId: 'run-output',
				stdout: 'formatted',
			};
			const onCueRun = vi
				.fn()
				.mockResolvedValueOnce(mainResult)
				.mockResolvedValueOnce(outputResult);

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'timer',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format results',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(100);

			expect(onCueRun).toHaveBeenCalledTimes(2);
			const secondCallEvent = onCueRun.mock.calls[1][0].event;
			expect(secondCallEvent.payload.outputPromptPhase).toBe(true);

			engine.stop();
		});

		it('completion chain receives output prompt stdout when successful', async () => {
			// Session A has heartbeat + output_prompt; Session B watches session A via agent.completed
			const sessionA = createMockSession({
				id: 'session-a',
				name: 'Agent A',
				projectRoot: '/proj/a',
			});
			const sessionB = createMockSession({
				id: 'session-b',
				name: 'Agent B',
				projectRoot: '/proj/b',
			});

			const configA = createMockConfig({
				subscriptions: [
					{
						name: 'heartbeat-a',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'do work',
						output_prompt: 'format nicely',
						interval_minutes: 60,
					},
				],
			});
			const configB = createMockConfig({
				subscriptions: [
					{
						name: 'chain-b',
						event: 'agent.completed',
						enabled: true,
						prompt: 'react to A',
						source_session: 'Agent A',
					},
				],
			});

			mockLoadCueConfig.mockImplementation((root: string) => {
				if (root === '/proj/a') return configA;
				if (root === '/proj/b') return configB;
				return null;
			});

			let runCount = 0;
			const onCueRun = vi.fn(async (request: Parameters<CueEngineDeps['onCueRun']>[0]) => {
				runCount++;
				const result: CueRunResult = {
					runId: `run-${runCount}`,
					sessionId: request.sessionId,
					sessionName: request.sessionId === 'session-a' ? 'Agent A' : 'Agent B',
					subscriptionName: request.subscriptionName,
					event: request.event,
					status: 'completed' as const,
					stdout: runCount === 1 ? 'raw' : runCount === 2 ? 'formatted' : 'chain-output',
					stderr: '',
					exitCode: 0,
					durationMs: 100,
					startedAt: new Date().toISOString(),
					endedAt: new Date().toISOString(),
				};
				return result;
			});

			const deps = createMockDeps({
				getSessions: vi.fn(() => [sessionA, sessionB]),
				onCueRun,
			});

			const engine = new CueEngine(deps);
			await engine.start();

			// Let the heartbeat fire (immediate) + output prompt + completion chain
			await vi.advanceTimersByTimeAsync(100);

			// Session B's agent.completed event should have sourceOutput from the output prompt (formatted)
			const chainCall = (onCueRun as ReturnType<typeof vi.fn>).mock.calls.find(
				(call: unknown[]) =>
					(call[0] as { subscriptionName: string }).subscriptionName === 'chain-b'
			);
			expect(chainCall).toBeDefined();
			expect((chainCall![0] as { event: CueEvent }).event.payload.sourceOutput).toContain(
				'formatted'
			);

			engine.stop();
		});
	});

	describe('configuration hotloading', () => {
		it('new subscription fires after hot reload', async () => {
			const config1 = createMockConfig({
				subscriptions: [
					{
						name: 'heartbeat-1',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'first',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config1);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);

			// Capture the watchCueYaml onChange callback
			let capturedOnChange: (() => void) | undefined;
			mockWatchCueYaml.mockImplementation((_root: string, cb: () => void) => {
				capturedOnChange = cb;
				return vi.fn();
			});

			await engine.start();
			await vi.advanceTimersByTimeAsync(0);
			vi.clearAllMocks();

			// Update config to have 2 subscriptions
			const config2 = createMockConfig({
				subscriptions: [
					{
						name: 'heartbeat-1',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'first',
						interval_minutes: 60,
					},
					{
						name: 'heartbeat-2',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'second',
						interval_minutes: 60,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config2);

			// Invoke onChange to trigger hot reload
			expect(capturedOnChange).toBeDefined();
			capturedOnChange!();

			// Both heartbeats fire immediately on setup
			await vi.advanceTimersByTimeAsync(0);
			expect(deps.onCueRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'second' }));

			engine.stop();
		});

		it('removed subscription stops after hot reload', async () => {
			const config1 = createMockConfig({
				subscriptions: [
					{
						name: 'heartbeat-1',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'first',
						interval_minutes: 5,
					},
					{
						name: 'heartbeat-2',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'second',
						interval_minutes: 10,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config1);
			const deps = createMockDeps();

			let capturedOnChange: (() => void) | undefined;
			mockWatchCueYaml.mockImplementation((_root: string, cb: () => void) => {
				capturedOnChange = cb;
				return vi.fn();
			});

			const engine = new CueEngine(deps);
			await engine.start();
			await vi.advanceTimersByTimeAsync(0);
			vi.clearAllMocks();

			// Reload with only heartbeat-1
			const config2 = createMockConfig({
				subscriptions: [
					{
						name: 'heartbeat-1',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'first',
						interval_minutes: 5,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config2);
			capturedOnChange!();

			await vi.advanceTimersByTimeAsync(0);
			vi.clearAllMocks();

			// Advance 5 minutes - only heartbeat-1 should fire
			await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);
			expect(deps.onCueRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'first' }));

			engine.stop();
		});

		it('YAML deletion tears down session', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'heartbeat',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 60,
					},
				],
			});

			let capturedOnChange: (() => void) | undefined;
			mockWatchCueYaml.mockImplementation((_root: string, cb: () => void) => {
				capturedOnChange = cb;
				return vi.fn();
			});

			mockLoadCueConfig.mockReturnValueOnce(config);
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();
			await vi.advanceTimersByTimeAsync(0);

			// Reload returns null (YAML deleted)
			mockLoadCueConfig.mockReturnValue(null);
			capturedOnChange!();

			await vi.advanceTimersByTimeAsync(450);

			// Session state should be removed
			expect(engine.getStatus()).toHaveLength(0);
			// Should log config removed
			expect(deps.onLog).toHaveBeenCalledWith(
				'cue',
				expect.stringContaining('Config removed'),
				expect.objectContaining({ type: 'configRemoved' })
			);

			engine.stop();
		});

		it('fires the next scheduled minute after a refresh without repeating the current minute', async () => {
			// Start at 08:59 - 1 minute before the scheduled time
			vi.setSystemTime(new Date('2026-03-09T08:59:00'));

			const config = createMockConfig({
				subscriptions: [
					{
						name: 'schedule-test',
						event: 'time.scheduled',
						enabled: true,
						prompt: 'scheduled task',
						schedule_times: ['09:00', '09:01'],
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			let capturedOnChange: (() => void) | undefined;
			mockWatchCueYaml.mockImplementation((_root: string, cb: () => void) => {
				capturedOnChange = cb;
				return vi.fn();
			});

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			// Advance to 09:00 - should fire
			await vi.advanceTimersByTimeAsync(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// Reloading in the current minute must not dispatch it again.
			capturedOnChange!();
			await vi.advanceTimersByTimeAsync(0);
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);

			// A genuinely new scheduled minute still dispatches after the reload.
			await vi.advanceTimersByTimeAsync(60_000);
			expect(deps.onCueRun).toHaveBeenCalledTimes(2);

			engine.stop();
		});

		it('changed max_concurrent applies to next drain', async () => {
			const config1 = createMockConfig({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 1,
					queue_size: 10,
				},
				subscriptions: [
					{
						name: 'heartbeat',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 1,
					},
				],
			});

			let capturedOnChange: (() => void) | undefined;
			mockWatchCueYaml.mockImplementation((_root: string, cb: () => void) => {
				capturedOnChange = cb;
				return vi.fn();
			});

			// First run never resolves to keep the slot occupied
			let resolveFirstRun: ((result: CueRunResult) => void) | undefined;
			const firstRunPromise = new Promise<CueRunResult>((resolve) => {
				resolveFirstRun = resolve;
			});
			const subsequentResult: CueRunResult = {
				runId: 'run-sub',
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'heartbeat',
				event: {} as CueEvent,
				status: 'completed',
				stdout: 'output',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			};
			const onCueRun = vi
				.fn()
				.mockReturnValueOnce(firstRunPromise)
				.mockResolvedValue(subsequentResult);

			mockLoadCueConfig.mockReturnValue(config1);
			const deps = createMockDeps({ onCueRun });
			const engine = new CueEngine(deps);
			await engine.start();

			// First heartbeat fires immediately, occupying the single slot
			await vi.advanceTimersByTimeAsync(0);
			expect(onCueRun).toHaveBeenCalledTimes(1);

			// Advance 1 minute - second heartbeat queued (max_concurrent=1, slot occupied)
			await vi.advanceTimersByTimeAsync(60_000);

			// Reload with max_concurrent=2
			const config2 = createMockConfig({
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 2,
					queue_size: 10,
				},
				subscriptions: [
					{
						name: 'heartbeat',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'test',
						interval_minutes: 1,
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config2);
			capturedOnChange!();

			// The config reload tears down and reinitializes - the immediate heartbeat fires again
			// With max_concurrent=2, the new heartbeat can dispatch immediately
			await vi.advanceTimersByTimeAsync(0);

			// Resolve the first run to free the slot
			resolveFirstRun!({
				...subsequentResult,
				runId: 'run-1',
			});
			await vi.advanceTimersByTimeAsync(0);

			// After reload with max_concurrent=2, at least one additional run should have dispatched
			expect(onCueRun.mock.calls.length).toBeGreaterThanOrEqual(2);

			engine.stop();
		});
	});

	describe('prompt file existence warning (Fix 7)', () => {
		// The warning now originates inside materializeCueConfig() and flows through
		// loadCueConfigDetailed().warnings, which session-runtime-service forwards to
		// the logger. These tests inject the warning directly via the detailed mock to
		// verify the integration path: loader warnings → engine logger.
		it('logs a structured health warning when prompt_file is set but prompt is empty', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'missing-file-sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: '',
						interval_minutes: 60,
					},
				],
			});
			const warning =
				'"missing-file-sub" has prompt_file "missing.md" but the file was not found - subscription will fail on trigger';
			mockLoadCueConfigDetailed.mockReturnValue({
				ok: true,
				config,
				warnings: [warning],
				healthWarnings: [{ warningIndex: 0 }],
			});
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const message = `[CUE] ${warning}`;
			expect(deps.onLog).toHaveBeenCalledWith('warn', message, {
				type: 'triggerHealthWarning',
				sessionId: 'session-1',
				message,
			});

			engine.stop();
		});

		it('does not warn when prompt_file is set and prompt is populated', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'valid-file-sub',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'content from file',
						interval_minutes: 60,
					},
				],
			});
			// No warnings - the loader successfully resolved the prompt file content.
			mockLoadCueConfigDetailed.mockReturnValue({
				ok: true,
				config,
				warnings: [],
			});
			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const warnCalls = (deps.onLog as ReturnType<typeof vi.fn>).mock.calls.filter(
				(call: unknown[]) =>
					call[0] === 'warn' && typeof call[1] === 'string' && call[1].includes('prompt_file')
			);
			expect(warnCalls).toHaveLength(0);

			engine.stop();
		});
	});

	describe('triggerSubscription with sourceAgentId', () => {
		it('should include sourceAgentId in the event payload', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'test-sub',
						event: 'cli.trigger',
						enabled: true,
						prompt: 'Do the thing',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const result = engine.triggerSubscription('test-sub', undefined, 'agent-xyz-123');
			expect(result).toBe(true);

			// Verify the event passed to onCueRun contains sourceAgentId in payload
			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					event: expect.objectContaining({
						payload: expect.objectContaining({
							manual: true,
							sourceAgentId: 'agent-xyz-123',
						}),
					}),
				})
			);

			engine.stop();
		});

		it('should not include sourceAgentId in event payload when not provided', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'test-sub',
						event: 'cli.trigger',
						enabled: true,
						prompt: 'Do the thing',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			engine.triggerSubscription('test-sub');

			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					event: expect.objectContaining({
						payload: expect.objectContaining({
							manual: true,
						}),
					}),
				})
			);
			// Verify sourceAgentId is NOT in the payload
			const callArgs = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(callArgs.event.payload).not.toHaveProperty('sourceAgentId');

			engine.stop();
		});

		it('should include both sourceAgentId and cliPrompt in event payload', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'test-sub',
						event: 'cli.trigger',
						enabled: true,
						prompt: 'Default prompt',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			engine.triggerSubscription('test-sub', 'override prompt', 'agent-abc');

			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					event: expect.objectContaining({
						payload: expect.objectContaining({
							manual: true,
							sourceAgentId: 'agent-abc',
							cliPrompt: 'override prompt',
						}),
					}),
				})
			);

			engine.stop();
		});

		it('should return false when subscription is not found', async () => {
			const config = createMockConfig({ subscriptions: [] });
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const result = engine.triggerSubscription('nonexistent', undefined, 'agent-xyz');
			expect(result).toBe(false);
			expect(deps.onCueRun).not.toHaveBeenCalled();

			engine.stop();
		});
	});

	describe('triggerSubscription enriches task.pending payload (issue #1151)', () => {
		it('scans the watched file and populates task variables on manual trigger', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'research queue',
						event: 'task.pending',
						watch: 'research.md',
						enabled: true,
						prompt: 'Process {{CUE_TASK_LIST}}',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			mockScanTaskFilesNow.mockReturnValue([
				{
					relPath: 'research.md',
					absPath: '/projects/test/research.md',
					content: '- [ ] write the report\n',
					tasks: [{ line: 1, text: 'write the report' }],
				},
			]);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			const result = engine.triggerSubscription('research queue');
			expect(result).toBe(true);

			// Scanned against the owning session's project root + the sub's glob.
			expect(mockScanTaskFilesNow).toHaveBeenCalledWith('/projects/test', 'research.md');

			// The dispatched event now carries the real task payload, so the
			// {{CUE_TASK_*}} variables resolve instead of rendering empty.
			expect(deps.onCueRun).toHaveBeenCalledWith(
				expect.objectContaining({
					event: expect.objectContaining({
						payload: expect.objectContaining({
							manual: true,
							taskCount: 1,
							taskList: 'L1: write the report',
							filename: 'research.md',
							path: '/projects/test/research.md',
						}),
					}),
				})
			);

			engine.stop();
		});

		it('leaves the payload unenriched when no watched file has pending tasks', async () => {
			const config = createMockConfig({
				subscriptions: [
					{
						name: 'research queue',
						event: 'task.pending',
						watch: 'research.md',
						enabled: true,
						prompt: 'Process tasks',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);
			mockScanTaskFilesNow.mockReturnValue([]);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			engine.triggerSubscription('research queue');

			const callArgs = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls[0][0];
			expect(callArgs.event.payload).toMatchObject({ manual: true });
			expect(callArgs.event.payload).not.toHaveProperty('taskCount');

			engine.stop();
		});
	});

	describe('triggerSubscription fires sibling branch group', () => {
		// Regression guard for the per-branch fan-out shape (two parallel
		// subs sharing one trigger). A natural scheduled tick fires every
		// armed sub; manual trigger must match that so the editor Play
		// button runs both branches in one click, not just the one whose
		// name happens to be bound to the trigger node.
		//
		// Each config raises `max_concurrent` so the run manager dispatches
		// all siblings immediately instead of queueing the tail. The queued
		// case is still correct (queued runs execute when a slot frees) but
		// would make the assertions flaky on call-count timing.
		const CONCURRENT_SETTINGS = {
			timeout_minutes: 30,
			timeout_on_fail: 'break' as const,
			max_concurrent: 4,
			queue_size: 10,
		};

		it('fires every branch sub sharing pipeline_name + event config when exact name matches', async () => {
			const config = createMockConfig({
				settings: CONCURRENT_SETTINGS,
				subscriptions: [
					{
						name: 'Pipeline 1-cmd-a',
						event: 'time.scheduled',
						enabled: true,
						prompt: './script1.sh',
						action: 'command',
						command: { mode: 'shell', shell: './script1.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
					{
						name: 'Pipeline 1-cmd-b',
						event: 'time.scheduled',
						enabled: true,
						prompt: './script2.sh',
						action: 'command',
						command: { mode: 'shell', shell: './script2.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			const result = engine.triggerSubscription('Pipeline 1-cmd-a');

			expect(result).toBe(true);
			const names = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls
				.map((c) => c[0].subscriptionName)
				.sort();
			expect(names).toEqual(['Pipeline 1-cmd-a', 'Pipeline 1-cmd-b']);

			engine.stop();
		});

		it('falls back to pipeline_name when no sub has that exact name', async () => {
			// Pipeline-editor Play-button case: a freshly-rebuilt trigger node
			// that hasn't been reloaded from YAML carries only the pipeline
			// name. No sub is named "Pipeline 1" exactly in the per-branch
			// emission, but the fallback resolves to the pipeline's initial-
			// trigger subs and fires them all.
			const config = createMockConfig({
				settings: CONCURRENT_SETTINGS,
				subscriptions: [
					{
						name: 'Pipeline 1-cmd-a',
						event: 'time.scheduled',
						enabled: true,
						prompt: './a.sh',
						action: 'command',
						command: { mode: 'shell', shell: './a.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
					{
						name: 'Pipeline 1-cmd-b',
						event: 'time.scheduled',
						enabled: true,
						prompt: './b.sh',
						action: 'command',
						command: { mode: 'shell', shell: './b.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			const result = engine.triggerSubscription('Pipeline 1');

			expect(result).toBe(true);
			const names = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls
				.map((c) => c[0].subscriptionName)
				.sort();
			expect(names).toEqual(['Pipeline 1-cmd-a', 'Pipeline 1-cmd-b']);

			engine.stop();
		});

		it('does NOT fire chain subs (agent.completed) even if they share pipeline_name', async () => {
			// Chain subs exist for every non-initial node in a pipeline.
			// They must only fire on their upstream's completion, not on a
			// manual pipeline trigger - otherwise a chain would dispatch
			// with no upstream output and run its downstream agent blindly.
			const config = createMockConfig({
				settings: CONCURRENT_SETTINGS,
				subscriptions: [
					{
						name: 'Pipeline 1-cmd-a',
						event: 'time.scheduled',
						enabled: true,
						prompt: './a.sh',
						action: 'command',
						command: { mode: 'shell', shell: './a.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
					{
						name: 'Pipeline 1-chain-1',
						event: 'agent.completed',
						enabled: true,
						prompt: 'run agent',
						source_session: 'agent-a',
						pipeline_name: 'Pipeline 1',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			const result = engine.triggerSubscription('Pipeline 1');

			expect(result).toBe(true);
			const names = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls.map(
				(c) => c[0].subscriptionName
			);
			expect(names).toEqual(['Pipeline 1-cmd-a']);
			expect(names).not.toContain('Pipeline 1-chain-1');

			engine.stop();
		});

		it('fires only the anchor (not the group) when promptOverride is provided', async () => {
			// CLI-shaped call: `maestro cue trigger <sub> --prompt "..."` wants
			// exactly that sub to run with the override. Applying the override
			// to sibling branches would surprise the caller.
			const config = createMockConfig({
				settings: CONCURRENT_SETTINGS,
				subscriptions: [
					{
						name: 'Pipeline 1-cmd-a',
						event: 'cli.trigger',
						enabled: true,
						prompt: './a.sh',
						pipeline_name: 'Pipeline 1',
					},
					{
						name: 'Pipeline 1-cmd-b',
						event: 'cli.trigger',
						enabled: true,
						prompt: './b.sh',
						pipeline_name: 'Pipeline 1',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			const result = engine.triggerSubscription('Pipeline 1-cmd-a', 'override prompt');

			expect(result).toBe(true);
			const names = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls.map(
				(c) => c[0].subscriptionName
			);
			expect(names).toEqual(['Pipeline 1-cmd-a']);

			engine.stop();
		});

		it('does NOT fire unrelated triggers that share pipeline_name but differ in event config', async () => {
			// Multi-trigger pipelines: morning schedule (07:00) and evening
			// schedule (19:00) share pipeline_name but are intentionally
			// independent. The group key pins on event-specific config so
			// clicking Play on the morning trigger does NOT fire evening.
			const config = createMockConfig({
				settings: CONCURRENT_SETTINGS,
				subscriptions: [
					{
						name: 'morning-1',
						event: 'time.scheduled',
						enabled: true,
						prompt: './morning1.sh',
						action: 'command',
						command: { mode: 'shell', shell: './morning1.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
					{
						name: 'morning-2',
						event: 'time.scheduled',
						enabled: true,
						prompt: './morning2.sh',
						action: 'command',
						command: { mode: 'shell', shell: './morning2.sh' },
						schedule_times: ['07:00'],
						pipeline_name: 'Pipeline 1',
					},
					{
						name: 'evening',
						event: 'time.scheduled',
						enabled: true,
						prompt: './evening.sh',
						action: 'command',
						command: { mode: 'shell', shell: './evening.sh' },
						schedule_times: ['19:00'],
						pipeline_name: 'Pipeline 1',
					},
				],
			});
			mockLoadCueConfig.mockReturnValue(config);

			const deps = createMockDeps();
			const engine = new CueEngine(deps);
			await engine.start();

			vi.clearAllMocks();
			const result = engine.triggerSubscription('morning-1');

			expect(result).toBe(true);
			const names = (deps.onCueRun as ReturnType<typeof vi.fn>).mock.calls
				.map((c) => c[0].subscriptionName)
				.sort();
			expect(names).toEqual(['morning-1', 'morning-2']);
			expect(names).not.toContain('evening');

			engine.stop();
		});
	});

	describe('plugin event emission', () => {
		const heartbeatConfig = () =>
			createMockConfig({
				subscriptions: [
					{
						name: 'periodic',
						event: 'time.heartbeat',
						enabled: true,
						prompt: 'Run check',
						interval_minutes: 5,
					},
				],
			});

		it('emits cue.runStarted then cue.runFinished for a completed run', async () => {
			mockLoadCueConfig.mockReturnValue(heartbeatConfig());
			const emitPluginEvent =
				vi.fn<(event: { topic: string; payload: Record<string, unknown> }) => void>();
			const engine = new CueEngine(createMockDeps({ emitPluginEvent }));
			await engine.start();
			await vi.advanceTimersByTimeAsync(10);

			const topics = emitPluginEvent.mock.calls.map((c) => c[0].topic);
			expect(topics).toContain('cue.runStarted');
			expect(topics).toContain('cue.runFinished');

			const started = emitPluginEvent.mock.calls.find((c) => c[0].topic === 'cue.runStarted')![0];
			expect(started.payload).toMatchObject({
				sessionId: 'session-1',
				subscriptionName: 'periodic',
			});
			expect(started.payload).toHaveProperty('runId');

			const finished = emitPluginEvent.mock.calls.find((c) => c[0].topic === 'cue.runFinished')![0];
			expect(finished.payload).toMatchObject({
				sessionId: 'session-1',
				subscriptionName: 'periodic',
				status: 'completed',
			});

			engine.stop();
		});

		it('emits cue.runFinished with status "stopped" when a run is manually stopped', async () => {
			mockLoadCueConfig.mockReturnValue(heartbeatConfig());
			const emitPluginEvent =
				vi.fn<(event: { topic: string; payload: Record<string, unknown> }) => void>();
			const engine = new CueEngine(
				createMockDeps({
					emitPluginEvent,
					onCueRun: vi.fn(() => new Promise<CueRunResult>(() => {})),
				})
			);
			await engine.start();
			await vi.advanceTimersByTimeAsync(10);

			const activeRun = engine.getActiveRuns()[0];
			expect(activeRun).toBeDefined();
			engine.stopRun(activeRun.runId);

			const finished = emitPluginEvent.mock.calls
				.map((c) => c[0])
				.filter((e) => e.topic === 'cue.runFinished');
			expect(finished).toHaveLength(1);
			expect(finished[0].payload).toMatchObject({ runId: activeRun.runId, status: 'stopped' });

			engine.stop();
		});

		it('does not let a throwing plugin bus break the run lifecycle', async () => {
			mockLoadCueConfig.mockReturnValue(heartbeatConfig());
			const emitPluginEvent = vi.fn(() => {
				throw new Error('plugin bus down');
			});
			const deps = createMockDeps({ emitPluginEvent });
			const engine = new CueEngine(deps);

			expect(() => engine.start()).not.toThrow();
			await vi.advanceTimersByTimeAsync(10);

			// The run still reached a natural completion despite the throwing sink.
			expect(deps.onCueRun).toHaveBeenCalledTimes(1);
			expect(engine.getActivityLog()).toHaveLength(1);
			expect(engine.getActivityLog()[0].status).toBe('completed');

			engine.stop();
		});
	});

	describe('failure streak alerts', () => {
		const triggerConfig = (settings?: Partial<CueConfig['settings']>) =>
			createMockConfig({
				subscriptions: [
					{ name: 'sms-poll', event: 'cli.trigger', enabled: true, prompt: 'Poll SMS' },
				],
				...(settings
					? {
							settings: {
								timeout_minutes: 30,
								timeout_on_fail: 'break',
								max_concurrent: 1,
								queue_size: 10,
								...settings,
							},
						}
					: {}),
			});

		/** onCueRun that returns the next queued status for each run. */
		function scriptedRuns(statuses: CueRunResult['status'][]) {
			return vi.fn(async (request: Parameters<CueEngineDeps['onCueRun']>[0]) => {
				const status = statuses.shift() ?? 'completed';
				return {
					runId: request.runId,
					sessionId: 'session-1',
					sessionName: 'Test Session',
					subscriptionName: request.subscriptionName,
					event: request.event,
					status,
					stdout: '',
					stderr: status === 'completed' ? '' : 'Claude Code trust prompt: No, exit',
					exitCode: status === 'completed' ? 0 : 1,
					durationMs: 10,
					startedAt: new Date().toISOString(),
					endedAt: new Date().toISOString(),
				} satisfies CueRunResult;
			});
		}

		async function runTimes(engine: CueEngine, n: number) {
			for (let i = 0; i < n; i++) {
				engine.triggerSubscription('sms-poll');
				await vi.advanceTimersByTimeAsync(10);
			}
		}

		function streakPayloads(deps: CueEngineDeps, type: string) {
			return (deps.onLog as ReturnType<typeof vi.fn>).mock.calls
				.map((c) => c[2] as { type?: string } | undefined)
				.filter((p): p is Record<string, unknown> & { type: string } => p?.type === type);
		}

		it('alerts once when a subscription fails the threshold number of runs in a row', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			const deps = createMockDeps({ onCueRun: scriptedRuns(Array(5).fill('failed')) });
			const engine = new CueEngine(deps);
			await engine.start();

			await runTimes(engine, 2);
			expect(streakPayloads(deps, 'subscriptionFailing')).toHaveLength(0);
			expect(engine.getStatus()[0].failingSubscriptions).toBeUndefined();

			await runTimes(engine, 3);
			const alerts = streakPayloads(deps, 'subscriptionFailing');
			expect(alerts).toHaveLength(1);
			expect(alerts[0]).toMatchObject({
				sessionId: 'session-1',
				sessionName: 'Test Session',
				subscriptionName: 'sms-poll',
				consecutiveFailures: 3,
				threshold: 3,
				escalated: false,
				lastError: 'Claude Code trust prompt: No, exit',
			});

			const failing = engine.getStatus()[0].failingSubscriptions;
			expect(failing).toHaveLength(1);
			expect(failing![0]).toMatchObject({ subscriptionName: 'sms-poll', consecutiveFailures: 5 });

			engine.stop();
		});

		it('escalates once at ten times the threshold and then stays quiet', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig({ failure_alert_threshold: 2 }));
			const deps = createMockDeps({ onCueRun: scriptedRuns(Array(25).fill('timeout')) });
			const engine = new CueEngine(deps);
			await engine.start();

			await runTimes(engine, 25);
			const alerts = streakPayloads(deps, 'subscriptionFailing');
			expect(alerts.map((a) => [a.consecutiveFailures, a.escalated])).toEqual([
				[2, false],
				[20, true],
			]);

			engine.stop();
		});

		it('clears the failing state and announces recovery when a run succeeds', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			const deps = createMockDeps({
				onCueRun: scriptedRuns(['failed', 'failed', 'failed', 'failed', 'completed', 'failed']),
			});
			const engine = new CueEngine(deps);
			await engine.start();

			await runTimes(engine, 4);
			expect(engine.getStatus()[0].failingSubscriptions).toHaveLength(1);

			await runTimes(engine, 1);
			expect(engine.getStatus()[0].failingSubscriptions).toBeUndefined();
			expect(engine.getFailureStreaks()).toEqual([]);
			const recovered = streakPayloads(deps, 'subscriptionRecovered');
			expect(recovered).toHaveLength(1);
			expect(recovered[0]).toMatchObject({ subscriptionName: 'sms-poll', consecutiveFailures: 4 });

			// The next failure starts a fresh streak, below the threshold again.
			await runTimes(engine, 1);
			expect(engine.getFailureStreaks()[0]).toMatchObject({
				consecutiveFailures: 1,
				failing: false,
			});

			engine.stop();
		});

		it('never alerts when failure_alert_threshold is 0, but still counts', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig({ failure_alert_threshold: 0 }));
			const deps = createMockDeps({ onCueRun: scriptedRuns(Array(4).fill('failed')) });
			const engine = new CueEngine(deps);
			await engine.start();

			await runTimes(engine, 4);
			expect(streakPayloads(deps, 'subscriptionFailing')).toHaveLength(0);
			expect(engine.getStatus()[0].failingSubscriptions).toBeUndefined();
			expect(engine.getFailureStreaks()[0]).toMatchObject({ consecutiveFailures: 4 });

			engine.stop();
		});

		it('forgets the streaks of a removed session', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			const deps = createMockDeps({ onCueRun: scriptedRuns(Array(3).fill('failed')) });
			const engine = new CueEngine(deps);
			await engine.start();
			await runTimes(engine, 3);
			expect(engine.getFailureStreaks()).toHaveLength(1);

			engine.removeSession('session-1');
			expect(engine.getFailureStreaks()).toEqual([]);
			engine.stop();
		});

		/** One open streak as `getCueFailureStreakRecords` returns it. */
		const storedStreak = (consecutiveFailures: number): CueFailureStreakRecord => ({
			sessionId: 'session-1',
			subscriptionName: 'sms-poll',
			consecutiveFailures,
			firstFailedAt: Date.UTC(2026, 10, 17, 1),
			lastFailedAt: Date.UTC(2026, 10, 17, 2),
			lastStatus: 'failed',
			lastError: 'Claude Code trust prompt: No, exit',
		});

		it('restores a failing streak from cue_events on start without announcing it again', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			mockGetCueFailureStreakRecords.mockReturnValueOnce([storedStreak(5)]);
			const deps = createMockDeps({ onCueRun: scriptedRuns(['failed', 'completed']) });
			const engine = new CueEngine(deps);
			await engine.start();

			// Orphaned runs are excluded in SQL by the sweep's message.
			expect(mockGetCueFailureStreakRecords).toHaveBeenCalledWith(ORPHANED_RUN_MESSAGE);
			expect(engine.getStatus()[0].failingSubscriptions).toEqual([
				expect.objectContaining({
					sessionName: 'Test Session',
					subscriptionName: 'sms-poll',
					consecutiveFailures: 5,
					firstFailedAt: '2026-11-17T01:00:00.000Z',
					lastError: 'Claude Code trust prompt: No, exit',
					failing: true,
				}),
			]);

			// The user was told before the restart: the next failure is quiet...
			await runTimes(engine, 1);
			expect(streakPayloads(deps, 'subscriptionFailing')).toHaveLength(0);
			// ...but recovery is still announced.
			await runTimes(engine, 1);
			expect(streakPayloads(deps, 'subscriptionRecovered')).toEqual([
				expect.objectContaining({ consecutiveFailures: 6 }),
			]);

			engine.stop();
		});

		it('alerts on the live run that takes a restored streak to the threshold', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			mockGetCueFailureStreakRecords.mockReturnValueOnce([storedStreak(2)]);
			const deps = createMockDeps({ onCueRun: scriptedRuns(['failed']) });
			const engine = new CueEngine(deps);
			await engine.start();
			expect(engine.getFailureStreaks()[0]).toMatchObject({
				consecutiveFailures: 2,
				failing: false,
			});

			await runTimes(engine, 1);
			expect(streakPayloads(deps, 'subscriptionFailing')).toEqual([
				expect.objectContaining({ consecutiveFailures: 3, escalated: false }),
			]);
		});

		it('re-judges existing streaks when failure_alert_threshold changes in cue.yaml', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			const deps = createMockDeps({ onCueRun: scriptedRuns(Array(3).fill('failed')) });
			const engine = new CueEngine(deps);
			await engine.start();
			await runTimes(engine, 3);
			expect(engine.getStatus()[0].failingSubscriptions).toHaveLength(1);

			// Alert turned off: no longer failing, but the count is kept.
			mockLoadCueConfig.mockReturnValue(triggerConfig({ failure_alert_threshold: 0 }));
			engine.refreshSession('session-1', '/projects/test');
			expect(engine.getStatus()[0].failingSubscriptions).toBeUndefined();
			expect(engine.getFailureStreaks()[0]).toMatchObject({
				consecutiveFailures: 3,
				alertThreshold: 0,
				failing: false,
			});

			// Back on at 2: already past it, so it reads failing again at once.
			mockLoadCueConfig.mockReturnValue(triggerConfig({ failure_alert_threshold: 2 }));
			engine.refreshSession('session-1', '/projects/test');
			expect(engine.getStatus()[0].failingSubscriptions).toEqual([
				expect.objectContaining({ consecutiveFailures: 3, alertThreshold: 2 }),
			]);

			engine.stop();
		});

		it('forgets streaks when the engine stops', async () => {
			mockLoadCueConfig.mockReturnValue(triggerConfig());
			const deps = createMockDeps({ onCueRun: scriptedRuns(Array(3).fill('failed')) });
			const engine = new CueEngine(deps);
			await engine.start();
			await runTimes(engine, 3);
			expect(engine.getFailureStreaks()).toHaveLength(1);

			engine.stop();
			expect(engine.getFailureStreaks()).toEqual([]);
		});
	});

	// Cross-process exclusion: the lease is what keeps a second Maestro process
	// on the same data directory from running a second engine (and firing every
	// subscription twice). The lease module itself is covered in
	// cue-engine-lease.test.ts; these pin how the engine reacts to it.
	describe('engine lease', () => {
		function createLease(overrides: Partial<CueEngineLease> = {}) {
			return {
				acquire: vi.fn<CueEngineLease['acquire']>(() => ({ ok: true })),
				renew: vi.fn<CueEngineLease['renew']>(() => true),
				release: vi.fn<CueEngineLease['release']>(),
				...overrides,
			};
		}

		beforeEach(() => {
			mockInitCueDb.mockImplementation(() => {});
			mockLoadCueConfig.mockReturnValue(null);
		});

		it('acquires the lease before opening the database and releases it on stop', async () => {
			const lease = createLease();
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));

			await engine.start();
			expect(lease.acquire).toHaveBeenCalledTimes(1);
			expect(lease.acquire.mock.invocationCallOrder[0]).toBeLessThan(
				mockInitCueDb.mock.invocationCallOrder[0]
			);
			expect(engine.isEnabled()).toBe(true);

			engine.stop();
			expect(lease.release).toHaveBeenCalledTimes(1);
		});

		it('does not start (or touch the database) while another process holds the lease', async () => {
			const lease = createLease({
				acquire: vi.fn(() => ({
					ok: false as const,
					holder: null,
					reason: 'Cue engine lease is held by another Maestro process (pid 4242)',
				})),
			});
			const deps = createMockDeps({ engineLease: lease });
			const engine = new CueEngine(deps);

			await engine.start();

			expect(engine.isEnabled()).toBe(false);
			expect(mockInitCueDb).not.toHaveBeenCalled();
			expect(deps.onLog).toHaveBeenCalledWith('warn', expect.stringContaining('pid 4242'));
		});

		// Cue is switched on, so being locked out is temporary by nature: the
		// holder quits eventually. Before this, the app stayed idle until the user
		// toggled Cue or restarted, while the setting said Cue was on.
		it('keeps retrying and starts once the other process releases the lease', async () => {
			const acquire = vi
				.fn<CueEngineLease['acquire']>()
				.mockReturnValueOnce({
					ok: false as const,
					holder: null,
					reason: 'Cue engine lease is held by another Maestro process (pid 4242)',
				})
				.mockReturnValue({ ok: true });
			const engine = new CueEngine(createMockDeps({ engineLease: createLease({ acquire }) }));

			await engine.start();
			expect(engine.isEnabled()).toBe(false);
			expect(engine.getLeaseBlockedReason()).toContain('pid 4242');

			await vi.advanceTimersByTimeAsync(30_000);

			expect(engine.isEnabled()).toBe(true);
			expect(engine.getLeaseBlockedReason()).toBeNull();
			engine.stop();
		});

		it('stops retrying once the user switches Cue off', async () => {
			const acquire = vi.fn<CueEngineLease['acquire']>(() => ({
				ok: false as const,
				holder: null,
				reason: 'held elsewhere',
			}));
			const engine = new CueEngine(createMockDeps({ engineLease: createLease({ acquire }) }));

			await engine.start();
			engine.stop();
			const callsAtStop = acquire.mock.calls.length;

			// Even if the peer releases the lease later, the engine must stay off.
			acquire.mockReturnValue({ ok: true });
			await vi.advanceTimersByTimeAsync(120_000);
			expect(acquire).toHaveBeenCalledTimes(callsAtStop);
			expect(engine.isEnabled()).toBe(false);
		});

		it('takes the engine back after a peer that took it over goes away', async () => {
			const lease = createLease({ renew: vi.fn(() => false) });
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));
			await engine.start();

			await vi.advanceTimersByTimeAsync(30_000);
			expect(engine.isEnabled()).toBe(false);
			expect(engine.getLeaseBlockedReason()).toContain('took over');

			// The peer quits; the retry claims it again.
			lease.renew.mockReturnValue(true);
			await vi.advanceTimersByTimeAsync(30_000);

			expect(engine.isEnabled()).toBe(true);
			engine.stop();
		});

		it('releases the lease when the database fails to open', async () => {
			mockInitCueDb.mockImplementation(() => {
				throw new Error('DB corrupted');
			});
			const lease = createLease();
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));

			await engine.start();

			expect(engine.isEnabled()).toBe(false);
			expect(lease.release).toHaveBeenCalledTimes(1);
		});

		it('starts anyway when the lease file itself cannot be written', async () => {
			const lease = createLease({
				acquire: vi.fn(() => {
					throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
				}),
			});
			const deps = createMockDeps({ engineLease: lease });
			const engine = new CueEngine(deps);

			await engine.start();

			expect(engine.isEnabled()).toBe(true);
			expect(deps.onLog).toHaveBeenCalledWith(
				'warn',
				expect.stringContaining('starting without it')
			);
			engine.stop();
		});

		// An engine that started fail-open holds no lease, so `renew()` answers
		// false for it. Reading that as a takeover switched Cue off 30s after every
		// fail-open start, and logged a peer that did not exist.
		it('does not mistake a fail-open start for a peer takeover on the next tick', async () => {
			const lease = createLease({
				acquire: vi.fn(() => {
					throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
				}),
				renew: vi.fn(() => false),
			});
			const deps = createMockDeps({ engineLease: lease });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(30_000);

			expect(engine.isEnabled()).toBe(true);
			expect(lease.renew).not.toHaveBeenCalled();
			expect(deps.onLog).not.toHaveBeenCalledWith('warn', expect.stringContaining('took over'));
			engine.stop();
		});

		it('takes the lease on a later tick once the file becomes usable', async () => {
			const acquire = vi
				.fn<CueEngineLease['acquire']>()
				.mockImplementationOnce(() => {
					throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
				})
				.mockImplementation(() => ({ ok: true }));
			const lease = createLease({ acquire, renew: vi.fn(() => true) });
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));
			await engine.start();

			await vi.advanceTimersByTimeAsync(30_000);
			expect(acquire).toHaveBeenCalledTimes(2);

			// Now it is ours, so the tick after that renews rather than re-acquiring.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(acquire).toHaveBeenCalledTimes(2);
			expect(lease.renew).toHaveBeenCalledTimes(1);
			expect(engine.isEnabled()).toBe(true);
			engine.stop();
		});

		it('stops a fail-open engine once a live peer is found holding the lease', async () => {
			const acquire = vi
				.fn<CueEngineLease['acquire']>()
				.mockImplementationOnce(() => {
					throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
				})
				.mockImplementation(() => ({
					ok: false as const,
					holder: null,
					reason: 'Cue engine lease is held by another Maestro process (pid 4242)',
				}));
			const lease = createLease({ acquire });
			const deps = createMockDeps({ engineLease: lease });
			const engine = new CueEngine(deps);
			await engine.start();

			await vi.advanceTimersByTimeAsync(30_000);

			expect(engine.isEnabled()).toBe(false);
			expect(deps.onLog).toHaveBeenCalledWith('warn', expect.stringContaining('pid 4242'));
			// Cue is still on: the dashboard says why, and the engine keeps polling
			// so it takes over once the peer quits.
			expect(engine.getLeaseBlockedReason()).toContain('pid 4242');
			expect(acquire).toHaveBeenCalledTimes(2);

			await vi.advanceTimersByTimeAsync(30_000);
			expect(acquire).toHaveBeenCalledTimes(3);
			expect(engine.isEnabled()).toBe(false);

			acquire.mockImplementation(() => ({ ok: true }));
			await vi.advanceTimersByTimeAsync(30_000);
			expect(engine.isEnabled()).toBe(true);
			expect(engine.getLeaseBlockedReason()).toBeNull();

			engine.stop();
		});

		it('keeps a fail-open engine running when retry sees an unreadable lease file', async () => {
			const acquire = vi
				.fn<CueEngineLease['acquire']>()
				.mockImplementationOnce(() => {
					throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
				})
				.mockImplementationOnce(() => ({
					ok: false as const,
					holder: null,
					unreadable: true,
					reason: 'Could not read the Cue engine lease (EBUSY), retrying',
				}))
				.mockImplementation(() => ({ ok: true }));
			const lease = createLease({ acquire });
			const deps = createMockDeps({ engineLease: lease });
			const engine = new CueEngine(deps);

			await engine.start();
			expect(engine.isEnabled()).toBe(true);

			// Heartbeat retry hits unreadable lease -> stays running.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(engine.isEnabled()).toBe(true);
			expect(engine.getLeaseBlockedReason()).toBeNull();

			// Next heartbeat acquires the lease cleanly.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(engine.isEnabled()).toBe(true);
			engine.stop();
		});

		it('renews the lease on each heartbeat tick', async () => {
			const lease = createLease();
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));
			await engine.start();

			await vi.advanceTimersByTimeAsync(30_000);
			expect(lease.renew).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(lease.renew).toHaveBeenCalledTimes(2);

			engine.stop();
		});

		it('stops the engine when a peer has taken the lease over without clearing the shared queue', async () => {
			const lease = createLease({ renew: vi.fn(() => false) });
			const deps = createMockDeps({ engineLease: lease });
			const engine = new CueEngine(deps);
			await engine.start();
			mockClearPersistedQueue.mockClear();
			mockUpdateHeartbeat.mockClear();

			await vi.advanceTimersByTimeAsync(30_000);

			expect(engine.isEnabled()).toBe(false);
			expect(deps.onLog).toHaveBeenCalledWith('warn', expect.stringContaining('took over'));
			expect(mockClearPersistedQueue).not.toHaveBeenCalled();
			expect(lease.release).not.toHaveBeenCalled();
			expect(mockUpdateHeartbeat).not.toHaveBeenCalled();
		});

		it('keeps the takeover retry armed when the database fails to open on retry', async () => {
			const acquire = vi
				.fn<CueEngineLease['acquire']>()
				.mockReturnValueOnce({
					ok: false as const,
					holder: null,
					reason: 'held elsewhere',
				})
				.mockReturnValue({ ok: true });
			mockInitCueDb
				.mockImplementationOnce(() => {
					throw new Error('DB busy');
				})
				.mockImplementation(() => {});
			const lease = createLease({ acquire });
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));

			await engine.start();
			expect(engine.isEnabled()).toBe(false);

			// First retry acquires the lease, hits DB failure, and releases it.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(engine.isEnabled()).toBe(false);
			expect(lease.release).toHaveBeenCalledTimes(1);

			// Next retry succeeds once the DB recovers.
			await vi.advanceTimersByTimeAsync(30_000);
			expect(engine.isEnabled()).toBe(true);
			engine.stop();
		});

		it('keeps running when a renewal write fails transiently', async () => {
			const lease = createLease({
				renew: vi.fn(() => {
					throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
				}),
			});
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));
			await engine.start();

			await vi.advanceTimersByTimeAsync(30_000);

			expect(engine.isEnabled()).toBe(true);
			engine.stop();
		});

		it('checks the lease on wake before reconciling, and stops if it was lost', async () => {
			const lease = createLease();
			const engine = new CueEngine(createMockDeps({ engineLease: lease }));
			await engine.start();

			lease.renew.mockReturnValue(false);
			engine.reconcileAfterWake();

			expect(lease.renew).toHaveBeenCalledTimes(1);
			expect(engine.isEnabled()).toBe(false);
		});
	});
});
