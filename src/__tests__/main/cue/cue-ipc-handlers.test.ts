/**
 * Tests for Cue IPC handlers.
 *
 * Tests cover:
 * - Handler registration with ipcMain.handle
 * - Delegation to CueEngine methods (getStatus, getActiveRuns, etc.)
 * - YAML read/write/validate operations
 * - Engine enable/disable controls
 * - Error handling when engine is not initialized
 *
 * Phase 6 cleanup: the IPC handler is now a thin transport layer. YAML I/O
 * lives in cue-config-repository.ts and pipeline layout I/O lives in
 * pipeline-layout-store.ts. These tests mock those modules directly to verify
 * the handlers correctly delegate, rather than mocking fs/path under the hood.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const hostState = vi.hoisted(() => ({
	sessions: [] as Array<Record<string, any>>,
	remotes: [] as Array<{ id: string; hostMountRoot?: string }>,
}));
vi.mock('../../../main/cue/cue-scheduled-tasks', () => ({
	collectScheduledTasks: vi.fn(() => ({ tasks: [], warnings: [] })),
	createScheduledTask: vi.fn(() => ({ names: ['scheduled'] })),
	updateScheduledTask: vi.fn(() => ({ updated: true })),
	cancelScheduledTask: vi.fn(() => ({ removed: true })),
}));

// Track registered IPC handlers
const registeredHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
	ipcMain: {
		handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
			registeredHandlers.set(channel, handler);
		}),
	},
}));

vi.mock('js-yaml', () => ({
	load: vi.fn(),
}));

vi.mock('../../../main/utils/ipcHandler', () => ({
	createHandlerOpts:
		(context: string, defaultLogSuccess = true) =>
		(operation: string, logSuccess = defaultLogSuccess) => ({ context, operation, logSuccess }),
	withIpcErrorLogging: vi.fn(
		(
			_opts: unknown,
			handler: (...args: unknown[]) => unknown
		): ((_event: unknown, ...args: unknown[]) => unknown) => {
			return (_event: unknown, ...args: unknown[]) => handler(...args);
		}
	),
}));

// Fake project roots: the cross-process cue.yaml lock under `<root>/.maestro/`
// cannot be created, so run the guarded section without it. The lock is
// covered on a real filesystem in cue-yaml-coordination.test.ts.
// A spy, so a test can see which lock a write took or make it time out.
const { withFileLockSyncSpy } = vi.hoisted(() => ({
	withFileLockSyncSpy: vi.fn(<T>(_lockPath: string, fn: () => T): T => fn()),
}));
vi.mock('../../../shared/crossProcessLock', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../shared/crossProcessLock')>()),
	withFileLockSync: withFileLockSyncSpy,
}));

vi.mock('../../../main/cue/cue-yaml-loader', () => ({
	validateCueConfig: vi.fn(),
	loadCueConfigDetailed: vi.fn(),
}));

// The readiness check itself is covered in cue-readiness.test.ts; here only
// what the handler hands it (the real input assembly) and what it returns.
vi.mock('../../../main/cue/cue-readiness', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/cue/cue-readiness')>()),
	checkCueReadiness: vi.fn(),
}));

const storedReadiness = vi.hoisted(() => ({
	sessions: [] as unknown[],
	configs: {} as Record<string, unknown>,
}));
// writeYaml / deleteYaml also read the local agent ids here to recognise
// subscriptions owned by another install; these suites keep none on disk.
vi.mock('../../../main/stores', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../main/stores')>()),
	getSessionsStore: () => ({
		get: () =>
			storedReadiness.sessions.length > 0 ? storedReadiness.sessions : hostState.sessions,
	}),
	getLiveSessions: () => hostState.sessions,
	getSettingsStore: () => ({ get: () => hostState.remotes }),
	getAgentConfigsStore: () => ({ get: () => storedReadiness.configs }),
}));
vi.mock('../../../main/cue/config/cue-config-repository', () => ({
	readCueConfigFile: vi.fn(),
	readCuePromptFile: vi.fn(),
	writeCueConfigFile: vi.fn(),
	deleteCueConfigFile: vi.fn(),
	writeCuePromptFile: vi.fn(),
	pruneOrphanedPromptFiles: vi.fn(() => []),
	removeEmptyPromptsDir: vi.fn(() => false),
	removeEmptyMaestroDir: vi.fn(() => false),
}));

vi.mock('../../../main/cue/pipeline-layout-store', () => ({
	savePipelineLayout: vi.fn(),
	loadPipelineLayout: vi.fn(),
}));

vi.mock('../../../main/cue/cue-pipeline-rename', () => ({
	renamePipelineOnDisk: vi.fn(),
}));

vi.mock('../../../main/cue/cue-pipeline-suspend', () => ({
	setCuePipelinesEnabled: vi.fn(),
}));

vi.mock('../../../main/cue/cue-types', () => ({
	CUE_YAML_FILENAME: 'maestro-cue.yaml', // legacy name kept in cue-types for compat
}));

import { registerCueHandlers } from '../../../main/ipc/handlers/cue';
import { validateCueConfig } from '../../../main/cue/cue-yaml-loader';
import {
	readCueConfigFile,
	readCuePromptFile,
	writeCueConfigFile,
	deleteCueConfigFile,
	writeCuePromptFile,
	pruneOrphanedPromptFiles,
	removeEmptyPromptsDir,
	removeEmptyMaestroDir,
} from '../../../main/cue/config/cue-config-repository';
import { savePipelineLayout, loadPipelineLayout } from '../../../main/cue/pipeline-layout-store';
import { renamePipelineOnDisk } from '../../../main/cue/cue-pipeline-rename';
import { setCuePipelinesEnabled } from '../../../main/cue/cue-pipeline-suspend';
import * as yaml from 'js-yaml';
import {
	collectScheduledTasks,
	createScheduledTask,
	updateScheduledTask,
	cancelScheduledTask,
} from '../../../main/cue/cue-scheduled-tasks';
import { FileLockTimeoutError } from '../../../shared/crossProcessLock';
import { CueYamlLockBusyError, cueYamlLockPath } from '../../../main/cue/cue-yaml-write';

// Create a mock CueEngine
function createMockEngine() {
	return {
		getSettings: vi.fn().mockReturnValue({
			timeout_minutes: 30,
			timeout_on_fail: 'break',
			max_concurrent: 1,
			queue_size: 10,
		}),
		saveSettings: vi.fn().mockResolvedValue({ writtenRoots: ['/projects/test'] }),
		getRunLiveOutput: vi.fn().mockReturnValue(null),
		getRunStory: vi.fn().mockReturnValue(null),
		getActiveRunProgress: vi.fn().mockReturnValue([]),
		getStatus: vi.fn().mockReturnValue([]),
		getActiveRuns: vi.fn().mockReturnValue([]),
		getActivityLog: vi.fn().mockReturnValue([]),
		getFleetSummary: vi.fn().mockReturnValue(null),
		getBatteryList: vi.fn().mockReturnValue(null),
		setSubscriptionOnBattery: vi.fn().mockResolvedValue({ ok: true, updated: ['beat'] }),
		getFleetHourRuns: vi.fn().mockReturnValue([]),
		start: vi.fn(),
		stop: vi.fn(),
		stopRun: vi.fn().mockReturnValue(true),
		stopAll: vi.fn(),
		triggerSubscription: vi.fn().mockReturnValue(true),
		notifyAutoRunCompleted: vi.fn().mockReturnValue(1),
		getQueueStatus: vi.fn().mockReturnValue(new Map()),
		refreshSession: vi.fn(),
		removeSession: vi.fn(),
		getGraphData: vi.fn().mockReturnValue([]),
		isEnabled: vi.fn().mockReturnValue(false),
	};
}

describe('Cue IPC Handlers', () => {
	let mockEngine: ReturnType<typeof createMockEngine>;
	// The stored Encore flags; unset resolves to the defaults (Cue on).
	let encoreFeatures: Record<string, boolean> | undefined;
	const settingsStore = {
		get: (key: string) => (key === 'encoreFeatures' ? encoreFeatures : undefined),
	};

	beforeEach(() => {
		registeredHandlers.clear();
		hostState.sessions = [{ id: 's1', projectRoot: '/projects/test' }];
		hostState.remotes = [];
		vi.clearAllMocks();
		// clearAllMocks wipes call history but NOT return values, so the
		// change-detection reads in cue:writeYaml could otherwise inherit a
		// mockReturnValue from a prior test and silently skip a write. Reset the
		// read mocks to their "nothing on disk" default each test.
		vi.mocked(readCueConfigFile).mockReturnValue(null);
		vi.mocked(readCuePromptFile).mockReturnValue(null);
		vi.mocked(validateCueConfig).mockReturnValue({ valid: true, errors: [] });
		mockEngine = createMockEngine();
		encoreFeatures = undefined;
	});

	afterEach(() => {
		registeredHandlers.clear();
	});

	function registerAndGetHandler(channel: string) {
		registerCueHandlers({
			getCueEngine: () => mockEngine as any,
			settingsStore,
		});
		const handler = registeredHandlers.get(channel);
		if (!handler) {
			throw new Error(`Handler for channel "${channel}" not registered`);
		}
		return handler;
	}

	describe('handler registration', () => {
		it('should register all expected IPC channels', () => {
			registerCueHandlers({
				getCueEngine: () => mockEngine as any,
				settingsStore,
			});

			const expectedChannels = [
				'cue:getSettings',
				'cue:getStatus',
				'cue:getActiveRuns',
				'cue:getActivityLog',
				'cue:getFleetSummary',
				'cue:getBatteryList',
				'cue:setSubscriptionOnBattery',
				'cue:getFleetHourRuns',
				'cue:enable',
				'cue:disable',
				'cue:stopRun',
				'cue:stopAll',
				'cue:triggerSubscription',
				'cue:notifyAutoRunCompleted',
				'cue:getQueueStatus',
				'cue:refreshSession',
				'cue:removeSession',
				'cue:getGraphData',
				'cue:readYaml',
				'cue:writeYaml',
				'cue:deleteYaml',
				'cue:validateYaml',
				'cue:renamePipeline',
				'cue:setPipelinesEnabled',
				'cue:savePipelineLayout',
				'cue:loadPipelineLayout',
			];

			for (const channel of expectedChannels) {
				expect(registeredHandlers.has(channel)).toBe(true);
			}
		});
	});

	describe('engine not initialized', () => {
		it('should throw when engine is null', async () => {
			registerCueHandlers({
				getCueEngine: () => null,
				settingsStore,
			});

			const handler = registeredHandlers.get('cue:getStatus')!;
			await expect(handler(null)).rejects.toThrow('Cue engine not initialized');
		});
	});

	describe('cue:getStatus', () => {
		it('should delegate to engine.getStatus()', async () => {
			const mockStatus = [
				{
					sessionId: 's1',
					sessionName: 'Test',
					toolType: 'claude-code',
					enabled: true,
					subscriptionCount: 2,
					activeRuns: 0,
				},
			];
			mockEngine.getStatus.mockReturnValue(mockStatus);

			const handler = registerAndGetHandler('cue:getStatus');
			const result = await handler(null);
			expect(result).toEqual(mockStatus);
			expect(mockEngine.getStatus).toHaveBeenCalledOnce();
		});
	});

	describe('cue:getActiveRuns', () => {
		it('should delegate to engine.getActiveRuns()', async () => {
			const mockRuns = [{ runId: 'r1', status: 'running' }];
			mockEngine.getActiveRuns.mockReturnValue(mockRuns);

			const handler = registerAndGetHandler('cue:getActiveRuns');
			const result = await handler(null);
			expect(result).toEqual(mockRuns);
			expect(mockEngine.getActiveRuns).toHaveBeenCalledOnce();
		});
	});

	describe('cue:getActivityLog', () => {
		it('should delegate to engine.getActivityLog() with limit', async () => {
			const mockLog = [{ runId: 'r1', status: 'completed' }];
			mockEngine.getActivityLog.mockReturnValue(mockLog);

			const handler = registerAndGetHandler('cue:getActivityLog');
			const result = await handler(null, { limit: 10 });
			expect(result).toEqual(mockLog);
			expect(mockEngine.getActivityLog).toHaveBeenCalledWith(10);
		});

		it('should pass undefined limit when not provided', async () => {
			const handler = registerAndGetHandler('cue:getActivityLog');
			await handler(null, {});
			expect(mockEngine.getActivityLog).toHaveBeenCalledWith(undefined);
		});
	});

	describe('cue:setSubscriptionOnBattery', () => {
		it('writes a known choice or its removal, and refuses anything else', async () => {
			const handler = registerAndGetHandler('cue:setSubscriptionOnBattery');
			await handler(null, { subscriptionId: 'a1::p::beat', onBattery: 'hold' });
			await handler(null, { subscriptionId: 'a1::p::beat', onBattery: null });
			expect(mockEngine.setSubscriptionOnBattery.mock.calls).toEqual([
				['a1::p::beat', 'hold'],
				['a1::p::beat', null],
			]);
			expect(
				await handler(null, { subscriptionId: 'a1::p::beat', onBattery: 'auto' })
			).toMatchObject({ ok: false });
			expect(mockEngine.setSubscriptionOnBattery).toHaveBeenCalledTimes(2);
		});
	});

	describe('cue:getFleetSummary', () => {
		it('delegates to engine.getFleetSummary() and returns its summary', async () => {
			const summary = { generatedAtMs: 1, pipelineCount: 2, agentCount: 2 };
			mockEngine.getFleetSummary.mockReturnValue(summary);

			const handler = registerAndGetHandler('cue:getFleetSummary');
			const result = await handler(null);
			expect(result).toEqual(summary);
			expect(mockEngine.getFleetSummary).toHaveBeenCalledOnce();
		});
	});

	describe('cue:getFleetHourRuns', () => {
		it('forwards the window and heartbeat flag to engine.getFleetHourRuns()', async () => {
			const runs = [{ sessionId: 'alpha', subscriptionName: 'Nightly Digest', runs: 2 }];
			mockEngine.getFleetHourRuns.mockReturnValue(runs);
			const options = { startMs: 1_000, endMs: 3_601_000, includeHeartbeats: false };

			const handler = registerAndGetHandler('cue:getFleetHourRuns');
			const result = await handler(null, options);
			expect(result).toEqual(runs);
			expect(mockEngine.getFleetHourRuns).toHaveBeenCalledWith(options);
		});
	});

	it('does not register the removed cue:getEventCount channel', () => {
		registerCueHandlers({ getCueEngine: () => mockEngine as any, settingsStore });
		expect(registeredHandlers.has('cue:getEventCount')).toBe(false);
	});

	describe('cue:enable', () => {
		it('should call engine.start() with system-boot reason', async () => {
			const handler = registerAndGetHandler('cue:enable');
			await handler(null);
			expect(mockEngine.start).toHaveBeenCalledWith('system-boot');
		});
		it('does not acknowledge enable before async start settles and propagates its rejection', async () => {
			let rejectStart!: (error: Error) => void;
			mockEngine.start.mockReturnValueOnce(
				new Promise<void>((_resolve, reject) => {
					rejectStart = reject;
				}) as any
			);
			const handler = registerAndGetHandler('cue:enable');
			let settled = false;
			const result = handler(null) as Promise<void>;
			void result.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				}
			);
			await Promise.resolve();
			expect(settled).toBe(false);
			const assertion = expect(result).rejects.toThrow('startup failed');
			rejectStart(new Error('startup failed'));
			await assertion;
		});
	});

	describe('with Maestro Cue switched off', () => {
		beforeEach(() => {
			encoreFeatures = { maestroCue: false };
		});

		it.each([
			['cue:enable', []],
			['cue:saveSettings', [{ settings: {} }]],
			['cue:triggerSubscription', [{ subscriptionName: 'my-sub' }]],
			['cue:refreshSession', [{ sessionId: 's1', projectRoot: '/p' }]],
			['cue:writeYaml', [{ projectRoot: '/p', content: 'subscriptions: []' }]],
			['cue:deleteYaml', [{ projectRoot: '/p' }]],
			['cue:savePipelineLayout', [{ layout: {} }]],
			['cue:renamePipeline', [{ oldName: 'Old', newName: 'New' }]],
			['cue:updateScheduledTask', [{ projectRoot: '/p', name: 'n', patch: {} }]],
			['cue:cancelScheduledTask', [{ projectRoot: '/p', name: 'n' }]],
		])('%s refuses with CueDisabled and touches nothing', async (channel, args) => {
			const handler = registerAndGetHandler(channel);
			await expect(handler(null, ...args)).rejects.toThrow('CueDisabled');
			expect(mockEngine.start).not.toHaveBeenCalled();
			expect(mockEngine.triggerSubscription).not.toHaveBeenCalled();
			expect(mockEngine.refreshSession).not.toHaveBeenCalled();
			expect(writeCueConfigFile).not.toHaveBeenCalled();
		});

		it('answers an Auto Run end with 0 instead of refusing, and fires nothing', async () => {
			const handler = registerAndGetHandler('cue:notifyAutoRunCompleted');
			await expect(
				handler(null, {
					sessionId: 's1',
					documents: [],
					completedTasks: 1,
					totalTasks: 1,
					status: 'completed',
					elapsedTimeMs: 5,
				})
			).resolves.toBe(0);
			expect(mockEngine.notifyAutoRunCompleted).not.toHaveBeenCalled();
		});

		it('does not ask for the engine when an Auto Run ends, so a switched-off Cue is never built', async () => {
			// In the app this getter builds the engine on first use.
			const getCueEngine = vi.fn(() => mockEngine as any);
			registerCueHandlers({ getCueEngine, settingsStore });
			const handler = registeredHandlers.get('cue:notifyAutoRunCompleted')!;

			await expect(
				handler(null, {
					sessionId: 's1',
					documents: [],
					completedTasks: 1,
					totalTasks: 1,
					status: 'completed',
					elapsedTimeMs: 5,
				})
			).resolves.toBe(0);
			expect(getCueEngine).not.toHaveBeenCalled();
		});

		it('still lets the engine be stopped', async () => {
			const handler = registerAndGetHandler('cue:disable');
			await handler(null);
			expect(mockEngine.stop).toHaveBeenCalledOnce();
		});
	});

	describe('cue:disable', () => {
		it('should call engine.stop()', async () => {
			const handler = registerAndGetHandler('cue:disable');
			await handler(null);
			expect(mockEngine.stop).toHaveBeenCalledOnce();
		});
	});

	describe('cue:removeSession', () => {
		it('should call engine.removeSession()', async () => {
			const handler = registerAndGetHandler('cue:removeSession');
			await handler(null, { sessionId: 's1' });
			expect(mockEngine.removeSession).toHaveBeenCalledWith('s1');
		});
	});

	describe('cue:stopRun', () => {
		it('should delegate to engine.stopRun() with runId', async () => {
			mockEngine.stopRun.mockReturnValue(true);
			const handler = registerAndGetHandler('cue:stopRun');
			const result = await handler(null, { runId: 'run-123' });
			expect(result).toBe(true);
			expect(mockEngine.stopRun).toHaveBeenCalledWith('run-123');
		});

		it('should return false when run not found', async () => {
			mockEngine.stopRun.mockReturnValue(false);
			const handler = registerAndGetHandler('cue:stopRun');
			const result = await handler(null, { runId: 'nonexistent' });
			expect(result).toBe(false);
		});
	});

	describe('cue:stopAll', () => {
		it('should call engine.stopAll()', async () => {
			const handler = registerAndGetHandler('cue:stopAll');
			await handler(null);
			expect(mockEngine.stopAll).toHaveBeenCalledOnce();
		});
	});

	describe('cue:refreshSession', () => {
		it('should delegate to engine.refreshSession()', async () => {
			const handler = registerAndGetHandler('cue:refreshSession');
			await handler(null, { sessionId: 's1', projectRoot: '/projects/test' });
			expect(mockEngine.refreshSession).toHaveBeenCalledWith('s1', '/projects/test');
		});
	});
	describe('host-mounted remote files', () => {
		const remoteRoot = '/home/dev/app';
		const mountedRoot = '/mnt/box/home/dev/app';
		beforeEach(() => {
			hostState.sessions = [
				{
					id: 'remote',
					name: 'Remote',
					toolType: 'claude-code',
					projectRoot: remoteRoot,
					sessionSshRemoteConfig: { enabled: true, remoteId: 'box' },
				},
			];
			hostState.remotes = [{ id: 'box', hostMountRoot: '/mnt/box' }];
		});
		it('reads by identity and refreshes using the host mount', async () => {
			await registerAndGetHandler('cue:readYaml')(null, {
				projectRoot: remoteRoot,
				sessionId: 'remote',
			});
			expect(readCueConfigFile).toHaveBeenCalledWith(mountedRoot);
			await registerAndGetHandler('cue:refreshSession')(null, {
				projectRoot: remoteRoot,
				sessionId: 'remote',
			});
			expect(mockEngine.refreshSession).toHaveBeenCalledWith('remote', mountedRoot);
		});
		it('writes YAML, prompt files and pruning only through the mount', async () => {
			vi.mocked(yaml.load).mockReturnValue({ subscriptions: [] });
			await registerAndGetHandler('cue:writeYaml')(null, {
				projectRoot: remoteRoot,
				sessionId: 'remote',
				content: 'subscriptions: []',
				promptFiles: { '.maestro/prompts/work.md': 'work' },
			});
			expect(writeCueConfigFile).toHaveBeenCalledWith(mountedRoot, 'subscriptions: []');
			expect(writeCuePromptFile).toHaveBeenCalledWith(
				mountedRoot,
				'.maestro/prompts/work.md',
				'work'
			);
			expect(pruneOrphanedPromptFiles).toHaveBeenCalledWith(mountedRoot, expect.any(Set));
		});
		it('deletes only the mounted project configuration', async () => {
			await registerAndGetHandler('cue:deleteYaml')(null, {
				projectRoot: remoteRoot,
				sessionId: 'remote',
			});
			expect(deleteCueConfigFile).toHaveBeenCalledWith(mountedRoot);
			expect(removeEmptyMaestroDir).toHaveBeenCalledWith(mountedRoot);
		});
		it('projects scheduled-task list/create/update/cancel boundaries', async () => {
			await registerAndGetHandler('cue:listScheduledTasks')(null);
			expect(collectScheduledTasks).toHaveBeenCalledWith([
				{ id: 'remote', name: 'Remote', projectRoot: mountedRoot },
			]);
			await registerAndGetHandler('cue:createScheduledTask')(null, {
				input: { agentId: 'remote' },
			});
			expect(createScheduledTask).toHaveBeenCalledWith(
				expect.objectContaining({ projectRoot: mountedRoot }),
				{ agentId: 'remote' }
			);
			await registerAndGetHandler('cue:updateScheduledTask')(null, {
				projectRoot: mountedRoot,
				name: 'task',
				patch: {},
			});
			expect(updateScheduledTask).toHaveBeenCalledWith(mountedRoot, 'task', {});
			await registerAndGetHandler('cue:cancelScheduledTask')(null, {
				projectRoot: mountedRoot,
				name: 'task',
			});
			expect(cancelScheduledTask).toHaveBeenCalledWith(mountedRoot, 'task');
		});
		it('rejects ambiguous raw roots but accepts identity or a projected mount', async () => {
			hostState.sessions.push({
				...hostState.sessions[0],
				id: 'second',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'other' },
			});
			hostState.remotes.push({ id: 'other', hostMountRoot: '/mnt/other' });
			const read = registerAndGetHandler('cue:readYaml');
			await expect(read(null, { projectRoot: remoteRoot })).rejects.toThrow('Ambiguous');
			await read(null, { projectRoot: remoteRoot, sessionId: 'second' });
			expect(readCueConfigFile).toHaveBeenLastCalledWith('/mnt/other/home/dev/app');
			await read(null, { projectRoot: mountedRoot });
			expect(readCueConfigFile).toHaveBeenLastCalledWith(mountedRoot);
		});
	});
	describe('cue:readYaml', () => {
		it('should return file content when file exists', async () => {
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: 'subscriptions: []',
			});

			const handler = registerAndGetHandler('cue:readYaml');
			const result = await handler(null, { projectRoot: '/projects/test' });
			expect(result).toBe('subscriptions: []');
			expect(readCueConfigFile).toHaveBeenCalledWith('/projects/test');
		});

		it('should return null when file does not exist', async () => {
			vi.mocked(readCueConfigFile).mockReturnValue(null);

			const handler = registerAndGetHandler('cue:readYaml');
			const result = await handler(null, { projectRoot: '/projects/test' });
			expect(result).toBeNull();
		});
	});

	describe('cue:writeYaml', () => {
		it('should delegate to writeCueConfigFile', async () => {
			const content = 'subscriptions:\n  - name: test\n    event: time.heartbeat';

			const handler = registerAndGetHandler('cue:writeYaml');
			await handler(null, { projectRoot: '/projects/test', content });
			expect(writeCueConfigFile).toHaveBeenCalledWith('/projects/test', content);
		});

		it('returns changed=true and writes when YAML differs from disk', async () => {
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: 'subscriptions: []',
			});
			const content = 'subscriptions:\n  - name: new';

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, { projectRoot: '/projects/test', content });

			expect(writeCueConfigFile).toHaveBeenCalledWith('/projects/test', content);
			expect(result).toEqual(expect.objectContaining({ changed: true }));
		});

		it('writes an unchecked save (no baseContent) under the cross-process lock', async () => {
			const content = 'subscriptions:\n  - name: new';
			// Record whether the YAML write ran while the lock was held.
			let lockHeld = false;
			let wroteUnderLock = false;
			withFileLockSyncSpy.mockImplementationOnce(<T>(_lockPath: string, fn: () => T): T => {
				lockHeld = true;
				try {
					return fn();
				} finally {
					lockHeld = false;
				}
			});
			vi.mocked(writeCueConfigFile).mockImplementationOnce((_root, _content) => {
				wroteUnderLock = lockHeld;
				return '/projects/test/.maestro/cue.yaml';
			});

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, { projectRoot: '/projects/test', content });

			expect(withFileLockSyncSpy).toHaveBeenCalledTimes(1);
			expect(withFileLockSyncSpy.mock.calls[0][0]).toBe(cueYamlLockPath('/projects/test'));
			expect(wroteUnderLock).toBe(true);
			expect(result).toEqual(expect.objectContaining({ changed: true }));
		});

		it('rejects an unchecked save with CueYamlLockBusyError when the lock stays busy', async () => {
			const lockPath = cueYamlLockPath('/projects/test');
			withFileLockSyncSpy.mockImplementationOnce(() => {
				throw new FileLockTimeoutError(lockPath, null);
			});

			const handler = registerAndGetHandler('cue:writeYaml');
			await expect(
				handler(null, {
					projectRoot: '/projects/test',
					content: 'subscriptions:\n  - name: new',
					promptFiles: { '.maestro/prompts/new.md': 'body' },
				})
			).rejects.toBeInstanceOf(CueYamlLockBusyError);
			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(writeCuePromptFile).not.toHaveBeenCalled();
			expect(pruneOrphanedPromptFiles).not.toHaveBeenCalled();
		});

		it('refuses a save built from a stale base and writes nothing (conflict)', async () => {
			// The editor loaded 'subscriptions: []'; a Scheduled Tasks edit or a
			// Memory Agent setup has since added a subscription on disk.
			const newer = 'subscriptions:\n  - name: heartbeat';
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: newer,
			});

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, {
				projectRoot: '/projects/test',
				content: 'subscriptions:\n  - name: mine',
				promptFiles: { '.maestro/prompts/mine.md': 'body' },
				baseContent: 'subscriptions: []',
			});

			expect(result).toEqual({ changed: false, content: newer, conflict: true });
			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(writeCuePromptFile).not.toHaveBeenCalled();
			expect(pruneOrphanedPromptFiles).not.toHaveBeenCalled();
		});

		it('leaves prompt files unwritten when the base changes between check and write', async () => {
			// The first read (the early check) still matches the base; every later read
			// is the other writer's newer text, seen by the guard under the lock.
			const base = 'subscriptions: []';
			const newer = 'subscriptions:\n  - name: heartbeat';
			vi.mocked(readCueConfigFile)
				.mockReturnValueOnce({ filePath: '/projects/test/.maestro/cue.yaml', raw: base })
				.mockReturnValue({ filePath: '/projects/test/.maestro/cue.yaml', raw: newer });

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, {
				projectRoot: '/projects/test',
				content: 'subscriptions:\n  - name: mine',
				promptFiles: { '.maestro/prompts/mine.md': 'body' },
				baseContent: base,
			});

			expect(result).toEqual(expect.objectContaining({ changed: false, conflict: true }));
			expect(writeCuePromptFile).not.toHaveBeenCalled();
			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(pruneOrphanedPromptFiles).not.toHaveBeenCalled();
		});

		it('refuses a save whose base said "no file" once a file exists', async () => {
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/maestro-cue.yaml',
				raw: 'subscriptions:\n  - name: legacy',
			});

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, {
				projectRoot: '/projects/test',
				content: 'subscriptions:\n  - name: mine',
				baseContent: null,
			});

			expect(result).toEqual(expect.objectContaining({ changed: false, conflict: true }));
			expect(writeCueConfigFile).not.toHaveBeenCalled();
		});

		it('writes when the base still matches the file on disk', async () => {
			const base = 'subscriptions: []';
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: base,
			});
			const content = 'subscriptions:\n  - name: mine';

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, {
				projectRoot: '/projects/test',
				content,
				baseContent: base,
				preserveForeign: false,
			});

			expect(writeCueConfigFile).toHaveBeenCalledWith('/projects/test', content);
			expect(result).toEqual({ changed: true, content });
		});

		it('skips the write and returns changed=false when YAML is byte-identical (layout-only save)', async () => {
			const content = 'subscriptions:\n  - name: same';
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: content,
			});

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, { projectRoot: '/projects/test', content });

			// Identical content must NOT touch cue.yaml: no mtime bump → the config
			// watcher stays quiet → the session never re-arms → no re-execution.
			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(result).toEqual(expect.objectContaining({ changed: false }));
		});

		it('skips an identical prompt file but still reports changed when YAML differs', async () => {
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: 'old yaml',
			});
			vi.mocked(readCuePromptFile).mockReturnValue('identical body');

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, {
				projectRoot: '/projects/test',
				content: 'subscriptions: []',
				promptFiles: { '.maestro/prompts/sub-1.md': 'identical body' },
			});

			expect(writeCuePromptFile).not.toHaveBeenCalled();
			expect(result).toEqual(expect.objectContaining({ changed: true }));
		});

		it('returns changed=true when only a prompt file changed (YAML identical)', async () => {
			const content = 'subscriptions: []';
			vi.mocked(readCueConfigFile).mockReturnValue({
				filePath: '/projects/test/.maestro/cue.yaml',
				raw: content,
			});
			vi.mocked(readCuePromptFile).mockReturnValue('old body');

			const handler = registerAndGetHandler('cue:writeYaml');
			const result = await handler(null, {
				projectRoot: '/projects/test',
				content,
				promptFiles: { '.maestro/prompts/sub-1.md': 'new body' },
			});

			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(writeCuePromptFile).toHaveBeenCalledWith(
				'/projects/test',
				'.maestro/prompts/sub-1.md',
				'new body'
			);
			expect(result).toEqual(expect.objectContaining({ changed: true }));
		});

		it('adds fan_out_prompt_files entries to the prune keep-set', async () => {
			// Regression guard: without this, per-agent fan-out prompt files
			// would be deleted by pruneOrphanedPromptFiles on every save -
			// only `prompt_file` and `output_prompt_file` were kept.
			vi.mocked(yaml.load).mockReturnValue({
				subscriptions: [
					{
						name: 'fan-out',
						event: 'app.startup',
						fan_out: ['A', 'B', 'C'],
						fan_out_prompt_files: [
							'.maestro/prompts/a-pipe.md',
							'.maestro/prompts/b-pipe.md',
							'.maestro/prompts/c-pipe.md',
						],
					},
				],
			});

			const handler = registerAndGetHandler('cue:writeYaml');
			await handler(null, { projectRoot: '/projects/test', content: 'ignored-by-mock' });

			expect(pruneOrphanedPromptFiles).toHaveBeenCalledTimes(1);
			const [, keepSet] = vi.mocked(pruneOrphanedPromptFiles).mock.calls[0];
			const kept = [...(keepSet as Iterable<string>)];
			expect(kept).toEqual(
				expect.arrayContaining([
					'.maestro/prompts/a-pipe.md',
					'.maestro/prompts/b-pipe.md',
					'.maestro/prompts/c-pipe.md',
				])
			);
		});

		it('should also write external prompt files when provided', async () => {
			const content = 'subscriptions: []';
			const promptFiles = {
				'.maestro/prompts/sub-1.md': 'prompt body 1',
				'.maestro/prompts/sub-2.md': 'prompt body 2',
			};

			const handler = registerAndGetHandler('cue:writeYaml');
			await handler(null, { projectRoot: '/projects/test', content, promptFiles });

			expect(writeCueConfigFile).toHaveBeenCalledWith('/projects/test', content);
			expect(writeCuePromptFile).toHaveBeenCalledWith(
				'/projects/test',
				'.maestro/prompts/sub-1.md',
				'prompt body 1'
			);
			expect(writeCuePromptFile).toHaveBeenCalledWith(
				'/projects/test',
				'.maestro/prompts/sub-2.md',
				'prompt body 2'
			);
		});

		// Security-hardening tests: reject malformed prompt-file keys that
		// could write outside the .maestro/prompts/ directory. The handler
		// validates and throws synchronously from inside the async callback -
		// vi.mock's `withIpcErrorLogging` preserves the rejection.
		//
		// Every negative case must also assert that writeCueConfigFile was
		// NOT called - rejecting the promptFile loop must abort the whole
		// save, otherwise the YAML would land on disk while referencing a
		// prompt file that was never written.
		describe('prompt-file path hardening', () => {
			it('rejects empty string keys', async () => {
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { '': 'x' },
					})
				).rejects.toThrow(/must be a non-empty string/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('rejects absolute paths', async () => {
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { '/etc/passwd.md': 'x' },
					})
				).rejects.toThrow(/must be a relative path/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('rejects paths with parent-directory segments', async () => {
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { '../../escape.md': 'x' },
					})
				).rejects.toThrow(/"\." or "\.\." segment/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('rejects paths with single-dot segments', async () => {
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { '.maestro/prompts/./sub.md': 'x' },
					})
				).rejects.toThrow(/"\." or "\.\." segment/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('rejects paths that resolve outside .maestro/prompts/', async () => {
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { 'not-prompts/file.md': 'x' },
					})
				).rejects.toThrow(/resolves outside the .maestro\/prompts directory/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('rejects paths with mixed-in parent segments that pre-normalize to a valid location', async () => {
				// 'prompts/../../escape.md' - .split('/') catches the '..'
				// segment before path.resolve normalizes it away.
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { '.maestro/prompts/../../escape.md': 'x' },
					})
				).rejects.toThrow(/"\." or "\.\." segment/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('rejects non-.md extensions', async () => {
				const handler = registerAndGetHandler('cue:writeYaml');
				await expect(
					handler(null, {
						projectRoot: '/projects/test',
						content: 'subscriptions: []',
						promptFiles: { '.maestro/prompts/payload.sh': 'x' },
					})
				).rejects.toThrow(/must end with .md/);
				expect(writeCuePromptFile).not.toHaveBeenCalled();
				expect(writeCueConfigFile).not.toHaveBeenCalled();
			});

			it('normalizes Windows backslash paths to forward-slash before writing', async () => {
				// Only meaningful on non-Windows, where path.sep is '/'. Windows
				// already accepts both separators via path.resolve.
				if (process.platform === 'win32') return;
				const handler = registerAndGetHandler('cue:writeYaml');
				await handler(null, {
					projectRoot: '/projects/test',
					content: 'subscriptions: []',
					promptFiles: { '.maestro\\prompts\\sub.md': 'body' },
				});
				// Normalized separator is stored as the written-file key.
				expect(writeCuePromptFile).toHaveBeenCalledWith(
					'/projects/test',
					'.maestro/prompts/sub.md',
					'body'
				);
			});
		});

		it('rejects malformed YAML before writing cue.yaml or prompt files', async () => {
			vi.mocked(yaml.load).mockImplementationOnce(() => {
				throw new Error('bad indentation');
			});
			const handler = registerAndGetHandler('cue:writeYaml');
			await expect(
				handler(null, {
					projectRoot: '/projects/test',
					content: '{{bad',
					promptFiles: { '.maestro/prompts/sub.md': 'body' },
				})
			).rejects.toThrow(/invalid YAML: bad indentation/);
			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(writeCuePromptFile).not.toHaveBeenCalled();
		});

		it('rejects schema-invalid config before writing cue.yaml or prompt files', async () => {
			vi.mocked(yaml.load).mockReturnValueOnce({ subscriptions: 'not-an-array' });
			vi.mocked(validateCueConfig).mockReturnValueOnce({
				valid: false,
				errors: ['Config must have a "subscriptions" array'],
			});
			const handler = registerAndGetHandler('cue:writeYaml');
			await expect(
				handler(null, {
					projectRoot: '/projects/test',
					content: 'subscriptions: not-an-array',
					promptFiles: { '.maestro/prompts/sub.md': 'body' },
				})
			).rejects.toThrow(/invalid Cue configuration/);
			expect(writeCueConfigFile).not.toHaveBeenCalled();
			expect(writeCuePromptFile).not.toHaveBeenCalled();
		});
	});

	describe('cue:saveSettings hardening (F-13)', () => {
		it('validates settings before calling engine.saveSettings()', async () => {
			const handler = registerAndGetHandler('cue:saveSettings');
			await expect(
				handler(null, {
					settings: { timeout_minutes: 0 },
				})
			).rejects.toThrow(/Invalid Cue settings/);
			expect(mockEngine.saveSettings).not.toHaveBeenCalled();
		});

		it('delegates valid settings to engine.saveSettings()', async () => {
			const handler = registerAndGetHandler('cue:saveSettings');
			const result = await handler(null, {
				settings: {
					timeout_minutes: 30,
					timeout_on_fail: 'break',
					max_concurrent: 2,
					queue_size: 10,
				},
			});
			expect(result).toEqual({ writtenRoots: ['/projects/test'] });
			expect(mockEngine.saveSettings).toHaveBeenCalledOnce();
		});
	});

	describe('cue:getRunLiveOutput tail cap (F-07)', () => {
		it('caps oversized stdout/stderr payloads to 64 KB with truncation marker', async () => {
			mockEngine.getRunLiveOutput.mockReturnValue({
				stdout: 'A'.repeat(200 * 1024) + 'STDOUT_END',
				stderr: 'B'.repeat(200 * 1024) + 'STDERR_END',
			});

			const handler = registerAndGetHandler('cue:getRunLiveOutput');
			const result = (await handler(null, { runId: 'run-1' })) as {
				stdout: string;
				stderr: string;
			};

			expect(result.stdout.startsWith('[truncated ')).toBe(true);
			expect(result.stdout.endsWith('STDOUT_END')).toBe(true);
			expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThan(65 * 1024);

			expect(result.stderr.startsWith('[truncated ')).toBe(true);
			expect(result.stderr.endsWith('STDERR_END')).toBe(true);
			expect(Buffer.byteLength(result.stderr, 'utf8')).toBeLessThan(65 * 1024);
		});
	});

	describe('cue:deleteYaml', () => {
		it('should delegate to deleteCueConfigFile and return its result', async () => {
			vi.mocked(deleteCueConfigFile).mockReturnValue(true);

			const handler = registerAndGetHandler('cue:deleteYaml');
			const result = await handler(null, { projectRoot: '/projects/test' });
			expect(result).toEqual({ deleted: true, preservedForeign: 0 });
			expect(deleteCueConfigFile).toHaveBeenCalledWith('/projects/test');
		});

		it('returns false when there is nothing to delete', async () => {
			vi.mocked(deleteCueConfigFile).mockReturnValue(false);

			const handler = registerAndGetHandler('cue:deleteYaml');
			const result = await handler(null, { projectRoot: '/projects/test' });
			expect(result).toEqual({ deleted: false, preservedForeign: 0 });
		});

		it('prunes all .md prompt files and removes the empty prompts dir', async () => {
			// The "Remove Cue configuration" button must collapse the project's
			// `.maestro` footprint - deleting the yaml alone used to leave
			// orphaned prompt files behind forever.
			vi.mocked(deleteCueConfigFile).mockReturnValue(true);

			const handler = registerAndGetHandler('cue:deleteYaml');
			await handler(null, { projectRoot: '/projects/test' });

			// Keep-set is empty - everything in .maestro/prompts/ is orphaned.
			expect(pruneOrphanedPromptFiles).toHaveBeenCalledWith('/projects/test', []);
			// Then collapse the now-empty prompts directory, then .maestro/ itself.
			expect(removeEmptyPromptsDir).toHaveBeenCalledWith('/projects/test');
			expect(removeEmptyMaestroDir).toHaveBeenCalledWith('/projects/test');
		});

		it('prunes prompts even when the yaml file was already absent', async () => {
			// Users sometimes delete cue.yaml by hand, then click the Remove
			// button. Cleanup must still run so orphaned prompts don't linger.
			vi.mocked(deleteCueConfigFile).mockReturnValue(false);

			const handler = registerAndGetHandler('cue:deleteYaml');
			await handler(null, { projectRoot: '/projects/test' });

			expect(pruneOrphanedPromptFiles).toHaveBeenCalledWith('/projects/test', []);
			expect(removeEmptyPromptsDir).toHaveBeenCalledWith('/projects/test');
			expect(removeEmptyMaestroDir).toHaveBeenCalledWith('/projects/test');
		});
	});

	describe('cue:validateYaml', () => {
		it('should return valid result for valid YAML', async () => {
			const content = 'subscriptions: []';
			vi.mocked(yaml.load).mockReturnValue({ subscriptions: [] });
			vi.mocked(validateCueConfig).mockReturnValue({ valid: true, errors: [] });

			const handler = registerAndGetHandler('cue:validateYaml');
			const result = await handler(null, { content });
			expect(result).toEqual({ valid: true, errors: [] });
			expect(yaml.load).toHaveBeenCalledWith(content);
			expect(validateCueConfig).toHaveBeenCalledWith({ subscriptions: [] });
		});

		it('should return errors for invalid config', async () => {
			const content = 'subscriptions: invalid';
			vi.mocked(yaml.load).mockReturnValue({ subscriptions: 'invalid' });
			vi.mocked(validateCueConfig).mockReturnValue({
				valid: false,
				errors: ['Config must have a "subscriptions" array'],
			});

			const handler = registerAndGetHandler('cue:validateYaml');
			const result = await handler(null, { content });
			expect(result).toEqual({
				valid: false,
				errors: ['Config must have a "subscriptions" array'],
			});
		});

		it('should return parse error for malformed YAML', async () => {
			const content = '{{invalid yaml';
			vi.mocked(yaml.load).mockImplementation(() => {
				throw new Error('bad indentation');
			});

			const handler = registerAndGetHandler('cue:validateYaml');
			const result = await handler(null, { content });
			expect(result).toEqual({
				valid: false,
				errors: ['YAML parse error: bad indentation'],
			});
		});
	});

	describe('edge cases', () => {
		it('cue:getStatus returns empty array when engine not started', async () => {
			// Engine exists but getStatus returns empty (no sessions registered)
			mockEngine.getStatus.mockReturnValue([]);

			const handler = registerAndGetHandler('cue:getStatus');
			const result = await handler(null);
			expect(result).toEqual([]);
			expect(mockEngine.getStatus).toHaveBeenCalledOnce();
		});

		it('cue:getActivityLog with limit returns bounded results', async () => {
			const manyEntries = Array.from({ length: 10 }, (_, i) => ({
				runId: `r${i}`,
				sessionId: 's1',
				sessionName: 'Test',
				subscriptionName: 'timer',
				event: {
					id: `e${i}`,
					type: 'time.heartbeat',
					timestamp: new Date().toISOString(),
					triggerName: 'timer',
					payload: {},
				},
				status: 'completed',
				stdout: '',
				stderr: '',
				exitCode: 0,
				durationMs: 100,
				startedAt: new Date().toISOString(),
				endedAt: new Date().toISOString(),
			}));

			// Simulate engine returning only the last 2 entries (bounded by limit)
			mockEngine.getActivityLog.mockReturnValue(manyEntries.slice(-2));

			const handler = registerAndGetHandler('cue:getActivityLog');
			const result = await handler(null, { limit: 2 });

			expect(result).toHaveLength(2);
			expect(mockEngine.getActivityLog).toHaveBeenCalledWith(2);
		});

		it('cue:validateYaml handles empty content', async () => {
			// Empty string: yaml.load returns undefined/null for empty input
			vi.mocked(yaml.load).mockReturnValue(undefined);
			vi.mocked(validateCueConfig).mockReturnValue({
				valid: false,
				errors: ['Config must have a "subscriptions" array'],
			});

			const handler = registerAndGetHandler('cue:validateYaml');
			const result = (await handler(null, { content: '' })) as { valid: boolean; errors: string[] };

			expect(result.valid).toBe(false);
			expect(result.errors.length).toBeGreaterThan(0);
		});
	});

	describe('cue:savePipelineLayout', () => {
		it('should delegate to savePipelineLayout', async () => {
			const layout = {
				pipelines: [{ id: 'p1', name: 'Pipeline 1', color: '#06b6d4', nodes: [], edges: [] }],
				selectedPipelineId: 'p1',
				viewport: { x: 0, y: 0, zoom: 1 },
			};

			const handler = registerAndGetHandler('cue:savePipelineLayout');
			await handler(null, { layout });
			expect(savePipelineLayout).toHaveBeenCalledWith(layout);
		});
	});

	describe('cue:renamePipeline', () => {
		const okResult = {
			renamed: true,
			subscriptionsUpdated: 2,
			filesWritten: ['/a/.maestro/cue.yaml'],
			warnings: [],
		};

		it('enumerates the roots itself rather than trusting the caller', async () => {
			// The invariant that matters: a cross-agent pipeline is physically N
			// files at N roots, and the engine is the only side that knows the
			// whole set. A handler that renamed only a caller-supplied root would
			// leave half the pipeline under the old name.
			mockEngine.getStatus.mockReturnValue([
				{ projectRoot: '/a' },
				{ projectRoot: '/b' },
				{ projectRoot: '/c' },
			]);
			vi.mocked(renamePipelineOnDisk).mockReturnValue(okResult);

			const handler = registerAndGetHandler('cue:renamePipeline');
			await handler(null, { oldName: 'Old', newName: 'New' });

			expect(renamePipelineOnDisk).toHaveBeenCalledWith(['/a', '/b', '/c'], 'Old', 'New');
		});

		it('drops a session with no usable project root', async () => {
			// A session can be registered before its root resolves. Passing '' or
			// undefined down would make the rename resolve a config path relative
			// to the process cwd.
			mockEngine.getStatus.mockReturnValue([
				{ projectRoot: '/a' },
				{ projectRoot: '' },
				{ projectRoot: undefined },
				{},
			]);
			vi.mocked(renamePipelineOnDisk).mockReturnValue(okResult);

			const handler = registerAndGetHandler('cue:renamePipeline');
			await handler(null, { oldName: 'Old', newName: 'New' });

			expect(renamePipelineOnDisk).toHaveBeenCalledWith(['/a'], 'Old', 'New');
		});

		it('returns the result unchanged, including a refusal', async () => {
			// The renderer decides how to present a refusal, so the handler must
			// not flatten one into a thrown error or a bare boolean.
			const refusal = {
				renamed: false,
				subscriptionsUpdated: 0,
				filesWritten: [],
				reason: 'the name is unchanged',
				warnings: ['could not read /b/.maestro/cue.yaml: EACCES'],
			};
			mockEngine.getStatus.mockReturnValue([{ projectRoot: '/a' }]);
			vi.mocked(renamePipelineOnDisk).mockReturnValue(refusal);

			const handler = registerAndGetHandler('cue:renamePipeline');
			await expect(handler(null, { oldName: 'Old', newName: 'Old' })).resolves.toEqual(refusal);
		});

		it('throws when the engine is not initialized', async () => {
			registerCueHandlers({ getCueEngine: () => null, settingsStore });
			const handler = registeredHandlers.get('cue:renamePipeline')!;
			await expect(handler(null, { oldName: 'Old', newName: 'New' })).rejects.toThrow();
			expect(renamePipelineOnDisk).not.toHaveBeenCalled();
		});
	});

	describe('cue:setPipelinesEnabled', () => {
		it('writes across every agent root on this install and refreshes the touched agents', async () => {
			hostState.sessions = [
				{ id: 'a1', name: 'A', toolType: 'claude-code', projectRoot: '/a', cwd: '/a' },
				{ id: 'b1', name: 'B', toolType: 'codex', projectRoot: '', cwd: '/b' },
				{ id: 't1', name: 'T', toolType: 'terminal', projectRoot: '/t', cwd: '/t' },
			];
			const result = { subscriptionsUpdated: 3, rootsWritten: ['/a'], warnings: [] };
			vi.mocked(setCuePipelinesEnabled).mockResolvedValue(result);
			mockEngine.refreshSession.mockResolvedValue(undefined);

			const handler = registerAndGetHandler('cue:setPipelinesEnabled');
			await expect(
				handler(null, { pipelineNames: ['Bench Lab'], enabled: false })
			).resolves.toEqual(result);

			expect(setCuePipelinesEnabled).toHaveBeenCalledWith({
				projectRoots: ['/a', '/b'],
				pipelineNames: ['Bench Lab'],
				enabled: false,
				knownAgentIds: new Set(['a1', 'b1', 't1']),
			});
			expect(mockEngine.refreshSession).toHaveBeenCalledTimes(1);
			expect(mockEngine.refreshSession).toHaveBeenCalledWith('a1', '/a');
		});

		it('still writes when the engine is not running', async () => {
			// The YAML is the source of truth; the watcher catches up when Cue starts.
			vi.mocked(setCuePipelinesEnabled).mockResolvedValue({
				subscriptionsUpdated: 1,
				rootsWritten: ['/a'],
				warnings: [],
			});
			registerCueHandlers({ getCueEngine: () => null, settingsStore });
			const handler = registeredHandlers.get('cue:setPipelinesEnabled')!;
			await handler(null, { pipelineNames: ['X'], enabled: true });
			expect(setCuePipelinesEnabled).toHaveBeenCalledOnce();
		});

		it('suspends while Cue is off but refuses to resume', async () => {
			// Suspend only stops triggers, so it stays open like stop and disable.
			encoreFeatures = { maestroCue: false };
			vi.mocked(setCuePipelinesEnabled).mockResolvedValue({
				subscriptionsUpdated: 1,
				rootsWritten: [],
				warnings: [],
			});
			const handler = registerAndGetHandler('cue:setPipelinesEnabled');
			await handler(null, { pipelineNames: ['X'], enabled: false });
			expect(setCuePipelinesEnabled).toHaveBeenCalledOnce();
			await expect(handler(null, { pipelineNames: ['X'], enabled: true })).rejects.toThrow(
				'CueDisabled'
			);
			expect(setCuePipelinesEnabled).toHaveBeenCalledOnce();
		});
	});

	describe('cue:notifyAutoRunCompleted', () => {
		const report = {
			sessionId: 's1',
			documents: ['phase-1'],
			completedTasks: 3,
			totalTasks: 4,
			status: 'stopped',
			elapsedTimeMs: 9000,
		};

		it('hands the parsed report to the engine and answers how many subscriptions fired', async () => {
			const handler = registerAndGetHandler('cue:notifyAutoRunCompleted');
			await expect(handler(null, { ...report, extra: 'ignored' })).resolves.toBe(1);
			expect(mockEngine.notifyAutoRunCompleted).toHaveBeenCalledWith(report);
		});

		it('rejects a malformed report without reaching the engine', async () => {
			const handler = registerAndGetHandler('cue:notifyAutoRunCompleted');
			await expect(handler(null, { ...report, status: 'exploded' })).rejects.toThrow(
				'malformed Auto Run completion'
			);
			expect(mockEngine.notifyAutoRunCompleted).not.toHaveBeenCalled();
		});

		it('answers 0 when there is no engine', async () => {
			registerCueHandlers({ getCueEngine: () => null, settingsStore });
			const handler = registeredHandlers.get('cue:notifyAutoRunCompleted')!;
			await expect(handler(null, report)).resolves.toBe(0);
		});
	});

	describe('cue:triggerSubscription', () => {
		it('should pass subscriptionName to engine.triggerSubscription()', async () => {
			const handler = registerAndGetHandler('cue:triggerSubscription');
			await handler(null, { subscriptionName: 'my-sub' });
			expect(mockEngine.triggerSubscription).toHaveBeenCalledWith('my-sub', undefined, undefined);
		});

		it('should pass prompt to engine.triggerSubscription()', async () => {
			const handler = registerAndGetHandler('cue:triggerSubscription');
			await handler(null, { subscriptionName: 'my-sub', prompt: 'custom prompt' });
			expect(mockEngine.triggerSubscription).toHaveBeenCalledWith(
				'my-sub',
				'custom prompt',
				undefined
			);
		});

		it('should pass sourceAgentId to engine.triggerSubscription()', async () => {
			const handler = registerAndGetHandler('cue:triggerSubscription');
			await handler(null, {
				subscriptionName: 'my-sub',
				sourceAgentId: 'agent-xyz-123',
			});
			expect(mockEngine.triggerSubscription).toHaveBeenCalledWith(
				'my-sub',
				undefined,
				'agent-xyz-123'
			);
		});

		it('should pass both prompt and sourceAgentId to engine.triggerSubscription()', async () => {
			const handler = registerAndGetHandler('cue:triggerSubscription');
			await handler(null, {
				subscriptionName: 'my-sub',
				prompt: 'override prompt',
				sourceAgentId: 'agent-abc',
			});
			expect(mockEngine.triggerSubscription).toHaveBeenCalledWith(
				'my-sub',
				'override prompt',
				'agent-abc'
			);
		});

		it('should return the boolean result from engine', async () => {
			mockEngine.triggerSubscription.mockReturnValue(false);
			const handler = registerAndGetHandler('cue:triggerSubscription');
			const result = await handler(null, { subscriptionName: 'nonexistent' });
			expect(result).toBe(false);
		});
	});

	describe('cue:loadPipelineLayout', () => {
		it('should return layout when file exists', async () => {
			const layout = {
				pipelines: [{ id: 'p1', name: 'Pipeline 1', color: '#06b6d4', nodes: [], edges: [] }],
				selectedPipelineId: 'p1',
				viewport: { x: 100, y: 200, zoom: 1.5 },
			};
			vi.mocked(loadPipelineLayout).mockReturnValue(layout as any);

			const handler = registerAndGetHandler('cue:loadPipelineLayout');
			const result = await handler(null);
			expect(result).toEqual(layout);
		});

		it('should return null when file does not exist', async () => {
			vi.mocked(loadPipelineLayout).mockReturnValue(null);

			const handler = registerAndGetHandler('cue:loadPipelineLayout');
			const result = await handler(null);
			expect(result).toBeNull();
		});
	});
});
