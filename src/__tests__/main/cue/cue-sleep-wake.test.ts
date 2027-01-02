/**
 * Tests for the CueEngine sleep/wake detection and reconciliation.
 *
 * Tests cover:
 * - Heartbeat starts on engine.start() and stops on engine.stop()
 * - Sleep detection triggers reconciler when gap >= 2 minutes
 * - No reconciliation when gap < 2 minutes
 * - Database pruning on start
 * - Graceful handling of missing/uninitialized database
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { CueConfig } from '../../../main/cue/cue-types';

// Track cue-db calls
const mockInitCueDb = vi.fn();
const mockCloseCueDb = vi.fn();
const mockUpdateHeartbeat = vi.fn();
const mockGetLastHeartbeat = vi.fn<() => number | null>();
const mockPruneCueEvents = vi.fn();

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
	initCueDb: (...args: unknown[]) => mockInitCueDb(...args),
	closeCueDb: () => mockCloseCueDb(),
	updateHeartbeat: () => mockUpdateHeartbeat(),
	getLastHeartbeat: () => mockGetLastHeartbeat(),
	pruneCueEvents: (...args: unknown[]) => mockPruneCueEvents(...args),
	failOrphanedRunningEvents: () => 0,
	recordCueEvent: vi.fn(),
	updateCueEventStatus: vi.fn(),
	safeRecordCueEvent: vi.fn(),
	safeUpdateCueEventStatus: vi.fn(),
	persistQueuedEvent: vi.fn(),
	removeQueuedEvent: vi.fn(),
	getBatteryHolds: vi.fn(() => []),
	getQueuedEvents: vi.fn(() => []),
	clearPersistedQueue: vi.fn(),
	safePersistQueuedEvent: vi.fn(),
	safeRemoveQueuedEvent: vi.fn(),
	// Standalone engines persist fan-in progress.
	getFanInState: vi.fn(() => []),
	safePersistFanInSource: vi.fn(),
	safeRemoveFanInState: vi.fn(),
}));

// Track reconciler calls
const mockReconcileMissedTimeEvents = vi.fn();
vi.mock('../../../main/cue/cue-reconciler', () => ({
	reconcileMissedTimeEvents: (...args: unknown[]) => mockReconcileMissedTimeEvents(...args),
}));

// Mock the yaml loader
const mockLoadCueConfig = vi.fn<(projectRoot: string) => CueConfig | null>();
const mockWatchCueYaml = vi.fn<(projectRoot: string, onChange: () => void) => () => void>();
vi.mock('../../../main/cue/cue-yaml-loader', () => ({
	loadCueConfig: (...args: unknown[]) => mockLoadCueConfig(args[0] as string),
	loadCueConfigDetailed: (...args: unknown[]) => {
		const config = mockLoadCueConfig(args[0] as string);
		return config
			? { ok: true as const, config, warnings: [] as string[] }
			: { ok: false as const, reason: 'missing' as const };
	},
	watchCueYaml: (...args: unknown[]) => mockWatchCueYaml(args[0] as string, args[1] as () => void),
}));

// Mock the file watcher
vi.mock('../../../main/cue/cue-file-watcher', () => ({
	createCueFileWatcher: vi.fn(() => vi.fn()),
}));

// Mock crypto
vi.mock('crypto', () => ({
	randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2, 8)}`),
}));

import { CueEngine } from '../../../main/cue/cue-engine';
import { createMockDeps } from './cue-test-helpers';
import { DEFAULT_CUE_HISTORY_RETENTION_MS } from '../../../shared/cue/retention';

/** Sleep-wake tests need a config with a default timer subscription */
function createMockConfig(overrides: Partial<CueConfig> = {}): CueConfig {
	return {
		subscriptions: [
			{
				name: 'timer-sub',
				event: 'time.heartbeat',
				enabled: true,
				prompt: 'check status',
				interval_minutes: 15,
			},
		],
		settings: { timeout_minutes: 30, timeout_on_fail: 'break', max_concurrent: 1, queue_size: 10 },
		...overrides,
	};
}

describe('CueEngine sleep/wake detection', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		// Reset mockInitCueDb to a no-op (clearAllMocks doesn't reset mockImplementation)
		mockInitCueDb.mockReset();
		mockWatchCueYaml.mockReturnValue(vi.fn());
		mockLoadCueConfig.mockReturnValue(createMockConfig());
		mockGetLastHeartbeat.mockReturnValue(null);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('should initialize the Cue database on start', () => {
		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		engine.start();

		expect(mockInitCueDb).toHaveBeenCalledTimes(1);
		expect(mockInitCueDb).toHaveBeenCalledWith(expect.any(Function));

		engine.stop();
	});

	it('should prune old events on start using the default window', () => {
		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		engine.start();

		expect(mockPruneCueEvents).toHaveBeenCalledTimes(1);
		// No getCueHistoryRetentionDays dep -> the setting's default window.
		expect(mockPruneCueEvents).toHaveBeenCalledWith(
			DEFAULT_CUE_HISTORY_RETENTION_MS,
			expect.anything()
		);

		engine.stop();
	});

	it('should prune with the user configured retention window', () => {
		const deps = { ...createMockDeps(), getCueHistoryRetentionDays: () => 30 };
		const engine = new CueEngine(deps);
		engine.start();

		expect(mockPruneCueEvents).toHaveBeenCalledWith(30 * 24 * 60 * 60 * 1000, expect.anything());

		engine.stop();
	});

	it('should write heartbeat immediately on start', async () => {
		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		await engine.start();

		expect(mockUpdateHeartbeat).toHaveBeenCalledTimes(1);

		engine.stop();
	});

	it('should write heartbeat every 30 seconds', async () => {
		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		await engine.start();

		// Initial call
		expect(mockUpdateHeartbeat).toHaveBeenCalledTimes(1);

		// Advance 30 seconds
		vi.advanceTimersByTime(30_000);
		expect(mockUpdateHeartbeat).toHaveBeenCalledTimes(2);

		// Advance another 30 seconds
		vi.advanceTimersByTime(30_000);
		expect(mockUpdateHeartbeat).toHaveBeenCalledTimes(3);

		engine.stop();
	});

	it('should stop heartbeat on engine stop', () => {
		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		engine.start();

		const callCount = mockUpdateHeartbeat.mock.calls.length;
		engine.stop();

		// Advance time - no more heartbeats should fire
		vi.advanceTimersByTime(60_000);
		expect(mockUpdateHeartbeat).toHaveBeenCalledTimes(callCount);
	});

	it('should close the database on stop', () => {
		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		engine.start();
		engine.stop();

		expect(mockCloseCueDb).toHaveBeenCalledTimes(1);
	});

	it('should not reconcile on first start (no previous heartbeat)', () => {
		mockGetLastHeartbeat.mockReturnValue(null);

		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		engine.start();

		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();

		engine.stop();
	});

	it('should not reconcile when gap is less than 2 minutes', () => {
		// Last heartbeat was 60 seconds ago (below 120s threshold)
		mockGetLastHeartbeat.mockReturnValue(Date.now() - 60_000);

		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		engine.start();

		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();

		engine.stop();
	});

	it('should reconcile when gap exceeds 2 minutes', async () => {
		// Last heartbeat was 10 minutes ago
		const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
		mockGetLastHeartbeat.mockReturnValue(tenMinutesAgo);

		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		await engine.start();

		expect(mockReconcileMissedTimeEvents).toHaveBeenCalledTimes(1);
		const reconcileArgs = mockReconcileMissedTimeEvents.mock.calls[0][0];
		expect(reconcileArgs.sleepStartMs).toBe(tenMinutesAgo);
		expect(reconcileArgs.sessions).toBeInstanceOf(Map);
		expect(typeof reconcileArgs.onDispatch).toBe('function');
		expect(typeof reconcileArgs.onLog).toBe('function');

		engine.stop();
	});

	// A gap found at start is the engine's downtime; "Sleep detected" is kept
	// for a gap seen while running (below).
	it('should log a gap found at start as downtime with its duration', async () => {
		const fiveMinutesAgo = Date.now() - 5 * 60 * 1000;
		mockGetLastHeartbeat.mockReturnValue(fiveMinutesAgo);

		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		await engine.start();

		expect(deps.onLog).toHaveBeenCalledWith(
			'cue',
			expect.stringContaining('Engine was not running for 5m')
		);
		expect(deps.onLog).not.toHaveBeenCalledWith('cue', expect.stringContaining('Sleep detected'));

		engine.stop();
	});

	it('should handle database initialization failure gracefully', () => {
		mockInitCueDb.mockImplementation(() => {
			throw new Error('DB init failed');
		});

		const deps = createMockDeps();
		const engine = new CueEngine(deps);

		// Should return gracefully without enabling (no throw)
		engine.start();

		// Should log the error and not enable the engine
		expect(deps.onLog).toHaveBeenCalledWith(
			'error',
			expect.stringContaining('Failed to initialize Cue database')
		);
		expect(engine.isEnabled()).toBe(false);
	});

	it('should handle heartbeat read failure gracefully during sleep detection', () => {
		mockGetLastHeartbeat.mockImplementation(() => {
			throw new Error('DB read failed');
		});

		const deps = createMockDeps();
		const engine = new CueEngine(deps);

		// Should not throw
		expect(() => engine.start()).not.toThrow();

		engine.stop();
	});

	it('should pass session info to the reconciler', async () => {
		const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
		mockGetLastHeartbeat.mockReturnValue(tenMinutesAgo);

		const deps = createMockDeps();
		const engine = new CueEngine(deps);
		await engine.start();

		const reconcileArgs = mockReconcileMissedTimeEvents.mock.calls[0][0];
		const sessions = reconcileArgs.sessions as Map<string, unknown>;

		// Should contain the session from our mock
		expect(sessions.size).toBe(1);
		expect(sessions.has('session-1')).toBe(true);

		const sessionInfo = sessions.get('session-1') as { config: CueConfig; sessionName: string };
		expect(sessionInfo.sessionName).toBe('Test Session');
		expect(sessionInfo.config.subscriptions).toHaveLength(1);

		engine.stop();
	});
});

/**
 * The standalone engine has no Electron powerMonitor, so its heartbeat tick is
 * the wake signal. The trap: after a suspend, the heartbeat is the first timer
 * to fire, and a write before detection would leave a gap of about zero.
 */
describe('CueEngine standalone: catch-up after the host slept or paused', () => {
	/** The heartbeat row, as the real cue_heartbeat table would hold it. */
	let storedHeartbeat: number | null;

	/** Move the wall clock without firing timers, as a suspend does to Date.now(). */
	function jumpWallClock(ms: number): void {
		vi.setSystemTime(Date.now() + ms);
	}

	function startEngine(runnerMode: 'standalone' | 'desktop' = 'standalone'): CueEngine {
		const engine = new CueEngine(createMockDeps({ runnerMode }));
		engine.start();
		return engine;
	}

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-10-08T09:00:00.000Z'));
		mockInitCueDb.mockReset();
		mockWatchCueYaml.mockReturnValue(vi.fn());
		mockLoadCueConfig.mockReturnValue(createMockConfig());
		storedHeartbeat = null;
		mockUpdateHeartbeat.mockImplementation(() => {
			storedHeartbeat = Date.now();
		});
		mockGetLastHeartbeat.mockImplementation(() => storedHeartbeat);
	});

	afterEach(() => {
		mockUpdateHeartbeat.mockReset();
		mockGetLastHeartbeat.mockReset();
		vi.useRealTimers();
	});

	it('reconciles once over the slept window when the heartbeat fires first after the jump', async () => {
		const engine = startEngine();
		await vi.advanceTimersByTimeAsync(0);
		const sleptAt = storedHeartbeat;
		expect(sleptAt).toBe(Date.now());

		jumpWallClock(10 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);

		expect(mockReconcileMissedTimeEvents).toHaveBeenCalledTimes(1);
		expect(mockReconcileMissedTimeEvents.mock.calls[0][0]).toMatchObject({
			sleepStartMs: sleptAt,
			wakeTimeMs: sleptAt! + 10 * 60_000 + 30_000,
			skipHeartbeats: false,
		});
		// The wake restarted the heartbeat, which wrote the new time.
		expect(storedHeartbeat).toBe(Date.now());

		for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(30_000);
		expect(mockReconcileMissedTimeEvents).toHaveBeenCalledTimes(1);

		engine.stop();
	});

	it('logs the gap once through the engine logger', async () => {
		const deps = createMockDeps({ runnerMode: 'standalone' });
		const engine = new CueEngine(deps);
		engine.start();
		await vi.advanceTimersByTimeAsync(0);

		jumpWallClock(10 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);

		const sleepLines = vi
			.mocked(deps.onLog)
			.mock.calls.filter(([, message]) => String(message).includes('Sleep detected'));
		expect(sleepLines).toEqual([['cue', expect.stringContaining('Sleep detected (gap: 11m)')]]);

		engine.stop();
	});

	it('does nothing for a jump below the threshold', () => {
		const engine = startEngine();

		jumpWallClock(60_000);
		for (let i = 0; i < 4; i++) vi.advanceTimersByTime(30_000);

		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();
		engine.stop();
	});

	it('does nothing when the clock moved backward', () => {
		const engine = startEngine();

		jumpWallClock(-60 * 60_000);
		for (let i = 0; i < 4; i++) vi.advanceTimersByTime(30_000);

		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();
		engine.stop();
	});

	it('does nothing while a drain is in progress', async () => {
		const engine = new CueEngine(createMockDeps({ runnerMode: 'standalone' }));
		await engine.start();
		void engine.drain({ timeoutMs: 60_000 });
		mockUpdateHeartbeat.mockClear();

		jumpWallClock(10 * 60_000);
		await vi.advanceTimersByTimeAsync(30_000);

		// A drain suppresses both heartbeat writes and missed-event catch-up.
		expect(mockUpdateHeartbeat).not.toHaveBeenCalled();
		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();
		engine.forceStop();
	});

	it('leaves the desktop to powerMonitor: a jump alone reconciles nothing there', () => {
		const engine = startEngine('desktop');

		jumpWallClock(10 * 60_000);
		vi.advanceTimersByTime(30_000);
		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();

		// The resume handler's call then finds the heartbeat the tick just wrote.
		engine.reconcileAfterWake();
		expect(mockReconcileMissedTimeEvents).not.toHaveBeenCalled();

		engine.stop();
	});
});
