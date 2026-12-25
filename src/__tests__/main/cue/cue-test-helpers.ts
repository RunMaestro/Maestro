/**
 * Shared test factories for Cue engine tests.
 *
 * Provides createMockSession, createMockConfig, and createMockDeps
 * used across 6+ Cue test files. Centralizes the factory functions
 * to avoid duplication and ensure consistent defaults.
 */

import { vi } from 'vitest';
import type {
	AgentCompletionData,
	CueConfig,
	CueEvent,
	CueRunResult,
	CueSettings,
	CueSubscription,
} from '../../../main/cue/cue-types';
import type { CueFailureStreakRecord } from '../../../main/cue/cue-db';
import type { ScannedTaskFile } from '../../../main/cue/cue-task-scanner';
import type { LoadCueConfigDetailedResult } from '../../../main/cue/cue-yaml-loader';
import type { SessionInfo } from '../../../shared/types';
import type { CueEngineDeps } from '../../../main/cue/cue-engine';

export function makeSettings(overrides: Partial<CueSettings> = {}): CueSettings {
	return {
		timeout_minutes: 30,
		timeout_on_fail: 'break',
		max_concurrent: 1,
		queue_size: 10,
		...overrides,
	};
}

export function makeSub(overrides: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name: 'test-sub',
		event: 'time.heartbeat',
		enabled: true,
		prompt: 'test prompt',
		...overrides,
	};
}

export function makeCompletion(overrides: Partial<AgentCompletionData> = {}): AgentCompletionData {
	return {
		sessionName: 'agent-a',
		status: 'completed',
		exitCode: 0,
		durationMs: 1000,
		stdout: 'output from agent',
		triggeredBy: 'fan-in-sub',
		chainDepth: 0,
		...overrides,
	};
}

export function createEvent(overrides: Partial<CueEvent> = {}): CueEvent {
	return {
		id: 'evt-1',
		type: 'time.heartbeat',
		timestamp: new Date().toISOString(),
		triggerName: 'test',
		payload: {},
		...overrides,
	};
}

export function makeResult(overrides: Partial<CueRunResult> = {}): CueRunResult {
	return {
		runId: 'r1',
		sessionId: 'session-1',
		sessionName: 'Test Session',
		subscriptionName: 'test-sub',
		event: createEvent(),
		status: 'completed',
		stdout: 'output',
		stderr: '',
		exitCode: 0,
		durationMs: 100,
		startedAt: new Date().toISOString(),
		endedAt: new Date().toISOString(),
		...overrides,
	};
}

export function createCueDbMock(overrides: Record<string, unknown> = {}) {
	return {
		initCueDb: vi.fn(),
		closeCueDb: vi.fn(),
		updateHeartbeat: vi.fn(),
		getLastHeartbeat: vi.fn(() => null),
		pruneCueEvents: vi.fn(),
		getCueFailureStreakRecords: vi.fn<(orphanedMessage: string) => CueFailureStreakRecord[]>(
			() => []
		),
		getCueRuntimeGuardHistory: () => ({ usageSamples: [], firingEvents: [] }),
		failOrphanedRunningEvents: vi.fn(() => 0),
		isCueDbReady: () => true,
		recordCueEvent: vi.fn(),
		updateCueEventStatus: vi.fn(),
		safeRecordCueEvent: vi.fn(),
		safeUpdateCueEventStatus: vi.fn(),
		persistQueuedEvent: vi.fn(),
		removeQueuedEvent: vi.fn(),
		getBatteryHolds: vi.fn(() => []),
		safePersistBatteryHold: vi.fn(),
		safeRemoveBatteryHold: vi.fn(),
		getQueuedEvents: vi.fn(() => []),
		clearPersistedQueue: vi.fn(),
		safePersistQueuedEvent: vi.fn(),
		safeRemoveQueuedEvent: vi.fn(),
		clearGitHubSeenForSubscription: vi.fn(),
		...overrides,
	};
}

export function createCueEngineMockBundle() {
	const mockLoadCueConfig = vi.fn<(projectRoot: string) => CueConfig | null>();
	const defaultLoadDetailed = (projectRoot: string): LoadCueConfigDetailedResult => {
		const config = mockLoadCueConfig(projectRoot);
		return config ? { ok: true, config, warnings: [] } : { ok: false, reason: 'missing' };
	};
	const mockLoadCueConfigDetailed =
		vi.fn<(projectRoot: string) => LoadCueConfigDetailedResult>(defaultLoadDetailed);
	const mockWatchCueYaml = vi.fn<(projectRoot: string, onChange: () => void) => () => void>();
	const mockCreateCueFileWatcher = vi.fn<(config: unknown) => () => void>();
	const mockCreateCueGitHubPoller = vi.fn<(config: unknown) => () => void>();
	const mockCreateCueTaskScanner = vi.fn<(config: unknown) => () => void>();
	const mockScanTaskFilesNow = vi.fn<(projectRoot: string, watchGlob: string) => ScannedTaskFile[]>(
		() => []
	);
	const mockReadCueConfigFile =
		vi.fn<(projectRoot: string) => { filePath: string; raw: string } | null>();
	const mockWriteCueConfigFile = vi.fn<(projectRoot: string, content: string) => string>();
	const mockResolveCueConfigPath = vi.fn<(projectRoot: string) => string | null>(() => null);

	const yamlLoader = {
		loadCueConfig: (...args: unknown[]) => mockLoadCueConfig(args[0] as string),
		loadCueConfigDetailed: (...args: unknown[]) => mockLoadCueConfigDetailed(args[0] as string),
		watchCueYaml: (...args: unknown[]) =>
			mockWatchCueYaml(args[0] as string, args[1] as () => void),
	};

	const fileWatcher = {
		createCueFileWatcher: (...args: unknown[]) => mockCreateCueFileWatcher(args[0]),
	};

	const gitHubPoller = {
		createCueGitHubPoller: (...args: unknown[]) => mockCreateCueGitHubPoller(args[0]),
	};

	const taskScanner = {
		createCueTaskScanner: (...args: unknown[]) => mockCreateCueTaskScanner(args[0]),
		scanTaskFilesNow: (projectRoot: string, watchGlob: string) =>
			mockScanTaskFilesNow(projectRoot, watchGlob),
		scanTaskFilesNowDetailed: (projectRoot: string, watchGlob: string) => ({
			files: mockScanTaskFilesNow(projectRoot, watchGlob),
			truncated: false,
		}),
	};

	const configRepository = {
		resolveCueConfigPath: (projectRoot: string) =>
			mockLoadCueConfig(projectRoot) ? `${projectRoot}/.maestro/cue.yaml` : null,
	};

	// Mock the cross-process engine lock so parallel test workers do not contend
	// on the real Maestro data directory lock file.
	const engineLock = {
		acquireCueEngineLock: () => ({ acquired: true }),
		releaseCueEngineLock: () => {},
		touchCueEngineLock: () => 'held',
		CUE_ENGINE_LOCK_HEARTBEAT_MS: 30_000,
		readCueEngineLock: () => null,
	};

	const cueDb = createCueDbMock();

	const reconciler = {
		reconcileMissedTimeEvents: vi.fn(),
	};

	const crypto = {
		randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2, 8)}`),
	};

	function resetWatchers() {
		mockLoadCueConfigDetailed.mockImplementation(defaultLoadDetailed);
		const yamlWatcherCleanup = vi.fn();
		mockWatchCueYaml.mockReturnValue(yamlWatcherCleanup);
		const fileWatcherCleanup = vi.fn();
		mockCreateCueFileWatcher.mockReturnValue(fileWatcherCleanup);
		const gitHubPollerCleanup = vi.fn();
		mockCreateCueGitHubPoller.mockReturnValue(gitHubPollerCleanup);
		const taskScannerCleanup = vi.fn();
		mockCreateCueTaskScanner.mockReturnValue(taskScannerCleanup);
		return {
			yamlWatcherCleanup,
			fileWatcherCleanup,
			gitHubPollerCleanup,
			taskScannerCleanup,
		};
	}

	return {
		mockLoadCueConfig,
		mockLoadCueConfigDetailed,
		mockWatchCueYaml,
		mockCreateCueFileWatcher,
		mockCreateCueGitHubPoller,
		mockCreateCueTaskScanner,
		mockScanTaskFilesNow,
		mockReadCueConfigFile,
		mockWriteCueConfigFile,
		mockResolveCueConfigPath,
		yamlLoader,
		fileWatcher,
		gitHubPoller,
		taskScanner,
		configRepository,
		engineLock,
		cueDb,
		reconciler,
		crypto,
		resetWatchers,
	};
}

export function createMockSession(overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		id: 'session-1',
		name: 'Test Session',
		toolType: 'claude-code',
		cwd: '/projects/test',
		projectRoot: '/projects/test',
		...overrides,
	};
}

export function createMockConfig(overrides: Partial<CueConfig> = {}): CueConfig {
	return {
		subscriptions: [],
		settings: makeSettings(),
		...overrides,
	};
}

export function createMockDeps(overrides: Partial<CueEngineDeps> = {}): CueEngineDeps {
	return {
		getSessions: vi.fn(() => [createMockSession()]),
		onCueRun: vi.fn(async (request: Parameters<CueEngineDeps['onCueRun']>[0]) =>
			makeResult({
				runId: 'run-1',
				subscriptionName: request.subscriptionName,
				event: request.event,
			})
		),
		onStopCueRun: vi.fn(() => true),
		onLog: vi.fn(),
		...overrides,
	};
}
