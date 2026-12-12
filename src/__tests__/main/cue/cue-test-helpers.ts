/**
 * Shared test factories for Cue engine tests.
 *
 * Provides createMockSession, createMockConfig, and createMockDeps
 * used across 6+ Cue test files. Centralizes the factory functions
 * to avoid duplication and ensure consistent defaults.
 */

import { vi } from 'vitest';
import type { CueConfig } from '../../../main/cue/cue-types';
import type { SessionInfo } from '../../../shared/types';
import type { CueEngineDeps } from '../../../main/cue/cue-engine';

export function createCueEngineMockBundle() {
	const mockLoadCueConfig = vi.fn<(projectRoot: string) => CueConfig | null>();
	const mockWatchCueYaml = vi.fn<(projectRoot: string, onChange: () => void) => () => void>();
	const mockCreateCueFileWatcher = vi.fn<(config: unknown) => () => void>();
	const mockCreateCueGitHubPoller = vi.fn<(config: unknown) => () => void>();
	const mockCreateCueTaskScanner = vi.fn<(config: unknown) => () => void>();

	const yamlLoader = {
		loadCueConfig: (...args: unknown[]) => mockLoadCueConfig(args[0] as string),
		loadCueConfigDetailed: (...args: unknown[]) => {
			const config = mockLoadCueConfig(args[0] as string);
			return config
				? { ok: true as const, config, warnings: [] as string[] }
				: { ok: false as const, reason: 'missing' as const };
		},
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

	const cueDb = {
		initCueDb: vi.fn(),
		closeCueDb: vi.fn(),
		updateHeartbeat: vi.fn(),
		getLastHeartbeat: vi.fn(() => null),
		pruneCueEvents: vi.fn(),
		failOrphanedRunningEvents: vi.fn(() => 0),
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
	};

	const reconciler = {
		reconcileMissedTimeEvents: vi.fn(),
	};

	const crypto = {
		randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2, 8)}`),
	};

	function resetWatchers() {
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
		mockWatchCueYaml,
		mockCreateCueFileWatcher,
		mockCreateCueGitHubPoller,
		mockCreateCueTaskScanner,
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
		settings: { timeout_minutes: 30, timeout_on_fail: 'break', max_concurrent: 1, queue_size: 10 },
		...overrides,
	};
}

export function createMockDeps(overrides: Partial<CueEngineDeps> = {}): CueEngineDeps {
	return {
		getSessions: vi.fn(() => [createMockSession()]),
		onCueRun: vi.fn(async (request: Parameters<CueEngineDeps['onCueRun']>[0]) => ({
			runId: 'run-1',
			sessionId: 'session-1',
			sessionName: 'Test Session',
			subscriptionName: request.subscriptionName,
			event: request.event,
			status: 'completed' as const,
			stdout: 'output',
			stderr: '',
			exitCode: 0,
			durationMs: 100,
			startedAt: new Date().toISOString(),
			endedAt: new Date().toISOString(),
		})),
		onStopCueRun: vi.fn(() => true),
		onLog: vi.fn(),
		...overrides,
	};
}
