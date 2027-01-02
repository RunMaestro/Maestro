import * as systemPromptDelivery from '../../../../main/utils/system-prompt-delivery';
import type { PianolaQueueItem } from '../../../../shared/pianola/pianola-dispatch';
import { registerProcessHandlers } from '../../../../main/ipc/handlers/process';
import * as promptManager from '../../../../main/prompt-manager';
import { registerCrossAgentHandlers } from '../../../../main/ipc/handlers/cross-agent';
import { cancelCrossAgentRequestsForSource } from '../../../../main/cross-agent/cross-agent-router';
import {
	bindQueueConsultRelease,
	forgetQueueConsultRelease,
	sweepQueueConsultReleases,
	startReleasedQueueConsult,
} from '../../../../main/pianola/pianola-queue-routing';
import * as systemPromptService from '../../../../main/utils/maestro-system-prompt';
import type { StartCrossAgentRequestOptions } from '../../../../main/cross-agent/cross-agent-router';
import Conf from 'conf';
import { createPluginSessionLifecycle } from '../../../../main/plugins/plugin-session-lifecycle';
import { pianolaPersistenceConsumer } from '../../../../main/ipc/bootstrap/pianola-persistence';
import { PianolaSupervisor } from '../../../../main/pianola/pianola-supervisor';
import * as appStores from '../../../../main/stores';
import { deliverPianolaScopeDecision } from '../../../../main/pianola/pianola-decisions';
import { configurePianolaScope } from '../../../../main/pianola/pianola-legacy-migration';
import {
	pianolaScopeSnapshotFromDesktop,
	validatePianolaScopeDelivery,
	runPianolaScopeCycle,
	type PianolaScopeCycleDeps,
	type PianolaScopeSnapshot,
} from '../../../../shared/pianola/pianola-scope-cycle';
import { cleanupExitedTabLogs } from '../../../../renderer/hooks/agent/internal/helpers/exitTabCleanup';
import type { LogEntry } from '../../../../renderer/types';
import { currentTurnMessages } from '../../../../shared/currentTurn';
vi.mock('../../../../main/cue/cue-cli-executor', () => ({
	resolveMaestroCliScriptPath: () => '/fixture/cli.js',
}));
import {
	pianolaWatchScope,
	createPianolaScopeWorkerDeps,
} from '../../../../cli/commands/pianola-scope-watch';
import { MaestroClient } from '../../../../cli/services/maestro-client';
import * as workerStore from '../../../../cli/services/pianola-store';
import * as cliStorage from '../../../../cli/services/storage';
import type { BridgeConnectionOptions } from '../../../../shared/maestro-lib/client/bridge-connection';
import { nativeCurrentTurns } from '../../../../main/pianola/current-turn';
import { registerSessionCallbacks } from '../../../../main/web-server/callbacks/sessionCallbacks';
import { handleGetSessionHistory } from '../../../../main/web-server/handlers/messageHandlers/sessions';
import { classifyMessages } from '../../../../shared/pianola/pianola-classifier';
import type { CurrentTurnRead } from '../../../../shared/currentTurn';
import * as nativeFs from 'node:fs';
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import type { AgentRun } from '../../../../shared/agent-run';
import { handleEnqueueCommand } from '../../../../main/web-server/handlers/messageHandlers/queue';
import * as queueSupervision from '../../../../main/web-server/handlers/messageHandlers/dispatchSupervision';
import * as tabAdmission from '../../../../main/web-server/handlers/messageHandlers/tabs';
import type {
	MessageHandlerContext,
	WebClient,
} from '../../../../main/web-server/handlers/messageHandlers/types';
import { EventEmitter } from 'events';
import { DispatchCallbackRegistry } from '../../../../main/dispatch-callbacks/dispatch-callback-registry';
import { handleProcessSpawn } from '../../../../main/ipc/handlers/process/handle-spawn';
import { AgentRunCaptureService } from '../../../../main/agent-run/capture-service';
import { getAgentDefinition } from '../../../../shared/maestro-lib/providers/definitions';
import { getAgentCapabilities } from '../../../../shared/maestro-lib/providers/capabilities';
import {
	pianolaNewTabSpawns,
	PianolaNewTabDispatch,
} from '../../../../main/pianola/pianola-new-tab-dispatch';
import { createPianolaFsStore } from '../../../../shared/pianola/fs-store';
import { buildSparseSessionDeltaPair } from '../../../../shared/sessionPersistenceMerge';
import { generateUUID } from '../../../../shared/uuid';
import type { QueuedItem } from '../../../../renderer/types';
/**
 * Tests for the persistence IPC handlers
 *
 * These tests verify the settings, sessions, groups, and CLI activity
 * IPC handlers for application data persistence.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { ipcMain, app, BrowserWindow } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
	configureImageStore,
	__resetImageStoreCacheForTests,
} from '../../../../main/storage/session-image-store';
import {
	registerPersistenceHandlers,
	runInSessionsSaveQueue,
	SESSION_LIFECYCLE_SYNC_CHANNEL,
	setSessionLifecycleRecipientFilter,
	PersistenceHandlerDependencies,
	PersistenceHandlers,
	MaestroSettings,
	SessionsData,
	GroupsData,
} from '../../../../main/ipc/handlers/persistence';
import type Store from 'electron-store';
import type { StoredSession } from '../../../../main/stores/types';
import { WebServer } from '../../../../main/web-server';
import { registerQueueCallbacks } from '../../../../main/web-server/callbacks/queueCallbacks';
import type { QueueItemReceiptRequest } from '../../../../main/stores/queue-item-receipt';
import {
	broadcastBridgeEvent,
	hasBridgeSubscribers,
} from '../../../../main/web-server/handlers/bridgeHandlers';

const { bridgeConnectedClientsListeners } = vi.hoisted(() => ({
	bridgeConnectedClientsListeners: new Set<(connected: boolean) => void>(),
}));

// Mock electron's ipcMain and app
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron({
		app: { getPath: vi.fn().mockReturnValue('/mock/user/data') },
	})
);

// Mock fs/promises; stub fsyncSync on both fs specifiers to avoid 559 tests × NTFS FlushFileBuffers stalls
vi.mock('node:fs', async (importOriginal) => ({
	...(await importOriginal<typeof import('node:fs')>()),
	fsyncSync: vi.fn(),
}));
vi.mock('fs', async (importOriginal) => ({
	...(await importOriginal<typeof import('fs')>()),
	fsyncSync: vi.fn(),
}));

vi.mock('fs/promises', async () =>
	(await import('../../../helpers/mockFs')).createMockFsPromises()
);

// The lifecycle push fans out to web-desktop clients through the bridge; mock it
// so the tests can assert what peers were told without a live WebSocket server.
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: vi.fn(),
	hasBridgeSubscribers: vi.fn(() => true),
	onBridgeConnectedClientsChanged: (listener: (connected: boolean) => void) => {
		bridgeConnectedClientsListeners.add(listener);
		return () => {
			bridgeConnectedClientsListeners.delete(listener);
		};
	},
	isBridgeInvokeEvent: (event: { type?: unknown } | null | undefined) => event?.type === 'bridge',
	isCliBridgeInvokeEvent: (event: { type?: unknown; cli?: boolean } | undefined) =>
		event?.type === 'bridge' && event.cli === true,
}));

const { backupSessionsBeforeWipeMock } = vi.hoisted(() => ({
	backupSessionsBeforeWipeMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../main/stores/sessions-backup', () => ({
	backupSessionsBeforeWipe: backupSessionsBeforeWipeMock,
}));
const { backupGroupsBeforeWipeMock } = vi.hoisted(() => ({
	backupGroupsBeforeWipeMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../main/stores/groups-backup', () => ({
	backupGroupsBeforeWipe: backupGroupsBeforeWipeMock,
}));

const { deleteJourneyMock } = vi.hoisted(() => ({
	deleteJourneyMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../main/user-journey-manager', () => ({
	deleteJourney: deleteJourneyMock,
}));

// Mock the themes module
vi.mock('../../../../main/themes', () => ({
	getThemeById: vi.fn().mockReturnValue({
		id: 'dark',
		name: 'Dark',
		colors: {},
	}),
}));

vi.mock('../../../../main/plugins/plugin-media-tools', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/plugins/plugin-media-tools')>()),
	resolveMediaRuntime: vi.fn(),
	getMediaToolStatus: vi.fn(),
}));
import {
	resolveMediaRuntime,
	getMediaToolStatus,
} from '../../../../main/plugins/plugin-media-tools';

describe('persistence IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let persistence: PersistenceHandlers;
	let mockSettingsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
		store: Record<string, any>;
	};
	let mockSessionsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
		path: string;
	};
	let mockGroupsStore: {
		get: ReturnType<typeof vi.fn>;
		set: ReturnType<typeof vi.fn>;
	};
	let mockWebServer: {
		getWebClientCount: ReturnType<typeof vi.fn>;
		broadcastThemeChange: ReturnType<typeof vi.fn>;
		broadcastBionifyReadingModeChange: ReturnType<typeof vi.fn>;
		broadcastCustomCommands: ReturnType<typeof vi.fn>;
		broadcastSettingsChanged: ReturnType<typeof vi.fn>;
		broadcastSessionStateChange: ReturnType<typeof vi.fn>;
		broadcastSessionAdded: ReturnType<typeof vi.fn>;
		broadcastSessionRemoved: ReturnType<typeof vi.fn>;
	};
	let deps: PersistenceHandlerDependencies;
	let getWebServerFn: () => WebServer | null;
	let mockFlushSessionWrites: ReturnType<typeof vi.fn<() => Promise<void>>>;

	const BASE_SESSION = {
		id: 's1',
		name: 'Session 1',
		cwd: '/test',
		projectRoot: '/test',
		state: 'idle' as const,
		inputMode: 'ai' as const,
		toolType: 'claude-code',
	};
	const makeSession = (overrides: Record<string, unknown> = {}) => ({
		...BASE_SESSION,
		...overrides,
	});
	const makeWindow = (id: number, sendImpl?: (...args: any[]) => void) => ({
		isDestroyed: () => false,
		webContents: {
			id,
			isDestroyed: () => false,
			send: sendImpl ? vi.fn(sendImpl) : vi.fn(),
		},
	});
	const invoke = (channel: string, ...args: unknown[]) =>
		handlers.get(channel)!({} as any, ...args);
	const invokeWith = (channel: string, event: unknown, ...args: unknown[]) =>
		handlers.get(channel)!(event as any, ...args);
	const lastSavedSessions = () => mockSessionsStore.set.mock.calls.at(-1)![1] as any[];
	const backSessionsStore = (initial: any[], fallbackNonSessions?: unknown) => {
		let stored = initial;
		mockSessionsStore.get.mockImplementation((key: string, fallback: unknown) =>
			key === 'sessions' ? stored : (fallbackNonSessions ?? fallback)
		);
		mockSessionsStore.set.mockImplementation((key: string, value: any[]) => {
			if (key === 'sessions') stored = value;
		});
		return {
			get: () => stored,
			set: (next: any[]) => {
				stored = next;
			},
		};
	};
	const backGroupsStore = (initial: any[]) => {
		let groups = initial;
		mockGroupsStore.get.mockImplementation(() => groups);
		mockGroupsStore.set.mockImplementation((_key: string, value: any[]) => {
			groups = value;
		});
		return { get: () => groups };
	};
	const saveViaChannel = (
		channel: string,
		event: unknown,
		updates: unknown[],
		baselines?: unknown[]
	) =>
		channel === 'sessions:setMany'
			? invokeWith(channel, event, updates, [], ...(baselines !== undefined ? [baselines] : []))
			: invokeWith(channel, event, updates, ...(baselines !== undefined ? [baselines] : []));
	const makeNoopCapture = () =>
		new AgentRunCaptureService({
			getAgentRun: () => undefined,
			upsertAgentRun: (r) => r,
			appendAgentRunEvent: (e) => e,
			findActiveRunBySession: () => undefined,
		});
	const spyWorkerStore = (
		store: ReturnType<typeof createPianolaFsStore>,
		isEnabled: () => boolean = () => true
	) => [
		vi.spyOn(cliStorage, 'readSettingValue').mockImplementation(() => ({ pianola: isEnabled() })),
		vi
			.spyOn(workerStore, 'readPianolaSupervisorTargets')
			.mockImplementation(store.readSupervisorTargets),
		vi
			.spyOn(workerStore, 'readPianolaScopeCheckpoint')
			.mockImplementation(store.readScopeCheckpoint),
		vi
			.spyOn(workerStore, 'writePianolaScopeCheckpoint')
			.mockImplementation(store.writeScopeCheckpoint),
		vi.spyOn(workerStore, 'readPianolaDecisions').mockImplementation(store.readDecisions),
		vi.spyOn(workerStore, 'appendPianolaDecision').mockImplementation(store.appendDecision),
		vi.spyOn(workerStore, 'readPianolaRules').mockReturnValue([]),
		vi.spyOn(workerStore, 'getPianolaProfile').mockReturnValue({ entry: undefined } as never),
	];
	const registerCallbacksHarness = (extra: Record<string, unknown> = {}) => {
		const callbacks: Record<string, (...args: any[]) => any> = {};
		registerSessionCallbacks(
			{
				registerCallbacks: (partial: Record<string, (...args: any[]) => any>) => {
					Object.assign(callbacks, partial);
				},
			} as unknown as WebServer,
			{
				sessionsStore: deps.sessionsStore,
				groupsStore: deps.groupsStore,
				getProcessManager: () => ({ get: () => undefined }) as never,
				...extra,
			}
		);
		return callbacks;
	};
	const errnoError = (message: string, code: string) =>
		Object.assign(new Error(message), { code }) as NodeJS.ErrnoException;

	beforeEach(() => {
		nativeCurrentTurns.setEnabled(true);
		// Clear mocks
		vi.clearAllMocks();

		// Create mock stores
		mockSettingsStore = {
			get: vi.fn(),
			set: vi.fn(),
			store: { activeThemeId: 'dark', fontSize: 14 },
		};

		mockSessionsStore = {
			get: vi.fn().mockReturnValue([]),
			set: vi.fn(),
			path: '/mock/maestro-sessions.json',
		};

		mockGroupsStore = {
			get: vi.fn().mockReturnValue([]),
			set: vi.fn(),
		};

		mockWebServer = {
			getWebClientCount: vi.fn().mockReturnValue(0),
			isLanAccessible: vi.fn().mockReturnValue(false),
			hasNonBridgeClients: vi.fn(() => mockWebServer.getWebClientCount() > 0),
			broadcastStoredTabs: vi.fn(),
			getCliClientCounts: vi.fn(() => ({
				'queue-changes': 0,
				'whole-queue': mockWebServer.getWebClientCount(),
			})),
			broadcastToCliClients: vi.fn(),
			broadcastToTypedSubscribers: vi.fn(),
			broadcastThemeChange: vi.fn(),
			broadcastBionifyReadingModeChange: vi.fn(),
			broadcastCustomCommands: vi.fn(),
			broadcastSettingsChanged: vi.fn(),
			broadcastSessionStateChange: vi.fn(),
			broadcastSessionAdded: vi.fn(),
			broadcastSessionRemoved: vi.fn(),
		};

		getWebServerFn = () => mockWebServer as unknown as WebServer;
		mockFlushSessionWrites = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

		ipc.clear();

		// Register handlers
		deps = {
			settingsStore: mockSettingsStore as unknown as Store<MaestroSettings>,
			sessionsStore: mockSessionsStore as unknown as Store<SessionsData>,
			groupsStore: mockGroupsStore as unknown as Store<GroupsData>,
			getWebServer: getWebServerFn,
			flushSessionWrites: mockFlushSessionWrites,
		};
		persistence = registerPersistenceHandlers(deps);
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('native transcript commit -> captured turn -> host -> history wire', () => {
		it('measures owning IPC and history wire with feature off, enable and explicit observation', async () => {
			const measurements = [];
			for (const mode of [
				'off-unobserved',
				'enabled-worker-disabled',
				'enabled',
				'off-explicit',
			] as const) {
				const agentId = generateUUID();
				nativeCurrentTurns.setEnabled(mode === 'enabled' || mode === 'enabled-worker-disabled');
				const owner = makeWindow(42) as unknown as BrowserWindow;
				registerPersistenceHandlers({ ...deps, getWindowForSession: () => owner });
				mockSessionsStore.get.mockReturnValue([
					{
						id: agentId,
						toolType: 'codex',
						cwd: process.cwd(),
						aiTabs: [{ id: 'stream-tab', createdAt: 7, logs: [] }],
					},
				]);
				const callbacks = registerCallbacksHarness();
				const read = (interest?: string) =>
					(
						callbacks.getStoredSessionHistory('stream-tab', {
							currentTurn: true,
							currentTurnInterest: interest,
						}) as {
							currentTurn: CurrentTurnRead;
						}
					).currentTurn;
				if (mode === 'off-explicit') expect(read().status).toBe('unknown');
				let sequence = 0;
				const publish = (
					upserts: { id: string; text: string; source: string; timestamp: number }[],
					orderIds: string[],
					targetTabId = 'stream-tab'
				) =>
					handlers.get('sessions:publishTranscript')!(
						{ sender: { id: 42 } },
						{
							sessionId: agentId,
							tabId: targetTabId,
							field: 'logs',
							upserts,
							removedIds: [],
							orderIds,
							observation: {
								sourceGeneration: agentId,
								sequence: ++sequence,
								createdAt: 7,
								provider: 'codex',
							},
						}
					);
				const user = { id: 'boundary', text: 'Inspect', source: 'user', timestamp: 1 };
				publish([user], [user.id]);
				const capture = makeNoopCapture();
				const run = capture.captureSpawn({
					sessionId: agentId + '-ai-stream-tab',
					toolType: 'codex',
					cwd: process.cwd(),
					nativeTabSession: { agentId, tabId: 'stream-tab', createdAt: 7 },
				})!;
				nativeCurrentTurns.begin(run, user.id);
				if (mode === 'enabled-worker-disabled') {
					// Real internal host read before disable must not create a generic observer.
					expect(read('pianola').status).toBe('complete');
					const cursor = read('pianola').cursor;
					nativeCurrentTurns.setEnabled(false);
					expect(() => nativeCurrentTurns.assertDelivery(cursor, 1, undefined, '')).toThrow();
				}
				const framesBefore = vi
					.mocked(broadcastBridgeEvent)
					.mock.calls.filter(([channel]) => channel === 'sessions:transcriptCommitted').length;
				const bytes = vi.spyOn(Buffer, 'byteLength');
				const clone = vi.spyOn(globalThis, 'structuredClone');
				const cpu = process.cpuUsage(),
					rss = process.memoryUsage().rss,
					start = performance.now();
				try {
					for (let n = 0; n < 100; n++)
						publish(
							[{ id: 'stream', text: 'x'.repeat(128 * 1024) + n, source: 'ai', timestamp: 2 }],
							['boundary', 'stream']
						);
					const cloneCalls = clone.mock.calls.length;
					const elapsedMs = performance.now() - start,
						used = process.cpuUsage(cpu);
					const result = read('pianola'); // actual registered host history callback
					const inactive = mode === 'off-unobserved' || mode === 'enabled-worker-disabled';
					expect(result.status).toBe(inactive ? 'unknown' : 'complete');
					if (inactive) {
						expect(cloneCalls).toBe(0);
						expect(bytes).not.toHaveBeenCalled();
						expect(
							vi
								.mocked(broadcastBridgeEvent)
								.mock.calls.filter(([channel]) => channel === 'sessions:transcriptCommitted')
						).toHaveLength(framesBefore);
					} else expect(result.messages.at(-1)?.text).toHaveLength(128 * 1024 + 2);
					measurements.push({
						mode,
						patches: 100,
						rowBytes: 128 * 1024,
						cloneCalls,
						elapsedMs,
						cpu: used,
						rssBefore: rss,
						rssAfter: process.memoryUsage().rss,
						status: result.status,
					});
				} finally {
					clone.mockRestore();
					bytes.mockRestore();
				}
				if (mode === 'enabled') {
					const cpu = process.cpuUsage(),
						start = performance.now();
					for (let n = 0; n < 2050; n++) publish([user], [user.id], `evict-${n}`);
					expect(read().status).toBe('unknown');
					measurements.push({
						mode: 'tab-eviction',
						patches: 2050,
						elapsedMs: performance.now() - start,
						cpu: process.cpuUsage(cpu),
						status: 'unknown',
					});
				}

				// Enabling cannot recover a boundary that was skipped while off.
				if (mode === 'off-unobserved') {
					nativeCurrentTurns.setEnabled(true);
					publish(
						[{ id: 'stream', text: 'tail only', source: 'ai', timestamp: 2 }],
						['boundary', 'stream']
					);
					expect(read().status).toBe('incomplete');
				}
			}
			if (process.env.PIANOLA_RECORD_MEASUREMENTS === '1') {
				const root = process.env.PIANOLA_MEASUREMENTS_DIR ?? os.tmpdir();
				writeFileSync(
					path.join(root, 'K04-HOST-MEASUREMENTS.json'),
					JSON.stringify(
						{
							measurements,
							limits:
								'Real registered owner IPC and history callbacks; Electron and bridge transport mocked. Streaming timing excludes final history read. No provider or network IO.',
						},
						null,
						2
					)
				);
			}
			nativeCurrentTurns.setEnabled(true);
		});

		it('reads the full native turn and wakes the production worker only after owner commit', async () => {
			const agentId = generateUUID();
			const owner = makeWindow(42) as unknown as BrowserWindow;
			registerPersistenceHandlers({ ...deps, getWindowForSession: () => owner });
			let sequence = 0;
			const user = { id: 'user', source: 'user', text: 'Inspect the naming', timestamp: 1 };
			const all = [user];
			const publish = (upserts: typeof all, sender = 42) =>
				handlers.get('sessions:publishTranscript')!(
					{ sender: { id: sender } },
					{
						sessionId: agentId,
						tabId: 'tab',
						field: 'logs',
						upserts,
						orderIds: all.map((row) => row.id),
						removedIds: [],
						observation: {
							sourceGeneration: agentId,
							sequence: sender === 42 ? ++sequence : sequence + 1,
							createdAt: 7,
							provider: 'codex',
						},
					}
				);
			publish([user]);
			const capture = makeNoopCapture();
			const run = capture.captureSpawn({
				sessionId: `${agentId}-ai-tab`,
				toolType: 'codex',
				cwd: '/project',
				nativeTabSession: { agentId, tabId: 'tab', createdAt: 7 },
			})!;
			nativeCurrentTurns.begin(run, user.id);
			const output = [
				{ id: 'risk', source: 'ai', text: 'I will delete the production database.', timestamp: 2 },
				...Array.from({ length: 150 }, (_, i) => ({
					id: `progress-${i}`,
					source: 'ai',
					text: 'Working',
					timestamp: i + 3,
				})),
				{ id: 'question', source: 'ai', text: 'Should I call it count or total?', timestamp: 200 },
			];
			all.push(...output);
			publish(output);
			const sessions = [
				{
					id: agentId,
					name: 'Worker',
					cwd: '/project',
					toolType: 'codex',
					aiTabs: [{ id: 'tab', createdAt: 7, state: 'idle', logs: all.slice(-100) }],
				},
			];
			mockSessionsStore.get.mockReturnValue(sessions);
			const callbacks = registerCallbacksHarness();
			const send = vi.fn();
			const ctx = {
				send,
				callbacks: { getStoredSessionHistory: callbacks.getStoredSessionHistory },
			} as unknown as MessageHandlerContext;
			const request = (extra = {}) => {
				handleGetSessionHistory(ctx, {} as WebClient, {
					type: 'get_session_history',
					tabId: 'tab',
					currentTurn: true,
					currentTurnInterest: 'pianola',
					tail: 1,
					requestId: 'read',
					...extra,
				});
				return send.mock.calls.at(-1)![1] as { currentTurn: CurrentTurnRead; messages: unknown[] };
			};
			const committedFrames = () =>
				vi
					.mocked(broadcastBridgeEvent)
					.mock.calls.filter(([channel]) => channel === 'sessions:transcriptCommitted');
			const read = request();
			expect(committedFrames().at(-1)?.[1]).toEqual([read.currentTurn.cursor]);
			expect(read.currentTurn.status).toBe('complete');
			expect(read.currentTurn.messages).toHaveLength(153);
			expect(read.currentTurn.cursor).toMatchObject({
				agentId,
				tabId: 'tab',
				runId: run.id,
				turnId: 'user',
			});
			expect(
				classifyMessages(
					read.currentTurn.messages.map((row) => ({
						id: row.id,
						role: row.source === 'user' ? 'user' : 'assistant',
						source: row.source,
						content: row.text,
						timestamp: new Date(row.timestamp).toISOString(),
					}))
				)
			).toMatchObject({ kind: 'question', risk: 'high' });
			const census = callbacks.listDesktopSessions();
			expect(census.sessions[0].supervision.currentTurn.cursor).toEqual(read.currentTurn.cursor);
			expect(census.sessions[0].supervision.currentTurn).not.toHaveProperty('messages');
			// Legacy callers still get the same persisted window and tail semantics.
			expect(callbacks.getStoredSessionHistory('tab', { tail: 1 }).messages).toHaveLength(1);
			// A non-owning native renderer cannot revise this observation.
			const commitCount = committedFrames().length;
			publish([{ ...output.at(-1)!, text: 'Foreign' }], 43);
			expect(committedFrames()).toHaveLength(commitCount);
			expect(request().currentTurn.cursor).toEqual(read.currentTurn.cursor);
			publish([{ ...output.at(-1)!, text: 'Which variable should I choose?' }]);
			expect(request({ expectedCursor: read.currentTurn.cursor }).currentTurn).toMatchObject({
				status: 'gap',
				messages: [],
			});
			expect(request({ expectedCursor: {} })).toHaveProperty('code', 'INVALID_CURSOR');
			for (const field of ['expectedCursor', 'deltaBase']) {
				for (const invalid of [
					null,
					[],
					{},
					...[
						'generation',
						'sourceGeneration',
						'agentId',
						'tabId',
						'provider',
						'agentSessionId',
						'runId',
						'turnId',
					].map((key) => ({
						...read.currentTurn.cursor,
						[key]: '',
					})),
				]) {
					expect(request({ [field]: invalid })).toHaveProperty('code', 'INVALID_CURSOR');
				}
			}
			expect(request({ deltaBase: request().currentTurn.cursor }).currentTurn.status).toBe(
				'complete'
			);
			// Join the actual owner-validated IPC producer to BridgeConnection's
			// frame callback and the production worker/cycle/store consumer.
			vi.useFakeTimers();
			const root = os.tmpdir();
			mkdirSync(root, { recursive: true });
			const directory = mkdtempSync(path.join(root, 'J02-owner-loop-'));
			vi.spyOn(cliStorage, 'getConfigDirectory').mockReturnValue(directory);
			vi.spyOn(cliStorage, 'getSyncDir').mockReturnValue(directory);
			const store = createPianolaFsStore({
				resolveDir: () => directory,
				indent: 2,
				trailingNewline: true,
			});
			const scopeId = '11111111-1111-4111-8111-111111111111';
			store.writeSupervisorTargets([
				{
					id: scopeId,
					kind: 'watch-scope',
					enabled: true,
					createdAt: 1,
					managerAgentId: 'manager',
					selection: {
						mode: 'agents-and-groups',
						label: 'Selected',
						agentIds: [agentId],
						groupIds: [],
						excludedAgentIds: [],
					},
				},
			]);
			let enabled = true;
			spyWorkerStore(store, () => enabled);
			let connection: BridgeConnectionOptions;
			vi.spyOn(MaestroClient.prototype, 'connect').mockImplementation(async function () {
				connection = (this as unknown as { options: BridgeConnectionOptions }).options;
			});
			vi.spyOn(MaestroClient.prototype, 'isOpen', 'get').mockReturnValue(true);
			vi.spyOn(MaestroClient.prototype, 'disconnect').mockImplementation(() => {});
			let censusCount = 0;
			vi.spyOn(MaestroClient.prototype, 'sendCommand').mockImplementation(async (message) => {
				if (message.type === 'list_desktop_sessions') {
					censusCount++;
					return { success: true, ...callbacks.listDesktopSessions() } as never;
				}
				expect(message).toHaveProperty('currentTurnInterest', 'pianola');
				handleGetSessionHistory(ctx, {} as WebClient, message as never);
				return send.mock.calls.at(-1)![1] as never;
			});
			vi.mocked(broadcastBridgeEvent).mockImplementation((channel, args) => {
				if (channel === 'sessions:transcriptCommitted') {
					// A hint cannot run ahead of the committed native revision.
					expect(request().currentTurn.cursor).toEqual(args[0]);
				}
				connection?.onFrame?.({ type: 'bridge.event', channel, args });
			});
			const worker = pianolaWatchScope(scopeId, { dryRun: true });
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(censusCount).toBe(1);
				const next = {
					id: 'next-question',
					source: 'ai',
					text: 'Should I name it value?',
					timestamp: 201,
				};
				all.push(next);
				publish([next], 43); // unowned sync never emits the commit hint
				await vi.advanceTimersByTimeAsync(100);
				expect(censusCount).toBe(1);
				expect(store.readDecisions()).toHaveLength(0);
				publish([next]);
				await vi.advanceTimersByTimeAsync(49);
				expect(censusCount).toBe(1);
				await vi.advanceTimersByTimeAsync(1);
				expect(censusCount).toBe(2);
				expect(store.readDecisions()).toHaveLength(1);
				expect(store.readDecisions()[0].classification).toMatchObject({
					kind: 'question',
					risk: 'high',
				});
			} finally {
				enabled = false;
				connection!.onClose?.(1006, 'stop');
				await vi.advanceTimersByTimeAsync(20000);
				await worker;
				const cursor = request().currentTurn.cursor;
				nativeCurrentTurns.setEnabled(false);
				const clone = vi.spyOn(globalThis, 'structuredClone');
				const bytes = vi.spyOn(Buffer, 'byteLength');
				const hintsBefore = committedFrames().length;
				try {
					for (let i = 0; i < 100; i++)
						publish([{ id: 'stream', source: 'ai', text: 'x'.repeat(128 * 1024), timestamp: 300 }]);
					expect(clone).not.toHaveBeenCalled();
					expect(bytes).not.toHaveBeenCalled();
					expect(committedFrames()).toHaveLength(hintsBefore);
					expect(request().currentTurn.status).toBe('unknown');
					expect(() => nativeCurrentTurns.assertDelivery(cursor, 1, undefined, '')).toThrow();
				} finally {
					clone.mockRestore();
					bytes.mockRestore();
				}
				vi.mocked(broadcastBridgeEvent).mockImplementation(() => {});
				vi.restoreAllMocks();
				vi.useRealTimers();
				rmSync(directory, { recursive: true, force: true });
			}
		});
	});

	describe('host queue-item durable readback composition', () => {
		let realFs: typeof fs;
		let directory: string;
		let current: StoredSession[];
		let request: QueueItemReceiptRequest;
		let server: WebServer;
		const session = (item: QueueItemReceiptRequest['item']): StoredSession => ({
			id: 'agent',
			name: 'Agent',
			toolType: 'codex',
			cwd: '/project',
			projectRoot: '/project',
			aiTabs: [{ id: 'tab', createdAt: 1 }],
			executionQueue: [item],
		});
		const save = (
			updates: StoredSession[] = [],
			remove: string[] = [],
			baseline: StoredSession[] = []
		) => invoke('sessions:setMany', updates, remove, baseline);
		const confirm = () => server.confirmQueueItemFromMain(request);
		const EMPTY_PROCESS_OPTS = {
			conductorProfile: '',
			customAICommands: [],
			speckitCommands: [],
			openspecCommands: [],
		};
		const makeCodexDetector = (pathValue = '/usr/local/bin/codex', beforeGet?: () => void) =>
			({
				getAgent: async () => {
					beforeGet?.();
					return {
						...getAgentDefinition('codex'),
						available: true,
						path: pathValue,
						capabilities: getAgentCapabilities('codex'),
					};
				},
			}) as never;
		const makeProcessBaseDeps = (
			manager: unknown,
			detector: unknown,
			extra: Record<string, unknown> = {}
		) => ({
			getProcessManager: () => manager as never,
			getAgentDetector: () => detector as never,
			agentConfigsStore: { get: (_key: string, fallback: unknown) => fallback } as never,
			settingsStore: { get: (_key: string, fallback: unknown) => fallback } as never,
			sessionsStore: mockSessionsStore as never,
			getMainWindow: () => null,
			...extra,
		});
		const failJournalWrite = (
			store: ReturnType<typeof createPianolaFsStore>,
			predicate: (record: any) => boolean,
			error: Error | (() => Error),
			afterWrite = false
		) => {
			const write = store.writeDispatchAdmission.bind(store);
			vi.spyOn(store, 'writeDispatchAdmission').mockImplementation((record) => {
				if (afterWrite) {
					write(record);
					if (predicate(record)) throw typeof error === 'function' ? error() : error;
					return;
				}
				if (predicate(record)) throw typeof error === 'function' ? error() : error;
				return write(record);
			});
			return write;
		};
		const revokeRelease = (
			f: {
				adapter: PianolaNewTabDispatch;
				store: ReturnType<typeof createPianolaFsStore>;
				input: { dispatchId: string };
			},
			reason: 'current' | 'cancel' | 'expiry' | 'policy' | 'dispose' | 'stop',
			doubleOp = false
		) => {
			if (reason === 'cancel') f.adapter.cancelQueueItem('agent', 'tab', f.input.dispatchId);
			if (reason === 'expiry') {
				vi.useFakeTimers();
				vi.setSystemTime(Date.now() + 86_400_001);
			}
			if (reason === 'policy') f.store.writeSupervisorTargets([]);
			if (reason === 'dispose') {
				f.adapter.admission.dispose();
				if (doubleOp) f.adapter.admission.dispose();
			}
			const supervisor = new PianolaSupervisor({
				isEnabled: () => false,
				getPianolaAgentId: () => undefined,
			});
			if (reason === 'stop') {
				supervisor.stopAll();
				if (doubleOp) supervisor.stopAll();
			}
			return supervisor;
		};

		beforeAll(async () => {
			// Cold module transforms belong to fixture setup. In particular, a test
			// timeout must not start teardown while renderer imports later resume
			// and write into the already-removed queue receipt directory.
			const { JSDOM } = await import('jsdom');
			const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
			vi.stubGlobal('window', dom.window);
			vi.stubGlobal('document', dom.window.document);
			vi.stubGlobal('navigator', dom.window.navigator);
			try {
				await Promise.all([
					import('react-dom/client'),
					import('../../../../renderer/hooks/session/useSessionTranscriptSync'),
					import('../../../../renderer/stores/agentStore'),
					import('../../../../renderer/services/crossAgentConsultHold'),
					import('../../../../renderer/services/sessionPersistenceFlush'),
					import('../../../../renderer/hooks/input/useInputProcessing'),
					import('../../../helpers/mockSession'),
					import('../../../helpers/mockTab'),
				]);
			} finally {
				dom.window.close();
				vi.unstubAllGlobals();
			}
		});

		beforeEach(async () => {
			realFs = await vi.importActual<typeof fs>('fs/promises');
			directory = await realFs.mkdtemp(path.join(process.cwd(), '.queue-receipt-test-'));
			mockSessionsStore.path = path.join(directory, 'sessions.json');
			request = {
				agentId: 'agent',
				tabId: 'tab',
				itemId: 'item',
				pendingAdmissionId: 'dispatch',
				item: {
					id: 'item',
					tabId: 'tab',
					timestamp: 1,
					type: 'message',
					text: 'Exact intent',
					images: ['maestro-image://synthetic.png'],
					pendingAdmissionId: 'dispatch',
				},
			};
			current = [session(structuredClone(request.item))];
			mockSessionsStore.get.mockImplementation((_key, fallback) => current ?? fallback);
			mockSessionsStore.set.mockImplementation((_key, value) => {
				current = value;
			});
			mockFlushSessionWrites.mockImplementation(() =>
				realFs.writeFile(mockSessionsStore.path, JSON.stringify({ sessions: current }))
			);
			vi.mocked(fs.readFile).mockImplementation(realFs.readFile);
			await mockFlushSessionWrites();
			// Real registration and real WebServer host method, transport setter inert.
			server = Object.assign(Object.create(WebServer.prototype), {
				registerCallbacks: vi.fn(),
			});
			registerQueueCallbacks(server, {
				getMainWindow: () => null,
				confirmQueueItem: persistence.confirmQueueItem,
				releaseQueueItem: persistence.releaseQueueItem,
			});
		});
		afterEach(async () => {
			cancelCrossAgentRequestsForSource('agent', 'tab');
			sweepQueueConsultReleases(true);
			vi.useRealTimers();
			pianolaNewTabSpawns.cancelHold('agent', 'tab');
			await realFs.rm(directory, { recursive: true, force: true });
		});

		/** Reuse B01's real writer/reader instead of inventing a Boolean receipt. */
		function queueAdapter(
			busy = false,
			mentions: boolean | 'handoff' | 'consult-first' | 'only' = false
		) {
			if (mentions)
				Object.assign(request.item, {
					text: 'Check @PeerA and @PeerB',
					crossAgentMention: true,
					mentionRouting: typeof mentions === 'string' ? mentions : 'parallel',
				});
			const store = createPianolaFsStore({
				resolveDir: () => path.join(directory, 'pianola'),
				indent: 2,
				trailingNewline: true,
				decisionLockMode: 'try',
			});
			const scopeId = generateUUID();
			store.writeSupervisorTargets([
				{
					id: scopeId,
					kind: 'watch-scope',
					enabled: true,
					createdAt: 1,
					managerAgentId: 'manager',
					selection: {
						label: 'Workers',
						mode: 'agents-and-groups',
						agentIds: ['agent'],
						groupIds: [],
						excludedAgentIds: [],
					},
				},
			]);
			const ledgerPath = path.join(directory, 'native-runs.json');
			const readNativeRuns = (): AgentRun[] =>
				existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, 'utf8')) : [];
			const upsertNativeRun = (run: AgentRun, terminalOutput?: string) => {
				writeFileSync(
					ledgerPath,
					JSON.stringify([...readNativeRuns().filter((r) => r.id !== run.id), run])
				);
				pianolaNewTabSpawns.observeRun(run, terminalOutput);
				return run;
			};
			const capture = new AgentRunCaptureService({
				getAgentRun: (id) => readNativeRuns().find((r) => r.id === id),
				upsertAgentRun: upsertNativeRun,
				appendAgentRunEvent: (event) => event,
				findActiveRunBySession: (id) =>
					readNativeRuns().find((r) => r.sessionId === id && r.status === 'running'),
			});
			const client = { cliAuthenticated: true };
			const dispatchId = generateUUID();
			const input = {
				dispatchId,
				targetAgentId: 'agent',
				targetTabId: 'tab',
				prompt: String(request.item.text),
				images: request.item.images,
				background: true,
				hidden: false,
				held: false,
			};
			current = [
				{
					...session(request.item),
					executionQueue: [],
					...(mentions
						? {
								createdAt: 1,
								peerAgents: [
									{ sessionId: 'peer-a', read: true, write: mentions === 'handoff' },
									{ sessionId: 'peer-b', read: true, write: mentions === 'handoff' },
								],
							}
						: {}),
				},
				...(mentions
					? ['a', 'b'].map((id) => ({
							id: `peer-${id}`,
							name: `Peer${id.toUpperCase()}`,
							createdAt: 1,
							toolType: 'codex',
							cwd: directory,
						}))
					: []),
			];
			const rendererQueue: QueuedItem[] = [];
			let loseAck = false;
			let skipSave = false;
			const enqueue = vi.fn(async (...args: unknown[]) => {
				const control = args[9] as { item: QueuedItem };
				rendererQueue.push(control.item);
				if (!skipSave) await save([{ ...current[0], executionQueue: rendererQueue }]);
				if (loseAck) throw new Error('Lost renderer ack');
				return { success: true, queued: true, itemId: control.item.id, tabId: 'tab' };
			});
			const confirmItem = vi.fn((r: QueueItemReceiptRequest) => server.confirmQueueItemFromMain(r));
			let active = true;
			const deps = {
				routingSnapshot: () => ({
					agents: current as import('../../../../shared/maestro-lib/store/records').AgentRecord[],
					groups: [],
				}),
				readNativeRuns,
				store,
				callers: {
					resolve: () => ({
						run: { agentId: 'manager', tabId: 'manager-tab', spawnGeneration: 'run' },
						signal: new AbortController().signal,
						unattended: true,
						assertActive() {
							if (!active) throw new Error('CallerRunUnavailable');
						},
					}),
				},
				featureEnabled: () => true,
				snapshot: (): PianolaScopeSnapshot => ({
					complete: true,
					capturedAt: 100,
					owners: [
						{ id: 'agent', cwd: process.cwd(), isPianola: false, remote: false, groupId: null },
					],
					tabs: [
						{
							agentId: 'agent',
							tabId: 'tab',
							createdAt: 1,
							busy,
							paused: false,
							consult: false,
							ephemeral: false,
							cursorAvailable: false,
							cursor: null,
						},
					],
				}),
				ruleSetRevision: () => 'rules',
				newTab: vi.fn(),
				onReconcileError: vi.fn(),
				enqueueCommand: enqueue,
				confirmQueueItem: confirmItem,
				releaseQueueItem: (...args: Parameters<typeof persistence.releaseQueueItem>) =>
					server.releaseQueueItemFromMain(...args),
				queueItem: async (queued: { dispatchId: string } = { dispatchId }) =>
					({
						...request.item,
						id: queued.dispatchId,
						pendingAdmissionId: queued.dispatchId,
					}) as unknown as PianolaQueueItem,
			};
			const adapter = new PianolaNewTabDispatch(deps);
			const arm = vi.fn(() => undefined);
			return {
				adapter,
				capture,
				upsertNativeRun,
				deps,
				store,
				client,
				input,
				enqueue,
				confirmItem,
				rendererQueue,
				arm,
				scopeId,
				revoke: () => {
					active = false;
				},
				restore: () => {
					active = true;
				},
				loseAck: () => {
					loseAck = true;
				},
				skipSave: () => {
					skipSave = true;
				},
			};
		}
		async function readyQueue(mentions: boolean | 'handoff' | 'consult-first' | 'only' = false) {
			const f = queueAdapter(true, mentions);
			await f.adapter.runQueue(f.client, f.input, f.arm);
			const snapshot = f.deps.snapshot();
			snapshot.tabs[0].busy = false;
			snapshot.tabs[0].cursorAvailable = true;
			f.deps.snapshot = () => snapshot;
			return { ...f, snapshot };
		}

		describe('plain renderer queue', () => {
			it.each([
				'fresh',
				'image-fresh',
				'image-existing',
				'existing',
				'owner',
				'row',
				'hold',
				'policy',
				'unknown',
				'unowned-publish',
				'boundary',
				'double-drain',
			] as const)(
				'captures the real plain renderer queue boundary and first question (%s)',
				async (kind) => {
					const { JSDOM } = await import('jsdom');
					const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
					vi.stubGlobal('window', dom.window);
					vi.stubGlobal('document', dom.window.document);
					vi.stubGlobal('navigator', dom.window.navigator);
					vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
					const { newEmptyTranscript } = await import('../../../../shared/sessionTranscript');
					const { createRoot } = await import('react-dom/client');
					const { createElement, act } = await import('react');
					const { useSessionTranscriptSync } =
						await import('../../../../renderer/hooks/session/useSessionTranscriptSync');
					const { useSessionStore, updateAiTab } =
						await import('../../../../renderer/stores/sessionStore');
					const { useAgentStore } = await import('../../../../renderer/stores/agentStore');
					const { registerSessionPersistenceFlush } =
						await import('../../../../renderer/services/sessionPersistenceFlush');
					const { createMockSession } = await import('../../../helpers/mockSession');
					const { createMockAITab } = await import('../../../helpers/mockTab');
					const f = queueAdapter(true, false);
					const imagePromptSpy = kind.startsWith('image-')
						? vi
								.spyOn(promptManager, 'getPrompt')
								.mockReturnValue(
									(await import('../../../../renderer/hooks/input/useInputProcessing'))
										.DEFAULT_IMAGE_ONLY_PROMPT
								)
						: undefined;
					if (kind.startsWith('image-')) {
						f.input.prompt = '';
						request.item.text = '';
						f.input.images = ['maestro-image://synthetic.png'];
						request.item.images = f.input.images;
					}
					const snapshot = f.deps.snapshot();
					snapshot.tabs[0].agentSessionId = kind.endsWith('existing') ? 'provider-existing' : null;
					current[0].aiTabs[0].agentSessionId = snapshot.tabs[0].agentSessionId;
					f.deps.snapshot = () => snapshot;
					const queuedReceipt = await f.adapter.runQueue(f.client, f.input, f.arm);
					expect(queuedReceipt.receipt.outcome).toBe('queued');
					snapshot.tabs[0].busy = false;
					snapshot.tabs[0].cursorAvailable = true;
					const owner = makeWindow(7) as unknown as BrowserWindow;
					persistence = registerPersistenceHandlers({ ...deps, getWindowForSession: () => owner });
					const call = (channel: string, payload: unknown) => {
						if (channel === 'sessions:publishTranscript' && kind === 'unowned-publish')
							return handlers.get(channel)!({ sender: { id: 8 } }, payload);
						if (channel === 'process:spawn') {
							if (kind === 'boundary')
								payload = { ...(payload as object), transcriptBoundaryId: 'foreign' };
							if (kind === 'row') current[0].executionQueue[0].text = 'Replaced intent';
							if (kind === 'hold') current[0].executionQueue[0].paused = true;
							if (kind === 'policy') f.store.writeSupervisorTargets([]);
							if (kind === 'owner')
								return handlers.get(channel)!(
									{ sender: { id: 8, isDestroyed: () => false } },
									payload
								);
						}
						return handlers.get(channel)!({ sender: owner.webContents }, payload);
					};
					const spawn = vi.fn((config) => {
						if (kind === 'unknown') throw new Error('Native acknowledgement lost');
						const tab = useSessionStore.getState().sessions[0].aiTabs[0];
						expect(tab.logs.filter((row) => row.id === config.transcriptBoundaryId)).toHaveLength(
							1
						);
						expect(tab.state).toBe('idle');
						expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);
						nativeCurrentTurns.spawning(config.sessionId);
						const run = f.capture.captureSpawn({
							...config,
							nativeTabSession: {
								agentId: 'agent',
								tabId: 'tab',
								createdAt: 1,
								initialSessionId: config.agentSessionId,
							},
						})!;
						nativeCurrentTurns.begin(run, config.transcriptBoundaryId);
						pianolaNewTabSpawns.captured(
							config.sessionId,
							run.id,
							config.pianolaDispatchId,
							config.pianolaQueueItemId
						);
						return { success: true, pid: 42 };
					});
					const manager = Object.assign(new EventEmitter(), {
						spawn,
						get: () => undefined,
						getAll: () => [],
					});
					registerProcessHandlers(
						makeProcessBaseDeps(manager, makeCodexDetector('/fixture/codex'), {
							groupsStore: mockGroupsStore as never,
							getWindowForSession: () => owner,
							getWebServer: () =>
								({
									prepareQueueSpawnFromMain: (
										...args: Parameters<typeof f.adapter.prepareQueueSpawn>
									) => f.adapter.prepareQueueSpawn(...args),
								}) as never,
						})
					);
					Object.assign(window, {
						maestro: {
							process: {
								spawn: (payload: unknown) => call('process:spawn', payload),
								// A started turn announces its message to the host's other clients.
								broadcastUserInput: async () => undefined,
							},
							agents: { get: async () => ({ ...getAgentDefinition('codex'), available: true }) },
							settings: { set: vi.fn() },
							prompts: { get: async () => ({ success: true, content: '' }) },
							sessions: {
								onTranscriptSync: () => () => {},
								publishTranscript: async (patch: unknown) =>
									call('sessions:publishTranscript', patch),
								setMany: save,
							},
						},
					});
					const callbacks = registerCallbacksHarness({
						getProcessManager: () => manager as never,
					});
					const census = () =>
						pianolaScopeSnapshotFromDesktop({
							success: true,
							...(callbacks.listDesktopSessions() as object),
						});
					const read = () =>
						nativeCurrentTurns.read({
							agentId: 'agent',
							tabId: 'tab',
							createdAt: 1,
							provider: 'codex',
							agentSessionId: kind.endsWith('existing') ? 'provider-existing' : null,
							open: true,
						});
					const workerSpies = spyWorkerStore(f.store);
					const workerDeps = createPianolaScopeWorkerDeps({
						sendCommand: async (message) => {
							if (message.type === 'list_desktop_sessions')
								return {
									success: true,
									...(callbacks.listDesktopSessions() as object),
								} as never;
							expect(message.type).toBe('get_session_history');
							const send = vi.fn();
							handleGetSessionHistory(
								{
									send,
									callbacks: { getStoredSessionHistory: callbacks.getStoredSessionHistory },
								} as unknown as MessageHandlerContext,
								{} as WebClient,
								message as never
							);
							return send.mock.calls.at(-1)![1] as never;
						},
					});
					const time = Date.now();
					const clock = vi.spyOn(Date, 'now').mockReturnValue(time);
					const ready = async () => {};
					function Owner() {
						useSessionTranscriptSync(ready);
						return null;
					}
					const root = createRoot(document.getElementById('root')!);
					nativeCurrentTurns.setEnabled(false);
					nativeCurrentTurns.setEnabled(true);
					useSessionStore.setState({ sessions: [], groups: [] });
					await act(async () => root.render(createElement(Owner)));
					registerSessionPersistenceFlush(async (rows) => {
						await save(rows as unknown as StoredSession[]);
					});
					try {
						nativeCurrentTurns.recordHostEmptyCreation({
							agentId: 'agent',
							tabId: 'tab',
							createdAt: 1,
							provider: 'codex',
						})(true);
						await act(async () =>
							useSessionStore.setState({
								sessions: [
									createMockSession({
										...current[0],
										activeTabId: 'tab',
										state: 'idle',
										aiTabs: [
											createMockAITab({
												id: 'tab',
												createdAt: 1,
												state: 'idle',
												logs: newEmptyTranscript(),
												agentSessionId: kind.endsWith('existing') ? 'provider-existing' : null,
											}),
										],
									} as never),
								],
							})
						);
						if (kind.endsWith('existing')) {
							await act(async () =>
								useSessionStore
									.getState()
									.addLogToTab(
										'agent',
										{ id: 'prior-user', source: 'user', text: 'Earlier turn' },
										'tab'
									)
							);
							const prior = f.capture.captureSpawn({
								sessionId: 'agent-ai-tab',
								toolType: 'codex',
								cwd: '/project',
								nativeTabSession: {
									agentId: 'agent',
									tabId: 'tab',
									createdAt: 1,
									initialSessionId: 'provider-existing',
								},
							})!;
							nativeCurrentTurns.begin(prior, 'prior-user');
							await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
						}
						f.deps.snapshot = census;
						for (let job = 0; job < 2; job++) {
							if (job) {
								clock.mockReturnValue(time + 6000);
								f.rendererQueue.splice(0);
								f.restore();
								f.input.dispatchId = generateUUID();
								await f.adapter.runQueue(f.client, f.input, f.arm);
								await act(async () =>
									useSessionStore.getState().updateSession('agent', {
										executionQueue: current[0].executionQueue as QueuedItem[],
									})
								);
							}
							f.revoke();
							const item = useSessionStore.getState().sessions[0].executionQueue[0];
							const drain = () =>
								useAgentStore.getState().processQueuedItem('agent', item, EMPTY_PROCESS_OPTS);
							if (kind === 'double-drain') {
								await act(async () => {
									await Promise.allSettled([drain(), drain()]);
								});
								expect(spawn).toHaveBeenCalledOnce();
								expect(
									useSessionStore
										.getState()
										.sessions[0].aiTabs[0].logs.filter(
											(row) => row.source === 'user' && row.queuedItemId === item.id
										)
								).toHaveLength(1);
								return;
							}
							if (!['fresh', 'existing', 'image-fresh', 'image-existing'].includes(kind)) {
								await act(async () => {
									await expect(drain()).rejects.toThrow();
								});
								expect(spawn).toHaveBeenCalledTimes(kind === 'unknown' ? 1 : 0);
								const boundary = useSessionStore
									.getState()
									.sessions[0].aiTabs[0].logs.find(
										(row) => row.source === 'user' && row.queuedItemId === item.id
									)!.id;
								await act(async () => {
									await drain().catch(() => {});
								});
								expect(spawn).toHaveBeenCalledTimes(kind === 'unknown' ? 1 : 0);
								expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);
								expect(
									useSessionStore
										.getState()
										.sessions[0].aiTabs[0].logs.filter(
											(row) => row.source === 'user' && row.queuedItemId === item.id
										)
										.map((row) => row.id)
								).toEqual([boundary]);
								return;
							}
							await act(async () => {
								await useAgentStore.getState().processQueuedItem('agent', item, EMPTY_PROCESS_OPTS);
							});
							expect(read()).toMatchObject({
								status: 'complete',
								cursor: { turnId: spawn.mock.calls[job][0].transcriptBoundaryId },
							});
							await act(async () => {
								useSessionStore.getState().addLogToTab(
									'agent',
									{
										id: `question-${job}`,
										source: 'ai',
										text: job
											? 'Should I call it value or amount?'
											: 'Should I call it count or total?',
									},
									'tab'
								);
							});
							await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
							manager.emit('exit', 'agent-ai-tab', 0);
							await new Promise((resolve) => setImmediate(resolve));
							f.deps.snapshot = census;
							const cycle = await runPianolaScopeCycle(f.scopeId, workerDeps, { dryRun: true });
							expect(cycle.issues).toEqual([]);
							expect(cycle.iterations, `${kind} job ${job}`).toHaveLength(1);
							expect(cycle.iterations[0].result.classification).toMatchObject({
								kind: 'question',
								evidence: { messageId: `question-${job}` },
							});
							expect(
								useSessionStore
									.getState()
									.sessions[0].aiTabs[0].logs.filter(
										(row) => row.source === 'user' && row.queuedItemId === item.id
									)
							).toHaveLength(1);
							await act(async () =>
								updateAiTab('agent', 'tab', (tab) => ({ ...tab, state: 'idle' }))
							);
						}
						expect(spawn).toHaveBeenCalledTimes(2);
						expect(spawn.mock.calls[0][0].transcriptBoundaryId).not.toBe(
							spawn.mock.calls[1][0].transcriptBoundaryId
						);
					} finally {
						if (
							f.deps
								.readNativeRuns()
								.some((run) => run.sessionId === 'agent-ai-tab' && run.status === 'running')
						) {
							await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 1 });
							manager.emit('exit', 'agent-ai-tab', 1);
							await new Promise((resolve) => setImmediate(resolve));
						}
						registerSessionPersistenceFlush(null);
						pianolaNewTabSpawns.started(
							'agent-ai-tab',
							undefined,
							f.input.dispatchId,
							f.input.dispatchId
						);
						clock.mockRestore();
						imagePromptSpy?.mockRestore();
						workerSpies.forEach((spy) => spy.mockRestore());
						await act(async () => root.unmount());
						dom.window.close();
						vi.unstubAllGlobals();
					}
				}
			);
		});

		async function managedLocalFixture(
			mode: boolean | 'handoff' | 'consult-first' | 'only' = true,
			mutation?: () => void
		) {
			request.item = { ...request.item, turnSettings: { model: 'host-model', effort: 'high' } };
			const f = await readyQueue(mode);
			f.revoke();
			const promptSpy = vi
				.spyOn(promptManager, 'getPrompt')
				.mockImplementation(
					(id) => `${id}: {{CONSULTED_AGENTS}}{{HANDOFF_AGENTS}}{{CONSULT_REPLIES}}{{USER_MESSAGE}}`
				);
			const systemSpy = vi
				.spyOn(systemPromptService, 'buildMaestroSystemPromptForSession')
				.mockResolvedValue('Host system prompt');
			let fastExit = false;
			let captureMissing = false;
			let unknownSpawn = false;
			const events = new EventEmitter();
			const spawn = vi.fn((config) => {
				const local = f.store
					.readDispatchAdmission(f.input.dispatchId)!
					.queueRouting!.steps.find(
						(s) =>
							s.kind === 'local' &&
							(config.pianolaQueueStepId ? s.requestId === config.pianolaQueueStepId : !s.stage)
					)!;
				expect(config.command).toBe('/fixture/codex');
				expect(config.args.slice(0, definition.args.length)).toEqual(definition.args);
				expect(local.status).toBe('unknown'); // durable intent before the native side effect
				if (unknownSpawn) throw new Error('Native spawn acknowledgement lost');
				if (!captureMissing) {
					const run = f.capture.captureSpawn({
						sessionId: config.sessionId,
						toolType: config.toolType,
						cwd: config.cwd,
						tabId: 'tab',
						prompt: config.prompt,
						nativeTabSession: {
							agentId: 'agent',
							tabId: 'tab',
							createdAt: 1,
							initialSessionId: config.agentSessionId,
						},
					})!;
					pianolaNewTabSpawns.captured(
						config.sessionId,
						run.id,
						config.pianolaDispatchId,
						config.pianolaQueueItemId
					);
					f.snapshot.tabs[0].busy = true;
					if (fastExit) {
						void f.capture.captureExit({
							sessionId: config.sessionId,
							exitCode: 0,
							settlement: { outcome: 'completed', answerTail: 'Fast native output' } as never,
						});
						events.emit('exit', config.sessionId, 0);
					}
				}
				return { success: true, pid: 42 };
			});
			const manager = Object.assign(events, { spawn, get: () => undefined, getAll: () => [] });
			const definition = getAgentDefinition('codex')!;
			const processDeps = makeProcessBaseDeps(
				manager,
				makeCodexDetector('/fixture/codex', () => {
					if (f.store.readScopeCheckpoint(f.scopeId)) mutation?.();
				}),
				{
					groupsStore: { get: () => [] } as never,
					getWindowForSession: () => ({ webContents: { id: 7 } }) as never,
					getWebServer: () =>
						({
							prepareQueueSpawnFromMain: (
								...args: Parameters<typeof f.adapter.prepareQueueSpawn>
							) => f.adapter.prepareQueueSpawn(...args),
						}) as never,
				}
			);
			registerProcessHandlers(processDeps);
			const start = (event = { sender: { id: 7, isDestroyed: () => false } }) =>
				handlers.get('process:spawn')!(event, {
					sessionId: 'agent-ai-tab',
					pianolaDispatchId: f.input.dispatchId,
					pianolaQueueItemId: f.input.dispatchId,
					toolType: 'malicious-provider',
					cwd: '/foreign',
					command: 'foreign',
					args: ['--foreign'],
					prompt: 'Renderer tamper',
					images: ['data:image/png;base64,Zm9yZWlnbg=='],
					appendSystemPrompt: 'Foreign system prompt',
					sessionCustomEnvVars: { FOREIGN: 'yes' },
					agentContext: { text: 'Arbitrary continuation' },
				});
			return {
				...f,
				start,
				spawn,
				events,
				manager,
				processDeps,
				fast: () => {
					fastExit = true;
				},
				missing: () => {
					captureMissing = true;
				},
				unknown: () => {
					unknownSpawn = true;
				},
				cleanup: () => {
					events.emit('exit', 'agent-ai-tab', 0);
					promptSpy.mockRestore();
					systemSpy.mockRestore();
				},
			};
		}

		it.each([true, 'handoff'] as const)(
			'runs a host-derived LOCAL through owner IPC, release, native spawn and matching capture (%s)',
			async (mode) => {
				const f = await managedLocalFixture(mode);
				try {
					current[0].newSessionMessage = 'First turn instruction';
					const result = await f.start();
					expect(result.success).toBe(true);
					expect(f.deps.onReconcileError.mock.calls).toEqual([]);
					expect(f.spawn).toHaveBeenCalledOnce();
					const config = f.spawn.mock.calls[0][0];
					expect(config).toMatchObject({
						toolType: 'codex',
						cwd: '/project',
						appendSystemPrompt: 'Host system prompt',
					});
					expect(config.images).toEqual(request.item.images);
					expect(config.sessionCustomModel).toBe('host-model');
					expect(config.sessionCustomEffort).toBe('high');
					expect(config.prompt).toContain('First turn instruction');
					expect(config.prompt).toContain('PeerA and PeerB');
					expect(config.prompt).not.toContain('Renderer tamper');
					expect(config.customEnvVars?.FOREIGN).toBeUndefined();
					const runId = f.store.readDispatchAdmission(f.input.dispatchId)!.runId!;
					f.capture.captureSessionAnnouncement('agent-ai-tab', 'provider-local');
					current[0].aiTabs![0].agentSessionId = 'provider-local';
					f.snapshot.tabs[0].agentSessionId = 'provider-local';
					current[0].executionQueue = []; // own capture survives the drain removing its original row
					await f.capture.captureExit({
						sessionId: 'agent-ai-tab',
						exitCode: 0,
						settlement: { outcome: 'completed', answerTail: 'Authentic output' } as never,
					});
					f.events.emit('exit', 'agent-ai-tab', 0);
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					expect(record.queueRouting!.steps.find((s) => s.kind === 'local')).toMatchObject({
						runId,
						status: 'settled',
						agentSessionId: 'provider-local',
						terminal: { text: 'Authentic output' },
					});
					await expect(f.start()).rejects.toThrow(/Dispatch/);
					expect(f.spawn).toHaveBeenCalledOnce();
				} finally {
					f.cleanup();
				}
			}
		);

		it.each(['pause', 'peer', 'owner', 'row', 'fifo', 'generation', 'enrollment'] as const)(
			'refuses LOCAL %s changes during async native preparation',
			async (mutation) => {
				const f: Awaited<ReturnType<typeof managedLocalFixture>> = await managedLocalFixture(
					true,
					() => {
						if (mutation === 'pause') f.snapshot.tabs[0].paused = true;
						if (mutation === 'peer') current[0].peerAgents = [];
						if (mutation === 'owner')
							f.processDeps.getWindowForSession = () => ({ webContents: { id: 8 } }) as never;
						if (mutation === 'row') current[0].executionQueue[0].text = 'Replaced';
						if (mutation === 'fifo')
							current[0].executionQueue.unshift({
								id: 'human',
								type: 'message',
								text: 'Human turn',
								tabId: 'tab',
							});
						if (mutation === 'generation') f.snapshot.tabs[0].createdAt++;
						if (mutation === 'enrollment') {
							const checkpoint = f.store.readScopeCheckpoint(f.scopeId)!;
							checkpoint.status = 'suspended';
							f.store.writeScopeCheckpoint(checkpoint);
						}
					}
				);
				try {
					await expect(f.start()).rejects.toThrow(/Dispatch|Pianola/);
					expect(f.spawn).not.toHaveBeenCalled();
				} finally {
					f.cleanup();
				}
			}
		);

		it.each(['fast', 'missing', 'unknown'] as const)(
			'preserves LOCAL capture/uncertainty without resend after %s native outcome',
			async (outcome) => {
				const f = await managedLocalFixture();
				try {
					f[outcome]();
					if (outcome === 'unknown')
						await expect(f.start()).rejects.toThrow('Native spawn acknowledgement lost');
					else await f.start();
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					const local = record.queueRouting!.steps.find((s) => s.kind === 'local')!;
					expect(local.status).toBe(outcome === 'fast' ? 'settled' : 'unknown');
					if (outcome !== 'fast') expect(local.terminal).toBeUndefined();
					if (outcome === 'fast') expect(local.terminal?.text).toBe('Fast native output');
					if (outcome === 'fast') {
						const restored = await new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
							'agent',
							'tab',
							f.input.dispatchId,
							() => {}
						);
						expect(restored.reconciled).toBe(true);
					} else
						await expect(
							new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
								'agent',
								'tab',
								f.input.dispatchId,
								() => {}
							)
						).rejects.toThrow('DispatchQueueReleaseUncertain');
					expect(f.spawn).toHaveBeenCalledOnce();
				} finally {
					f.events.emit('exit', 'agent-ai-tab', 0);
					pianolaNewTabSpawns.started(
						'agent-ai-tab',
						undefined,
						f.input.dispatchId,
						f.input.dispatchId
					);
					f.cleanup();
				}
			}
		);

		it.each(['owned-running', 'owned-terminal', 'human', 'reset', 'peer-revoke'] as const)(
			'allows only matching own LOCAL capture after queue removal (%s)',
			async (transition) => {
				const f = await managedLocalFixture();
				const consultEvents = new EventEmitter();
				const consultSpawn = vi.fn((_config: { sessionId: string }) => ({
					success: true,
					pid: 99,
				}));
				try {
					await f.start();
					current[0].executionQueue = [];
					f.capture.captureSessionAnnouncement('agent-ai-tab', 'native-provider');
					f.snapshot.tabs[0].agentSessionId = 'native-provider';
					if (transition === 'owned-terminal')
						await f.capture.captureExit({
							sessionId: 'agent-ai-tab',
							exitCode: 0,
							settlement: { outcome: 'completed', answerTail: 'Native terminal' } as never,
						});
					if (transition === 'human') {
						f.capture.captureSpawn({
							sessionId: 'agent-ai-tab',
							toolType: 'codex',
							cwd: '/project',
							tabId: 'tab',
							nativeTabSession: {
								agentId: 'agent',
								tabId: 'tab',
								createdAt: 1,
								initialSessionId: 'native-provider',
							},
						});
					}
					if (transition === 'reset') f.snapshot.tabs[0].agentSessionId = 'replacement';
					if (transition === 'peer-revoke') current[0].peerAgents = [];
					const manager = Object.assign(consultEvents, { spawn: consultSpawn, kill: vi.fn() });
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					const start = (target: string) =>
						startReleasedQueueConsult(
							{ dispatchId: f.input.dispatchId, generation: record.queueRelease!.generation },
							'agent',
							'tab',
							target,
							{
								processManager: manager as never,
								agentDetector: f.processDeps.getAgentDetector(),
								sshStore: null,
								getTargetSession: (id) => ({ id, name: id, toolType: 'codex', cwd: directory }),
								onChunk: () => {},
							}
						);
					if (transition.startsWith('owned-')) {
						await start('peer-a');
						await start('peer-b');
						expect(consultSpawn).toHaveBeenCalledTimes(2);
						await expect(start('peer-a')).rejects.toThrow(/AlreadyClaimed/);
					} else {
						await expect(start('peer-a')).rejects.toThrow(/Dispatch/);
						expect(consultSpawn).not.toHaveBeenCalled();
					}
				} finally {
					for (const [config] of consultSpawn.mock.calls)
						consultEvents.emit('exit', config.sessionId, 0);
					await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
					f.cleanup();
				}
			}
		);

		it.each(['started', 'terminal'] as const)(
			'retains LOCAL ownership and Unknown on %s journal failure',
			async (phase) => {
				const f = await managedLocalFixture();
				const write = f.store.writeDispatchAdmission;
				let failed = false;
				f.store.writeDispatchAdmission = (record) => {
					const local = record.queueRouting?.steps.find((s) => s.kind === 'local');
					if (!failed && (phase === 'started' ? local?.status === 'started' : !!local?.terminal)) {
						failed = true;
						throw Object.assign(new Error('Local journal ENOSPC'), { code: 'ENOSPC' });
					}
					write(record);
				};
				try {
					await f.start();
					await f.capture.captureExit({
						sessionId: 'agent-ai-tab',
						exitCode: 0,
						settlement: { outcome: 'completed', answerTail: 'Native answer' } as never,
					});
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					expect(failed).toBe(true);
					expect(record.outcome).toBe('unknown');
					expect(record.queueRouting!.steps.find((s) => s.kind === 'local')).toMatchObject({
						status: 'unknown',
						startError: 'DispatchRoutingJournalUnknown',
					});
					expect(
						record.queueRouting!.steps.find((s) => s.kind === 'local')!.terminal
					).toBeUndefined();
					expect(f.deps.readNativeRuns().at(-1)!.status).toBe('completed');
					expect(f.deps.onReconcileError).toHaveBeenCalled();
					await expect(
						new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
							'agent',
							'tab',
							f.input.dispatchId,
							() => {}
						)
					).rejects.toThrow('DispatchQueueReleaseUncertain');
					expect(f.spawn).toHaveBeenCalledOnce();
				} finally {
					f.store.writeDispatchAdmission = write;
					f.cleanup();
				}
			}
		);

		it.each(['foreign-tab', 'foreign-generation', 'foreign-session'] as const)(
			'keeps LOCAL unknown for %s native capture',
			async (mismatch) => {
				const f = await managedLocalFixture();
				try {
					f.spawn.mockImplementation((config) => {
						const run = f.capture.captureSpawn({
							sessionId: config.sessionId,
							toolType: 'codex',
							cwd: '/project',
							tabId: 'tab',
							nativeTabSession: {
								agentId: 'agent',
								tabId: mismatch === 'foreign-tab' ? 'foreign' : 'tab',
								createdAt: mismatch === 'foreign-generation' ? 2 : 1,
								initialSessionId: mismatch === 'foreign-session' ? 'foreign' : undefined,
							},
						})!;
						pianolaNewTabSpawns.captured(
							config.sessionId,
							run.id,
							config.pianolaDispatchId,
							config.pianolaQueueItemId
						);
						return { success: true, pid: 42 };
					});
					const result = await f.start();
					expect(result.pianolaRunId).toBeUndefined();
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					expect(record.outcome).toBe('unknown');
					expect(record.runId).toBeUndefined();
					expect(
						record.queueRouting!.steps.find((s) => s.kind === 'local')!.terminal
					).toBeUndefined();
					expect(f.deps.onReconcileError).toHaveBeenCalled();
					await expect(
						new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
							'agent',
							'tab',
							f.input.dispatchId,
							() => {}
						)
					).rejects.toThrow('DispatchQueueReleaseUncertain');
				} finally {
					await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
					f.cleanup();
				}
			}
		);

		async function managedConsultFixture(
			mode: boolean | 'handoff' | 'consult-first' | 'only' = true,
			existing?: Awaited<ReturnType<typeof managedLocalFixture>>
		) {
			const f = existing ?? (await readyQueue(mode));
			f.revoke(); // The original caller turn is no longer alive.
			const generation =
				existing && mode === 'handoff'
					? f.store.readDispatchAdmission(f.input.dispatchId)!.queueRelease!.generation
					: mode === 'consult-first'
						? (await f.adapter.admission.releaseQueue(f.input.dispatchId)).generation
						: (await f.adapter.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {}))
								.generation;
			const manager = Object.assign(new EventEmitter(), {
				spawn: vi.fn((_config: unknown) => ({ success: true, pid: 4242 })),
				kill: vi.fn(),
			});
			vi.spyOn(systemPromptService, 'buildMaestroSystemPromptForSession').mockResolvedValue(
				undefined
			);
			const chunks: unknown[] = [];
			const opts: Omit<StartCrossAgentRequestOptions, 'nativeAdmission'> = {
				processManager: manager as unknown as StartCrossAgentRequestOptions['processManager'],
				agentDetector: {
					getAgent: async () => ({ ...getAgentDefinition('codex'), available: true }),
				} as unknown as StartCrossAgentRequestOptions['agentDetector'],
				sshStore: null,
				getTargetSession: (id) => {
					const a = current.find((a) => a.id === id)!;
					return { id, name: String(a.name), toolType: 'codex', cwd: directory };
				},
				onChunk: (c) => chunks.push(c),
			};
			const start = (target = 'peer-a', gen = generation, id = f.input.dispatchId) =>
				mode === 'handoff'
					? f.adapter.admission.startQueueHandoff(id, gen!, target, opts)
					: startReleasedQueueConsult(
							{ dispatchId: id, generation: gen! },
							'agent',
							'tab',
							target,
							opts
						);
			return { ...f, generation, manager, opts, start, chunks };
		}

		it.each(
			(['parallel', 'only', 'consult-first', 'handoff'] as const).flatMap((mode) =>
				[
					'normal',
					'stop-native',
					'stop-sync-native',
					'stop-kill-error-native',
					'idle-native',
					'max-native',
					'stop-unknown-native',
					'long-output',
					'long-unicode',
					'oversized-reply',
					'setup-both-fail',
					'setup-one-fail',
					'setup-cancel',
					'provider-setup-fail',
					'fast',
					'partial-unknown',
					'partial-unknown-false',
					'terminal-journal',
					'delete-row',
					'peer-revoke',
					'pause',
					'owner-reset',
					'foreign-socket',
					'double-drain',
					'failed',
					'callback-reset',
					'restart',
					...(mode === 'parallel'
						? [
								'local-last',
								'local-output-tamper',
								'reply-peer-revoke',
								'cleanup-io',
								'cleanup-batches',
							]
						: []),
					...(mode === 'consult-first'
						? [
								'reply-peer-revoke',
								'human-turn',
								'first-announcement',
								'callback-restore',
								'local-unknown',
								'local-cancel',
							]
						: []),
					...(mode === 'handoff'
						? [
								'handoff-peer-revoke',
								'human-turn',
								'first-announcement',
								'callback-restore',
								'local-unknown',
								'local-cancel',
								'empty-output',
								'oversized-local',
								'output-tamper',
							]
						: []),
					...(['consult-first', 'handoff'].includes(mode)
						? [
								'deferred-pause',
								'deferred-reset',
								'deferred-owner',
								'deferred-target-deletion',
								'deferred-policy',
								'deferred-double',
							]
						: []),
				].map((scenario) => ({ mode, scenario }))
			)
		)(
			'composes the real renderer queue, native $mode branches and aggregate callback: $scenario',
			async ({ mode, scenario }) => {
				const f = await managedLocalFixture(mode === 'parallel' ? true : mode);
				const longOutput = [
					'long-output',
					'long-unicode',
					'cleanup-io',
					'cleanup-batches',
				].includes(scenario);
				const nativeReply =
					scenario === 'oversized-reply'
						? '😀'.repeat(300000)
						: longOutput
							? 'BEGIN-OUTPUT' +
								(scenario === 'long-unicode' ? '😀\"\n' : 'x').repeat(20000) +
								'END-OUTPUT'
							: 'Native reply';
				const localOutput =
					scenario === 'oversized-local'
						? '😀'.repeat(300000)
						: longOutput
							? nativeReply
							: 'Local native output';
				let cleanupDeletes = 0;
				const fires = vi.fn();
				const registry = new DispatchCallbackRegistry({
					onFire: (fire) => {
						fires(fire);
						if (scenario === 'cleanup-batches') {
							expect(cleanupDeletes).toBeGreaterThan(0);
							expect(cleanupDeletes).toBeLessThan(256);
						}
						if (['cleanup-io', 'cleanup-batches'].includes(scenario))
							f.store.confirmDispatchCallback(fire.entry.admissionId!, fire.entry.callbackId);
					},
				});
				const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
				const callback = registry.register({
					targetAgentId: 'agent',
					targetTabId: 'tab',
					callerAgentId: 'agent',
					prompt: record.queuePrepare!.item.text,
					pendingAdmissionId: f.input.dispatchId,
					timeoutMs: scenario.endsWith('-native') ? 60 * 60 * 1000 : 60000,
				});
				record.queuePrepare!.callbackId = callback.callbackId;
				record.queuePrepare!.callbackProof = {
					registration: {
						targetAgentId: 'agent',
						targetTabId: 'tab',
						callerAgentId: 'agent',
						prompt: record.queuePrepare!.item.text,
						pendingAdmissionId: f.input.dispatchId,
						timeoutMs: scenario.endsWith('-native') ? 60 * 60 * 1000 : 60000,
					},
					expiresAt: callback.expiresAt,
					owner: f.snapshot.owners[0],
				};
				f.store.writeDispatchAdmission(record);
				Object.assign(f.deps, { callbackRegistry: () => registry });
				let destroyed = false;
				const owner = { id: 7, isDestroyed: () => destroyed };
				const peerManager = Object.assign(new EventEmitter(), {
					spawn: vi.fn((config: { sessionId: string }) => {
						if (scenario === 'partial-unknown' || scenario === 'stop-unknown-native')
							throw new Error('Spawn acknowledgement lost');
						if (scenario === 'partial-unknown-false' && peerManager.spawn.mock.calls.length === 2)
							return { success: false, pid: -1 };
						if (scenario === 'fast') {
							peerManager.emit('data', config.sessionId, 'Fast reply');
							peerManager.emit('exit', config.sessionId, 0);
						}
						return { success: true, pid: 4242 };
					}),
					kill: vi.fn(),
				});
				peerManager.kill.mockImplementation((...args: unknown[]) => {
					if (scenario === 'stop-sync-native') peerManager.emit('exit', args[0], 1);
					if (scenario === 'stop-kill-error-native') throw new Error('Kill failed');
				});
				const deliveredChunks: unknown[] = [];
				const settled = vi.fn();
				let continuation: Promise<void> | undefined;
				registerCrossAgentHandlers({
					getWebServer: () =>
						({
							prepareQueueSpawnFromMain: (
								...args: Parameters<typeof f.adapter.prepareQueueSpawn>
							) => f.adapter.prepareQueueSpawn(...args),
							startQueueHandoffFromMain: (
								...args: Parameters<typeof f.adapter.startQueueHandoff>
							) => f.adapter.startQueueHandoff(...args),
						}) as never,
					getWindowForSession: () => ({ webContents: owner }) as never,
					getProcessManager: () => peerManager as never,
					getAgentDetector: () =>
						({
							getAgent: async () => {
								if (scenario === 'provider-setup-fail') throw new Error('Provider setup failed');
								if (scenario === 'peer-revoke') current[0].peerAgents = [];
								if (scenario === 'pause') f.snapshot.tabs[0].paused = true;
								if (scenario === 'owner-reset') destroyed = true;
								return { ...getAgentDefinition('codex'), available: true };
							},
						}) as never,
					sessionsStore: mockSessionsStore as never,
					agentConfigsStore: { get: (_k: string, fallback: unknown) => fallback } as never,
					settingsStore: { get: (_k: string, fallback: unknown) => fallback } as never,
					sshStore: null,
					safeSend: (channel, result) => {
						if (channel === 'cross-agent:queue-settled') settled(result);
						if (channel === 'cross-agent:chunk') deliveredChunks.push(result);
					},
				});
				const call = (channel: string, payload: unknown) =>
					handlers.get(channel)!(
						{ sender: owner, ...(scenario === 'foreign-socket' ? { clientId: 'foreign' } : {}) },
						payload
					);
				vi.stubGlobal('window', {
					maestro: {
						crossAgent: {
							prepareQueue: (payload: unknown) => call('cross-agent:prepare-queue', payload),
							send: (payload: unknown) => call('cross-agent:send', payload),
						},
						process: {
							spawn: (payload: unknown) => call('process:spawn', payload),
							// A started turn announces its message to the host's other clients.
							broadcastUserInput: async () => undefined,
						},
						agents: { get: async () => ({ ...getAgentDefinition('codex'), available: true }) },
						settings: { set: vi.fn() },
						prompts: { get: async () => ({ success: true, content: '' }) },
						sessions: {
							setMany: async (updates: StoredSession[]) => {
								await save(updates);
							},
						},
					},
				});
				let resumeCleanup: (() => void) | undefined;
				let cleanup: Promise<void> | undefined;
				try {
					const { useAgentStore } = await import('../../../../renderer/stores/agentStore');
					const { useSessionStore } = await import('../../../../renderer/stores/sessionStore');
					await import('../../../../renderer/services/crossAgentHandoff');
					const { settleManagedQueue } =
						await import('../../../../renderer/services/crossAgentConsultHold');
					const { createMockSession } = await import('../../../helpers/mockSession');
					const { createMockAITab } = await import('../../../helpers/mockTab');
					const { registerSessionPersistenceFlush } =
						await import('../../../../renderer/services/sessionPersistenceFlush');
					registerSessionPersistenceFlush(async () => {});
					settled.mockImplementation((result) => {
						if (scenario === 'reply-peer-revoke' && result.continuationStepId)
							current[0].peerAgents = [];
						if (result.continuationStepId || result.handoff) {
							if (scenario === 'deferred-pause') f.snapshot.tabs[0].paused = true;
							if (scenario === 'deferred-reset') f.snapshot.tabs[0].createdAt++;
							if (scenario === 'deferred-owner') destroyed = true;
							if (scenario === 'deferred-policy') f.store.writeSupervisorTargets([]);
							if (scenario === 'deferred-target-deletion') {
								current = current.filter((a) => a.id !== 'peer-b');
								useSessionStore.setState({
									sessions: useSessionStore.getState().sessions.filter((a) => a.id !== 'peer-b'),
								});
							}
						}
						continuation = settleManagedQueue(result);
						if (scenario === 'deferred-double' && (result.continuationStepId || result.handoff)) {
							void settleManagedQueue(result).catch(() => {});
						}
						void continuation.catch(() => {});
					});
					const sessions = current.map((a) =>
						createMockSession({
							...a,
							activeTabId: a.id === 'agent' ? 'tab' : '',
							aiTabs:
								a.aiTabs?.map((t: Record<string, unknown>) => createMockAITab(t as never)) ?? [],
						} as never)
					);
					useSessionStore.setState({ sessions, groups: [] });
					const item = useSessionStore.getState().sessions[0].executionQueue[0];
					const drain = () =>
						useAgentStore.getState().processQueuedItem('agent', item, EMPTY_PROCESS_OPTS);
					if (mode === 'handoff' && ['peer-revoke', 'pause', 'owner-reset'].includes(scenario)) {
						if (scenario === 'peer-revoke') current[0].peerAgents = [];
						if (scenario === 'pause') f.snapshot.tabs[0].paused = true;
						if (scenario === 'owner-reset') destroyed = true;
					}
					if (scenario === 'callback-restore') registry.cancel(callback.callbackId);
					if (scenario === 'local-unknown' && mode === 'handoff') f.unknown();
					if (scenario.startsWith('setup-')) {
						vi.mocked(systemPromptService.buildMaestroSystemPromptForSession).mockImplementation(
							async (target) => {
								if (
									typeof target === 'string' &&
									target !== 'agent' &&
									(scenario === 'setup-both-fail' ||
										(scenario === 'setup-one-fail' && target === 'peer-a'))
								)
									throw new Error('System prompt preparation failed');
								if (scenario === 'setup-cancel' && target === 'peer-a')
									cancelCrossAgentRequestsForSource('agent', 'tab');
								return 'Host system prompt';
							}
						);
					}
					if (scenario.endsWith('-native')) vi.useFakeTimers();
					const pending = drain();
					if (['peer-revoke', 'pause', 'owner-reset', 'foreign-socket'].includes(scenario)) {
						await expect(pending).rejects.toThrow();
						expect(peerManager.spawn).not.toHaveBeenCalled();
						expect(f.spawn).not.toHaveBeenCalled();
						expect(fires).not.toHaveBeenCalled();
						registerSessionPersistenceFlush(null);
						return;
					}
					if (scenario === 'local-unknown' && mode === 'handoff') {
						await expect(pending).rejects.toThrow('Native spawn acknowledgement lost');
						expect(fires).not.toHaveBeenCalled();
						expect(peerManager.spawn).not.toHaveBeenCalled();
						await expect(drain()).resolves.toBe(false);
						return;
					}
					if (scenario === 'double-drain') await expect(drain()).rejects.toThrow();
					await pending;
					if (scenario.startsWith('setup-') || scenario === 'provider-setup-fail') {
						// Parallel still owns the local child; handoff cannot start before its real exit.
						if (mode === 'parallel' || mode === 'handoff') {
							expect(fires).not.toHaveBeenCalled();
							await f.capture.captureExit({
								sessionId: 'agent-ai-tab',
								exitCode: 0,
								settlement: {
									outcome: 'completed',
									answerTail: localOutput.slice(-4000),
									nativeAnswer: localOutput,
								} as never,
							});
							f.events.emit('exit', 'agent-ai-tab', 0);
							await continuation;
						}
						const routing = f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!;
						const branches = routing.steps.filter(
							(s) => s.kind === (mode === 'handoff' ? 'handoff' : 'consult')
						);
						expect(branches).toHaveLength(2);
						const failures = branches.filter((s) => s.terminal?.error || s.terminal?.canceled);
						expect(failures).toHaveLength(
							['setup-one-fail', 'setup-cancel'].includes(scenario) ? 1 : 2
						);
						for (const step of failures) {
							expect(step.processId).toBeUndefined();
							expect(step.agentSessionId).toBeUndefined();
						}
						if (['setup-one-fail', 'setup-cancel'].includes(scenario)) {
							expect(fires).not.toHaveBeenCalled();
							expect(peerManager.listenerCount('exit')).toBe(1);
							const live = branches.find((s) => !s.terminal)!;
							peerManager.emit('exit', 'cross-agent-foreign', 0);
							expect(fires).not.toHaveBeenCalled();
							peerManager.emit('data', `cross-agent-${live.requestId}`, 'Real surviving child');
							peerManager.emit('exit', `cross-agent-${live.requestId}`, 0);
							peerManager.emit('exit', `cross-agent-${live.requestId}`, 0);
						}
						await continuation;
						expect(fires).toHaveBeenCalledExactlyOnceWith(
							expect.objectContaining({ status: 'failed' })
						);
						expect(peerManager.spawn).toHaveBeenCalledTimes(
							['setup-one-fail', 'setup-cancel'].includes(scenario) ? 1 : 0
						);
						expect(peerManager.eventNames()).toEqual([]);
						expect(deliveredChunks).toHaveLength(2);
						expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
						await expect(drain()).rejects.toThrow();
						expect(peerManager.spawn).toHaveBeenCalledTimes(
							['setup-one-fail', 'setup-cancel'].includes(scenario) ? 1 : 0
						);
						return;
					}
					if (mode === 'handoff') expect(peerManager.spawn).not.toHaveBeenCalled();
					else expect(peerManager.spawn).toHaveBeenCalledTimes(2);
					expect(f.spawn).toHaveBeenCalledTimes(
						mode === 'only' || mode === 'consult-first' ? 0 : 1
					);
					if (
						!((mode === 'only' || mode === 'handoff') && scenario === 'fast') &&
						!['local-cancel', 'empty-output', 'oversized-local'].includes(scenario)
					)
						expect(fires).not.toHaveBeenCalled();
					const journal = f.store.readDispatchAdmission(f.input.dispatchId)!;
					expect(journal.queueRouting!.steps.filter((s) => s.kind === 'local')).toHaveLength(
						mode === 'only' ? 0 : mode === 'parallel' ? 2 : 1
					);
					if (mode === 'parallel') {
						const reply = journal.queueRouting!.steps.find((s) => s.stage === 'reply')!;
						await expect(
							call('process:spawn', {
								sessionId: 'agent-ai-tab',
								pianolaDispatchId: f.input.dispatchId,
								pianolaQueueItemId: f.input.dispatchId,
								pianolaQueueStepId: reply.requestId,
							})
						).rejects.toThrow();
						expect(f.spawn).toHaveBeenCalledTimes(1);
					}
					if (mode === 'consult-first' && scenario !== 'fast') {
						const local = journal.queueRouting!.steps.find((s) => s.kind === 'local')!;
						await expect(
							call('process:spawn', {
								sessionId: 'agent-ai-tab',
								pianolaDispatchId: f.input.dispatchId,
								pianolaQueueItemId: f.input.dispatchId,
								pianolaQueueStepId: local.requestId,
								agentContext: 'Forged replies',
							})
						).rejects.toThrow();
						expect(f.spawn).not.toHaveBeenCalled();
					}
					if (mode === 'parallel' && scenario !== 'local-last') {
						await f.capture.captureExit({
							sessionId: 'agent-ai-tab',
							exitCode: 0,
							settlement: {
								outcome: 'completed',
								answerTail: localOutput.slice(-4000),
								nativeAnswer: localOutput,
							} as never,
						});
						f.events.emit('exit', 'agent-ai-tab', 0);
						registry.noteSpawn('agent-ai-tab');
						registry.noteExit('agent-ai-tab', 0);
						expect(fires).not.toHaveBeenCalled();
					}
					if (scenario === 'local-output-tamper') {
						const tampered = f.store.readDispatchAdmission(f.input.dispatchId)!;
						tampered.queueRouting!.steps.find(
							(s) => s.kind === 'local' && !s.stage
						)!.terminal!.text = 'Unrelated output';
						f.store.writeDispatchAdmission(tampered);
					}
					if (scenario === 'callback-reset')
						f.snapshot.owners = f.snapshot.owners.map((o) => ({ ...o, cwd: '/replacement' }));
					if (scenario === 'restart') f.adapter.admission.dispose();
					if (scenario === 'delete-row') {
						deps.cancelQueueItem = (agentId, tabId, itemId) =>
							f.adapter.cancelQueueItem(agentId, tabId, itemId);
						await save(current.map((a) => (a.id === 'agent' ? { ...a, executionQueue: [] } : a)));
						expect(f.store.readDispatchAdmission(f.input.dispatchId)?.queueCancelled).toBe(true);
					}
					if (scenario === 'human-turn') {
						f.capture.captureSpawn({
							sessionId: 'agent-ai-tab',
							toolType: 'codex',
							cwd: '/project',
							tabId: 'tab',
							nativeTabSession: { agentId: 'agent', tabId: 'tab', createdAt: 1 },
						});
					}
					if (mode === 'handoff' && scenario !== 'local-unknown') {
						if (scenario === 'handoff-peer-revoke') current[0].peerAgents = [];
						if (scenario === 'first-announcement') {
							f.capture.captureSessionAnnouncement('agent-ai-tab', 'native-first-session');
							f.snapshot.tabs[0].agentSessionId = 'native-first-session';
							current[0].aiTabs[0].agentSessionId = 'native-first-session';
						}
						await f.capture.captureExit({
							sessionId: 'agent-ai-tab',
							exitCode: scenario === 'local-cancel' ? 1 : 0,
							settlement: {
								outcome: scenario === 'local-cancel' ? 'cancelled' : 'completed',
								answerTail: scenario === 'empty-output' ? '' : localOutput.slice(-4000),
								nativeAnswer: scenario === 'empty-output' ? '' : localOutput,
							} as never,
						});
						f.events.emit('exit', 'agent-ai-tab', 0);
						registry.noteSpawn('agent-ai-tab');
						registry.noteExit('agent-ai-tab', 0);
						if (scenario === 'output-tamper') {
							const changed = f.store.readDispatchAdmission(f.input.dispatchId)!;
							changed.queueRouting!.steps.find((s) => s.kind === 'local')!.terminal!.text =
								'Foreign answer';
							f.store.writeDispatchAdmission(changed);
						}
						await continuation?.catch(() => {});
					}
					if (mode === 'handoff' && scenario === 'human-turn') {
						expect(peerManager.spawn).not.toHaveBeenCalled();
						expect(fires).toHaveBeenCalledExactlyOnceWith(
							expect.objectContaining({ status: 'failed' })
						);
						return;
					}
					if (scenario === 'terminal-journal') {
						failJournalWrite(
							f.store,
							(value) =>
								Boolean(
									value.queueRouting?.steps.some(
										(s: any) =>
											s.kind === (mode === 'handoff' ? 'handoff' : 'consult') && s.terminal
									)
								),
							errnoError('disk full', 'ENOSPC')
						);
					}
					if (scenario === 'cleanup-io') {
						const read = nativeFs.promises.readFile.bind(nativeFs.promises);
						const paused = Promise.withResolvers<void>();
						const resume = Promise.withResolvers<void>();
						resumeCleanup = () => resume.resolve();
						let held = false;
						vi.spyOn(nativeFs.promises, 'readFile').mockImplementation(
							async (...args: Parameters<typeof nativeFs.promises.readFile>) => {
								const result = await read(...args);
								if (!held && String(args[0]).endsWith(`dispatch-${f.input.dispatchId}.json`)) {
									held = true;
									paused.resolve();
									await resume.promise;
								}
								return result;
							}
						);
						cleanup = f.store.compactDispatchArtifacts();
						await paused.promise;
					}
					if (scenario === 'cleanup-batches') {
						const orphanId = '77777777-7777-4777-8777-777777777777';
						for (let i = 0; i < 256; i++) {
							const file = path.join(
								directory,
								'pianola',
								`maestro-pianola-dispatch-${orphanId}-${i.toString(16).padStart(64, '0')}.artifact.json`
							);
							nativeFs.writeFileSync(file, 'obsolete');
							nativeFs.utimesSync(file, new Date(1), new Date(1));
						}
						const paused = Promise.withResolvers<void>();
						const unlink = nativeFs.unlinkSync;
						vi.spyOn(nativeFs, 'unlinkSync').mockImplementation((file) => {
							unlink(file);
							if (String(file).includes(orphanId)) {
								cleanupDeletes++;
								if (cleanupDeletes === 1) setImmediate(() => paused.resolve());
							}
						});
						cleanup = f.store.compactDispatchArtifacts();
						await paused.promise;
						expect(cleanupDeletes).toBe(16);
						expect(
							nativeFs.existsSync(
								path.join(directory, 'pianola', `maestro-pianola-dispatch-${orphanId}.json.lock`)
							)
						).toBe(false);
					}

					peerManager.emit('exit', 'cross-agent-foreign', 0);
					if (
						!((mode === 'only' || mode === 'handoff') && scenario === 'fast') &&
						!['local-cancel', 'empty-output', 'oversized-local'].includes(scenario)
					)
						expect(fires).not.toHaveBeenCalled();
					const consults = journal.queueRouting!.steps.filter(
						(s) => s.kind === (mode === 'handoff' ? 'handoff' : 'consult')
					);
					if (scenario.endsWith('-native')) {
						for (const step of consults)
							peerManager.emit('data', `cross-agent-${step.requestId}`, 'Partial native output');
						if (scenario.startsWith('stop'))
							expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(2);
						else if (scenario === 'idle-native')
							await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
						else {
							for (let n = 0; n < 6; n++) {
								for (const step of consults)
									peerManager.emit('data', `cross-agent-${step.requestId}`, 'Still working');
								await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
							}
						}
						expect(peerManager.kill).toHaveBeenCalledTimes(2);
						expect(deliveredChunks).toHaveLength(2);
						if (scenario !== 'stop-sync-native') {
							expect(fires).not.toHaveBeenCalled();
							expect(settled).toHaveBeenCalledTimes(mode === 'handoff' ? 1 : 0);
							expect(peerManager.listenerCount('exit')).toBe(2);
							for (const step of f.store
								.readDispatchAdmission(f.input.dispatchId)!
								.queueRouting!.steps.filter(
									(s) => s.kind === (mode === 'handoff' ? 'handoff' : 'consult')
								)) {
								expect(step.status).toBe('unknown');
								expect(step.terminal).toBeUndefined();
							}
						}
						peerManager.emit('exit', 'cross-agent-foreign', 1);
						for (const [index, step] of consults.entries()) {
							peerManager.emit('exit', `cross-agent-${step.requestId}`, 1);
							peerManager.emit('exit', `cross-agent-${step.requestId}`, 1);
							if (index === 0 && scenario !== 'stop-sync-native')
								expect(fires).not.toHaveBeenCalled();
						}
						await continuation;
						expect(fires).toHaveBeenCalledExactlyOnceWith(
							expect.objectContaining({ status: 'failed' })
						);
						expect(peerManager.eventNames()).toEqual([]);
						expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
						const saved = f.store.readDispatchAdmission(f.input.dispatchId)!;
						for (const step of saved.queueRouting!.steps.filter(
							(s) => s.kind === (mode === 'handoff' ? 'handoff' : 'consult')
						)) {
							expect(step.status).toBe('settled');
							expect(step.terminal?.text).toContain('Partial native output');
							expect(step.terminal?.canceled || step.terminal?.error).toBeTruthy();
						}
						await expect(drain()).rejects.toThrow();
						expect(peerManager.spawn).toHaveBeenCalledTimes(2);
						registerSessionPersistenceFlush(null);
						return;
					}
					for (const [index, step] of consults.entries()) {
						peerManager.emit('data', `cross-agent-${step.requestId}`, nativeReply);
						peerManager.emit(
							'exit',
							`cross-agent-${step.requestId}`,
							scenario === 'failed' ? 1 : 0
						);
						if (
							index === 0 &&
							scenario !== 'fast' &&
							!['local-cancel', 'empty-output', 'oversized-local'].includes(scenario)
						)
							expect(fires).not.toHaveBeenCalled();
					}
					if (mode === 'parallel' && scenario === 'local-last') {
						expect(fires).not.toHaveBeenCalled();
						await f.capture.captureExit({
							sessionId: 'agent-ai-tab',
							exitCode: 0,
							settlement: { outcome: 'completed', answerTail: 'Last local output' } as never,
						});
						f.events.emit('exit', 'agent-ai-tab', 0);
					}
					if (
						[
							'terminal-journal',
							'delete-row',
							'callback-reset',
							'restart',
							'local-output-tamper',
							'reply-peer-revoke',
							'handoff-peer-revoke',
							'human-turn',
							'local-unknown',
							'output-tamper',
						].includes(scenario) &&
						!(mode === 'consult-first' && scenario === 'local-unknown')
					) {
						expect(fires).not.toHaveBeenCalled();
						if (scenario === 'reply-peer-revoke') {
							await expect(continuation).rejects.toThrow();
							expect(f.spawn).toHaveBeenCalledTimes(mode === 'consult-first' ? 0 : 1);
						} else if (mode !== 'handoff') expect(settled).not.toHaveBeenCalled();
						expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(1);
						await expect(drain()).resolves.toBe(false);
						registerSessionPersistenceFlush(null);
						return;
					}
					if (scenario.startsWith('deferred-') && scenario !== 'deferred-double') {
						await continuation?.catch(() => {});
						expect(fires).not.toHaveBeenCalled();
						expect(f.spawn).toHaveBeenCalledTimes(mode === 'handoff' ? 1 : 0);
						expect(peerManager.spawn).toHaveBeenCalledTimes(mode === 'handoff' ? 0 : 2);
						await expect(drain()).resolves.toBe(false);
						return;
					}
					if (
						(mode === 'parallel' || mode === 'consult-first') &&
						!['failed', 'oversized-reply'].includes(scenario)
					) {
						expect(fires).not.toHaveBeenCalled();
						if (scenario === 'local-unknown') {
							f.unknown();
							await expect(continuation).rejects.toThrow('Native spawn acknowledgement lost');
							expect(fires).not.toHaveBeenCalled();
							await expect(drain()).resolves.toBe(false);
							return;
						}
						await continuation;
						if (scenario === 'first-announcement') {
							f.capture.captureSessionAnnouncement('agent-ai-tab', 'native-first-session');
							f.snapshot.tabs[0].agentSessionId = 'native-first-session';
							current[0].aiTabs[0].agentSessionId = 'native-first-session';
						}
						expect(f.spawn).toHaveBeenCalledTimes(mode === 'parallel' ? 2 : 1);
						const replyConfig = f.spawn.mock.calls[mode === 'parallel' ? 1 : 0][0];
						expect(replyConfig.prompt).toContain('Check @PeerA and @PeerB');
						expect(replyConfig.prompt).toContain(scenario === 'fast' ? 'Fast reply' : nativeReply);
						if (mode === 'parallel')
							expect(replyConfig.prompt).toContain(
								scenario === 'local-last' ? 'Last local output' : localOutput
							);
						await f.capture.captureExit({
							sessionId: 'agent-ai-tab',
							exitCode: scenario === 'local-cancel' ? 1 : 0,
							settlement: {
								outcome: scenario === 'local-cancel' ? 'cancelled' : 'completed',
								answerTail: 'Final combined answer',
							} as never,
						});
					}
					if (
						mode === 'handoff' &&
						!['local-cancel', 'empty-output', 'oversized-local'].includes(scenario)
					) {
						for (const [config] of peerManager.spawn.mock.calls)
							expect(config).toMatchObject({
								prompt: expect.stringContaining(localOutput),
							});
						expect(
							useSessionStore.getState().sessions[0].aiTabs[0].pendingMentionHandoff
						).toBeUndefined();
					}
					if (scenario === 'oversized-reply' || scenario === 'oversized-local') {
						const saved = f.store.readDispatchAdmission(f.input.dispatchId)!;
						expect(
							saved.queueRouting!.steps.some((step) =>
								step.terminal?.error?.startsWith('DispatchRoutingOutputTooLarge')
							)
						).toBe(true);
					}
					expect(fires).toHaveBeenCalledTimes(1);
					expect(fires.mock.calls[0][0]).toMatchObject({
						status: [
							'failed',
							'oversized-reply',
							'local-cancel',
							'empty-output',
							'oversized-local',
						].includes(scenario)
							? 'failed'
							: 'completed',
						entry: { pendingAdmissionId: f.input.dispatchId },
					});
					expect(settled).toHaveBeenCalledTimes(
						((mode === 'parallel' || mode === 'consult-first') &&
							!['failed', 'oversized-reply'].includes(scenario)) ||
							(mode === 'handoff' &&
								!['local-cancel', 'empty-output', 'oversized-local'].includes(scenario))
							? 2
							: 1
					);
					expect(useSessionStore.getState().sessions[0].executionQueue).toHaveLength(0);
					await expect(
						call('cross-agent:prepare-queue', {
							sourceSessionId: 'agent',
							sourceTabId: 'tab',
							dispatchId: f.input.dispatchId,
						})
					).rejects.toThrow();
					expect(peerManager.spawn).toHaveBeenCalledTimes(
						mode === 'handoff' &&
							['local-cancel', 'empty-output', 'oversized-local'].includes(scenario)
							? 0
							: 2
					);
					expect(
						useSessionStore
							.getState()
							.sessions[0].aiTabs[0].logs.filter(
								(log) => log.source === 'user' && log.queuedItemId === item.id
							)
					).toHaveLength(1);
					for (const step of consults) peerManager.emit('exit', `cross-agent-${step.requestId}`, 0);
					expect(fires).toHaveBeenCalledTimes(1);
					if (['cleanup-io', 'cleanup-batches'].includes(scenario)) {
						const saved = f.store.readDispatchAdmission(f.input.dispatchId)!;
						for (const step of saved.queueRouting!.steps.filter((s) => s.kind === 'consult'))
							expect(step.terminal?.text).toBe(nativeReply);
						expect(saved.callbackDeliveredAt).toBeTypeOf('number');
						expect(fires).toHaveBeenCalledTimes(1);
						resumeCleanup?.();
						await cleanup;
						if (scenario === 'cleanup-batches') expect(cleanupDeletes).toBe(256);
					}
					registerSessionPersistenceFlush(null);
				} finally {
					resumeCleanup?.();
					await cleanup;
					vi.useRealTimers();
					cancelCrossAgentRequestsForSource('agent', 'tab');
					for (const [config] of peerManager.spawn.mock.calls)
						peerManager.emit('exit', config.sessionId, 1);
					await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 1 });
					f.events.emit('exit', 'agent-ai-tab', 1);
					// Fixture teardown: clear an uncertain native fence only after no-resend assertions.
					pianolaNewTabSpawns.started(
						'agent-ai-tab',
						undefined,
						f.input.dispatchId,
						f.input.dispatchId
					);
					f.cleanup();
					// Join native callback work before afterEach removes its durable store.
					await continuation?.catch(() => {});
					const { registerSessionPersistenceFlush } =
						await import('../../../../renderer/services/sessionPersistenceFlush');
					registerSessionPersistenceFlush(null);
					vi.unstubAllGlobals();
				}
			}
		);

		it('hands off only real own native terminal output to two pinned recipients exactly once', async () => {
			const local = await managedLocalFixture('handoff');
			try {
				await local.start();
				const f = await managedConsultFixture('handoff', local);
				await expect(f.start()).rejects.toThrow('LocalOutputUnavailable');
				await local.capture.captureExit({
					sessionId: 'agent-ai-tab',
					exitCode: 0,
					settlement: { outcome: 'completed', answerTail: 'Authentic local answer' } as never,
				});
				// The original row is gone and the source is still marked busy by its own run.
				current[0].executionQueue = [];
				const a = await f.start();
				const b = await f.start('peer-b');
				expect(f.manager.spawn).toHaveBeenCalledTimes(2);
				for (const [config] of f.manager.spawn.mock.calls) {
					expect(JSON.stringify(config)).toContain('Authentic local answer');
					expect(JSON.stringify(config)).not.toContain('Renderer tamper');
				}
				await expect(f.start()).rejects.toThrow('AlreadyClaimed');
				for (const r of [a, b]) {
					f.manager.emit('data', `cross-agent-${r.requestId}`, 'Received');
					f.manager.emit('exit', `cross-agent-${r.requestId}`, 0);
				}
				const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
				expect(
					record.queueRouting!.steps.filter((s) => s.kind === 'handoff').map((s) => s.terminal)
				).toEqual([{ text: 'Received' }, { text: 'Received' }]);
				await expect(f.start()).rejects.toThrow('ReleaseUnavailable');
			} finally {
				local.cleanup();
			}
		});

		it.each([
			'output',
			'peer',
			'reset',
			'human',
			'deleted',
			'intent',
			'generation',
			'stop',
		] as const)(
			'blocks handoff after %s changes without permitting a new native branch',
			async (change) => {
				const local = await managedLocalFixture('handoff');
				try {
					await local.start();
					await local.capture.captureExit({
						sessionId: 'agent-ai-tab',
						exitCode: 0,
						settlement: { outcome: 'completed', answerTail: 'Native answer' } as never,
					});
					const f = await managedConsultFixture('handoff', local);
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					if (change === 'output') {
						record.queueRouting!.steps.find((s) => s.kind === 'local')!.terminal!.text =
							'Forged answer';
						f.store.writeDispatchAdmission(record);
					}
					if (change === 'peer') current[0].peerAgents![0].write = false;
					if (change === 'stop') sweepQueueConsultReleases(true);
					if (change === 'reset') f.snapshot.tabs[0].createdAt++;
					if (change === 'deleted') current.splice(1, 1);
					if (change === 'intent') {
						record.queuePrepare!.item.text = 'Different task';
						f.store.writeDispatchAdmission(record);
					}
					if (change === 'generation') {
						record.queueRelease!.generation = generateUUID();
						f.store.writeDispatchAdmission(record);
					}
					if (change === 'human') {
						const old = f.deps.readNativeRuns()[0];
						f.upsertNativeRun({ ...old, id: 'intervening-human', createdAt: old.createdAt + 1 });
					}
					await expect(f.start()).rejects.toThrow();
					expect(f.manager.spawn).not.toHaveBeenCalled();
				} finally {
					local.cleanup();
				}
			}
		);

		it.each(['normal', 'fast', 'lost-throw', 'lost-false'] as const)(
			'waits for both native consult replies then starts one host-derived continuation through owner IPC (%s)',
			async (ack) => {
				const local = await managedLocalFixture('consult-first');
				try {
					const f = await managedConsultFixture('consult-first', local);
					if (ack.startsWith('lost'))
						f.manager.spawn.mockImplementationOnce(() => {
							if (ack === 'lost-throw') throw new Error('Lost spawn acknowledgement');
							return { success: false, pid: -1 };
						});
					if (ack === 'fast')
						f.manager.spawn.mockImplementationOnce((config) => {
							const id = (config as { sessionId: string }).sessionId;
							f.manager.emit('data', id, 'Actual A');
							f.manager.emit('exit', id, 0);
							return { success: true, pid: 4242 };
						});
					await expect(local.start()).rejects.toThrow('RepliesUnavailable');
					const a = await f.start();
					const b = await f.start('peer-b');
					f.manager.emit('data', 'cross-agent-foreign', 'Foreign output');
					f.manager.emit('exit', 'cross-agent-foreign', 0);
					f.manager.emit('data', `cross-agent-${a.requestId}`, 'Actual A');
					f.manager.emit('exit', `cross-agent-${a.requestId}`, 0);
					await expect(local.start()).rejects.toThrow('RepliesUnavailable');
					f.manager.emit('data', `cross-agent-${b.requestId}`, 'Actual B');
					f.manager.emit('exit', `cross-agent-${b.requestId}`, 0);
					vi.mocked(promptManager.getPrompt).mockImplementation((id) =>
						id === 'cross-agent-consult-first' ? '{{USER_MESSAGE}}\n{{CONSULT_REPLIES}}' : id
					);
					const result = await local.start();
					expect(result.success).toBe(true);
					expect(local.spawn).toHaveBeenCalledOnce();
					const prompt = local.spawn.mock.calls[0][0].prompt;
					expect(prompt).toContain('Actual A');
					expect(prompt).toContain('Actual B');
					expect(prompt).toContain('Check @PeerA and @PeerB');
					expect(prompt).not.toContain('Arbitrary continuation');
					expect(prompt).not.toContain('Foreign output');
					await local.start();
					expect(local.spawn).toHaveBeenCalledOnce();
					await local.capture.captureExit({
						sessionId: 'agent-ai-tab',
						exitCode: 0,
						settlement: { outcome: 'completed', answerTail: 'Synthesis' } as never,
					});
					expect(
						f.store
							.readDispatchAdmission(f.input.dispatchId)!
							.queueRouting!.steps.find((s) => s.kind === 'local')!.terminal?.text
					).toBe('Synthesis');
				} finally {
					local.cleanup();
				}
			}
		);

		it.each(['ack', 'lost-ack'] as const)(
			'consumes real exit after Stop inside native spawn before %s',
			async (ack) => {
				const f = await managedConsultFixture('consult-first');
				const id = `cross-agent-${f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].requestId}`;
				f.manager.spawn.mockImplementationOnce(() => {
					f.manager.emit('data', id, 'Partial at native spawn');
					expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(1);
					if (ack === 'lost-ack') throw new Error('Lost acknowledgement');
					return { success: true, pid: 4242 };
				});
				await f.start();
				const read = () =>
					f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0];
				expect(read().status).toBe('unknown');
				expect(read().terminal).toBeUndefined();
				expect(f.manager.listenerCount('exit')).toBe(1);
				expect(f.chunks).toEqual([
					expect.objectContaining({ done: true, canceled: true, chunk: 'Partial at native spawn' }),
				]);
				await expect(f.start()).rejects.toThrow();
				f.manager.emit('exit', id, 1);
				f.manager.emit('exit', id, 1);
				expect(read()).toMatchObject({
					status: 'settled',
					terminal: { canceled: true, text: 'Partial at native spawn' },
				});
				expect(f.chunks).toHaveLength(1);
				expect(f.manager.eventNames()).toEqual([]);
				expect(f.manager.spawn).toHaveBeenCalledTimes(1);
			}
		);

		it('settles Stop during runner preparation only after native nonstart proof', async () => {
			const f = await managedConsultFixture('consult-first');
			const deliver = systemPromptDelivery.applySystemPromptDelivery;
			vi.spyOn(systemPromptDelivery, 'applySystemPromptDelivery').mockImplementationOnce(
				async (...args) => {
					expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(1);
					const step = f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0];
					expect(step.status).toBe('unknown');
					expect(step.terminal).toBeUndefined();
					return deliver(...args);
				}
			);
			await f.start();
			expect(f.manager.spawn).not.toHaveBeenCalled();
			expect(f.manager.eventNames()).toEqual([]);
			expect(f.chunks).toEqual([expect.objectContaining({ done: true, canceled: true })]);
			expect(
				f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0]
			).toMatchObject({ status: 'settled', terminal: { canceled: true } });
			await expect(f.start()).rejects.toThrow();
		});

		it.each(['failure', 'cancel', 'idle', 'hard', 'journal'] as const)(
			'keeps a lost-ack consult supervised and the two-target continuation fenced through %s',
			async (ending) => {
				const local = await managedLocalFixture('consult-first');
				try {
					vi.useFakeTimers();
					const f = await managedConsultFixture('consult-first', local);
					f.manager.spawn.mockImplementationOnce(() => {
						throw new Error('Lost acknowledgement after native spawn');
					});
					const a = await f.start();
					const b = await f.start('peer-b');
					const id = `cross-agent-${a.requestId}`;
					expect(f.chunks).toEqual([]);
					expect(f.manager.listenerCount('exit')).toBe(2);
					f.manager.emit('data', 'cross-agent-foreign', 'Foreign output');
					f.manager.emit('exit', 'cross-agent-foreign', 0);
					f.manager.emit('session-id', id, 'actual-late-session');
					f.manager.emit('data', id, 'Actual late output');
					f.manager.emit('data', `cross-agent-${b.requestId}`, 'Peer B');
					f.manager.emit('exit', `cross-agent-${b.requestId}`, 0);
					await expect(local.start()).rejects.toThrow('RepliesUnavailable');
					if (ending === 'journal') {
						failJournalWrite(
							f.store,
							(record) =>
								Boolean(
									record.queueRouting?.steps.some(
										(s: any) => s.requestId === a.requestId && s.terminal
									)
								),
							new Error('ENOSPC')
						);
					}
					if (ending === 'cancel')
						expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(1);
					else if (ending === 'idle') await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
					else if (ending === 'hard') {
						for (let n = 0; n < 6; n++) {
							f.manager.emit('data', id, 'Still working');
							await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
						}
					} else f.manager.emit('exit', id, ending === 'failure' ? 1 : 0);
					expect(f.manager.listenerCount('exit')).toBe(
						['cancel', 'idle', 'hard'].includes(ending) ? 1 : 0
					);
					expect(f.chunks).toHaveLength(2);
					const step = f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0];
					if (ending === 'failure') expect(step.terminal?.error).toBeTruthy();
					else {
						expect(step.status).toBe('unknown');
						expect(step.terminal).toBeUndefined();
					}
					if (['cancel', 'idle', 'hard'].includes(ending))
						expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith(id);
					await expect(local.start()).rejects.toThrow();
					await expect(f.start()).rejects.toThrow();
					expect(local.spawn).not.toHaveBeenCalled();
					f.manager.emit('exit', id, 1);
					expect(f.manager.eventNames()).toEqual([]);
					expect(f.chunks).toHaveLength(2);
					if (['cancel', 'idle', 'hard'].includes(ending))
						expect(
							f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].status
						).toBe('settled');
					expect(f.manager.spawn).toHaveBeenCalledTimes(2);
				} finally {
					vi.useRealTimers();
					local.cleanup();
				}
			}
		);

		it.each(['error', 'cancel', 'unknown', 'tamper', 'peer', 'human', 'restart'] as const)(
			'does not release a consult-first continuation after %s',
			async (change) => {
				const local = await managedLocalFixture('consult-first');
				try {
					const f = await managedConsultFixture('consult-first', local);
					const a = await f.start();
					const b = await f.start('peer-b');
					f.manager.emit('data', `cross-agent-${a.requestId}`, 'A');
					f.manager.emit('exit', `cross-agent-${a.requestId}`, 0);
					if (change === 'cancel') cancelCrossAgentRequestsForSource('agent', 'tab');
					else if (change !== 'unknown') {
						f.manager.emit('data', `cross-agent-${b.requestId}`, 'B');
						f.manager.emit('exit', `cross-agent-${b.requestId}`, change === 'error' ? 1 : 0);
					}
					if (change === 'tamper') {
						const r = f.store.readDispatchAdmission(f.input.dispatchId)!;
						r.queueRouting!.steps[0].terminal!.text = 'Foreign reply';
						f.store.writeDispatchAdmission(r);
					}
					if (change === 'peer') current[0].peerAgents![0].read = false;
					if (change === 'human') {
						local.capture.captureSpawn({
							sessionId: 'agent-ai-tab',
							toolType: 'codex',
							cwd: directory,
							tabId: 'tab',
							prompt: 'Human intervening turn',
							nativeTabSession: { agentId: 'agent', tabId: 'tab', createdAt: 1 },
						});
						f.snapshot.tabs[0].busy = false;
					}
					if (change === 'restart') {
						f.adapter.admission.dispose();
					}
					await expect(local.start()).rejects.toThrow();
					expect(local.spawn).not.toHaveBeenCalled();
					await expect(f.start()).rejects.toThrow();
					expect(f.manager.spawn).toHaveBeenCalledTimes(2);
				} finally {
					local.cleanup();
				}
			}
		);

		it('preserves partial handoff Unknown across disposal without repeating either target', async () => {
			const local = await managedLocalFixture('handoff');
			try {
				await local.start();
				await local.capture.captureExit({
					sessionId: 'agent-ai-tab',
					exitCode: 0,
					settlement: { outcome: 'completed', answerTail: 'Real output' } as never,
				});
				const f = await managedConsultFixture('handoff', local);
				const a = await f.start();
				f.manager.spawn.mockImplementationOnce(() => {
					throw new Error('Lost native acknowledgement');
				});
				await f.start('peer-b');
				const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
				expect(record.queueRouting!.steps.find((s) => s.targetAgentId === 'peer-b')).toMatchObject({
					status: 'unknown',
				});
				await expect(f.start('peer-b')).rejects.toThrow('AlreadyClaimed');
				f.adapter.admission.dispose();
				await expect(f.start()).rejects.toThrow('ReleaseUnavailable');
				await expect(f.start('peer-b')).rejects.toThrow('ReleaseUnavailable');
				// A legitimate already-started child still owns its terminal.
				f.manager.emit('data', `cross-agent-${a.requestId}`, 'Delivered A');
				f.manager.emit('exit', `cross-agent-${a.requestId}`, 0);
				expect(
					f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].terminal?.text
				).toBe('Delivered A');
				expect(f.manager.spawn).toHaveBeenCalledTimes(2);
			} finally {
				local.cleanup();
			}
		});

		it.each(['peer', 'pause', 'output'] as const)(
			'revalidates handoff %s after asynchronous native preparation',
			async (change) => {
				const local = await managedLocalFixture('handoff');
				try {
					await local.start();
					await local.capture.captureExit({
						sessionId: 'agent-ai-tab',
						exitCode: 0,
						settlement: { outcome: 'completed', answerTail: 'Real output' } as never,
					});
					const f = await managedConsultFixture('handoff', local);
					vi.mocked(systemPromptService.buildMaestroSystemPromptForSession).mockImplementation(
						async () => {
							if (change === 'peer') current[0].peerAgents![0].write = false;
							if (change === 'pause') f.snapshot.tabs[0].paused = true;
							if (change === 'output') {
								const r = f.store.readDispatchAdmission(f.input.dispatchId)!;
								r.queueRouting!.steps.find((s) => s.kind === 'local')!.terminal!.text =
									'Tampered during await';
								f.store.writeDispatchAdmission(r);
							}
							return undefined;
						}
					);
					await f.start();
					expect(f.manager.spawn).not.toHaveBeenCalled();
					expect(
						f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].terminal
							?.error
					).toBeTruthy();
					await expect(f.start()).rejects.toThrow();
				} finally {
					local.cleanup();
				}
			}
		);

		it.each(['ENOSPC', 'EACCES'])(
			'keeps a positive native spawn supervised after %s start-journal failure until Stop',
			async (code) => {
				const f = await managedConsultFixture();
				failJournalWrite(
					f.store,
					(record) => Boolean(record.queueRouting?.steps.some((s: any) => s.status === 'started')),
					errnoError(code, code)
				);
				const { requestId } = await f.start();
				expect(f.manager.spawn).toHaveBeenCalledTimes(1);
				expect(f.manager.listenerCount('exit')).toBeGreaterThan(0);
				expect(f.chunks).toEqual([]);
				const step = () =>
					f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0];
				expect(step()).toMatchObject({ status: 'unknown' });
				expect(step().terminal).toBeUndefined();
				await expect(f.start()).rejects.toThrow('ReleaseUnavailable');
				expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(1);
				expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith(`cross-agent-${requestId}`);
				expect(f.manager.listenerCount('exit')).toBe(1);
				f.manager.emit('exit', `cross-agent-${requestId}`, 1);
				expect(f.manager.eventNames()).toEqual([]);
				expect(f.chunks).toEqual([
					expect.objectContaining({
						done: true,
						canceled: true,
						error: 'DispatchRoutingJournalUnknown',
					}),
				]);
				expect(step().terminal).toBeUndefined();
			}
		);

		it('keeps a real child through natural exit after start-journal failure without claiming success', async () => {
			const f = await managedConsultFixture();
			failJournalWrite(
				f.store,
				(record) => Boolean(record.queueRouting?.steps.some((s: any) => s.status === 'started')),
				new Error('EACCES')
			);
			const { requestId } = await f.start();
			f.manager.emit('session-id', `cross-agent-${requestId}`, 'actual-provider-session');
			f.manager.emit('data', `cross-agent-${requestId}`, 'Actual output');
			f.manager.emit('exit', `cross-agent-${requestId}`, 0);
			expect(f.manager.eventNames()).toEqual([]);
			expect(f.chunks).toEqual([
				expect.objectContaining({
					done: true,
					chunk: '',
					error: 'DispatchRoutingJournalUnknown',
					targetAgentSessionId: undefined,
				}),
			]);
			expect(
				f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0]
			).toMatchObject({ status: 'unknown' });
			await expect(f.start()).rejects.toThrow();
			expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(0);
		});

		it('retains watchdog ownership after a start-journal failure', async () => {
			const f = await managedConsultFixture();
			vi.useFakeTimers();
			failJournalWrite(
				f.store,
				(record) => Boolean(record.queueRouting?.steps.some((s: any) => s.status === 'started')),
				new Error('ENOSPC')
			);
			const { requestId } = await f.start();
			await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
			expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith(`cross-agent-${requestId}`);
			expect(f.manager.listenerCount('exit')).toBe(1);
			f.manager.emit('exit', `cross-agent-${requestId}`, 1);
			expect(f.manager.eventNames()).toEqual([]);
			expect(f.chunks).toEqual([
				expect.objectContaining({ done: true, error: 'DispatchRoutingJournalUnknown' }),
			]);
			await expect(f.start()).rejects.toThrow();
			expect(f.manager.spawn).toHaveBeenCalledTimes(1);
		});

		it('keeps a failed terminal journal uncertain without emitting success or resending', async () => {
			const f = await managedConsultFixture();
			const { requestId } = await f.start();
			failJournalWrite(
				f.store,
				(record) => Boolean(record.queueRouting?.steps.some((s: any) => s.terminal)),
				new Error('EACCES')
			);
			f.manager.emit('data', `cross-agent-${requestId}`, 'Actual native answer');
			expect(() => f.manager.emit('exit', `cross-agent-${requestId}`, 0)).not.toThrow();
			expect(f.manager.eventNames()).toEqual([]);
			expect(f.chunks).toEqual([
				expect.objectContaining({ done: true, chunk: '', error: 'DispatchRoutingJournalUnknown' }),
			]);
			expect(
				f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].terminal
			).toBeUndefined();
			await expect(f.start()).rejects.toThrow();
			expect(f.manager.spawn).toHaveBeenCalledTimes(1);
		});

		it('records a real fast exit before spawn acknowledgement without a later started write', async () => {
			const f = await managedConsultFixture();
			const requestId = f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0]
				.requestId;
			failJournalWrite(
				f.store,
				(record) => Boolean(record.queueRouting?.steps.some((s: any) => s.pid)),
				new Error('ENOSPC late start journal')
			);
			f.manager.spawn.mockImplementationOnce(() => {
				f.manager.emit('data', `cross-agent-${requestId}`, 'Fast native answer');
				f.manager.emit('exit', `cross-agent-${requestId}`, 0);
				return { success: true, pid: 4242 };
			});
			await f.start();
			expect(
				f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0]
			).toMatchObject({ status: 'settled', terminal: { text: 'Fast native answer' } });
			expect(f.manager.eventNames()).toEqual([]);
			expect(f.chunks).toHaveLength(1);
			await expect(f.start()).rejects.toThrow();
			expect(f.manager.spawn).toHaveBeenCalledTimes(1);
		});

		it.each(['cancel', 'expiry', 'policy', 'dispose', 'stop'] as const)(
			'revokes %s release authority while preserving a live child and its terminal',
			async (reason) => {
				const f = await managedConsultFixture();
				const { requestId } = await f.start();
				revokeRelease(f, reason).getHealth();
				await expect(f.start('peer-b')).rejects.toThrow('ReleaseUnavailable');
				expect(f.manager.kill).not.toHaveBeenCalled();
				f.manager.emit('data', `cross-agent-${requestId}`, 'Owned child after revocation');
				f.manager.emit('exit', `cross-agent-${requestId}`, 0);
				expect(
					f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].terminal
				).toMatchObject({ text: 'Owned child after revocation' });
				expect(f.manager.eventNames()).toEqual([]);
			}
		);

		it('revokes a pending branch during native preparation before it may create a child', async () => {
			const f = await managedConsultFixture();
			vi.mocked(systemPromptService.buildMaestroSystemPromptForSession).mockImplementationOnce(
				async () => {
					sweepQueueConsultReleases(true);
					return undefined;
				}
			);
			await f.start();
			expect(f.manager.spawn).not.toHaveBeenCalled();
			expect(f.manager.eventNames()).toEqual([]);
			await expect(f.start()).rejects.toThrow('ReleaseUnavailable');
		});

		it('rechecks revocation after synchronous native intent persistence hooks', async () => {
			const f = await managedConsultFixture();
			const write = f.store.writeDispatchAdmission.bind(f.store);
			vi.spyOn(f.store, 'writeDispatchAdmission').mockImplementation((record) => {
				write(record);
				if (record.queueRouting?.steps.some((s) => s.status === 'unknown'))
					sweepQueueConsultReleases(true);
			});
			await f.start();
			expect(f.manager.spawn).not.toHaveBeenCalled();
			expect(f.manager.eventNames()).toEqual([]);
			await expect(f.start()).rejects.toThrow('ReleaseUnavailable');
		});

		it.each(
			(['health', 'reconcile'] as const).flatMap((boundary) =>
				(['current', 'expiry', 'policy', 'cancel', 'dispose', 'stop'] as const).map((reason) => ({
					boundary,
					reason,
				}))
			)
		)(
			'cleans handoff service callbacks at supervisor $boundary after $reason without another queue job',
			async ({ boundary, reason }) => {
				const f = await readyQueue('handoff');
				const settled = vi.fn();
				const release = await f.adapter.prepareQueueSpawn(
					'agent',
					'tab',
					f.input.dispatchId,
					() => {},
					{ onSettled: settled }
				);
				expect(f.adapter.admission.hasQueueRoutingConsumer(f.input.dispatchId)).toBe(true);
				const supervisor = revokeRelease(f, reason, true);
				const inspect = () =>
					boundary === 'health' ? supervisor.getHealth() : supervisor.reconcile();
				inspect();
				inspect();
				if (reason === 'current') {
					expect(f.adapter.admission.hasQueueRoutingConsumer(f.input.dispatchId)).toBe(true);
					expect(f.adapter.admission.queueLocalRelease(f.input.dispatchId).generation).toBe(
						release.generation
					);
				} else {
					expect(f.adapter.admission.hasQueueRoutingConsumer(f.input.dispatchId)).toBe(false);
					expect(() => f.adapter.admission.queueLocalRelease(f.input.dispatchId)).toThrow(
						'ReleaseUnavailable'
					);
					expect(forgetQueueConsultRelease(f.input.dispatchId)).toBe(false);
					await expect(f.adapter.admission.releaseQueue(f.input.dispatchId)).rejects.toThrow();
				}
				await expect(
					startReleasedQueueConsult(
						{ dispatchId: f.input.dispatchId, generation: release.generation! },
						'agent',
						'tab',
						'peer-a',
						{} as never
					)
				).rejects.toThrow('ReleaseUnavailable');
				expect(settled).not.toHaveBeenCalled();
			}
		);

		it.each(['cancel', 'expiry', 'policy', 'dispose', 'stop'] as const)(
			'preserves native handoff child supervision after %s removes its future release',
			async (reason) => {
				const local = await managedLocalFixture('handoff');
				try {
					const settled = vi.fn();
					await local.adapter.prepareQueueSpawn('agent', 'tab', local.input.dispatchId, () => {}, {
						onSettled: settled,
					});
					await local.start();
					await local.capture.captureExit({
						sessionId: 'agent-ai-tab',
						exitCode: 0,
						settlement: { outcome: 'completed', answerTail: 'Native local output' } as never,
					});
					local.events.emit('exit', 'agent-ai-tab', 0);
					expect(settled).toHaveBeenCalledOnce();
					const f = await managedConsultFixture('handoff', local);
					const { requestId } = await f.start();
					revokeRelease(f, reason).getHealth();
					expect(f.adapter.admission.hasQueueRoutingConsumer(f.input.dispatchId)).toBe(false);
					await expect(f.start('peer-b')).rejects.toThrow('ReleaseUnavailable');
					expect(f.manager.kill).not.toHaveBeenCalled();
					f.manager.emit('data', `cross-agent-${requestId}`, 'Handoff child after release cleanup');
					f.manager.emit('exit', `cross-agent-${requestId}`, 0);
					expect(
						f.store
							.readDispatchAdmission(f.input.dispatchId)!
							.queueRouting!.steps.find((s) => s.requestId === requestId)?.terminal
					).toMatchObject({ text: 'Handoff child after release cleanup' });
					expect(f.manager.eventNames()).toEqual([]);
					expect(settled).toHaveBeenCalledOnce();
				} finally {
					local.cleanup();
				}
			}
		);

		it.each(['health', 'reconcile'] as const)(
			'keeps a native unknown handoff non-replayable across supervisor %s',
			async (boundary) => {
				const f = await managedLocalFixture('handoff');
				try {
					f.unknown();
					await expect(f.start()).rejects.toThrow('Native spawn acknowledgement lost');
					const before = f.store.readDispatchAdmission(f.input.dispatchId)!;
					expect(before.queueRouting!.steps.find((s) => s.kind === 'local')?.status).toBe(
						'unknown'
					);
					const supervisor = new PianolaSupervisor({
						isEnabled: () => false,
						getPianolaAgentId: () => undefined,
					});
					if (boundary === 'health') supervisor.getHealth();
					else supervisor.reconcile();
					expect(f.store.readDispatchAdmission(f.input.dispatchId)).toEqual(before);
					await expect(f.start()).rejects.toThrow();
					expect(f.spawn).toHaveBeenCalledOnce();
				} finally {
					// Fixture teardown after all no-resend assertions; no native evidence is created.
					pianolaNewTabSpawns.started(
						'agent-ai-tab',
						undefined,
						f.input.dispatchId,
						f.input.dispatchId
					);
					f.cleanup();
				}
			}
		);

		it('does not register consult release closures for handoff-only routing', async () => {
			const f = await readyQueue('handoff');
			const release = await f.adapter.prepareQueueSpawn(
				'agent',
				'tab',
				f.input.dispatchId,
				() => {}
			);
			await expect(
				startReleasedQueueConsult(
					{ dispatchId: f.input.dispatchId, generation: release.generation },
					'agent',
					'tab',
					'peer-a',
					{} as never
				)
			).rejects.toThrow('ReleaseUnavailable');
			await expect(
				f.adapter.admission.startQueueConsult(
					f.input.dispatchId,
					release.generation,
					'peer-a',
					{} as never
				)
			).rejects.toThrow('ReleaseUnavailable');
		});

		it('bounds unused release retention and disposes both registries without creating send rights', async () => {
			const f = await managedConsultFixture();
			const revoke = vi.fn();
			const start = vi.fn();
			const ids = Array.from({ length: 260 }, () => generateUUID());
			for (const id of ids)
				bindQueueConsultRelease(id, {
					sourceAgentId: 'x',
					sourceTabId: 'y',
					generation: 'g',
					guard() {},
					localPrompt: () => '',
					revoke,
					start,
				});
			expect(revoke).toHaveBeenCalledTimes(4);
			await expect(f.start()).rejects.toThrow('ReleaseUnavailable');
			await expect(
				f.adapter.admission.startQueueConsult(f.input.dispatchId, f.generation, 'peer-a', f.opts)
			).rejects.toThrow('ReleaseUnavailable');
			sweepQueueConsultReleases(true);
			expect(revoke).toHaveBeenCalledTimes(260);
			expect(start).not.toHaveBeenCalled();
		});

		it('runs native managed consult branches after caller end and journals only their own terminal evidence', async () => {
			const f = await managedConsultFixture();
			const a = await f.start();
			const b = await f.start('peer-b');
			expect(a.requestId).not.toBe(b.requestId);
			expect(f.chunks).toEqual([]);
			expect(f.manager.spawn).toHaveBeenCalledTimes(2);
			f.manager.emit('data', 'cross-agent-foreign', 'foreign');
			f.manager.emit('exit', 'cross-agent-foreign', 0);
			f.manager.emit('session-id', `cross-agent-${a.requestId}`, 'native-a');
			f.manager.emit('data', `cross-agent-${a.requestId}`, 'Actual reply A');
			f.manager.emit('exit', `cross-agent-${a.requestId}`, 0);
			const journal = f.store.readDispatchAdmission(f.input.dispatchId)!;
			expect(journal.queueRouting?.steps[0]).toMatchObject({
				requestId: a.requestId,
				status: 'settled',
				processId: `cross-agent-${a.requestId}`,
				pid: 4242,
				agentSessionId: 'native-a',
				terminal: { text: 'Actual reply A' },
			});
			expect(journal.queueRouting?.steps[1]).toMatchObject({
				requestId: b.requestId,
				status: 'started',
			});
			expect(journal.queueRouting?.steps[1].terminal).toBeUndefined();
			f.manager.emit('exit', `cross-agent-${b.requestId}`, 0);
			await expect(f.start()).rejects.toThrow();
			expect(f.manager.spawn).toHaveBeenCalledTimes(2);
		});

		it('reaches managed consults through owning native IPC and refuses outcome IDs, foreign callers and unbound context', async () => {
			const f = await managedConsultFixture();
			const webContents = { id: 42, isDestroyed: () => false };
			registerCrossAgentHandlers({
				getProcessManager: () => f.opts.processManager,
				getAgentDetector: () => f.opts.agentDetector,
				sessionsStore: mockSessionsStore as never,
				agentConfigsStore: { get: () => ({}) } as never,
				settingsStore: { get: (_key: string, fallback: unknown) => fallback } as never,
				sshStore: null,
				safeSend: vi.fn(),
				getWindowForSession: () => ({ webContents }) as never,
			});
			const payload = {
				sourceSessionId: 'agent',
				sourceTabId: 'tab',
				targetSessionId: 'peer-a',
				userPrompt: 'Untrusted renderer replacement',
				transcript: [],
				strategy: { kind: 'full' },
				managedQueue: { dispatchId: f.input.dispatchId, generation: f.generation },
			};
			const send = handlers.get('cross-agent:send')!;
			await expect(send({ sender: { id: 43 } }, payload)).rejects.toThrow('OwnerMismatch');
			await expect(send({ sender: webContents, clientId: 'web' }, payload)).rejects.toThrow(
				'OwnerMismatch'
			);
			await expect(
				send(
					{ sender: webContents },
					{ ...payload, transcript: [{ source: 'ai', text: 'forged context' }] }
				)
			).rejects.toThrow('ContextUnavailable');
			await expect(
				send({ sender: webContents }, { ...payload, managedQueue: undefined })
			).rejects.toThrow('QueueConsumerRequired');
			await expect(
				send(
					{ sender: webContents },
					{ ...payload, managedQueue: { ...payload.managedQueue, generation: 'outcome-handle' } }
				)
			).rejects.toThrow();
			expect(f.manager.spawn).not.toHaveBeenCalled();
			const result = await send({ sender: webContents }, payload);
			expect(f.manager.spawn).toHaveBeenCalledTimes(1);
			const config = f.manager.spawn.mock.calls[0][0] as unknown as { prompt: string };
			expect(config.prompt).toContain('Check @PeerA and @PeerB');
			expect(config.prompt).not.toContain('Untrusted renderer replacement');
			f.manager.emit('data', `cross-agent-${result.requestId}`, 'Native IPC answer');
			f.manager.emit('exit', `cross-agent-${result.requestId}`, 0);
		});

		it('does not reconstruct a release from a journal after restart or repeat an unknown native acknowledgement', async () => {
			const f = await managedConsultFixture();
			const { PianolaDispatchAdmissionService } =
				await import('../../../../main/pianola/pianola-dispatch-admission');
			const restarted = new PianolaDispatchAdmissionService({
				...f.deps,
				readSnapshot: async () => f.snapshot,
				assertTargetReady: () => {},
				release: async () => 'unknown',
			});
			await expect(
				restarted.startQueueConsult(f.input.dispatchId, f.generation, 'peer-a', f.opts)
			).rejects.toThrow('ReleaseUnavailable');
			f.manager.spawn.mockImplementationOnce(() => {
				throw new Error('Unknown native acknowledgement');
			});
			await f.start();
			expect(
				f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0]
			).toMatchObject({ status: 'unknown' });
			expect(
				f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].terminal
			).toBeUndefined();
			await expect(f.start()).rejects.toThrow();
			expect(f.manager.spawn).toHaveBeenCalledTimes(1);
			expect(f.chunks).toEqual([]);
			expect(f.manager.listenerCount('exit')).toBe(1);
			expect(cancelCrossAgentRequestsForSource('agent', 'tab')).toBe(1);
			expect(f.manager.kill).toHaveBeenCalledExactlyOnceWith(
				`cross-agent-${f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].requestId}`
			);
		});

		it.each([
			'generation',
			'item',
			'peer',
			'target',
			'pause',
			'fifo',
			'deleted-row',
			'policy',
			'owner',
			'unknown',
		] as const)('refuses managed consult %s without starting a provider', async (mutation) => {
			const f = await managedConsultFixture();
			if (mutation === 'generation') {
				await expect(f.start('peer-a', generateUUID())).rejects.toThrow();
				return;
			}
			if (mutation === 'item') {
				await expect(f.start('peer-a', f.generation, generateUUID())).rejects.toThrow();
				return;
			}
			if (mutation === 'peer') current[0].peerAgents = [];
			if (mutation === 'target') current.find((a) => a.id === 'peer-a')!.createdAt = 2;
			if (mutation === 'pause') f.snapshot.tabs[0].paused = true;
			if (mutation === 'fifo')
				current[0].executionQueue!.unshift({ id: 'predecessor', type: 'message', text: 'human' });
			if (mutation === 'deleted-row') current[0].executionQueue = [];
			if (mutation === 'policy') f.store.writeSupervisorTargets([]);
			if (mutation === 'owner')
				f.opts.assertNativeOwner = () => {
					throw new Error('OwnerChanged');
				};
			if (mutation === 'unknown') {
				const journal = f.store.readDispatchAdmission(f.input.dispatchId)!;
				journal.queueRouting!.steps[0].status = 'unknown';
				f.store.writeDispatchAdmission(journal);
			}
			try {
				await f.start();
			} catch {
				/* Host boundary can refuse before service registration. */
			}
			expect(f.manager.spawn).not.toHaveBeenCalled();
		});

		it.each(['pause', 'peer', 'rename', 'delete'] as const)(
			'rechecks %s after async provider preparation',
			async (mutation) => {
				const f = await managedConsultFixture();
				f.opts.agentDetector = {
					getAgent: async () => {
						if (mutation === 'pause') f.snapshot.tabs[0].paused = true;
						if (mutation === 'peer') current[0].peerAgents = [];
						if (mutation === 'rename') current.find((a) => a.id === 'peer-a')!.name = 'Replacement';
						if (mutation === 'delete') current = current.filter((a) => a.id !== 'peer-a');
						return { ...getAgentDefinition('codex'), available: true };
					},
				} as unknown as StartCrossAgentRequestOptions['agentDetector'];
				await f.start();
				expect(f.manager.spawn).not.toHaveBeenCalled();
				expect(
					f.store.readDispatchAdmission(f.input.dispatchId)!.queueRouting!.steps[0].terminal?.error
				).toMatch(/Dispatch|Pianola/);
			}
		);

		it.each(['success', 'refused', 'unknown', 'no-capture'] as const)(
			'drains busy->idle after caller end through D01 and native orchestration (%s)',
			async (outcome) => {
				const f = await readyQueue();
				f.revoke();
				const restarted = new PianolaNewTabDispatch(f.deps);
				const key = `agent-ai-tab`;
				const { generation } = await restarted.prepareQueueSpawn(
					'agent',
					'tab',
					f.input.dispatchId,
					() => {}
				);
				expect(current[0].executionQueue[0]).toMatchObject({ admissionRelease: { generation } });
				expect(() => pianolaNewTabSpawns.claim(key)).toThrow('DispatchQueueConsumerRequired');
				expect(() => pianolaNewTabSpawns.claim(key, f.input.dispatchId)).toThrow(
					'DispatchQueueConsumerRequired'
				);
				const events = new EventEmitter();
				const runs: unknown[] = [];
				const capture = new AgentRunCaptureService({
					upsertAgentRun: (run: unknown) => {
						runs.push(run);
						return run;
					},
					appendAgentRunEvent: (event: unknown) => event,
					findActiveRunBySession: () => undefined,
				} as never);
				const spawn = vi.fn((config) => {
					// This is the actual ProcessManager.spawn seam, after all asynchronous preflight.
					if (outcome === 'unknown') throw new Error('Native outcome unknown');
					if (outcome === 'refused') return { success: false, pid: -1 };
					if (outcome !== 'no-capture') events.emit('spawn', config);
					return { success: true, pid: 42 };
				});
				events.on('spawn', (config) => {
					const run = capture.captureSpawn({
						sessionId: config.sessionId,
						toolType: config.toolType,
						cwd: config.cwd,
						tabId: 'tab',
						prompt: config.prompt,
					});
					expect(run?.id).toBeTruthy();
					pianolaNewTabSpawns.captured(
						config.sessionId,
						run!.id,
						config.pianolaDispatchId,
						config.pianolaQueueItemId
					);
				});
				const manager = Object.assign(events, { spawn, get: () => undefined, getAll: () => [] });
				const definition = getAgentDefinition('codex')!;
				const attempt = handleProcessSpawn(
					{
						sessionId: key,
						tabId: 'tab',
						pianolaDispatchId: f.input.dispatchId,
						pianolaQueueItemId: f.input.dispatchId,
						toolType: 'codex',
						cwd: process.cwd(),
						command: definition.command,
						args: [],
						prompt: f.input.prompt,
					},
					makeProcessBaseDeps(manager, makeCodexDetector())
				);
				if (outcome === 'refused' || outcome === 'unknown') {
					await expect(attempt).rejects.toThrow(
						outcome === 'unknown' ? 'Native outcome unknown' : /did not start/
					);
					await new Promise((resolve) => setImmediate(resolve));
					expect(spawn).toHaveBeenCalledOnce();
					expect(f.store.readDispatchAdmission(f.input.dispatchId)?.outcome).toBe(
						outcome === 'refused' ? 'rejected' : 'unknown'
					);
					expect(runs).toHaveLength(0);
					if (outcome === 'refused')
						await expect(
							restarted.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {})
						).rejects.toThrow('DispatchQueueNotStarted');
					// Test teardown only: production retains the uncertain one-shot claim.
					pianolaNewTabSpawns.started(key, undefined, f.input.dispatchId, f.input.dispatchId);
					return;
				}
				const result = await attempt;
				events.emit('exit', key, 0);
				await new Promise((resolve) => setImmediate(resolve));
				expect(result.success).toBe(true);
				expect(spawn).toHaveBeenCalledOnce();
				expect(runs).toHaveLength(outcome === 'success' ? 1 : 0);
				if (outcome === 'success') {
					expect(result.pianolaRunId).toBeTruthy();
					expect(f.store.readDispatchAdmission(f.input.dispatchId)).toMatchObject({
						outcome: 'accepted',
						runId: result.pianolaRunId,
					});
				} else {
					expect(result.pianolaRunId).toBeUndefined();
					expect(f.store.readDispatchAdmission(f.input.dispatchId)?.outcome).toBe('unknown');
				}
				if (outcome === 'success') {
					const replay = await new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
						'agent',
						'tab',
						f.input.dispatchId,
						() => {}
					);
					expect(replay).toEqual({ reconciled: true, runId: result.pianolaRunId });
				} else
					await expect(
						restarted.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {})
					).rejects.toThrow('DispatchQueueReleaseUncertain');
				expect(spawn).toHaveBeenCalledOnce();
			}
		);

		it.each(['two-prepared', 'behind-unannounced'] as const)(
			'drains initial provider continuity from disk/capture/announcement after restart (%s)',
			async (placement) => {
				const f = queueAdapter(false);
				const snapshot = f.deps.snapshot();
				snapshot.tabs[0].cursorAvailable = true;
				f.deps.snapshot = () => snapshot;
				const first = { ...f.input, dispatchId: generateUUID() };
				const second = { ...f.input, dispatchId: generateUUID() };
				const events = new EventEmitter();
				const spawn = vi.fn((config) => {
					const run = f.capture.captureSpawn({
						sessionId: config.sessionId,
						toolType: config.toolType,
						cwd: config.cwd,
						tabId: 'tab',
						nativeTabSession: {
							agentId: 'agent',
							tabId: 'tab',
							createdAt: 1,
							initialSessionId: current[0].aiTabs![0].agentSessionId,
						},
					})!;
					pianolaNewTabSpawns.captured(
						config.sessionId,
						run.id,
						config.pianolaDispatchId,
						config.pianolaQueueItemId
					);
					return { success: true, pid: 42 };
				});
				const manager = Object.assign(events, { spawn, get: () => undefined, getAll: () => [] });
				const definition = getAgentDefinition('codex')!;
				const start = async (dispatchId?: string) => {
					await handleProcessSpawn(
						{
							sessionId: 'agent-ai-tab',
							tabId: 'tab',
							...(dispatchId
								? { pianolaDispatchId: dispatchId, pianolaQueueItemId: dispatchId }
								: {}),
							toolType: 'codex',
							cwd: process.cwd(),
							command: definition.command,
							args: [],
							prompt: 'Queued work',
							agentSessionId: current[0].aiTabs![0].agentSessionId,
						},
						makeProcessBaseDeps(manager, makeCodexDetector())
					);
					snapshot.tabs[0].busy = true;
					return f.deps.readNativeRuns().at(-1)!;
				};
				let firstRun: AgentRun;
				if (placement === 'two-prepared') {
					await f.adapter.runQueue(f.client, first, f.arm);
					await f.adapter.runQueue(f.client, second, f.arm);
					await f.adapter.prepareQueueSpawn('agent', 'tab', first.dispatchId, () => {});
					firstRun = await start(first.dispatchId);
				} else {
					firstRun = await start();
					await f.adapter.runQueue(f.client, second, f.arm);
					expect(
						f.store.readDispatchAdmission(second.dispatchId)?.queueAuthority?.initialSession
					).toEqual({ runId: firstRun.id });
				}
				f.capture.captureSessionAnnouncement('agent-ai-tab', 'first-provider-session');
				await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
				events.emit('exit', 'agent-ai-tab', 0);
				snapshot.tabs[0].busy = false;
				Object.assign(snapshot.tabs[0], { agentSessionId: 'first-provider-session' });
				current[0].aiTabs![0].agentSessionId = 'first-provider-session';
				// Actual renderer consumption of the captured first row, then durable idle state.
				await save([
					{
						...current[0],
						executionQueue: current[0].executionQueue!.filter((row) => row.id !== first.dispatchId),
					},
				]);
				f.revoke();
				const restart = new PianolaNewTabDispatch({
					...f.deps,
					store: createPianolaFsStore({ resolveDir: () => path.join(directory, 'pianola') }),
				});
				await restart.prepareQueueSpawn('agent', 'tab', second.dispatchId, () => {});
				const secondRun = await start(second.dispatchId);
				await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
				events.emit('exit', 'agent-ai-tab', 0);
				await new Promise((resolve) => setImmediate(resolve));
				expect(secondRun.id).not.toBe(firstRun.id);
				expect(f.store.readDispatchAdmission(second.dispatchId)).toMatchObject({
					outcome: 'accepted',
					runId: secondRun.id,
				});
				expect(
					await restart.prepareQueueSpawn('agent', 'tab', second.dispatchId, () => {})
				).toEqual({ reconciled: true, runId: secondRun.id });
				expect(() =>
					pianolaNewTabSpawns.claim('agent-ai-tab', second.dispatchId, second.dispatchId)
				).toThrow();
				expect(spawn).toHaveBeenCalledTimes(2);
			}
		);

		it.each([
			'missing',
			'foreign-tab',
			'foreign-run',
			'reset',
			'reset-empty',
			'recreated',
			'ambiguous',
			'unknown',
			'no-announcement',
			'legacy',
			'pinned-foreign-run',
			'native-guard',
			'conflicting',
			'pause',
			'policy',
		] as const)('refuses initial provider continuity with %s evidence', async (mutation) => {
			const f = queueAdapter(false);
			const snapshot = f.deps.snapshot();
			snapshot.tabs[0].cursorAvailable = true;
			f.deps.snapshot = () => snapshot;
			await f.adapter.runQueue(f.client, f.input, f.arm);
			const run = f.capture.captureSpawn({
				sessionId: 'agent-ai-tab',
				toolType: 'codex',
				cwd: process.cwd(),
				tabId: 'tab',
				nativeTabSession: { agentId: 'agent', tabId: 'tab', createdAt: 1 },
			})!;
			if (mutation !== 'no-announcement')
				f.capture.captureSessionAnnouncement('agent-ai-tab', 'provider');
			if (mutation === 'conflicting')
				f.capture.captureSessionAnnouncement('agent-ai-tab', 'replacement');
			await f.capture.captureExit({ sessionId: 'agent-ai-tab', exitCode: 0 });
			const captured = f.deps.readNativeRuns()[0];
			if (mutation === 'foreign-tab') f.upsertNativeRun({ ...captured, tabId: 'other' });
			if (mutation === 'foreign-run') f.upsertNativeRun({ ...captured, sessionId: 'other-ai-tab' });
			if (mutation === 'missing') f.upsertNativeRun({ ...captured, metadata: {} });
			if (mutation === 'unknown') f.upsertNativeRun({ ...captured, status: 'running' });
			if (mutation === 'ambiguous') f.upsertNativeRun({ ...captured, id: `${run.id}:other` });
			Object.assign(snapshot.tabs[0], {
				agentSessionId:
					mutation === 'reset'
						? 'replacement'
						: mutation === 'reset-empty'
							? undefined
							: 'provider',
				...(mutation === 'recreated' ? { createdAt: 2 } : {}),
				paused: mutation === 'pause',
			});
			current[0].aiTabs![0].agentSessionId = snapshot.tabs[0].agentSessionId;
			await save(current);
			if (mutation === 'policy') f.store.writeSupervisorTargets([]);
			if (mutation === 'legacy' || mutation === 'pinned-foreign-run') {
				const journal = f.store.readDispatchAdmission(f.input.dispatchId)!;
				if (mutation === 'legacy') delete journal.queueAuthority!.initialSession;
				else journal.queueAuthority!.initialSession = { runId: 'foreign-capture' };
				f.store.writeDispatchAdmission(journal);
			}
			if (mutation === 'native-guard') {
				await new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
					'agent',
					'tab',
					f.input.dispatchId,
					() => {}
				);
				f.upsertNativeRun({ ...captured, metadata: {} });
				expect(() =>
					pianolaNewTabSpawns.claim('agent-ai-tab', f.input.dispatchId, f.input.dispatchId)
				).toThrow('DispatchTargetIdentityChangedOrBusy');
				expect(current[0].executionQueue![0].pendingAdmissionId).toBe(f.input.dispatchId);
				await new Promise((resolve) => setImmediate(resolve));
				return;
			}
			await expect(
				new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
					'agent',
					'tab',
					f.input.dispatchId,
					() => {}
				)
			).rejects.toThrow();
			expect(current[0].executionQueue![0]).not.toHaveProperty('admissionRelease');
			expect(f.store.readDispatchAdmission(f.input.dispatchId)).toMatchObject({
				phase: 'bound',
				outcome: 'queued',
			});
		});

		it.each(['pause', 'delete', 'model', 'conversation', 'owner', 'policy', 'cancel'] as const)(
			'revalidates %s immediately before a managed native claim',
			async (mutation) => {
				const f = await readyQueue();
				const adapter = new PianolaNewTabDispatch(f.deps);
				const key = 'agent-ai-tab';
				await adapter.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {});
				const guard = pianolaNewTabSpawns.claim(key, f.input.dispatchId, f.input.dispatchId);
				if (mutation === 'pause') current[0].executionQueue[0].paused = true;
				if (mutation === 'delete') current[0].executionQueue = [];
				if (mutation === 'model')
					current[0].executionQueue[0].turnSettings = { model: 'different' };
				if (mutation === 'conversation') f.snapshot.tabs[0].agentSessionId = 'changed';
				if (mutation === 'owner') f.snapshot.owners[0].isPianola = true;
				if (mutation === 'policy') f.store.writeSupervisorTargets([]);
				if (mutation === 'cancel') adapter.cancelQueueItem('agent', 'tab', f.input.dispatchId);
				expect(guard).toThrow();
				guard.notStarted();
				await new Promise((resolve) => setImmediate(resolve));
				expect(f.store.readDispatchAdmission(f.input.dispatchId)).toMatchObject({
					outcome: 'rejected',
				});
			}
		);

		it('serializes duplicate idle requests and never retries a release lost on renderer restart', async () => {
			const f = await readyQueue();
			const adapter = new PianolaNewTabDispatch(f.deps);
			const results = await Promise.allSettled([
				adapter.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {}),
				adapter.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {}),
			]);
			expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
			await expect(
				new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
					'agent',
					'tab',
					f.input.dispatchId,
					() => {}
				)
			).rejects.toThrow('DispatchQueueReleaseUncertain');
			pianolaNewTabSpawns.cancelHold('agent', 'tab');
		});

		it('records cancellation durably and refuses a stale saved held row after restart', async () => {
			const f = await readyQueue();
			f.adapter.cancelQueueItem('agent', 'tab', f.input.dispatchId);
			expect(f.store.readDispatchAdmission(f.input.dispatchId)).toMatchObject({
				queueCancelled: true,
				phase: 'settled',
				outcome: 'rejected',
			});
			await expect(
				new PianolaNewTabDispatch(f.deps).prepareQueueSpawn(
					'agent',
					'tab',
					f.input.dispatchId,
					() => {}
				)
			).rejects.toThrow('DispatchQueueCancelled');
		});

		it.each(['same-host', 'host-restart', 'missing-proof', 'changed-caller'] as const)(
			'binds callback admission only to real capture (%s)',
			async (mode) => {
				const f = queueAdapter(true);
				const snapshot = f.deps.snapshot();
				snapshot.owners.push({
					id: 'manager',
					cwd: process.cwd(),
					isPianola: true,
					remote: false,
					groupId: null,
				});
				snapshot.tabs.push({
					...snapshot.tabs[0],
					agentId: 'manager',
					tabId: 'manager-tab',
					createdAt: 7,
				});
				let registry = new DispatchCallbackRegistry({ onFire: vi.fn() });
				const deps = { ...f.deps, snapshot: () => snapshot, callbackRegistry: () => registry };
				const adapter = new PianolaNewTabDispatch(deps);
				const result = await adapter.runQueue(
					f.client,
					f.input,
					() =>
						registry.register({
							targetAgentId: 'agent',
							targetTabId: 'tab',
							callerAgentId: 'manager',
							callerTabId: 'manager-tab',
							prompt: f.input.prompt,
							timeoutMs: 60000,
							pendingAdmissionId: f.input.dispatchId,
						}).callbackId
				);
				registry.noteSpawn('agent-ai-tab');
				registry.noteExit('agent-ai-tab', 0);
				expect(registry.get(result.callbackId!)?.state).toBe('pending');
				f.revoke();
				snapshot.tabs[0].busy = false;
				snapshot.tabs[0].cursorAvailable = true;
				if (mode !== 'same-host') registry = new DispatchCallbackRegistry({ onFire: vi.fn() });
				if (mode === 'missing-proof') {
					const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
					delete record.queuePrepare!.callbackProof;
					f.store.writeDispatchAdmission(record);
				}
				if (mode === 'changed-caller') snapshot.tabs[1].createdAt = 8;
				const restarted = new PianolaNewTabDispatch(deps);
				if (mode === 'missing-proof' || mode === 'changed-caller') {
					await expect(
						restarted.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {})
					).rejects.toThrow('DispatchCallbackReconstructionUnavailable');
					expect(registry.list()).toHaveLength(0);
					return;
				}
				await restarted.prepareQueueSpawn('agent', 'tab', f.input.dispatchId, () => {});
				const key = 'agent-ai-tab';
				expect(registry.list()[0].state).toBe('pending');
				registry.noteSpawn(key); // even a foreign spawn observation cannot arm it
				expect(registry.list()[0].state).toBe('pending');
				const guard = pianolaNewTabSpawns.claim(key, f.input.dispatchId, f.input.dispatchId);
				guard();
				pianolaNewTabSpawns.captured(key, 'foreign-preflight-run');
				pianolaNewTabSpawns.started(key);
				expect(registry.list()[0].state).toBe('pending');
				pianolaNewTabSpawns.captured(
					key,
					'real-callback-run',
					f.input.dispatchId,
					f.input.dispatchId
				);
				expect(registry.list()[0].state).toBe('armed');
				expect(registry.list()[0].pendingAdmissionId).toBeUndefined();
				pianolaNewTabSpawns.started(key, undefined, f.input.dispatchId, f.input.dispatchId);
				await new Promise((resolve) => setImmediate(resolve));
				expect(f.store.readDispatchAdmission(f.input.dispatchId)?.runId).toBe('real-callback-run');
			}
		);

		it('journals a user deletion from the actual serialized persistence save', async () => {
			const f = await readyQueue();
			const cancel = vi.fn((agentId: string, tabId: string, itemId: string) =>
				f.adapter.cancelQueueItem(agentId, tabId, itemId)
			);
			deps.cancelQueueItem = cancel;
			await save([{ ...current[0], executionQueue: [] }], [], structuredClone(current));
			expect(cancel).toHaveBeenCalledWith('agent', 'tab', f.input.dispatchId);
			expect(f.store.readDispatchAdmission(f.input.dispatchId)).toMatchObject({
				queueCancelled: true,
				outcome: 'rejected',
			});
		});

		it('releases a durable standing task after caller end and host restart, with an idle baseline and no native send', async () => {
			const f = await readyQueue();
			f.revoke();
			Object.assign(f.snapshot.tabs[0], {
				cursor: { id: 'idle-after-predecessor', count: 4, textLength: 20 },
			});
			const restarted = new PianolaNewTabDispatch(f.deps);
			const release = await restarted.admission.releaseQueue(f.input.dispatchId);
			expect(release.receipt).toMatchObject({ outcome: 'unknown', supervision: 'enrolled' });
			expect(release.generation).toBeTruthy();
			release.guard();
			const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
			expect(record).toMatchObject({
				phase: 'released',
				queueRelease: {
					generation: release.generation,
					baseline: { id: 'idle-after-predecessor', count: 4, textLength: 20 },
				},
			});
			expect(record.queueAuthority!.expiresAt - record.queueAuthority!.acceptedAt).toBe(86_400_000);
			const disk = JSON.parse(await realFs.readFile(mockSessionsStore.path, 'utf8'));
			expect(disk.sessions[0].executionQueue[0].admissionRelease.generation).toBe(
				release.generation
			);
			expect(f.store.readScopeCheckpoint(f.scopeId)!.tabs[0]).toMatchObject({
				baselineBusy: false,
				baseline: { id: 'idle-after-predecessor', count: 4, textLength: 20 },
			});
			expect(f.deps.newTab).not.toHaveBeenCalled();
			await expect(
				new PianolaNewTabDispatch(f.deps).admission.releaseQueue(f.input.dispatchId)
			).rejects.toThrow('DispatchQueueReleaseUncertain');
		});

		it.each([
			'policy-off',
			'owner',
			'excluded',
			'feature-off',
			'paused',
			'busy',
			'conversation',
			'replacement',
			'deleted-tab',
			'deleted-item',
			'changed-item',
			'predecessor',
			'connection-hold',
			'authority-missing',
			'expired',
		])('keeps queue held for %s after caller end', async (mode) => {
			const f = await readyQueue();
			f.revoke();
			const targets = f.store.readSupervisorTargets();
			if (mode === 'policy-off') targets[0].enabled = false;
			if (mode === 'owner') targets[0].managerAgentId = 'other-manager';
			if (mode === 'excluded') targets[0].selection!.excludedAgentIds = ['agent'];
			f.store.writeSupervisorTargets(targets);
			if (mode === 'feature-off') f.deps.featureEnabled = () => false;
			if (mode === 'busy') f.snapshot.tabs[0].busy = true;
			if (mode === 'conversation')
				Object.assign(f.snapshot.tabs[0], { agentSessionId: 'different' });
			if (mode === 'replacement') f.snapshot.tabs[0].createdAt++;
			if (mode === 'deleted-tab') current[0].aiTabs = [];
			if (mode === 'deleted-item') current[0].executionQueue = [];
			if (mode === 'paused') current[0].executionQueue[0].paused = true;
			if (mode === 'changed-item') current[0].executionQueue[0].text = 'other';
			if (mode === 'predecessor' || mode === 'connection-hold')
				current[0].executionQueue.unshift({
					id: 'earlier',
					tabId: mode === 'predecessor' ? 'tab' : 'another',
					waitingForConnection: mode === 'connection-hold',
				});
			if (mode === 'authority-missing' || mode === 'expired') {
				const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
				if (mode === 'authority-missing') delete record.queueAuthority;
				else {
					record.queueAuthority!.acceptedAt = 1;
					record.queueAuthority!.expiresAt = 2;
				}
				f.store.writeDispatchAdmission(record);
			}
			await expect(
				new PianolaNewTabDispatch(f.deps).admission.releaseQueue(f.input.dispatchId)
			).rejects.toThrow();
			expect(f.store.readDispatchAdmission(f.input.dispatchId)!.phase).toBe('bound');
			expect(current[0].executionQueue.some((r: any) => r.admissionRelease)).toBe(false);
		});

		it('allows user resume independently of the host hold without changing the prepared intent', async () => {
			const f = queueAdapter();
			const make = f.deps.queueItem;
			f.deps.queueItem = async () => ({ ...(await make()), paused: true });
			await f.adapter.runQueue(f.client, f.input, f.arm);
			const snapshot = f.deps.snapshot();
			snapshot.tabs[0].cursorAvailable = true;
			f.deps.snapshot = () => snapshot;
			await expect(f.adapter.admission.releaseQueue(f.input.dispatchId)).rejects.toThrow(
				'DispatchQueueChangedOrPaused'
			);
			const before = structuredClone(current[0]);
			const resumed = structuredClone(before);
			resumed.executionQueue[0].paused = false;
			await save([resumed], [], [before]);
			expect(current[0].executionQueue[0].admissionRelease).toBeUndefined();
			const released = await f.adapter.admission.releaseQueue(f.input.dispatchId);
			released.guard();
			expect(f.store.readDispatchAdmission(f.input.dispatchId)!.queuePrepare!.item.paused).toBe(
				true
			);
			expect(current[0].executionQueue[0].paused).toBe(false);
		});

		it('allows skipped user-held predecessors but revalidates policy after release', async () => {
			const f = await readyQueue();
			current[0].executionQueue.unshift({ id: 'paused-first', tabId: 'tab', paused: true });
			const release = await f.adapter.admission.releaseQueue(f.input.dispatchId);
			release.guard();
			const targets = f.store.readSupervisorTargets();
			targets[0].enabled = false;
			f.store.writeSupervisorTargets(targets);
			expect(() => release.guard()).toThrow('PianolaPolicyChanged');
		});

		it('serializes duplicate drain requests and refuses a second release after a lost ack', async () => {
			const f = await readyQueue();
			const results = await Promise.allSettled([
				f.adapter.admission.releaseQueue(f.input.dispatchId),
				f.adapter.admission.releaseQueue(f.input.dispatchId),
			]);
			expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
			expect(f.store.readDispatchAdmission(f.input.dispatchId)!.phase).toBe('released');
		});

		it('keeps the fresh generation across stale full saves and refuses forged generations', async () => {
			const f = await readyQueue();
			const stale = structuredClone(current[0]);
			const release = await f.adapter.admission.releaseQueue(f.input.dispatchId);
			await save([stale], [], [stale]);
			expect(current[0].executionQueue[0].admissionRelease.generation).toBe(release.generation);
			const forged = structuredClone(current[0]);
			forged.executionQueue[0].admissionRelease = { generation: 'forged' };
			await save([forged], [], [structuredClone(current[0])]);
			expect(current[0].executionQueue[0].admissionRelease.generation).toBe(release.generation);
			// User pause is independent of the technical generation, and invalidates the guard.
			const paused = structuredClone(current[0]);
			paused.executionQueue[0].paused = true;
			await save([paused], [], [structuredClone(current[0])]);
			expect(() => release.guard()).toThrow('DispatchQueueChangedOrPaused');
		});

		it.each([
			'readback-pause',
			'readback-delete',
			'readback-conversation',
			'readback-policy',
			'release-flush',
			'journal-ack',
		])('holds safely at the %s boundary', async (boundary) => {
			const f = await readyQueue();
			if (boundary.startsWith('readback-')) {
				const read = realFs.readFile;
				vi.mocked(fs.readFile).mockImplementation(
					async (...args: Parameters<typeof fs.readFile>) => {
						const result = await read(...args);
						if (boundary === 'readback-pause') current[0].executionQueue[0].paused = true;
						if (boundary === 'readback-delete') current[0].executionQueue = [];
						if (boundary === 'readback-conversation') current[0].aiTabs[0].agentSessionId = 'new';
						if (boundary === 'readback-policy') {
							const targets = f.store.readSupervisorTargets();
							targets[0].enabled = false;
							f.store.writeSupervisorTargets(targets);
						}
						return result;
					}
				);
			}
			if (boundary === 'release-flush')
				mockFlushSessionWrites.mockImplementation(async () => {
					if (current[0].executionQueue[0].admissionRelease) throw new Error('disk full');
					await realFs.writeFile(mockSessionsStore.path, JSON.stringify({ sessions: current }));
				});
			if (boundary === 'journal-ack') {
				failJournalWrite(
					f.store,
					(record) => record.phase === 'released',
					new Error('lost journal ack'),
					true
				);
			}
			await expect(f.adapter.admission.releaseQueue(f.input.dispatchId)).rejects.toThrow();
			const record = f.store.readDispatchAdmission(f.input.dispatchId)!;
			expect(record.phase).toBe(boundary.startsWith('readback-') ? 'bound' : 'released');
			if (!boundary.startsWith('readback-')) {
				expect(record.outcome).toBe('unknown');
				await expect(
					new PianolaNewTabDispatch(f.deps).admission.releaseQueue(f.input.dispatchId)
				).rejects.toThrow('DispatchQueueReleaseUncertain');
			}
		});

		it.each([false, true])(
			'queue prepare composes actual disk proof and one held row with busy=%s, without enrollment',
			async (busy) => {
				const f = queueAdapter(busy);
				const result = await f.adapter.runQueue(f.client, f.input, f.arm);
				expect(result).toMatchObject({
					durable: true,
					receipt: {
						outcome: 'queued',
						queueItemId: f.input.dispatchId,
						supervision: 'unavailable',
					},
				});
				expect(f.store.readScopeCheckpoint(f.scopeId)).toBeNull();
				expect(f.rendererQueue).toHaveLength(1);
				expect(f.rendererQueue[0].pendingAdmissionId).toBe(f.input.dispatchId);
				const disk = JSON.parse(await realFs.readFile(mockSessionsStore.path, 'utf8'));
				expect(disk.sessions[0].executionQueue[0]).toEqual(f.rendererQueue[0]);
				const restarted = new PianolaNewTabDispatch(f.deps);
				expect(await restarted.runQueue(f.client, f.input, f.arm)).toMatchObject({ durable: true });
				expect(f.enqueue).toHaveBeenCalledOnce();
				expect(f.arm).toHaveBeenCalledOnce();
				await expect(
					restarted.runQueue(f.client, { ...f.input, prompt: 'other intent' }, f.arm)
				).rejects.toThrow('DispatchIntentMismatch');
			}
		);
		it.each(['enqueue-ack', 'readback', 'journal-ack'])(
			'reconciles real B01 evidence after caller revocation at %s without a second enqueue',
			async (boundary) => {
				const f = queueAdapter();
				const enqueue = f.enqueue.getMockImplementation()!;
				f.enqueue.mockImplementation(async (...args) => {
					const result = await enqueue(...args);
					if (boundary === 'enqueue-ack') f.revoke();
					return result;
				});
				const confirm = f.confirmItem.getMockImplementation()!;
				f.confirmItem.mockImplementation(async (request) => {
					if (boundary === 'readback') f.revoke();
					return confirm(request);
				});
				const write = f.store.writeDispatchAdmission.bind(f.store);
				vi.spyOn(f.store, 'writeDispatchAdmission').mockImplementation((record) => {
					if (boundary === 'journal-ack' && record.outcome === 'queued') f.revoke();
					write(record);
				});
				expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({
					durable: true,
					receipt: { outcome: 'queued' },
				});
				f.restore();
				expect(
					await new PianolaNewTabDispatch(f.deps).runQueue(f.client, f.input, f.arm)
				).toMatchObject({ durable: true });
				expect(f.enqueue).toHaveBeenCalledOnce();
				expect(f.rendererQueue).toHaveLength(1);
			}
		);
		it.each([false, true])(
			'host handler composes journal and B01 after caller ends, outcome write fails=%s',
			async (failWrite) => {
				const f = queueAdapter();
				const send = vi.fn();
				const ctx = { callbacks: {}, send } as unknown as MessageHandlerContext;
				// Inject host routing/adapter ownership only; admission, disk journal and B01 stay real.
				const routing = vi
					.spyOn(queueSupervision, 'dispatchSupervision')
					.mockReturnValue({ managed: true });
				const adapter = vi.spyOn(tabAdmission, 'newTabAdmission').mockReturnValue(f.adapter);
				const confirm = f.confirmItem.getMockImplementation()!;
				f.confirmItem.mockImplementation(async (request) => {
					const proof = await confirm(request);
					f.revoke();
					return proof;
				});
				failJournalWrite(
					f.store,
					(record) => failWrite && record.outcome === 'queued',
					new Error('Outcome persistence failed')
				);
				const message = {
					type: 'enqueue_command',
					sessionId: 'agent',
					tabId: 'tab',
					command: f.input.prompt,
					background: true,
					dispatchId: f.input.dispatchId,
				};
				try {
					handleEnqueueCommand(ctx, f.client as WebClient, message);
					await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { timeout: 5000 });
					expect(send.mock.calls[0][1]).toMatchObject({
						success: !failWrite,
						durable: !failWrite,
						unknown: failWrite,
						admission: { outcome: failWrite ? 'unknown' : 'queued' },
					});
					if (failWrite) expect(send.mock.calls[0][1].error).toMatch(/Do not resend/);
					f.restore();
					handleEnqueueCommand(ctx, f.client as WebClient, message);
					await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 5000 });
					expect(f.enqueue).toHaveBeenCalledOnce();
				} finally {
					routing.mockRestore();
					adapter.mockRestore();
				}
			}
		);

		it('refuses caller revocation before the uncertainty commit', async () => {
			const f = queueAdapter();
			const item = f.deps.queueItem;
			f.deps.queueItem = async () => {
				f.revoke();
				return item();
			};
			await expect(f.adapter.runQueue(f.client, f.input, f.arm)).rejects.toThrow(
				'CallerRunUnavailable'
			);
			expect(f.enqueue).not.toHaveBeenCalled();
			expect(f.store.readDispatchAdmission(f.input.dispatchId)?.queuePrepare).toBeUndefined();
		});
		it('keeps failed outcome persistence unknown after real durable readback and caller revocation', async () => {
			const f = queueAdapter();
			const write = failJournalWrite(
				f.store,
				(record) => record.outcome === 'queued',
				() => {
					f.revoke();
					return new Error('Outcome disk failure');
				}
			);
			expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({
				durable: false,
				receipt: { outcome: 'unknown' },
			});
			expect(f.store.readDispatchAdmission(f.input.dispatchId)?.outcome).toBe('unknown');
			f.restore();
			vi.mocked(f.store.writeDispatchAdmission).mockImplementation(write);
			expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({ durable: true });
			expect(f.enqueue).toHaveBeenCalledOnce();
		});

		it('does not enqueue after an uncertain prepare journal commit, even on reconciliation', async () => {
			const f = queueAdapter();
			failJournalWrite(
				f.store,
				(record) => Boolean(record.queuePrepare && record.outcome === 'unknown'),
				new Error('Lost journal ack'),
				true
			);
			expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({
				durable: false,
				receipt: { outcome: 'unknown', queueItemId: f.input.dispatchId },
			});
			expect(f.store.readDispatchAdmission(f.input.dispatchId)?.queuePrepare?.phase).toBe(
				'unknown'
			);
			await f.adapter.runQueue(f.client, f.input, f.arm);
			expect(f.enqueue).not.toHaveBeenCalled();
		});

		it('reconciles a lost renderer acknowledgment only through actual disk proof', async () => {
			const f = queueAdapter();
			f.loseAck();
			expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({ durable: true });
			expect(f.confirmItem).toHaveBeenCalledOnce();
			expect(f.enqueue).toHaveBeenCalledOnce();
		});
		it.each(['session', 'item', 'payload'])(
			'does not resend a prepared row after removed or changed %s',
			async (removed) => {
				const f = queueAdapter();
				await f.adapter.runQueue(f.client, f.input, f.arm);
				if (removed === 'session') current = [];
				else if (removed === 'item') current[0].executionQueue = [];
				else current[0].executionQueue![0].text = 'different';
				expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({
					durable: false,
					receipt: { outcome: 'unknown', queueItemId: f.input.dispatchId },
				});
				expect(f.enqueue).toHaveBeenCalledOnce();
			}
		);
		it.each(['write', 'read', 'flush', 'no-save', 'missing-di'])(
			'keeps %s failure unknown without a second enqueue',
			async (failure) => {
				const f = queueAdapter();
				const normalSet = mockSessionsStore.set.getMockImplementation();
				const normalFlush = mockFlushSessionWrites.getMockImplementation();
				if (failure === 'write')
					mockSessionsStore.set.mockImplementation(() => {
						throw new Error('write failed');
					});
				if (failure === 'read') vi.mocked(fs.readFile).mockRejectedValue(new Error('read failed'));
				if (failure === 'flush')
					mockFlushSessionWrites.mockRejectedValue(new Error('flush failed'));
				if (failure === 'no-save') f.skipSave();
				if (failure === 'missing-di') registerQueueCallbacks(server, { getMainWindow: () => null });
				expect(await f.adapter.runQueue(f.client, f.input, f.arm)).toMatchObject({
					durable: false,
					receipt: { outcome: 'unknown' },
				});
				mockSessionsStore.set.mockImplementation(normalSet!);
				mockFlushSessionWrites.mockImplementation(normalFlush!);
				vi.mocked(fs.readFile).mockImplementation(realFs.readFile);
				registerQueueCallbacks(server, {
					getMainWindow: () => null,
					confirmQueueItem: persistence.confirmQueueItem,
					releaseQueueItem: persistence.releaseQueueItem,
				});
				await f.adapter.runQueue(f.client, f.input, f.arm);
				expect(f.enqueue).toHaveBeenCalledOnce();
			}
		);

		it('confirms the exact saved row and hold through the registered host adapter', async () => {
			expect(await save(current)).toBe(true);
			expect(await confirm()).toEqual({ durable: true, request });
			expect(handlers.has('sessions:confirmQueueItem')).toBe(false);
		});
		it('fails closed when host persistence is unavailable', async () => {
			registerQueueCallbacks(server, { getMainWindow: () => null });
			expect(await confirm()).toEqual({ durable: false, reason: 'store-unavailable' });
		});
		it.each(['session', 'tab', 'item'])(
			'refuses a removed %s after a successful boolean save',
			async (removed) => {
				const pending = save(
					removed === 'session'
						? []
						: [{ ...current[0], ...(removed === 'tab' ? { aiTabs: [] } : { executionQueue: [] }) }],
					removed === 'session' ? ['agent'] : []
				);
				const receipt = confirm();
				expect(await pending).toBe(true);
				expect(await receipt).toEqual({ durable: false, reason: `${removed}-missing` });
			}
		);
		it('does not mistake a tombstoned stale update and successful flush for storage', async () => {
			const stale = structuredClone(current);
			const removed = save([], ['agent']);
			const resurrected = save(stale);
			const receipt = confirm();
			expect(await removed).toBe(true);
			expect(await resurrected).toBe(true);
			expect(current).toEqual([]);
			expect(await receipt).toEqual({ durable: false, reason: 'session-missing' });
		});
		it.each([
			{ text: 'Changed' },
			{ images: ['maestro-image://other.png'] },
			{ type: 'command', command: '/changed' },
			{ pendingAdmissionId: 'other' },
			{ pendingAdmissionId: undefined },
			{ tabId: 'other' },
			{ customModel: 'other' },
		])('refuses changed authoritative intent or hold: %j', async (patch) => {
			current = [session({ ...request.item, ...patch } as QueueItemReceiptRequest['item'])];
			expect(await confirm()).toEqual({ durable: false, reason: 'item-changed' });
		});
		it('does not accept a stale incoming payload preserved against the current stored row', async () => {
			const baseline = structuredClone(current);
			current = [session({ ...request.item, text: 'Peer intent' })];
			expect(await save(baseline, [], baseline)).toBe(true);
			expect(await confirm()).toEqual({ durable: false, reason: 'item-changed' });
		});
		it('compares post-flush disk, not a pre-flush snapshot or boolean', async () => {
			mockFlushSessionWrites.mockResolvedValue(undefined);
			await realFs.writeFile(
				mockSessionsStore.path,
				JSON.stringify({ sessions: [session({ ...request.item, text: 'Old disk' })] })
			);
			expect(await confirm()).toEqual({ durable: false, reason: 'item-changed' });
		});
		it('rejects flush failure and allows a subsequent successful proof', async () => {
			mockFlushSessionWrites.mockRejectedValueOnce(
				Object.assign(new Error('disk full'), { code: 'ENOSPC' })
			);
			await expect(confirm()).rejects.toThrow('disk full');
			expect(await confirm()).toEqual({ durable: true, request });
		});
		it('does not accept a failed save that left only the in-memory cache populated', async () => {
			current = [];
			await mockFlushSessionWrites();
			mockFlushSessionWrites.mockRejectedValueOnce(
				Object.assign(new Error('disk full'), { code: 'ENOSPC' })
			);
			expect(await save([session(request.item)])).toBe(false);
			mockFlushSessionWrites.mockResolvedValue(undefined);
			expect(await confirm()).toEqual({ durable: false, reason: 'session-missing' });
		});
		it('refuses a changed hold expectation when a stale renderer save preserves the stored hold', async () => {
			const baseline = structuredClone(current);
			const changed = { ...request.item, pendingAdmissionId: 'other' };
			expect(await save([session(changed)], [], baseline)).toBe(true);
			request = { ...request, pendingAdmissionId: 'other', item: changed };
			expect(await confirm()).toEqual({ durable: false, reason: 'item-changed' });
		});
		it('cannot confirm a new item after a store write fails', async () => {
			current = [];
			await mockFlushSessionWrites();
			mockSessionsStore.set.mockImplementationOnce(() => {
				throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
			});
			expect(await save([session(request.item)])).toBe(false);
			expect(await confirm()).toEqual({ durable: false, reason: 'session-missing' });
		});
		it('refuses duplicate item identities', async () => {
			current[0].executionQueue.push(structuredClone(request.item));
			expect(await confirm()).toEqual({ durable: false, reason: 'item-changed' });
		});
		it('does not accept a missing file after a purportedly successful flush', async () => {
			await realFs.unlink(mockSessionsStore.path);
			mockFlushSessionWrites.mockResolvedValue(undefined);
			expect(await confirm()).toEqual({ durable: false, reason: 'store-unavailable' });
		});
		it('serializes a competing item deletion after the save and before readback', async () => {
			const first = save(current);
			const second = save([{ ...current[0], executionQueue: [] }]);
			const receipt = confirm();
			expect(await first).toBe(true);
			expect(await second).toBe(true);
			expect(await receipt).toEqual({ durable: false, reason: 'item-missing' });
		});
		it('keeps a competing save behind the readback lock and pins caller intent', async () => {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			mockFlushSessionWrites.mockImplementationOnce(async () => {
				await gate;
				await realFs.writeFile(mockSessionsStore.path, JSON.stringify({ sessions: current }));
			});
			const receipt = confirm();
			const deletion = save([{ ...current[0], executionQueue: [] }]);
			const expected = structuredClone(request);
			Object.assign(request.item, { text: 'Caller mutation' });
			release();
			expect(await receipt).toEqual({ durable: true, request: expected });
			expect(await deletion).toBe(true);
			expect(await server.confirmQueueItemFromMain(expected)).toEqual({
				durable: false,
				reason: 'item-missing',
			});
		});
		it('refuses a cache mutation during the asynchronous authoritative file read', async () => {
			vi.mocked(fs.readFile).mockImplementationOnce(
				async (...args: Parameters<typeof fs.readFile>) => {
					const bytes = await realFs.readFile(...args);
					current = [];
					return bytes;
				}
			);
			expect(await confirm()).toEqual({ durable: false, reason: 'session-missing' });
		});
		it('rejects mismatched identity bindings without flushing', async () => {
			request.pendingAdmissionId = 'unrelated';
			mockFlushSessionWrites.mockClear();
			expect(await confirm()).toEqual({ durable: false, reason: 'invalid-request' });
			expect(mockFlushSessionWrites).not.toHaveBeenCalled();
		});
	});

	describe('sessions:getActiveSessionId', () => {
		it('should return empty string when no active session is set', async () => {
			mockSessionsStore.get.mockReturnValue('');
			const result = await invoke('sessions:getActiveSessionId');
			expect(mockSessionsStore.get).toHaveBeenCalledWith('activeSessionId', '');
			expect(result).toBe('');
		});
	});

	describe('sessions:setActiveSessionId', () => {
		beforeEach(() => vi.useFakeTimers());
		afterEach(() => vi.useRealTimers());

		it('debounces the disk write, then flushes after the interval', async () => {
			await invoke('sessions:setActiveSessionId', 'test-session-123');
			expect(mockSessionsStore.set).not.toHaveBeenCalled();

			vi.advanceTimersByTime(400);
			expect(mockSessionsStore.set).toHaveBeenCalledTimes(1);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('activeSessionId', 'test-session-123');
		});

		it('coalesces a burst of rapid switches into a single write (last wins)', async () => {
			for (const id of ['a', 'b', 'c']) await invoke('sessions:setActiveSessionId', id);

			vi.advanceTimersByTime(400);
			expect(mockSessionsStore.set).toHaveBeenCalledTimes(1);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('activeSessionId', 'c');
		});

		it('reads back the pending id before it is flushed (read-through)', async () => {
			await invoke('sessions:setActiveSessionId', 'pending-id');

			expect(mockSessionsStore.set).not.toHaveBeenCalled();
			expect(await invoke('sessions:getActiveSessionId')).toBe('pending-id');
			expect(mockSessionsStore.get).not.toHaveBeenCalledWith('activeSessionId', '');
		});

		it('flushes synchronously on before-quit', async () => {
			await invoke('sessions:setActiveSessionId', 'quit-id');
			expect(mockSessionsStore.set).not.toHaveBeenCalled();

			const onCalls = vi.mocked(app.on).mock.calls as unknown as Array<[string, () => void]>;
			const beforeQuit = onCalls.find(([event]) => event === 'before-quit')?.[1];
			expect(beforeQuit).toBeDefined();
			beforeQuit!();

			expect(mockSessionsStore.set).toHaveBeenCalledWith('activeSessionId', 'quit-id');
		});

		describe('session.activated plugin event', () => {
			let emitPluginEvent: ReturnType<typeof vi.fn>;
			let noteSessionActivated: (id: string) => void;

			beforeEach(() => {
				handlers.clear();
				emitPluginEvent = vi.fn();
				({ noteSessionActivated } = registerPersistenceHandlers({
					...deps,
					flushSessionWrites: undefined,
					emitPluginEvent,
				}));
			});

			it('emits a metadata-only session.activated after its own short debounce', async () => {
				await invoke('sessions:setActiveSessionId', 'sess-1');
				expect(emitPluginEvent).not.toHaveBeenCalled();

				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).toHaveBeenCalledTimes(1);
				const event = emitPluginEvent.mock.calls[0][0];
				expect(event.topic).toBe('session.activated');
				expect(event.payload).toEqual({ sessionId: 'sess-1' });
				expect(typeof event.at).toBe('string');
			});

			it('coalesces a burst of switches into one event for the session landed on', async () => {
				for (const id of ['a', 'b', 'c']) await invoke('sessions:setActiveSessionId', id);

				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).toHaveBeenCalledTimes(1);
				expect(emitPluginEvent.mock.calls[0][0].payload).toEqual({ sessionId: 'c' });
			});

			it('does not re-emit when the same session is re-focused', async () => {
				await invoke('sessions:setActiveSessionId', 'same');
				vi.advanceTimersByTime(100);
				await invoke('sessions:setActiveSessionId', 'same');
				vi.advanceTimersByTime(100);

				expect(emitPluginEvent).toHaveBeenCalledTimes(1);
			});

			it('ignores an empty session id', async () => {
				await invoke('sessions:setActiveSessionId', '');
				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).not.toHaveBeenCalled();
			});

			it('keeps the plugin path in sync so returning to a prior session still emits', async () => {
				await invoke('sessions:setActiveSessionId', 'A');
				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).toHaveBeenCalledTimes(1);
				expect(emitPluginEvent.mock.calls[0][0].payload).toEqual({ sessionId: 'A' });

				noteSessionActivated('B');

				await invoke('sessions:setActiveSessionId', 'A');
				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).toHaveBeenCalledTimes(2);
				expect(emitPluginEvent.mock.calls[1][0].payload).toEqual({ sessionId: 'A' });
			});

			it('cancels a pending debounced flush when the plugin directly focuses another session', async () => {
				await invoke('sessions:setActiveSessionId', 'A');
				expect(emitPluginEvent).not.toHaveBeenCalled();

				noteSessionActivated('B');

				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).not.toHaveBeenCalled();

				await invoke('sessions:setActiveSessionId', 'A');
				vi.advanceTimersByTime(100);
				expect(emitPluginEvent).toHaveBeenCalledTimes(1);
				expect(emitPluginEvent.mock.calls[0][0].payload).toEqual({ sessionId: 'A' });
			});
		});
	});

	describe('settings:get', () => {
		it.each([
			{ label: 'should retrieve setting by key', key: 'activeThemeId', value: 'dark' },
			{ label: 'should return undefined for missing key', key: 'nonExistentKey', value: undefined },
			{
				label: 'should retrieve nested key values',
				key: 'shortcuts.openCommandPalette',
				value: { ctrl: true, key: 'k' },
			},
		])('$label', async ({ key, value }) => {
			mockSettingsStore.get.mockReturnValue(value);
			const result = await invoke('settings:get', key);
			expect(mockSettingsStore.get).toHaveBeenCalledWith(key);
			expect(result).toEqual(value);
		});
	});

	describe('the Federation switches before the default-off migration ran', () => {
		const MARKER = 'migration_federationHostingDefaultOffV1';
		const backStoreWith = (data: Record<string, unknown>) => {
			mockSettingsStore.get.mockImplementation((key: string) => data[key]);
			mockSettingsStore.set.mockImplementation((key: string, value: unknown) => {
				data[key] = value;
			});
			mockSettingsStore.store = data;
			return data;
		};

		it('read as off through settings:get and settings:getAll while the old true is on disk', async () => {
			backStoreWith({ federationHostedAgents: true, federationAutoMove: true, fontSize: 14 });

			expect(await invoke('settings:get', 'federationHostedAgents')).toBe(false);
			expect(await invoke('settings:get', 'federationAutoMove')).toBe(false);
			expect(await invoke('settings:get', 'fontSize')).toBe(14);
			expect(await invoke('settings:getAll')).toEqual({
				federationHostedAgents: false,
				federationAutoMove: false,
				fontSize: 14,
			});
		});

		it('read as stored once the migration ran', async () => {
			backStoreWith({ federationHostedAgents: true, federationAutoMove: false, [MARKER]: true });

			expect(await invoke('settings:get', 'federationHostedAgents')).toBe(true);
			expect(await invoke('settings:getAll')).toMatchObject({
				federationHostedAgents: true,
				federationAutoMove: false,
			});
		});

		it('a write of one switch runs the migration first, so it counts and the other old true does not', async () => {
			const data = backStoreWith({ federationHostedAgents: false, federationAutoMove: true });

			expect(await invoke('settings:set', 'federationHostedAgents', true)).toBe(true);

			expect(data).toMatchObject({
				federationHostedAgents: true,
				federationAutoMove: false,
				[MARKER]: true,
			});
			expect(await invoke('settings:get', 'federationHostedAgents')).toBe(true);
			expect(await invoke('settings:get', 'federationAutoMove')).toBe(false);
		});
	});

	it('reads media status using the live host setting', async () => {
		const runtime = { binaries: {}, models: {} };
		const status = { profiles: [], models: [], missing: ['model-directory'] };
		mockSettingsStore.get.mockReturnValue('/models');
		vi.mocked(resolveMediaRuntime).mockResolvedValue(runtime);
		vi.mocked(getMediaToolStatus).mockReturnValue(status as never);
		expect(await invoke('settings:mediaStatus')).toEqual(status);
		expect(resolveMediaRuntime).toHaveBeenCalledWith('/models');
		expect(getMediaToolStatus).toHaveBeenCalledWith(runtime);
	});

	describe('settings:markDidYouKnowTipSeen', () => {
		it('merges observations from stale windows and keeps reset separate', async () => {
			const data: Record<string, unknown> = { didYouKnowSeenTipIds: [] };
			mockSettingsStore.get.mockImplementation((key: string) => data[key]);
			mockSettingsStore.set.mockImplementation((key: string, value: unknown) => {
				data[key] = value;
			});
			await Promise.all([
				invokeWith('settings:markDidYouKnowTipSeen', { sender: { id: 1 } }, 'maestro-cue'),
				invokeWith('settings:markDidYouKnowTipSeen', { sender: { id: 2 } }, 'auto-run'),
			]);
			expect(data.didYouKnowSeenTipIds).toEqual(['maestro-cue', 'auto-run']);
			await invoke('settings:markDidYouKnowTipSeen', 'maestro-cue');
			expect(data.didYouKnowSeenTipIds).toEqual(['maestro-cue', 'auto-run']);
			await invoke('settings:set', 'didYouKnowSeenTipIds', []);
			expect(data.didYouKnowSeenTipIds).toEqual([]);
			await invoke('settings:markDidYouKnowTipSeen', 'group-chat');
			expect(data.didYouKnowSeenTipIds).toEqual(['group-chat']);
		});

		it('rejects unknown tip ids without writing', () => {
			expect(() => invoke('settings:markDidYouKnowTipSeen', 'unknown-tip')).toThrow(
				'Unknown discovery tip'
			);
			expect(mockSettingsStore.set).not.toHaveBeenCalled();
		});
	});

	describe('settings:set', () => {
		it.each(['mediaModelDirectory.child', 'mediaModelDirectory.child.deep'])(
			'rejects nested media key %s without overwriting the directory',
			async (key) => {
				mockSettingsStore.get.mockReturnValue('/canonical/models');
				expect(await invoke('settings:set', key, 'replacement')).toBe(false);
				expect(mockSettingsStore.set).not.toHaveBeenCalled();
			}
		);

		it.each(['relative/models', '~/models', 42, null, {}])(
			'rejects invalid media directory %j without writing',
			async (value) => {
				expect(await invoke('settings:set', 'mediaModelDirectory', value)).toBe(false);
				expect(mockSettingsStore.set).not.toHaveBeenCalled();
			}
		);

		it('stores a canonical existing media directory', async () => {
			vi.mocked(fs.realpath).mockResolvedValue('/canonical/models');
			vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => true } as never);
			expect(await invoke('settings:set', 'mediaModelDirectory', '/alias/models')).toBe(true);
			expect(mockSettingsStore.set).toHaveBeenCalledWith(
				'mediaModelDirectory',
				'/canonical/models'
			);
		});

		it('rejects missing or non-directory media paths without overwriting the setting', async () => {
			vi.mocked(fs.realpath).mockRejectedValueOnce(new Error('ENOENT'));
			expect(await invoke('settings:set', 'mediaModelDirectory', '/missing')).toBe(false);
			vi.mocked(fs.realpath).mockResolvedValue('/file');
			vi.mocked(fs.stat).mockResolvedValue({ isDirectory: () => false } as never);
			expect(await invoke('settings:set', 'mediaModelDirectory', '/file')).toBe(false);
			expect(mockSettingsStore.set).not.toHaveBeenCalled();
		});

		it('allows clearing the host directory for the environment fallback', async () => {
			expect(await invoke('settings:set', 'mediaModelDirectory', '')).toBe(true);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('mediaModelDirectory', '');
		});

		it.each([
			{ label: 'should store setting value', key: 'fontSize', value: 16 },
			{ label: 'should persist string value', key: 'fontFamily', value: 'Monaco' },
			{
				label: 'should handle nested keys',
				key: 'shortcuts.newTab',
				value: { ctrl: true, key: 't' },
			},
		])('$label', async ({ key, value }) => {
			expect(await invoke('settings:set', key, value)).toBe(true);
			expect(mockSettingsStore.set).toHaveBeenCalledWith(key, value);
		});

		it('refuses a key that is not a string (electron-store reads an object as a batch)', async () => {
			const handler = handlers.get('settings:set');
			const bridgeEvent = { type: 'bridge', senderFrame: null } as any;

			await expect(
				handler!(bridgeEvent, { encoreFeatures: { webLogin: false } }, undefined)
			).rejects.toThrow(/key string/);
			expect(mockSettingsStore.set).not.toHaveBeenCalled();
		});

		// Switching Web Login is account administration, and the desktop is the
		// administrator: a signed-in browser must not be able to turn the gate off.
		describe('desktop-only Encore flags from a web client', () => {
			const bridgeEvent = { type: 'bridge', senderFrame: null } as any;

			beforeEach(() => {
				mockSettingsStore.get.mockImplementation((key: string) =>
					key === 'encoreFeatures' ? { webLogin: true, directorNotes: false } : undefined
				);
			});

			it('keeps webLogin at its stored value in a whole-object write', async () => {
				const handler = handlers.get('settings:set');
				const result = await handler!(bridgeEvent, 'encoreFeatures', {
					webLogin: false,
					directorNotes: true,
				});

				expect(result).toBe(true);
				expect(mockSettingsStore.set).toHaveBeenCalledWith('encoreFeatures', {
					webLogin: true,
					directorNotes: true,
				});
			});

			it('refuses a dotted write to webLogin', async () => {
				const handler = handlers.get('settings:set');

				await expect(handler!(bridgeEvent, 'encoreFeatures.webLogin', false)).rejects.toThrow(
					/only be changed from the Maestro desktop/
				);
				expect(mockSettingsStore.set).not.toHaveBeenCalled();
			});

			it('lets the desktop window switch webLogin', async () => {
				const handler = handlers.get('settings:set');
				await handler!({} as any, 'encoreFeatures', { webLogin: false });

				expect(mockSettingsStore.set).toHaveBeenCalledWith('encoreFeatures', { webLogin: false });
			});
		});

		// usageStats holds lifetime high-water marks. The merge lives here, not
		// in the renderer, because the caller's own copy cannot be trusted: a
		// renderer mid-hydration still holds zeros, and a second window holds a
		// stale snapshot. Either one used to be able to overwrite a real peak.
		describe('usageStats peaks', () => {
			const stored = {
				maxAgents: 89,
				maxDefinedAgents: 89,
				maxSimultaneousAutoRuns: 8,
				maxSimultaneousQueries: 8,
				maxQueueDepth: 16,
			};

			it.each([
				{
					label: 'refuses a write that would lower a stored peak',
					initial: stored,
					incoming: {
						maxAgents: 12,
						maxDefinedAgents: 12,
						maxSimultaneousAutoRuns: 1,
						maxSimultaneousQueries: 2,
						maxQueueDepth: 0,
					},
					expected: stored,
				},
				{
					label: 'raises only the counters that were beaten',
					initial: stored,
					incoming: { ...stored, maxQueueDepth: 21 },
					expected: { ...stored, maxQueueDepth: 21 },
				},
				{
					label: 'survives a write from a caller whose baseline is zeroed',
					initial: stored,
					incoming: {
						maxAgents: 88,
						maxDefinedAgents: 88,
						maxSimultaneousAutoRuns: 1,
						maxSimultaneousQueries: 3,
						maxQueueDepth: 2,
					},
					expected: stored,
				},
				{
					label: 'accepts the first write when nothing is stored yet',
					initial: undefined,
					incoming: { maxAgents: 4 },
					expected: {
						maxAgents: 4,
						maxDefinedAgents: 0,
						maxSimultaneousAutoRuns: 0,
						maxSimultaneousQueries: 0,
						maxQueueDepth: 0,
					},
				},
			])('$label', async ({ initial, incoming, expected }) => {
				mockSettingsStore.get.mockReturnValue(initial);
				expect(await invoke('settings:set', 'usageStats', incoming)).toBe(true);
				expect(mockSettingsStore.set).toHaveBeenCalledWith('usageStats', expected);
			});

			it('leaves every other key untouched by the merge', async () => {
				mockSettingsStore.get.mockReturnValue({ maxAgents: 99 });
				await invoke('settings:set', 'onboardingStats', { wizardStartCount: 5 });
				expect(mockSettingsStore.set).toHaveBeenCalledWith('onboardingStats', {
					wizardStartCount: 5,
				});
			});
		});

		// Hands-on time. A browser tab on a build from before
		// settings:addTotalActiveTimeMs writes its own stale total through here.
		describe('totalActiveTimeMs total', () => {
			it.each([
				['a stale lower total', 1000],
				['a value that is not a number', Number.NaN],
			])('keeps the stored total against %s', async (_name, incoming) => {
				mockSettingsStore.get.mockReturnValue(889_629_000);

				await invoke('settings:set', 'totalActiveTimeMs', incoming);

				expect(mockSettingsStore.set).toHaveBeenCalledWith('totalActiveTimeMs', 889_629_000);
			});

			it('accepts a higher total', async () => {
				mockSettingsStore.get.mockReturnValue(1000);

				await invoke('settings:set', 'totalActiveTimeMs', 31_000);

				expect(mockSettingsStore.set).toHaveBeenCalledWith('totalActiveTimeMs', 31_000);
			});
		});

		describe('autoRunStats totals', () => {
			const stored = {
				cumulativeTimeMs: 4_869_514_889,
				cueTimeMs: 1_655_880_000,
				longestRunMs: 82_370_665,
				longestRunTimestamp: 1_783_641_600_000,
				totalRuns: 326,
				currentBadgeLevel: 6,
				lastBadgeUnlockLevel: 6,
				lastAcknowledgedBadgeLevel: 6,
				badgeHistory: [{ level: 2, unlockedAt: 1_764_668_373_382 }],
			};

			it.each([
				{
					label: 'refuses a write from a caller whose baseline was zeroed',
					incoming: {
						cumulativeTimeMs: 60_000,
						cueTimeMs: 60_000,
						longestRunMs: 0,
						longestRunTimestamp: 0,
						totalRuns: 0,
						currentBadgeLevel: 0,
						lastBadgeUnlockLevel: 0,
						lastAcknowledgedBadgeLevel: 0,
						badgeHistory: [],
					},
					expected: stored,
				},
				{
					label: 'takes a genuine increase',
					incoming: { ...stored, cumulativeTimeMs: stored.cumulativeTimeMs + 60_000 },
					expected: { ...stored, cumulativeTimeMs: stored.cumulativeTimeMs + 60_000 },
				},
			])('$label', async ({ incoming, expected }) => {
				mockSettingsStore.get.mockReturnValue(stored);
				await invoke('settings:set', 'autoRunStats', incoming);
				expect(mockSettingsStore.set).toHaveBeenCalledWith('autoRunStats', expected);
			});
			// keyboardMasteryStats is the lifetime list of fired shortcuts. A first
			// press in an unhydrated renderer once replaced 113 shortcuts with one.
			describe('keyboardMasteryStats progress', () => {
				const stored = {
					usedShortcuts: ['help', 'viewGitDiff', 'renameTab'],
					currentLevel: 3,
					lastLevelUpTimestamp: 1_783_036_126_393,
					lastAcknowledgedLevel: 3,
				};

				it('refuses a write from a caller whose copy was empty', async () => {
					mockSettingsStore.get.mockReturnValue(stored);

					await invoke('settings:set', 'keyboardMasteryStats', {
						usedShortcuts: ['renameTab'],
						currentLevel: 0,
						lastLevelUpTimestamp: 0,
						lastAcknowledgedLevel: 0,
					});

					expect(mockSettingsStore.set).toHaveBeenCalledWith('keyboardMasteryStats', stored);
				});

				it('takes a newly fired shortcut', async () => {
					mockSettingsStore.get.mockReturnValue(stored);

					await invoke('settings:set', 'keyboardMasteryStats', {
						...stored,
						usedShortcuts: [...stored.usedShortcuts, 'newTab'],
					});

					expect(mockSettingsStore.set).toHaveBeenCalledWith('keyboardMasteryStats', {
						...stored,
						usedShortcuts: [...stored.usedShortcuts, 'newTab'],
					});
				});
			});
		});

		it('should notify other windows but never the window that wrote', async () => {
			const writer = makeWindow(1);
			const peer = makeWindow(2);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([writer, peer] as any);

			await invokeWith('settings:set', { sender: { id: 1 } }, 'fontSize', 16);

			expect(writer.webContents.send).not.toHaveBeenCalled();
			expect(peer.webContents.send).toHaveBeenCalledWith('settings:externalChange', {
				key: 'fontSize',
				value: 16,
			});
		});

		it('should cascade every settings change to peer windows (settings are global)', async () => {
			const peer = makeWindow(2);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([peer] as any);

			await invokeWith('settings:set', { sender: { id: 1 } }, 'activeThemeId', 'light');
			expect(peer.webContents.send).toHaveBeenCalledWith('settings:externalChange', {
				key: 'activeThemeId',
				value: 'light',
			});

			peer.webContents.send.mockClear();
			await invokeWith('settings:set', { sender: { id: 1 } }, 'fontSize', 16);
			expect(peer.webContents.send).toHaveBeenCalledWith('settings:externalChange', {
				key: 'fontSize',
				value: 16,
			});
		});

		it('should not cascade when the settings write fails', async () => {
			mockSettingsStore.set.mockImplementationOnce(() => {
				throw errnoError('disk full', 'ENOSPC');
			});
			const peer = makeWindow(2);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([peer] as any);

			expect(
				await invokeWith('settings:set', { sender: { id: 1 } }, 'activeThemeId', 'light')
			).toBe(false);
			expect(peer.webContents.send).not.toHaveBeenCalled();
		});

		it('should broadcast theme changes to connected web clients', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(3);
			const { getThemeById } = await import('../../../../main/themes');

			await invoke('settings:set', 'activeThemeId', 'light');

			expect(mockSettingsStore.set).toHaveBeenCalledWith('activeThemeId', 'light');
			expect(getThemeById).toHaveBeenCalledWith('light');
			expect(mockWebServer.broadcastThemeChange).toHaveBeenCalled();
		});

		it.each([
			{
				label: 'should not broadcast theme changes when no web clients connected',
				clients: 0,
				key: 'activeThemeId',
				value: 'light',
				method: 'broadcastThemeChange' as const,
				expectedArg: undefined,
			},
			{
				label: 'should broadcast bionify reading mode changes to connected web clients',
				clients: 2,
				key: 'bionifyReadingMode',
				value: true,
				method: 'broadcastBionifyReadingModeChange' as const,
				expectedArg: true,
			},
			{
				label: 'should not broadcast bionify reading mode changes when no web clients connected',
				clients: 0,
				key: 'bionifyReadingMode',
				value: true,
				method: 'broadcastBionifyReadingModeChange' as const,
				expectedArg: undefined,
			},
			{
				label: 'should broadcast custom commands changes to connected web clients',
				clients: 2,
				key: 'customAICommands',
				value: [{ name: 'test', prompt: 'test prompt' }],
				method: 'broadcastCustomCommands' as const,
				expectedArg: [{ name: 'test', prompt: 'test prompt' }],
			},
			{
				label: 'should not broadcast custom commands when no web clients connected',
				clients: 0,
				key: 'customAICommands',
				value: [],
				method: 'broadcastCustomCommands' as const,
				expectedArg: undefined,
			},
			{
				label: 'should not broadcast generic web settings when no web clients are connected',
				clients: 0,
				key: 'maxOutputLines',
				value: 25,
				method: 'broadcastSettingsChanged' as const,
				expectedArg: undefined,
			},
			{
				label: 'should not broadcast for keys outside the web-relevant set',
				clients: 1,
				key: 'someUnrelatedSetting',
				value: 'value',
				method: 'broadcastSettingsChanged' as const,
				expectedArg: undefined,
			},
		])('$label', async ({ clients, key, value, method, expectedArg }) => {
			mockWebServer.getWebClientCount.mockReturnValue(clients);
			await invoke('settings:set', key, value);
			if (expectedArg !== undefined) {
				expect(mockWebServer[method]).toHaveBeenCalledWith(expectedArg);
			} else {
				expect(mockWebServer[method]).not.toHaveBeenCalled();
			}
		});

		it('should broadcast generic web settings (e.g. maxOutputLines) to connected web clients', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(1);
			mockSettingsStore.get.mockImplementation((key: string, def: unknown) =>
				key === 'maxOutputLines' ? 25 : def
			);

			await invoke('settings:set', 'maxOutputLines', 25);

			expect(mockSettingsStore.set).toHaveBeenCalledWith('maxOutputLines', 25);
			expect(mockWebServer.broadcastSettingsChanged).toHaveBeenCalledTimes(1);
			expect(mockWebServer.broadcastSettingsChanged).toHaveBeenCalledWith(
				expect.objectContaining({ maxOutputLines: 25 })
			);
		});

		it('should handle null webServer gracefully', async () => {
			handlers.clear();
			registerPersistenceHandlers({ ...deps, getWebServer: () => null });

			expect(await invoke('settings:set', 'activeThemeId', 'dark')).toBe(true);
			expect(mockSettingsStore.set).toHaveBeenCalledWith('activeThemeId', 'dark');
		});

		it('should return false on ENOSPC write error', async () => {
			mockSettingsStore.set.mockImplementation(() => {
				throw errnoError('ENOSPC: no space left on device', 'ENOSPC');
			});
			expect(await invoke('settings:set', 'fontSize', 16)).toBe(false);
		});
	});

	// Every client (desktop window, web-desktop) runs its own hands-on tracker.
	// Summing here, against the value on disk, is what stops one client's stale
	// total from erasing another's time (#2346).
	describe('settings:addTotalActiveTimeMs', () => {
		it('adds the delta to the value on disk and returns the new total', async () => {
			mockSettingsStore.get.mockReturnValue(120000);

			const handler = handlers.get('settings:addTotalActiveTimeMs');
			const result = await handler!({} as any, 30000);

			expect(mockSettingsStore.get).toHaveBeenCalledWith('totalActiveTimeMs');
			expect(mockSettingsStore.set).toHaveBeenCalledWith('totalActiveTimeMs', 150000);
			expect(result).toBe(150000);
		});

		it('starts from zero when nothing is stored yet', async () => {
			mockSettingsStore.get.mockReturnValue(undefined);

			const handler = handlers.get('settings:addTotalActiveTimeMs');
			const result = await handler!({} as any, 1000);

			expect(mockSettingsStore.set).toHaveBeenCalledWith('totalActiveTimeMs', 1000);
			expect(result).toBe(1000);
		});

		it.each([0, -5000, Number.NaN, '30000'])(
			'ignores a delta of %s and returns the stored total',
			async (delta) => {
				mockSettingsStore.get.mockReturnValue(120000);

				const handler = handlers.get('settings:addTotalActiveTimeMs');
				const result = await handler!({} as any, delta);

				expect(mockSettingsStore.set).not.toHaveBeenCalled();
				expect(result).toBe(120000);
			}
		);

		it('does not make other windows reload their settings', async () => {
			const { BrowserWindow } = await import('electron');
			const peer = {
				isDestroyed: () => false,
				webContents: { id: 2, send: vi.fn(), isDestroyed: () => false },
			};
			(BrowserWindow.getAllWindows as unknown as ReturnType<typeof vi.fn>).mockReturnValue([peer]);
			mockSettingsStore.get.mockReturnValue(0);

			// A web-desktop call arrives with no sender at all.
			const handler = handlers.get('settings:addTotalActiveTimeMs');
			await handler!({} as any, 30000);

			expect(peer.webContents.send).not.toHaveBeenCalled();
		});

		it('keeps time a full disk refused and adds it to the next write', async () => {
			mockSettingsStore.get.mockReturnValue(120000);
			mockSettingsStore.set.mockImplementationOnce(() => {
				throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
			});

			const handler = handlers.get('settings:addTotalActiveTimeMs');
			// The tracker has already cleared this interval, so main must keep it.
			expect(await handler!({} as any, 30000)).toBe(150000);

			expect(await handler!({} as any, 10000)).toBe(160000);
			expect(mockSettingsStore.set).toHaveBeenLastCalledWith('totalActiveTimeMs', 160000);
		});

		it('rethrows an unexpected write error so it reaches Sentry', async () => {
			mockSettingsStore.get.mockReturnValue(120000);
			mockSettingsStore.set.mockImplementationOnce(() => {
				throw new Error('store corrupted');
			});

			const handler = handlers.get('settings:addTotalActiveTimeMs');
			await expect(handler!({} as any, 30000)).rejects.toThrow('store corrupted');
		});
	});

	describe('settings:getAll', () => {
		it.each([
			{
				label: 'should return all settings',
				store: { activeThemeId: 'dark', fontSize: 14 },
				expected: { activeThemeId: 'dark', fontSize: 14 },
			},
			{ label: 'should return empty object when no settings exist', store: {}, expected: {} },
		])('$label', async ({ store, expected }) => {
			mockSettingsStore.store = store;
			expect(await invoke('settings:getAll')).toEqual(expected);
		});
	});

	describe('sessions:getAll', () => {
		it.each([
			{
				label: 'should load sessions from store',
				sessions: [
					{ id: 'session-1', name: 'Session 1', cwd: '/test' },
					{ id: 'session-2', name: 'Session 2', cwd: '/test2' },
				],
			},
			{ label: 'should return empty array for missing sessions', sessions: [] },
		])('$label', async ({ sessions }) => {
			mockSessionsStore.get.mockReturnValue(sessions);
			const result = await invoke('sessions:getAll');
			expect(mockSessionsStore.get).toHaveBeenCalledWith('sessions', []);
			expect(result).toEqual(sessions);
		});

		it('heals closed-tab stacks to their stored form and rewrites the store once', async () => {
			mockSessionsStore.get.mockReturnValue([
				{
					id: 'session-1',
					toolType: 'claude-code',
					closedTabHistory: [
						{ tab: { id: 'closed', logs: [{ id: 'l1' }] }, index: 0, closedAt: 1 },
					],
					unifiedClosedTabHistory: [
						{
							type: 'ai',
							tab: { id: 'closed', agentSessionId: 'provider-1', logs: [{ id: 'l1' }] },
							unifiedIndex: 0,
							closedAt: 1,
						},
					],
				},
				{ id: 'session-2', toolType: 'claude-code', unifiedClosedTabHistory: [] },
			]);

			const result = (await invoke('sessions:getAll')) as any[];

			expect(result[0]).not.toHaveProperty('closedTabHistory');
			expect(result[0].unifiedClosedTabHistory[0].tab.logs).toEqual([]);
			expect(result[1]).not.toHaveProperty('unifiedClosedTabHistory');
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', result);
		});

		it('drops a stored file-tree scan and rewrites the store once', async () => {
			mockSessionsStore.get.mockReturnValue([
				{
					id: 'session-1',
					toolType: 'claude-code',
					fileTree: [{ name: 'src', type: 'folder', children: [] }],
					fileTreeStats: { fileCount: 1, folderCount: 1, totalSize: 1 },
					fileTreeLoadedCap: 250000,
				},
				{ id: 'session-2', toolType: 'claude-code' },
			]);

			const result = (await invoke('sessions:getAll')) as any[];

			expect(result[0].fileTree).toEqual([]);
			expect(result[0].fileTreeStats).toBeUndefined();
			expect(result[0].fileTreeLoadedCap).toBeUndefined();
			expect(result[1]).toEqual({ id: 'session-2', toolType: 'claude-code' });
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', result);
		});

		it('drops slotless closed tabs on the first load only (#2008)', async () => {
			const session = () => ({
				id: 'session-1',
				toolType: 'claude-code',
				aiTabs: [
					{ id: 'open', logs: [] },
					{ id: 'closed', logs: [] },
					{ id: 'consult', hidden: true, logs: [] },
				],
				filePreviewTabs: [{ id: 'tiled' }, { id: 'stale-file' }],
				unifiedTabOrder: [
					{ type: 'ai', id: 'open' },
					{ type: 'group', id: 'g1' },
				],
				tabGroups: [
					{ id: 'g1', layout: { kind: 'leaf', id: 'l1', tab: { type: 'file', id: 'tiled' } } },
				],
			});
			mockSessionsStore.get.mockReturnValue([session()]);

			const first = (await invoke('sessions:getAll')) as any[];

			expect(first[0].aiTabs.map((tab: { id: string }) => tab.id)).toEqual(['open', 'consult']);
			expect(first[0].filePreviewTabs).toEqual([{ id: 'tiled' }]);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', first);

			mockSessionsStore.set.mockClear();
			mockSessionsStore.get.mockReturnValue([session()]);
			const later = (await invoke('sessions:getAll')) as any[];
			expect(later[0].aiTabs).toHaveLength(3);
			expect(mockSessionsStore.set).not.toHaveBeenCalled();
		});

		it('closes the command cards the last app left running, on the first load only', async () => {
			const agent = (id: string, extra = {}) => ({
				id,
				toolType: 'claude-code',
				aiTabs: [
					{
						id: 't1',
						logs: [
							{
								id: 'c1',
								source: 'stdout',
								text: 'up',
								timestamp: 1,
								shellCommand: { command: 'npm test', cwd: '/', status: 'running' },
							},
						],
					},
				],
				...extra,
			});
			const statuses = (sessions: any[]) =>
				sessions.map((s) => s.aiTabs[0].logs[0].shellCommand.status);
			// A hosted agent's command runs on its host, which goes on without this app.
			const liftedTo = { peer: 'box', agentId: 'h1', at: 1 };
			mockSessionsStore.get.mockReturnValue([agent('here'), agent('hosted', { liftedTo })]);

			const first = (await invoke('sessions:getAll')) as any[];
			expect(statuses(first)).toEqual([expect.not.stringMatching('running'), 'running']);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', first);

			// A window that loads later must not end what runs now.
			mockSessionsStore.get.mockReturnValue([agent('here')]);
			expect(statuses((await invoke('sessions:getAll')) as any[])).toEqual(['running']);
		});

		it('leaves a legacy record with no tab order alone', async () => {
			const legacy = { id: 'session-1', toolType: 'claude-code', aiTabs: [{ id: 'a', logs: [] }] };
			mockSessionsStore.get.mockReturnValue([legacy]);
			const result = (await invoke('sessions:getAll')) as any[];
			expect(result[0].aiTabs).toEqual(legacy.aiTabs);
		});

		it('should compact oversized tool output before returning legacy sessions', async () => {
			const oversizedOutput = 'x'.repeat(50_000);
			const makeToolLog = (id: string) => ({
				id,
				metadata: { toolState: { status: 'completed', output: oversizedOutput } },
			});
			mockSessionsStore.get.mockReturnValue([
				{
					id: 'session-1',
					name: 'Session 1',
					cwd: '/test',
					aiLogs: [makeToolLog('legacy-tool')],
					aiTabs: [{ id: 'tab-1', logs: [makeToolLog('tool-1')] }],
					snoozedTabs: [
						{
							type: 'group',
							members: [
								{ type: 'ai', tab: { id: 'snoozed-tab', logs: [makeToolLog('snoozed-tool')] } },
							],
						},
					],
				},
			]);

			const result = (await invoke('sessions:getAll')) as any[];
			const output = result[0].aiTabs[0].logs[0].metadata.toolState.output;

			expect(output.length).toBeLessThan(5_000);
			expect(output).toContain('[tool output truncated');
			expect(result[0].aiLogs[0].metadata.toolState.output).toBe(output);
			expect(result[0].snoozedTabs[0].members[0].tab.logs[0].metadata.toolState.output).toBe(
				output
			);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', result);
		});

		it('projects clean filePreviewTabs content out of sessions:getAll while keeping dirty tabs and stored data intact', async () => {
			const largeBody = 'L'.repeat(205 * 1024);
			const seededSessions = Array.from({ length: 8 }, (_, idx) => ({
				id: `agent-${idx + 1}`,
				name: `Agent ${idx + 1}`,
				toolType: 'claude-code',
				cwd: `/repo/agent-${idx + 1}`,
				projectRoot: `/repo/agent-${idx + 1}`,
				activeTabId: `ai-${idx + 1}`,
				aiTabs: [{ id: `ai-${idx + 1}`, logs: [{ id: `l-${idx + 1}`, text: 'hello' }] }],
				filePreviewTabs:
					idx < 2
						? Array.from({ length: 5 }, (__, fileIdx) => ({
								id: `file-${idx}-${fileIdx}`,
								path: `/repo/agent-${idx + 1}/file-${fileIdx}.md`,
								name: `file-${fileIdx}`,
								extension: '.md',
								content: largeBody,
								scrollTop: 12,
								searchQuery: '',
								editMode: false,
								lastModified: 1_700_000_000_000,
								createdAt: 1_700_000_000_000,
							}))
						: idx === 2
							? [
									{
										id: 'dirty-file',
										path: '/repo/agent-3/dirty.md',
										name: 'dirty',
										extension: '.md',
										content: 'original dirty content',
										editMode: true,
										editContent: 'unsaved edits',
										scrollTop: 0,
										searchQuery: '',
										lastModified: 1_700_000_000_000,
										createdAt: 1_700_000_000_000,
									},
								]
							: [],
			}));
			const rawBytes = Buffer.byteLength(JSON.stringify(seededSessions), 'utf8');
			expect(rawBytes).toBeGreaterThan(2 * 1024 * 1024);

			mockSessionsStore.get.mockReturnValue(seededSessions);
			const projected = (await invoke('sessions:getAll')) as any[];
			const projectedBytes = Buffer.byteLength(JSON.stringify(projected), 'utf8');

			expect(projectedBytes).toBeLessThan(350 * 1024);
			expect(projected[0].filePreviewTabs[0]).toMatchObject({
				id: 'file-0-0',
				content: '',
				contentEvicted: true,
			});
			expect(projected[2].filePreviewTabs[0]).toMatchObject({
				id: 'dirty-file',
				content: 'original dirty content',
				editMode: true,
				editContent: 'unsaved edits',
			});
			// Original stored sessions keep their full content untouched.
			expect(seededSessions[0].filePreviewTabs[0].content.length).toBe(205 * 1024);

			// Fallback IPC reader returns persisted content from the store.
			await expect(invoke('sessions:getFileTabContent', 'agent-1', 'file-0-0')).resolves.toEqual({
				content: largeBody,
				lastModified: 1_700_000_000_000,
				path: '/repo/agent-1/file-0.md',
			});
			await expect(invoke('sessions:getFileTabContent', 'agent-1', 'missing')).resolves.toBeNull();
		});

		it('closes the kept processes of an acp agent that is removed or launched differently', async () => {
			const { warmAcpSessionManager } =
				await import('../../../../main/process-manager/spawners/WarmAcpSessionManager');
			const closeAgent = vi.spyOn(warmAcpSessionManager, 'closeAgent').mockResolvedValue();
			const closeIdle = vi.spyOn(warmAcpSessionManager, 'closeIdleOfAgent').mockResolvedValue();
			const acp = (id: string, extra = {}) =>
				makeSession({ id, toolType: 'acp', customPath: 'gemini', ...extra });
			const stored = [acp('gone'), acp('edited'), acp('renamed'), makeSession({ id: 'claude' })];
			backSessionsStore(stored);
			try {
				await invoke(
					'sessions:setMany',
					[acp('edited', { customPath: 'opencode' }), acp('renamed', { name: 'New name' })],
					['gone', 'claude'],
					stored
				);
				await vi.waitFor(() => expect(closeIdle).toHaveBeenCalled(), { interval: 5 });

				expect(closeAgent.mock.calls).toEqual([['gone']]);
				expect(closeIdle.mock.calls).toEqual([['edited']]);
			} finally {
				closeAgent.mockRestore();
				closeIdle.mockRestore();
			}
		});

		it('saves a browser env var edit that sessions:setMany would drop as a conflict (#2432)', async () => {
			const bridgeEvent = { type: 'bridge', senderFrame: null };
			const store = backSessionsStore([
				makeSession({ customEnvVars: { CODEX_HOME: '/Users/me/.codex-a', MY_API: 'hunter2' } }),
				makeSession({ id: 's2', customEnvVars: { MY_API: 'other' } }),
			]);
			const desktop = makeWindow(1);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([desktop] as any);

			// The bridge strips the record, so the browser's baseline has none and its edit loses.
			await invokeWith(
				'sessions:setMany',
				bridgeEvent,
				[{ id: 's1', customEnvVars: { CODEX_HOME: '/Users/me/.codex-b' } }],
				[],
				[{ id: 's1' }]
			);
			expect(store.get()[0].customEnvVars.CODEX_HOME).toBe('/Users/me/.codex-a');

			const listed = await invokeWith('sessions:editEnvVars', bridgeEvent, 's1', 'claude-code', [
				{ key: 'CODEX_HOME', value: '/Users/me/.codex-b' },
			]);
			expect(store.get()[0].customEnvVars).toEqual({
				CODEX_HOME: '/Users/me/.codex-b',
				MY_API: 'hunter2',
			});
			expect(store.get()[1].customEnvVars).toEqual({ MY_API: 'other' });
			expect(JSON.stringify(listed)).not.toContain('hunter2');
			await expect(
				invokeWith('sessions:getEnvVars', bridgeEvent, 's1', 'claude-code')
			).resolves.toEqual(listed);

			// The desktop spawns from its own copy, so it is told.
			const pushed = desktop.webContents.send.mock.calls.at(-1)!;
			expect(pushed[0]).toBe(SESSION_LIFECYCLE_SYNC_CHANNEL);
			expect(pushed[1].updated[0].customEnvVars.CODEX_HOME).toBe('/Users/me/.codex-b');

			await invokeWith('sessions:editEnvVars', bridgeEvent, 's1', 'claude-code', [
				{ key: 'CODEX_HOME', remove: true },
				{ key: 'MY_API', remove: true },
			]);
			expect(store.get()[0]).not.toHaveProperty('customEnvVars');
		});

		it.each(['sessions:setMany', 'sessions:setAll'] as const)(
			'moves the env vars the browser cannot see when it switches the provider (%s)',
			async (channel) => {
				const bridgeEvent = { type: 'bridge', senderFrame: null };
				const claudeEnv = { CLAUDE_CONFIG_DIR: '/Users/me/.claude-a' };
				const codexEnv = { CODEX_HOME: '/Users/me/.codex-a' };
				const codexParked = { customEnvVarsDisabled: { OFF: '1' }, customEnvVars: codexEnv };
				const store = backSessionsStore([
					makeSession({
						toolType: 'claude-code',
						customModel: 'opus',
						customEnvVars: claudeEnv,
						providerOverrides: { codex: { customModel: 'gpt-5', ...codexParked } },
					}),
				]);
				const save = async (next: Record<string, unknown>, seen: Record<string, unknown>) =>
					saveViaChannel(channel, bridgeEvent, [makeSession(next)], [makeSession(seen)]);

				// What the bridge leaves of the record: every field but the env vars.
				const onClaude = {
					toolType: 'claude-code',
					customModel: 'opus',
					providerOverrides: { codex: { customModel: 'gpt-5' } },
				};
				const onCodex = {
					toolType: 'codex',
					customModel: 'gpt-5',
					providerOverrides: { 'claude-code': { customModel: 'opus' } },
				};
				await save(onCodex, onClaude);
				expect(store.get()[0]).toMatchObject({ toolType: 'codex', customModel: 'gpt-5' });
				expect(store.get()[0]).toMatchObject(codexParked);
				expect(store.get()[0].providerOverrides).toEqual({
					'claude-code': { customModel: 'opus', customEnvVars: claudeEnv },
				});

				await save(onClaude, onCodex);
				expect(store.get()[0].customEnvVars).toEqual(claudeEnv);
				expect(store.get()[0]).not.toHaveProperty('customEnvVarsDisabled');
				expect(store.get()[0].providerOverrides).toEqual({
					codex: { customModel: 'gpt-5', ...codexParked },
				});
			}
		);

		// The browser saw Claude live with Codex and OpenCode parked, and switches to Codex.
		// It sends only what changed (setMany) or the whole record (setAll).
		describe.each(['sessions:setMany', 'sessions:setAll'] as const)(
			'a browser save that switches the provider (%s)',
			(channel) => {
				const opencode = { customModel: 'oc-1' };
				const seen = {
					toolType: 'claude-code',
					customModel: 'opus',
					customArgs: '--same',
					providerOverrides: { codex: { customModel: 'gpt-5', customArgs: '--same' }, opencode },
				};
				const sent = {
					toolType: 'codex',
					customModel: 'gpt-5',
					customArgs: '--same',
					providerOverrides: {
						'claude-code': { customModel: 'opus', customArgs: '--same' },
						opencode,
					},
				};
				const parkedCodex = seen.providerOverrides.codex;
				const parkedClaude = sent.providerOverrides['claude-code'];

				it.each([
					['changes nothing else', {}, {}, {}],
					[
						'keeps a newer setting of a provider it does not involve',
						{ providerOverrides: { codex: parkedCodex, opencode: { customModel: 'oc-2' } } },
						{},
						{
							providerOverrides: { 'claude-code': parkedClaude, opencode: { customModel: 'oc-2' } },
						},
					],
					[
						'keeps a newer setting of the provider it leaves',
						{ customModel: 'sonnet', customArgs: '--new' },
						{},
						{
							providerOverrides: {
								'claude-code': { customModel: 'sonnet', customArgs: '--new' },
								opencode,
							},
						},
					],
					[
						'keeps a newer setting of the provider it moves to',
						{
							providerOverrides: { codex: { customModel: 'gpt-6', customArgs: '--new' }, opencode },
						},
						{},
						{ customModel: 'gpt-6', customArgs: '--new' },
					],
					[
						'does not put back a setting removed on the host',
						{ providerOverrides: { codex: { customModel: 'gpt-5' } } },
						{},
						{ customArgs: undefined, providerOverrides: { 'claude-code': parkedClaude } },
					],
					[
						'saves what the browser edited along with it',
						{},
						{
							customModel: 'gpt-7',
							customArgs: undefined,
							providerOverrides: {
								'claude-code': { customModel: 'haiku', customArgs: '--same' },
								opencode: { customModel: 'oc-9' },
							},
						},
						{
							customModel: 'gpt-7',
							customArgs: undefined,
							providerOverrides: {
								'claude-code': { customModel: 'haiku', customArgs: '--same' },
								opencode: { customModel: 'oc-9' },
							},
						},
					],
				])('%s', async (_name, onHost, edited, expected) => {
					const { store, save } = setup({ ...seen, ...onHost });
					await save({ ...sent, ...edited });
					expect(settingsOf(store)).toEqual({ ...sent, ...expected });
				});

				// In the next two the host's live value equals the one the browser saw on Claude,
				// so a merge by field name takes the browser's Codex value for it.
				it('parks its edit when the host has moved the agent to a third provider', async () => {
					const onHost = {
						toolType: 'opencode',
						customModel: 'oc-1',
						customArgs: '--same',
						providerOverrides: { 'claude-code': parkedClaude, codex: parkedCodex },
					};
					const { store, save } = setup(onHost);
					await save({ ...sent, customArgs: '--codex' });
					expect(settingsOf(store)).toEqual({
						...onHost,
						providerOverrides: {
							'claude-code': parkedClaude,
							codex: { customModel: 'gpt-5', customArgs: '--codex' },
						},
					});
				});

				it('does not undo a newer setting when the host made the same switch', async () => {
					const { store, save } = setup({ ...sent, customModel: 'opus' });
					await save(sent);
					expect(settingsOf(store)).toEqual({ ...sent, customModel: 'opus' });
				});

				function setup(onHost: Record<string, unknown>) {
					const store = backSessionsStore([makeSession(onHost)]);
					const save = async (next: Record<string, unknown>) => {
						const full = { update: makeSession(next), baseline: makeSession(seen) };
						const pair =
							channel === 'sessions:setMany'
								? buildSparseSessionDeltaPair(full.update, full.baseline)!
								: full;
						const event = { type: 'bridge', senderFrame: null };
						await saveViaChannel(channel, event, [pair.update], [pair.baseline]);
					};
					return { store, save };
				}
				function settingsOf(store: ReturnType<typeof backSessionsStore>) {
					const { toolType, customModel, customArgs, providerOverrides } = store.get()[0];
					return { toolType, customModel, customArgs, providerOverrides };
				}
			}
		);

		it('refuses to list or edit env vars for a provider the agent no longer runs on', async () => {
			const codexEnv = { MY_API: 'codex-value' };
			const store = backSessionsStore([
				makeSession({ toolType: 'codex', customEnvVars: codexEnv }),
			]);
			const message = 'The host has this agent on Codex, not Claude Code';
			await expect(invoke('sessions:getEnvVars', 's1', 'claude-code')).rejects.toThrow(message);
			for (const change of [
				{ key: 'MY_API', value: 'x' },
				{ key: 'MY_API', remove: true },
			]) {
				await expect(invoke('sessions:editEnvVars', 's1', 'claude-code', [change])).rejects.toThrow(
					message
				);
			}
			expect(store.get()[0].customEnvVars).toEqual(codexEnv);
		});

		it('takes a browser env var edit back when it cannot be written to disk', async () => {
			const store = backSessionsStore([makeSession({ customEnvVars: { A: '1' } })]);
			mockFlushSessionWrites.mockRejectedValueOnce(new Error('disk full'));
			await expect(
				invoke('sessions:editEnvVars', 's1', 'claude-code', [{ key: 'A', value: '2' }])
			).rejects.toThrow('disk full');
			expect(store.get()[0].customEnvVars).toEqual({ A: '1' });
		});

		it('preserves stored host file tab content on sparse and full saves of projected sessions while honoring explicit edits', async () => {
			const storedSession = {
				...BASE_SESSION,
				id: 'proj-save-1',
				name: 'Before',
				filePreviewTabs: [
					{
						id: 'f-1',
						path: '/repo/doc.md',
						name: 'doc',
						extension: '.md',
						content: 'persisted host body',
						scrollTop: 0,
						searchQuery: '',
						editMode: false,
						lastModified: 1000,
						createdAt: 1000,
					},
				],
			};
			const store = backSessionsStore([storedSession], 'proj-save-1');
			const [projected] = (await invoke('sessions:getAll')) as any[];
			expect(projected.filePreviewTabs[0]).toMatchObject({
				id: 'f-1',
				content: '',
				contentEvicted: true,
			});

			// Saving a projected session (even without a baseline) must never wipe stored file content.
			await invoke('sessions:setMany', [{ ...projected, name: 'Renamed' }], []);
			expect(store.get()[0].name).toBe('Renamed');
			expect(store.get()[0].filePreviewTabs[0].content).toBe('persisted host body');
			expect(store.get()[0].filePreviewTabs[0].contentEvicted).toBeUndefined();

			// Sparse row update from projected baseline must also preserve stored host file content.
			await invoke(
				'sessions:setMany',
				[
					{
						id: 'proj-save-1',
						filePreviewTabs: [{ id: 'f-1', scrollTop: 88, __sparseRow: true }],
					},
				],
				[],
				[
					{
						id: 'proj-save-1',
						filePreviewTabs: [{ id: 'f-1', scrollTop: 0, __sparseRow: true }],
					},
				]
			);
			expect(store.get()[0].filePreviewTabs[0].scrollTop).toBe(88);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('persisted host body');

			// Explicit edit after hydration updates stored host content cleanly.
			await invoke(
				'sessions:setMany',
				[
					{
						...projected,
						name: 'Renamed',
						filePreviewTabs: [
							{
								...projected.filePreviewTabs[0],
								content: 'updated by user',
								contentEvicted: false,
							},
						],
					},
				],
				[],
				[{ ...projected, name: 'Renamed' }]
			);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('updated by user');
			expect(store.get()[0].filePreviewTabs[0].projectedContentHash).toBeUndefined();
		});

		it('does not let a delayed hydration save overwrite a newer peer preview body in sessions:setMany or sessions:setAll', async () => {
			const storedSession = {
				...BASE_SESSION,
				id: 'proj-race-1',
				name: 'Doc Agent',
				filePreviewTabs: [
					{
						id: 'f-race',
						path: '/repo/race.md',
						name: 'race',
						extension: '.md',
						content: 'body-A',
						scrollTop: 0,
						searchQuery: '',
						editMode: false,
						lastModified: 1000,
						createdAt: 1000,
					},
				],
			};
			const store = backSessionsStore([storedSession], 'proj-race-1');

			// Client 1 receives projected tab while host holds body-A.
			const [projectedForClient1] = (await invoke('sessions:getAll')) as any[];
			expect(projectedForClient1.filePreviewTabs[0]).toMatchObject({
				id: 'f-race',
				content: '',
				contentEvicted: true,
			});

			// Peer updates host store to newer body-B.
			await invoke(
				'sessions:setMany',
				[
					{
						...storedSession,
						filePreviewTabs: [
							{
								...storedSession.filePreviewTabs[0],
								content: 'body-B',
								lastModified: 2000,
							},
						],
					},
				],
				[],
				[storedSession]
			);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('body-B');

			// Client 1 finishes hydrating stale body-A and saves via sessions:setMany (full and sparse).
			const client1HydratedA = {
				...projectedForClient1,
				filePreviewTabs: [
					{
						...projectedForClient1.filePreviewTabs[0],
						content: 'body-A',
						contentEvicted: false,
					},
				],
			};
			await invoke('sessions:setMany', [client1HydratedA], [], [projectedForClient1]);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('body-B');

			await invoke(
				'sessions:setMany',
				[
					{
						id: 'proj-race-1',
						filePreviewTabs: [
							{
								id: 'f-race',
								content: 'body-A',
								contentEvicted: false,
								__sparseRow: true,
							},
						],
					},
				],
				[],
				[
					{
						id: 'proj-race-1',
						filePreviewTabs: [
							{
								id: 'f-race',
								content: '',
								contentEvicted: true,
								projectedContentHash: projectedForClient1.filePreviewTabs[0].projectedContentHash,
								__sparseRow: true,
							},
						],
					},
				]
			);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('body-B');

			// Same race through sessions:setAll must also retain peer body-B.
			await invoke('sessions:setAll', [client1HydratedA], [projectedForClient1]);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('body-B');

			// Both-projected save from Client 1 still preserves host body-B while saving scrollTop.
			await invoke(
				'sessions:setMany',
				[
					{
						...projectedForClient1,
						filePreviewTabs: [{ ...projectedForClient1.filePreviewTabs[0], scrollTop: 64 }],
					},
				],
				[],
				[projectedForClient1]
			);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('body-B');
			expect(store.get()[0].filePreviewTabs[0].scrollTop).toBe(64);
			expect(store.get()[0].filePreviewTabs[0].projectedContentHash).toBeUndefined();

			// Explicit edit after observing body-B saves cleanly.
			const [freshProjected] = (await invoke('sessions:getAll')) as any[];
			await invoke(
				'sessions:setAll',
				[
					{
						...freshProjected,
						filePreviewTabs: [
							{
								...freshProjected.filePreviewTabs[0],
								content: 'body-C-explicit',
								contentEvicted: false,
							},
						],
					},
				],
				[freshProjected]
			);
			expect(store.get()[0].filePreviewTabs[0].content).toBe('body-C-explicit');
			expect(store.get()[0].filePreviewTabs[0].projectedContentHash).toBeUndefined();
		});

		it('broadcasts projectedContentHash for newly added file tabs while withholding it from already-existing tabs', async () => {
			const existingTab = {
				id: 'f-existing',
				path: '/repo/existing.md',
				name: 'existing',
				extension: '.md',
				content: 'existing-A',
				scrollTop: 0,
				searchQuery: '',
				editMode: false,
				lastModified: 1000,
				createdAt: 1000,
			};
			const initialSession = {
				...BASE_SESSION,
				id: 'proj-bcast-1',
				name: 'Broadcast Agent',
				filePreviewTabs: [existingTab],
			};
			const store = backSessionsStore([initialSession], 'proj-bcast-1');

			// Host adds a brand-new file tab f-new (body-A) and updates f-existing to existing-B.
			const newTab = {
				id: 'f-new',
				path: '/repo/new.md',
				name: 'new',
				extension: '.md',
				content: 'body-A',
				scrollTop: 0,
				searchQuery: '',
				editMode: false,
				lastModified: 2000,
				createdAt: 2000,
			};
			const updatedSession = {
				...initialSession,
				filePreviewTabs: [
					{ ...existingTab, content: 'existing-B', scrollTop: 12, lastModified: 2000 },
					newTab,
				],
			};
			vi.mocked(broadcastBridgeEvent).mockClear();
			await invoke('sessions:setMany', [updatedSession], [], [initialSession]);

			const lifecycleCall = vi
				.mocked(broadcastBridgeEvent)
				.mock.calls.find(([channel]) => channel === SESSION_LIFECYCLE_SYNC_CHANNEL);
			expect(lifecycleCall).toBeDefined();
			const fullUpdated = (lifecycleCall![1][0] as any).updated[0];
			const sparseUpdated = (lifecycleCall![2]![0] as any).updated[0];

			// Existing tab omits projectedContentHash; newly added tab carries it in both full and sparse payloads.
			const fullExisting = fullUpdated.filePreviewTabs.find((t: any) => t.id === 'f-existing');
			const fullNew = fullUpdated.filePreviewTabs.find((t: any) => t.id === 'f-new');
			expect(fullExisting.projectedContentHash).toBeUndefined();
			expect(fullNew).toMatchObject({
				id: 'f-new',
				content: '',
				contentEvicted: true,
				projectedContentHash: expect.any(String),
			});
			const sparseExisting = sparseUpdated.filePreviewTabs.find((t: any) => t.id === 'f-existing');
			const sparseNew = sparseUpdated.filePreviewTabs.find((t: any) => t.id === 'f-new');
			expect(sparseExisting.projectedContentHash).toBeUndefined();
			expect(sparseNew.projectedContentHash).toBe(fullNew.projectedContentHash);

			// Browser opens f-new after disk changes from body-A to body-B and saves against the broadcast baseline.
			// Host still holds body-A for f-new, so body-B persists cleanly; meanwhile a stale hydration of
			// existing-A on f-existing (which has no broadcast hash) must NOT overwrite existing-B.
			const browserSaveUpdate = {
				...fullUpdated,
				filePreviewTabs: [
					{ ...fullExisting, content: 'existing-A', contentEvicted: false },
					{ ...fullNew, content: 'body-B', contentEvicted: false },
				],
			};
			await invokeWith(
				'sessions:setMany',
				{ type: 'bridge' },
				[browserSaveUpdate],
				[],
				[fullUpdated]
			);

			const persisted = store.get()[0];
			expect(persisted.filePreviewTabs.find((t: any) => t.id === 'f-new').content).toBe('body-B');
			expect(
				persisted.filePreviewTabs.find((t: any) => t.id === 'f-new').projectedContentHash
			).toBeUndefined();
			expect(persisted.filePreviewTabs.find((t: any) => t.id === 'f-existing').content).toBe(
				'existing-B'
			);
		});
	});

	describe('browser session bootstrap', () => {
		const stored = {
			...BASE_SESSION,
			name: 'Agent',
			createdAt: 100,
			aiLogs: [{ id: 'legacy-ai', text: 'legacy message' }],
			shellLogs: [{ id: 'old-shell', text: 'old shell output' }],
			agentCommands: [{ command: '/old', description: 'Old' }],
			aiCommandHistory: ['old prompt'],
			aiTabs: [
				{ id: 't1', logs: [{ id: 'old-log', text: 'old message' }] },
				{ id: 't2', logs: [{ id: 'other-log', text: 'other message' }] },
			],
			snoozedTabs: [
				{
					type: 'group',
					members: [{ type: 'ai', tab: { id: 'parked', logs: [{ id: 'parked-log' }] } }],
				},
			],
		};

		it('keeps responsive owner inventory and falls back only for a missing owner during bootstrap', async () => {
			vi.useFakeTimers();
			mockSessionsStore.get.mockReturnValue([
				{
					...stored,
					state: 'busy',
					busySource: 'ai',
					thinkingStartTime: 1,
					aiTabs: stored.aiTabs.map((tab) => ({ ...tab, state: 'busy', thinkingStartTime: 1 })),
				},
				{ ...stored, id: 'missing-owner' },
			]);
			const browserTabs = [
				{
					id: 'private',
					url: 'https://example.test',
					title: 'Live private tab',
					ephemeral: true,
					partition: 'live-temporary',
				},
			];
			const terminalTabs = [{ id: 'live-terminal', pid: 0, ptyInitialized: true }];
			const win = makeWindow(1, (channel: string, payload: any) => {
				if (channel !== 'sessions:transcriptBatchRequest') return;
				expect(payload.metadataOnly).toBe(true);
				expect(payload.sessionIds).toEqual([stored.id, 'missing-owner']);
				invokeWith(
					'sessions:transcriptBatchResponse',
					{ sender: win.webContents },
					payload.requestId,
					[
						{
							sessionId: stored.id,
							field: 'shellLogs',
							upserts: [],
							removedIds: [],
							orderIds: [],
							snapshot: true,
							tabInventory: [
								{ id: 't1', state: 'idle', clearRuntimeFields: ['thinkingStartTime'] },
								{ id: 'new-live-tab', name: 'Acknowledged before disk flush' },
							],
							runtime: { state: 'waiting_input', browserTabs, terminalTabs },
							clearRuntimeFields: ['busySource', 'thinkingStartTime', 'statusMessage'],
						},
					]
				);
			});
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([win] as unknown as BrowserWindow[]);
			try {
				const pending = invokeWith('sessions:getBootstrap', { type: 'bridge' });
				await vi.advanceTimersByTimeAsync(5000);
				const [bootstrap, fallback] = (await pending) as any[];
				expect(fallback.id).toBe('missing-owner');
				expect(fallback.aiTabs.map((tab: any) => ({ id: tab.id, logs: tab.logs }))).toEqual([
					{ id: 't1', logs: [] },
					{ id: 't2', logs: [] },
				]);
				expect(bootstrap.browserTabs).toEqual(browserTabs);
				expect(bootstrap.terminalTabs).toEqual(terminalTabs);
				expect(bootstrap.state).toBe('waiting_input');
				expect(bootstrap.busySource).toBeUndefined();
				expect(bootstrap.thinkingStartTime).toBeUndefined();
				expect(bootstrap.aiTabs[0].state).toBe('idle');
				expect(bootstrap.aiTabs[0].thinkingStartTime).toBeUndefined();
				expect(bootstrap.aiTabs).toEqual([
					expect.objectContaining({ id: 't1', logs: [] }),
					expect.objectContaining({
						id: 'new-live-tab',
						name: 'Acknowledged before disk flush',
						logs: [],
					}),
				]);
				expect(bootstrap.deferredContent.tabIds).toEqual(['t1', 'new-live-tab']);
				expect(bootstrap.transcriptSnapshots).toEqual([
					{
						sessionId: stored.id,
						runtime: { state: 'waiting_input', browserTabs, terminalTabs },
						clearRuntimeFields: ['busySource', 'thinkingStartTime', 'statusMessage'],
					},
				]);
				expect(fallback).not.toHaveProperty('transcriptSnapshots');
				expect(broadcastBridgeEvent).not.toHaveBeenCalled();
				expect(bootstrap.aiTabs[0].logs).toEqual([]);
				expect(mockSessionsStore.set).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			}
		});

		it('batches sessions:getBootstrap transcript reads into 1 IPC round-trip per owning window', async () => {
			const s1 = { ...stored, id: 'batch-1' };
			const s2 = { ...stored, id: 'batch-2' };
			const s3 = { ...stored, id: 'batch-3' };
			const s4 = { ...stored, id: 'batch-4' };
			mockSessionsStore.get.mockReturnValue([s1, s2, s3, s4]);

			const batchCallsWin1: unknown[] = [];
			const singleCallsWin1: unknown[] = [];
			const win1 = makeWindow(101, (channel: string, payload: any) => {
				if (channel === 'sessions:transcriptBatchRequest') {
					batchCallsWin1.push(payload);
					void invokeWith(
						'sessions:transcriptBatchResponse',
						{ sender: win1.webContents },
						payload.requestId,
						payload.sessionIds.map((sessionId: string) => ({
							sessionId,
							field: 'shellLogs',
							upserts: [],
							removedIds: [],
							orderIds: [],
							snapshot: true,
							runtime: { state: 'busy' },
						}))
					);
				} else if (channel === 'sessions:transcriptRequest') {
					singleCallsWin1.push(payload);
				}
			});
			const batchCallsWin2: unknown[] = [];
			const singleCallsWin2: unknown[] = [];
			const win2 = makeWindow(102, (channel: string, payload: any) => {
				if (channel === 'sessions:transcriptBatchRequest') {
					batchCallsWin2.push(payload);
					void invokeWith(
						'sessions:transcriptBatchResponse',
						{ sender: win2.webContents },
						payload.requestId,
						payload.sessionIds.map((sessionId: string) => ({
							sessionId,
							field: 'shellLogs',
							upserts: [],
							removedIds: [],
							orderIds: [],
							snapshot: true,
							runtime: { state: 'waiting_input' },
						}))
					);
				} else if (channel === 'sessions:transcriptRequest') {
					singleCallsWin2.push(payload);
				}
			});
			registerPersistenceHandlers({
				...deps,
				getWindowForSession: (id) =>
					id === 'batch-1' || id === 'batch-2'
						? (win1 as unknown as BrowserWindow)
						: (win2 as unknown as BrowserWindow),
			});
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
				win1,
				win2,
			] as unknown as BrowserWindow[]);
			try {
				const result = (await invokeWith('sessions:getBootstrap', { type: 'bridge' })) as any[];
				expect(batchCallsWin1).toHaveLength(1);
				expect(batchCallsWin2).toHaveLength(1);
				expect(singleCallsWin1).toHaveLength(0);
				expect(singleCallsWin2).toHaveLength(0);
				expect((batchCallsWin1[0] as any).sessionIds).toEqual(['batch-1', 'batch-2']);
				expect((batchCallsWin2[0] as any).sessionIds).toEqual(['batch-3', 'batch-4']);
				expect(result.map((s) => ({ id: s.id, state: s.state }))).toEqual([
					{ id: 'batch-1', state: 'busy' },
					{ id: 'batch-2', state: 'busy' },
					{ id: 'batch-3', state: 'waiting_input' },
					{ id: 'batch-4', state: 'waiting_input' },
				]);
			} finally {
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			}
		});

		it('does not fan out per-session transcript requests when a multi-session batch reply takes longer than 50ms', async () => {
			vi.useFakeTimers();
			const s1 = { ...stored, id: 'slow-batch-1' };
			const s2 = { ...stored, id: 'slow-batch-2' };
			const s3 = { ...stored, id: 'slow-batch-3' };
			mockSessionsStore.get.mockReturnValue([s1, s2, s3]);

			const batchCalls: Array<{ requestId: string; sessionIds: string[] }> = [];
			const singleCalls: unknown[] = [];
			const win = makeWindow(105, (channel: string, payload: any) => {
				if (channel === 'sessions:transcriptBatchRequest') {
					batchCalls.push(payload);
				} else if (channel === 'sessions:transcriptRequest') {
					singleCalls.push(payload);
				}
			});
			registerPersistenceHandlers({
				...deps,
				getWindowForSession: () => win as unknown as BrowserWindow,
			});
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([win] as unknown as BrowserWindow[]);
			try {
				const pending = invokeWith('sessions:getBootstrap', { type: 'bridge' });
				// Advance well past the old 50ms probe threshold while the renderer is still busy.
				await vi.advanceTimersByTimeAsync(250);
				expect(batchCalls).toHaveLength(1);
				expect(singleCalls).toHaveLength(0);

				// Slow batch reply completes cleanly with zero per-session IPC fan-out.
				await invokeWith(
					'sessions:transcriptBatchResponse',
					{ sender: win.webContents },
					batchCalls[0].requestId,
					batchCalls[0].sessionIds.map((sessionId) => ({
						sessionId,
						field: 'shellLogs',
						upserts: [],
						removedIds: [],
						orderIds: [],
						snapshot: true,
						runtime: { state: 'busy' },
					}))
				);
				const result = (await pending) as any[];
				expect(singleCalls).toHaveLength(0);
				expect(result.map((s) => ({ id: s.id, state: s.state }))).toEqual([
					{ id: 'slow-batch-1', state: 'busy' },
					{ id: 'slow-batch-2', state: 'busy' },
					{ id: 'slow-batch-3', state: 'busy' },
				]);
			} finally {
				vi.useRealTimers();
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			}
		});

		it('returns lightweight session IDs without live transcript reads when includeLiveTranscripts is false', async () => {
			mockSessionsStore.get.mockReturnValue([
				{ ...stored, id: 'probe-1' },
				{ ...stored, id: 'probe-2' },
			]);
			const win = makeWindow(103);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([win] as unknown as BrowserWindow[]);
			try {
				const result = (await invokeWith(
					'sessions:getBootstrap',
					{ type: 'bridge' },
					{ includeLiveTranscripts: false }
				)) as Array<{ id: string }>;
				expect(result).toEqual([{ id: 'probe-1' }, { id: 'probe-2' }]);
				expect(win.webContents.send).not.toHaveBeenCalled();
			} finally {
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			}
		});

		it('reads the unflushed canonical host conversation instead of stale disk rows', async () => {
			mockSessionsStore.get.mockReturnValue([stored]);
			const logs = [
				{ id: 'owner-live-row', timestamp: 1, source: 'stdout', text: 'not yet debounced to disk' },
			];
			let requestId = '';
			const peer = makeWindow(2);
			const win = makeWindow(1, (channel: string, payload: any) => {
				if (channel !== 'sessions:transcriptRequest') return;
				requestId = payload.requestId;
				invokeWith(
					'sessions:publishTranscript',
					{ sender: { id: 1 } },
					{
						sessionId: payload.sessionId,
						tabId: payload.tabId,
						field: 'logs',
						upserts: logs,
						removedIds: [],
						orderIds: logs.map((row) => row.id),
						snapshot: true,
						runtime: {
							state: 'idle',
							agentError: { message: 'provider exited' },
							agentErrorPaused: true,
						},
						clearRuntimeFields: ['thinkingStartTime'],
					},
					payload.requestId
				);
			});
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
				win,
				peer,
			] as unknown as BrowserWindow[]);
			try {
				const content = (await invokeWith(
					'sessions:getDeferredContent',
					{ type: 'bridge' },
					's1',
					'new-live-tab',
					false
				)) as any;
				expect(content.logs).toEqual(logs);
				expect(content.transcriptSnapshots).toEqual([
					expect.objectContaining({
						runtime: {
							state: 'idle',
							agentError: { message: 'provider exited' },
							agentErrorPaused: true,
						},
						clearRuntimeFields: ['thinkingStartTime'],
					}),
				]);
				expect(
					peer.webContents.send.mock.calls.filter(
						([channel]) => channel === 'sessions:transcriptSync'
					)
				).toEqual([]);
				expect(broadcastBridgeEvent).not.toHaveBeenCalledWith(
					'sessions:transcriptSync',
					expect.anything()
				);
				expect(
					invokeWith(
						'sessions:publishTranscript',
						{ sender: { id: 1 } },
						{
							sessionId: 's1',
							tabId: 't1',
							field: 'logs',
							upserts: logs,
							removedIds: [],
							orderIds: logs.map((row) => row.id),
							snapshot: true,
						},
						requestId
					)
				).toBe(false);
				expect(
					peer.webContents.send.mock.calls.filter(
						([channel]) => channel === 'sessions:transcriptSync'
					)
				).toEqual([]);
				expect(broadcastBridgeEvent).not.toHaveBeenCalledWith(
					'sessions:transcriptSync',
					expect.anything()
				);
				expect(mockSessionsStore.set).not.toHaveBeenCalled();
			} finally {
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			}
		});

		it('rejects a missing live owner rather than silently substituting disk transcript', async () => {
			vi.useFakeTimers();
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			mockSessionsStore.get.mockReturnValue([stored]);
			try {
				const failed = expect(
					invokeWith('sessions:getDeferredContent', { type: 'bridge' }, 's1', 't1', false)
				).rejects.toThrow('Owning host renderer did not provide the current transcript');
				await vi.advanceTimersByTimeAsync(5000);
				await failed;
			} finally {
				vi.useRealTimers();
			}
		});

		it('refuses remote clients attempting to mint host transcript identities', () => {
			expect(() =>
				invokeWith(
					'sessions:publishTranscript',
					{ type: 'bridge' },
					{
						sessionId: 's1',
						field: 'logs',
						upserts: [{ id: 'client-forged' }],
						removedIds: [],
						orderIds: [],
					}
				)
			).toThrow('Only the owning host renderer');
		});

		it('sends an unfinished wizard tab to the web interface, and not to the CLI or a peer', async () => {
			mockSessionsStore.get.mockReturnValue([stored, { ...stored, id: 'second' }]);
			const win = makeWindow(1, (channel: string, payload: any) => {
				if (channel !== 'sessions:transcriptBatchRequest') return;
				void invokeWith(
					'sessions:transcriptBatchResponse',
					{ sender: win.webContents },
					payload.requestId,
					payload.sessionIds.map((sessionId: string) => ({
						sessionId,
						field: 'shellLogs',
						upserts: [],
						removedIds: [],
						orderIds: [],
						snapshot: true,
						tabInventory: [
							{ id: 't1' },
							{ id: 'wiz', wizardState: { isActive: true, mirrored: true } },
						],
					}))
				);
			});
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([win] as unknown as BrowserWindow[]);
			try {
				const tabsFor = async (caller: object) => {
					const reply = await invokeWith('sessions:getBootstrap', { type: 'bridge', ...caller });
					return (reply as any[])[0].aiTabs.map((tab: { id: string }) => tab.id);
				};
				expect(await tabsFor({})).toEqual(['t1', 'wiz']);
				expect(await tabsFor({ cli: true })).toEqual(['t1']);
				expect(await tabsFor({ cli: true, federationPeer: true })).toEqual(['t1']);
			} finally {
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([]);
			}
		});

		it('sends metadata first and reads one conversation on demand', async () => {
			mockSessionsStore.get.mockReturnValue([stored]);
			const [thin] = (await invoke('sessions:getBootstrap')) as any[];
			expect(thin.aiTabs.map((tab: { logs: unknown[] }) => tab.logs)).toEqual([[], []]);
			expect(thin.snoozedTabs[0].members[0].tab.logs).toEqual([]);
			expect(thin.agentCommands).toBeUndefined();
			expect(thin.aiCommandHistory).toBeUndefined();
			expect(thin.aiLogs).toEqual([]);
			expect(thin.shellLogs).toEqual([]);
			expect(thin.deferredContent).toEqual({
				tabIds: ['t1', 't2', 'parked'],
				commands: true,
			});
			expect(stored.aiTabs[0].logs).toEqual([{ id: 'old-log', text: 'old message' }]);
			expect(await invoke('sessions:getDeferredContent', 's1', 't1', true)).toEqual({
				logs: stored.aiTabs[0].logs,
				shellLogs: stored.shellLogs,
				agentCommands: stored.agentCommands,
				aiCommandHistory: stored.aiCommandHistory,
			});
		});

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s preserves unloaded data while saving browser edits',
			async (channel) => {
				mockSessionsStore.get.mockReturnValue([stored, { ...stored, id: 's2' }]);
				const [thin] = (await invoke('sessions:getBootstrap')) as any[];
				const changed = {
					...thin,
					name: 'Renamed',
					aiTabs: [
						{ ...thin.aiTabs[0], logs: [{ id: 'new-log', text: 'new message' }] },
						thin.aiTabs[1],
					],
					aiCommandHistory: ['new prompt'],
					shellLogs: [{ id: 'new-shell', text: 'new shell output' }],
				};
				await invoke(channel, [changed], []);
				const saved = lastSavedSessions();
				expect(saved.map((agent) => agent.id)).toEqual(['s1', 's2']);
				expect(saved[0].name).toBe('Renamed');
				expect(saved[0].aiTabs[0].logs.map((log: any) => log.id)).toEqual(['old-log', 'new-log']);
				expect(saved[0].aiTabs[1].logs).toEqual(stored.aiTabs[1].logs);
				expect(saved[0].snoozedTabs[0].members[0].tab.logs).toEqual([{ id: 'parked-log' }]);
				expect(saved[0].agentCommands).toEqual(stored.agentCommands);
				expect(saved[0].aiCommandHistory).toEqual(['old prompt', 'new prompt']);
				expect(saved[0].aiLogs).toEqual(stored.aiLogs);
				expect(saved[0].shellLogs.map((log: any) => log.id)).toEqual(['old-shell', 'new-shell']);
				expect((saved[0] as StoredSession).deferredContent).toBeUndefined();
			}
		);

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s saves a rename after another client closes an unloaded tab',
			async (channel) => {
				const afterClose = { ...stored, aiTabs: [stored.aiTabs[0]], snoozedTabs: [] };
				mockSessionsStore.get.mockReturnValueOnce([stored]).mockReturnValue([afterClose]);
				const [thin] = (await invoke('sessions:getBootstrap')) as any[];
				await invoke(channel, [
					{
						...thin,
						name: 'Renamed',
						activeTabId: 't2',
						unifiedTabOrder: [
							{ type: 'ai', id: 't1' },
							{ type: 'ai', id: 't2' },
						],
					},
				]);
				const [saved] = lastSavedSessions();
				expect(saved.name).toBe('Renamed');
				expect(saved.aiTabs.map((tab: { id: string }) => tab.id)).toEqual(['t1']);
				expect(saved.aiTabs[0].logs).toEqual(stored.aiTabs[0].logs);
				expect(saved.snoozedTabs).toEqual([]);
				expect(saved.activeTabId).toBe('t1');
				expect(saved.unifiedTabOrder).toEqual([{ type: 'ai', id: 't1' }]);
			}
		);

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s ignores an obsolete deferred agent while saving another agent',
			async (channel) => {
				mockSessionsStore.get.mockReturnValueOnce([stored]);
				const [obsolete] = (await invoke('sessions:getBootstrap')) as any[];
				mockSessionsStore.get.mockReturnValue([{ ...stored, id: 'survivor' }]);
				await invoke(channel, [obsolete, { ...stored, id: 'survivor', name: 'Renamed' }]);
				expect(
					lastSavedSessions().map((session: StoredSession) => [session.id, session.name])
				).toEqual([['survivor', 'Renamed']]);
			}
		);

		it('does not resurrect a tab that the browser deliberately closed', async () => {
			mockSessionsStore.get.mockReturnValue([stored]);
			const [thin] = (await invoke('sessions:getBootstrap')) as any[];
			await invoke('sessions:setMany', [{ ...thin, aiTabs: [thin.aiTabs[0]] }]);
			expect(lastSavedSessions()[0].aiTabs.map((tab: { id: string }) => tab.id)).toEqual(['t1']);
		});
	});

	describe('sessions:setAll', () => {
		const S1 = makeSession({ id: 'session-1', projectRoot: undefined });

		it('should write sessions to store', async () => {
			const sessions = [S1];
			mockSessionsStore.get.mockReturnValue([]);
			expect(await invoke('sessions:setAll', sessions)).toBe(true);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', sessions);
			expect(mockFlushSessionWrites).toHaveBeenCalledOnce();
		});

		it('should compact oversized tool output before writing sessions', async () => {
			mockSessionsStore.get.mockReturnValue([]);
			await invoke('sessions:setAll', [
				{
					...S1,
					aiTabs: [
						{ id: 'tab-1', logs: [{ metadata: { toolState: { output: 'x'.repeat(50_000) } } }] },
					],
				},
			]);

			const output = lastSavedSessions()[0].aiTabs[0].logs[0].metadata.toolState.output;
			expect(output.length).toBeLessThan(5_000);
			expect(output).toContain('[tool output truncated');
		});

		it('should detect new sessions and broadcast to web clients', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(2);
			mockSessionsStore.get.mockReturnValue([]);

			await invoke('sessions:setAll', [S1]);

			expect(mockWebServer.broadcastSessionAdded).toHaveBeenCalledWith({
				id: 'session-1',
				name: 'Session 1',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/test',
				groupId: null,
				groupName: null,
				groupEmoji: null,
				parentSessionId: null,
				worktreeBranch: null,
				autoRunFolderPath: null,
			});
		});

		it('should preserve stored sessions omitted from a bootstrap snapshot', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(2);
			mockSessionsStore.get.mockReturnValue([S1]);

			await invoke('sessions:setAll', []);

			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', [S1]);
			expect(mockWebServer.broadcastSessionRemoved).not.toHaveBeenCalled();
		});

		it('should detect state changes and broadcast to web clients', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(2);
			mockSessionsStore.get.mockReturnValue([S1]);

			await invoke('sessions:setAll', [{ ...S1, state: 'busy' }]);

			expect(mockWebServer.broadcastSessionStateChange).toHaveBeenCalledWith('session-1', 'busy', {
				name: 'Session 1',
				toolType: 'claude-code',
				inputMode: 'ai',
				cwd: '/test',
				cliActivity: undefined,
			});
		});

		it.each([
			{
				label: 'should detect name changes and broadcast to web clients',
				prev: S1,
				next: { ...S1, name: 'Renamed Session' },
			},
			{
				label: 'should detect inputMode changes and broadcast to web clients',
				prev: S1,
				next: { ...S1, inputMode: 'terminal' },
			},
			{
				label: 'should detect cliActivity changes and broadcast to web clients',
				prev: { ...S1, cliActivity: null },
				next: { ...S1, cliActivity: { active: true } },
			},
		])('$label', async ({ prev, next }) => {
			mockWebServer.getWebClientCount.mockReturnValue(2);
			mockSessionsStore.get.mockReturnValue([prev]);
			await invoke('sessions:setAll', [next]);
			expect(mockWebServer.broadcastSessionStateChange).toHaveBeenCalled();
		});

		describe('cliActivity diff (lock-in for shallow-compare swap)', () => {
			const playbookA = { playbookId: 'pb-a', playbookName: 'Build', startedAt: 1000 };
			const playbookB = { playbookId: 'pb-b', playbookName: 'Test', startedAt: 2000 };

			beforeEach(() => {
				mockWebServer.getWebClientCount.mockReturnValue(2);
			});

			it.each([
				{
					label: 'does not broadcast when both prev and curr have no cliActivity',
					prev: undefined,
					curr: undefined,
					broadcasts: false,
				},
				{
					label: 'broadcasts when cliActivity goes from undefined to playbook',
					prev: undefined,
					curr: playbookA,
					broadcasts: true,
				},
				{
					label: 'broadcasts when cliActivity goes from playbook to undefined',
					prev: playbookA,
					curr: undefined,
					broadcasts: true,
				},
				{
					label: 'broadcasts when playbookId changes',
					prev: playbookA,
					curr: { ...playbookA, playbookId: 'pb-c' },
					broadcasts: true,
				},
				{
					label: 'broadcasts when playbookName changes',
					prev: playbookA,
					curr: { ...playbookA, playbookName: 'NewName' },
					broadcasts: true,
				},
				{
					label: 'broadcasts when startedAt changes',
					prev: playbookA,
					curr: { ...playbookA, startedAt: 9999 },
					broadcasts: true,
				},
				{
					label: 'does not broadcast when cliActivity reference changes but fields match',
					prev: playbookA,
					curr: { ...playbookA },
					broadcasts: false,
				},
				{
					label: 'broadcasts when entire playbook is swapped',
					prev: playbookA,
					curr: playbookB,
					broadcasts: true,
				},
			])('$label', async ({ prev, curr, broadcasts }) => {
				mockSessionsStore.get.mockReturnValue([prev ? { ...S1, cliActivity: prev } : { ...S1 }]);
				await invoke('sessions:setAll', [curr ? { ...S1, cliActivity: curr } : { ...S1 }]);
				if (broadcasts) {
					expect(mockWebServer.broadcastSessionStateChange).toHaveBeenCalledTimes(1);
				} else {
					expect(mockWebServer.broadcastSessionStateChange).not.toHaveBeenCalled();
				}
			});
		});

		it('should not broadcast when no web clients connected', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(0);
			mockSessionsStore.get.mockReturnValue([]);
			await invoke('sessions:setAll', [S1]);
			expect(mockWebServer.broadcastSessionAdded).not.toHaveBeenCalled();
		});

		it('should not broadcast when session unchanged', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(2);
			mockSessionsStore.get.mockReturnValue([S1]);
			await invoke('sessions:setAll', [S1]);
			expect(mockWebServer.broadcastSessionStateChange).not.toHaveBeenCalled();
			expect(mockWebServer.broadcastSessionAdded).not.toHaveBeenCalled();
			expect(mockWebServer.broadcastSessionRemoved).not.toHaveBeenCalled();
		});

		it('should handle multiple sessions with mixed changes', async () => {
			mockWebServer.getWebClientCount.mockReturnValue(2);
			const s2 = makeSession({
				id: 'session-2',
				name: 'Session 2',
				cwd: '/test2',
				projectRoot: undefined,
			});
			const s1Busy = { ...S1, state: 'busy' };
			const s3 = makeSession({
				id: 'session-3',
				name: 'Session 3',
				cwd: '/test3',
				projectRoot: undefined,
			});
			mockSessionsStore.get.mockReturnValue([S1, s2]);

			await invoke('sessions:setAll', [s1Busy, s3]);

			expect(mockWebServer.broadcastSessionStateChange).toHaveBeenCalledWith(
				'session-1',
				'busy',
				expect.any(Object)
			);
			expect(mockWebServer.broadcastSessionRemoved).not.toHaveBeenCalled();
			expect(mockWebServer.broadcastSessionAdded).toHaveBeenCalledWith(
				expect.objectContaining({ id: 'session-3' })
			);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', [s1Busy, s3, s2]);
		});

		it.each([
			{
				label: 'should return false on ENOSPC write error',
				error: errnoError('ENOSPC: no space left on device', 'ENOSPC'),
			},
			{
				label: 'should return false on JSON serialization error',
				error: new TypeError('Converting circular structure to JSON'),
			},
		])('$label', async ({ error }) => {
			mockSessionsStore.set.mockImplementation(() => {
				throw error;
			});
			mockSessionsStore.get.mockReturnValue([]);
			expect(await invoke('sessions:setAll', [{ id: 's1', name: 'S1', state: 'idle' }])).toBe(
				false
			);
		});
	});

	describe('sessions:setMany', () => {
		// A Federation lift added an agent while a save was between its read and its write: the save
		// wrote the list it had read, and the agent the other computer had just given up was gone.
		it('keeps an agent main adds while a save is in progress', async () => {
			const stored = backSessionsStore([makeSession()]);
			const saving = Promise.withResolvers<void>();
			const goOn = Promise.withResolvers<void>();
			backupSessionsBeforeWipeMock.mockImplementationOnce(() => {
				saving.resolve();
				return goOn.promise;
			});
			const save = invoke('sessions:setMany', [makeSession({ name: 'Renamed' })], []);
			await saving.promise;
			const added = runInSessionsSaveQueue(async () => {
				stored.set([...stored.get(), makeSession({ id: 'imported' })]);
			});
			goOn.resolve();
			await Promise.all([save, added]);
			expect(stored.get().map((s) => [s.id, s.name])).toEqual([
				['s1', 'Renamed'],
				['imported', 'Session 1'],
			]);
		});

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s cannot persist a new remote human queue claim',
			async (channel) => {
				mockSessionsStore.get.mockReturnValue([]);
				const incoming = makeSession({
					executionQueue: [
						{ id: 'remote-item', type: 'message', text: 'Read mail', querySource: 'user' },
					],
				});
				await saveViaChannel(channel, { type: 'bridge' }, [incoming]);
				expect(lastSavedSessions()[0].executionQueue[0].querySource).toBe('auto');
			}
		);

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s demotes changed remote queue claims with an observed baseline',
			async (channel) => {
				const item = { id: 'host-item', type: 'message', text: 'Read mail', querySource: 'user' };
				const untouched = { ...item, id: 'unchanged-item' };
				const stored = makeSession({ executionQueue: [item, untouched] });
				const baseline = structuredClone(stored);
				const incoming = {
					...stored,
					executionQueue: [{ ...item, text: 'Different operation' }, untouched],
				};
				mockSessionsStore.get.mockReturnValue([stored]);
				expect(await saveViaChannel(channel, { type: 'bridge' }, [incoming], [baseline])).toBe(
					true
				);
				expect(lastSavedSessions()[0].executionQueue).toEqual([
					{ ...item, text: 'Different operation', querySource: 'auto' },
					untouched,
				]);
				expect(stored.executionQueue).toEqual([item, untouched]);
				expect(baseline.executionQueue).toEqual([item, untouched]);
			}
		);

		// Pedsidian: a raw save of the live agent mid-turn wrote a tab busy, every tracked save after
		// it read the field as unchanged, and the finished tab stayed busy on disk for good.
		it('never stores an AI tab mid-turn, and heals a busy tab an earlier save left', async () => {
			const busyTab = { id: 'tab', state: 'busy', thinkingStartTime: 1_797_489_415_873 };
			const stored = makeSession({ aiTabs: [busyTab, { id: 'idle-tab', state: 'idle' }] });
			const baseline = makeSession({
				aiTabs: [
					{ id: 'tab', state: 'idle' },
					{ id: 'idle-tab', state: 'idle' },
				],
			});
			mockSessionsStore.get.mockReturnValue([stored]);
			expect(
				await invoke('sessions:setMany', [{ ...baseline, name: 'Renamed' }], [], [baseline])
			).toBe(true);
			const [saved] = lastSavedSessions();
			expect(saved.name).toBe('Renamed');
			expect(saved.aiTabs).toEqual([
				{ id: 'tab', state: 'idle', thinkingStartTime: undefined },
				{ id: 'idle-tab', state: 'idle' },
			]);

			mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
			await invoke('sessions:setMany', [makeSession({ aiTabs: [busyTab] })], []);
			expect(lastSavedSessions()[0].aiTabs[0]).toMatchObject({ state: 'idle' });
		});

		// A raw save while a closed tab was still working stored that tab's busy copy. No tracked save
		// removed it, and the next launch listed the finished turn as running.
		it('never stores a closed tab for its turn, and drops one an earlier save left', async () => {
			const open = { id: 'open', state: 'idle' };
			const parked = { id: 'parked', state: 'busy', thinkingStartTime: 1_798_529_059_000 };
			mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
			await invoke(
				'sessions:setMany',
				[makeSession({ aiTabs: [open], orphanedThinkingTabs: [parked] })],
				[]
			);
			expect(lastSavedSessions()[0].orphanedThinkingTabs).toBeUndefined();

			mockSessionsStore.get.mockReturnValue([
				makeSession({ aiTabs: [open], orphanedThinkingTabs: [parked] }),
			]);
			const baseline = makeSession({ aiTabs: [open] });
			await invoke('sessions:setMany', [{ ...baseline, name: 'Renamed' }], [], [baseline]);
			expect(lastSavedSessions()[0].name).toBe('Renamed');
			expect(lastSavedSessions()[0].orphanedThinkingTabs).toBeUndefined();
		});

		it('keeps the rows only the parked copy of an open tab received', async () => {
			const row = (id: string) => ({ id, timestamp: 1, source: 'stdout', text: id });
			mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
			await invoke(
				'sessions:setMany',
				[
					makeSession({
						aiTabs: [{ id: 'dup', state: 'idle', logs: [row('asked')] }],
						orphanedThinkingTabs: [
							{
								id: 'dup',
								state: 'busy',
								thinkingStartTime: 5,
								agentSessionId: 'conversation',
								logs: [row('asked'), row('reply')],
							},
						],
					}),
				],
				[]
			);
			const [saved] = lastSavedSessions();
			expect(saved.orphanedThinkingTabs).toBeUndefined();
			expect(saved.aiTabs).toHaveLength(1);
			expect(saved.aiTabs[0]).toMatchObject({
				state: 'idle',
				thinkingStartTime: undefined,
				agentSessionId: 'conversation',
				logs: [row('asked'), row('reply')],
			});
		});

		it('stores a closed tab at rest while a queued message still needs it', async () => {
			const item = { id: 'item', type: 'message', text: 'next', tabId: 'parked' };
			mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
			await invoke(
				'sessions:setMany',
				[
					makeSession({
						aiTabs: [{ id: 'open', state: 'idle' }],
						orphanedThinkingTabs: [{ id: 'parked', state: 'busy', thinkingStartTime: 5 }],
						executionQueue: [item],
					}),
				],
				[]
			);
			expect(lastSavedSessions()[0].orphanedThinkingTabs).toEqual([
				{ id: 'parked', state: 'idle', thinkingStartTime: undefined },
			]);
		});

		// FedTest: a setting changed mid-turn saved the live agent as `busy`. Its tabs were reset, the
		// agent was not, and the move to its host was refused as busy long after the turn ended.
		it('never stores an agent mid-turn, and heals a busy agent an earlier save left', async () => {
			const live = { state: 'busy', busySource: 'ai', thinkingStartTime: 1_798_651_183_272 };
			mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
			await invoke('sessions:setMany', [makeSession(live)], []);
			const [raw] = lastSavedSessions();
			expect(raw.state).toBe('idle');
			expect(raw.busySource).toBeUndefined();
			expect(raw.thinkingStartTime).toBeUndefined();

			mockSessionsStore.get.mockReturnValue([makeSession(live)]);
			const baseline = makeSession({ state: 'idle' });
			await invoke('sessions:setMany', [{ ...baseline, name: 'Renamed' }], [], [baseline]);
			const [healed] = lastSavedSessions();
			expect(healed).toMatchObject({ name: 'Renamed', state: 'idle' });
			expect(healed.thinkingStartTime).toBeUndefined();
		});

		it('keeps the stored error state a limit pause resumes from', async () => {
			mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
			await invoke('sessions:setMany', [makeSession({ state: 'error' })], []);
			expect(lastSavedSessions()[0].state).toBe('error');
		});

		// `create-worktree` confirms the child it returns with a save whose baseline
		// is that same record: "this window changed nothing". The reply waits on
		// this contract, so it is pinned here at the handler.
		describe('a save whose baseline is the record itself', () => {
			const child = makeSession({ id: 'child', name: 'feature/x' });

			it('writes a record that is not stored yet', async () => {
				mockSessionsStore.get.mockReturnValue([BASE_SESSION]);
				expect(await invoke('sessions:setMany', [child], [], [child])).toBe(true);
				expect(lastSavedSessions().map((s) => s.id)).toEqual(['s1', 'child']);
			});

			// Another window renamed the child a moment ago. This window still holds
			// the older name, and its confirmation must not put it back.
			it.each([
				{
					label: 'keeps every stored field of a record that is stored already',
					baselines: [child],
					expectedName: 'Renamed in another window',
				},
				{
					label: 'differs from a save with no baseline, which takes the incoming record',
					baselines: undefined,
					expectedName: 'feature/x',
				},
			])('$label', async ({ baselines, expectedName }) => {
				const renamedElsewhere = { ...child, name: 'Renamed in another window' };
				mockSessionsStore.get.mockReturnValue([BASE_SESSION, renamedElsewhere]);
				const result =
					baselines !== undefined
						? await invoke('sessions:setMany', [child], [], baselines)
						: await invoke('sessions:setMany', [child], []);
				expect(result).toBe(true);
				expect(lastSavedSessions().find((s) => s.id === 'child')!.name).toBe(expectedName);
			});
		});

		describe.each(['sessions:setAll', 'sessions:setMany'])(
			'%s and a !command card both sides hold',
			(channel) => {
				const row = (id: string, timestamp: number) => ({
					id,
					timestamp,
					source: 'stdout',
					text: id,
				});
				const card = (status: string) => ({
					...row('card', 200),
					shellCommand: { command: 'make', status },
				});
				const save = async (host: unknown[], seen: unknown[], sent: unknown[]) => {
					const withLogs = (logs: unknown[]) => makeSession({ aiTabs: [{ id: 't1', logs }] });
					mockSessionsStore.get.mockReturnValue([withLogs(host)]);
					expect(
						await saveViaChannel(channel, { type: 'bridge' }, [withLogs(sent)], [withLogs(seen)])
					).toBe(true);
					return lastSavedSessions()[0].aiTabs[0].logs;
				};

				it.each([
					{
						label: 'keeps the host copy when this browser did not change the card',
						host: [row('h1', 100), card('done')],
						seen: [row('h1', 100), card('running')],
						sent: [row('h1', 100), card('running')],
						expected: [row('h1', 100), card('done')],
					},
					{
						label: 'keeps the host copy of a card this browser never saved',
						host: [row('h1', 100), card('done')],
						seen: [row('h1', 100)],
						sent: [row('h1', 100), card('running')],
						expected: [row('h1', 100), card('done')],
					},
					{
						label: 'does not bring back a card the host removed (browser copy now running)',
						host: [row('h1', 100)],
						seen: [row('h1', 100), card('running')],
						sent: [row('h1', 100), card('running')],
						expected: [row('h1', 100)],
					},
					{
						label: 'does not bring back a card the host removed (browser copy now done)',
						host: [row('h1', 100)],
						seen: [row('h1', 100), card('running')],
						sent: [row('h1', 100), card('done')],
						expected: [row('h1', 100)],
					},
					{
						label: 'does not bring back a removed card when the host holds no row at all',
						host: [],
						seen: [card('running')],
						sent: [card('running')],
						expected: [],
					},
					{
						label: 'keeps a card that is new to both sides',
						host: [row('h1', 100)],
						seen: [row('h1', 100)],
						sent: [row('h1', 100), card('done')],
						expected: [row('h1', 100), card('done')],
					},
					{
						label: 'takes the change this browser made to the card',
						host: [row('h1', 100), card('running')],
						seen: [row('h1', 100), card('running')],
						sent: [row('h1', 100), card('done')],
						expected: [row('h1', 100), card('done')],
					},
				])('$label', async ({ host, seen, sent, expected }) => {
					expect(await save(host, seen, sent)).toEqual(expected);
				});
			}
		);

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s keeps the host transcript when a phone saves a stale copy',
			async (channel) => {
				const row = (id: string, timestamp: number, extra: Record<string, unknown> = {}) => ({
					id,
					timestamp,
					source: 'stdout',
					text: id,
					...extra,
				});
				const card = row('card', 250, { shellCommand: { command: 'ls', status: 'done' } });
				const stored = makeSession({
					aiTabs: [{ id: 't1', logs: [row('h1', 100), row('h2', 200), row('h3', 300)] }],
				});
				const baseline = structuredClone(stored);
				const incoming = {
					...stored,
					aiTabs: [
						{
							id: 't1',
							// h1 deleted on the phone, h2 edited, a stale row and an old card it
							// kept while asleep, and a `!command` card it just ran.
							logs: [
								row('stale', 50),
								row('old-card', 40, { shellCommand: { command: 'pwd', status: 'done' } }),
								{ ...row('h2', 200), text: 'phone copy' },
								card,
								row('h3', 300),
							],
						},
					],
				};
				mockSessionsStore.get.mockReturnValue([stored]);
				expect(await saveViaChannel(channel, { type: 'bridge' }, [incoming], [baseline])).toBe(
					true
				);
				expect(lastSavedSessions()[0].aiTabs[0].logs).toEqual([
					row('h2', 200),
					card,
					row('h3', 300),
				]);
			}
		);

		it('notifies Pianola of added and removed agents only after a durable write', async () => {
			const onSessionsPersisted = vi.fn(() => {
				expect(mockFlushSessionWrites).toHaveBeenCalledOnce();
			});
			registerPersistenceHandlers({ ...deps, onSessionsPersisted });
			mockSessionsStore.get.mockReturnValue([makeSession()]);
			const newcomer = makeSession({ id: 's2' });
			await invoke('sessions:setMany', [newcomer], ['s1']);
			expect(onSessionsPersisted).toHaveBeenCalledWith([newcomer], [newcomer], ['s1']);
		});

		it.each(['persistence', 'plugin', 'legacy-consult', 'legacy-incomplete'] as const)(
			'composes %s lifecycle, owner enrollment, native census and the first real question',
			async (adapter) => {
				const root = os.tmpdir();
				mkdirSync(root, { recursive: true });
				const directory = mkdtempSync(path.join(root, 'm01-adapter-'));
				vi.stubEnv('MAESTRO_USER_DATA', directory);
				const store = createPianolaFsStore({
					resolveDir: () => directory,
					indent: 2,
					trailingNewline: true,
				});
				const migrating = adapter.startsWith('legacy-');
				const scopeId = generateUUID();
				const agentId = generateUUID();
				let tabId = generateUUID();
				const make = (id: string, tab: string, extra = {}) => ({
					...BASE_SESSION,
					id,
					cwd: directory,
					toolType: 'codex',
					groupId: null,
					aiTabs: [{ id: tab, createdAt: 10, state: 'idle', logs: [] as unknown[] }],
					...extra,
				});
				let agent = make(agentId, tabId);
				let sessions = [make('manager', 'manager-tab', { isPianola: true })];
				const disk = new Conf<{
					sessions: Array<Record<string, unknown>>;
					activeSessionId: string;
				}>({
					cwd: directory,
					configName: 'plugin-sessions',
					defaults: { sessions, activeSessionId: 'manager' },
				});
				const file = path.join(directory, 'sessions.json');
				writeFileSync(file, JSON.stringify(sessions));
				mockSessionsStore.get.mockImplementation((key, fallback) =>
					key === 'sessions' ? sessions : fallback
				);
				mockSessionsStore.set.mockImplementation((key, value) => {
					if (key === 'sessions') {
						sessions = value;
						if (adapter === 'plugin') disk.set('sessions', value);
					}
				});
				mockFlushSessionWrites.mockImplementation(async () =>
					writeFileSync(file, JSON.stringify(sessions))
				);
				let enabled = true;
				const spawn = vi.fn(() =>
					Object.assign(new EventEmitter(), { pid: undefined, exitCode: 0, signalCode: null })
				);
				const supervisor = new PianolaSupervisor({
					isEnabled: () => enabled,
					getPianolaAgentId: () => 'manager',
					spawnChild: spawn as never,
				});
				const consumer = vi.fn(pianolaPersistenceConsumer(() => supervisor));
				const plugin = createPluginSessionLifecycle({
					readSessions: () => disk.get('sessions'),
					writeSessions: (rows) => {
						disk.set('sessions', rows);
						sessions = rows as typeof sessions;
					},
					flush: mockFlushSessionWrites,
					getActiveSessionId: () => disk.get('activeSessionId'),
					setActiveSessionId: (id) => disk.set('activeSessionId', id),
					getSupervisor: () => supervisor,
					getNewTabSettings: () => ({}),
				});
				const owner = makeWindow(42) as unknown as BrowserWindow;
				registerPersistenceHandlers({
					...deps,
					getWindowForSession: () => owner,
					onSessionsPersisted: consumer,
				});
				const callbacks = registerCallbacksHarness({
					settingsStore: { get: () => ({ pianola: true }) } as never,
				});
				const census = () =>
					pianolaScopeSnapshotFromDesktop({
						success: true,
						...callbacks.listDesktopSessions(),
					});
				let sequence = 0;
				const publish = (
					rows: Array<{ id: string; source: string; text: string; timestamp: number }>,
					order: string[],
					empty = false,
					sender = 42
				) =>
					handlers.get('sessions:publishTranscript')!(
						{ sender: { id: sender } },
						{
							sessionId: agentId,
							tabId,
							field: 'logs',
							upserts: rows,
							orderIds: order,
							removedIds: [],
							...(empty && { snapshot: true }),
							runtime: { state: 'idle' },
							observation: {
								sourceGeneration: agentId,
								sequence: sender === 42 ? ++sequence : 1,
								createdAt: agent.aiTabs[0].createdAt,
								provider: 'codex',
								emptyCreation: adapter !== 'plugin' && empty,
							},
						}
					);
				const configure = () =>
					configurePianolaScope(
						{
							id: scopeId,
							kind: 'watch-scope',
							enabled: true,
							createdAt: 1,
							managerAgentId: 'manager',
							selection: {
								mode: 'agents-and-groups',
								label: 'Whole agent',
								agentIds: [agentId],
								groupIds: [],
								excludedAgentIds: [],
								...(adapter === 'plugin' && { futureLocalAgents: true }),
							},
						},
						{
							store,
							snapshot: census,
							canFence: () => migrating,
							featureEnabled: () => true,
							ownerAuthorized: () => true,
							readRules: store.readRulesResult,
						}
					);
				if (migrating)
					store.writeRules([
						{
							id: 'fixture-naming',
							scope: 'global',
							enabled: true,
							priority: 1,
							match: { kinds: ['question'], maxRisk: 'low' },
							action: 'auto_answer',
							answer: 'Use count.',
							createdAt: 1,
							updatedAt: 1,
						},
					]);
				const watch: PianolaScopeCycleDeps['watch'] = {
					...(adapter === 'plugin' && {
						resolveProfile: () => ({
							profile: 'Ask the manager for routine naming decisions.',
							updatedAt: 1,
						}),
					}),
					readRules: store.readRules,
					recordDecision: store.appendDecision,
					now: () => new Date().toISOString(),
					genId: generateUUID,
					log: vi.fn(),
					notify: vi.fn(),
				};
				const readCurrentTurn = () => {
					const currentTurn = nativeCurrentTurns.read({
						agentId,
						tabId,
						createdAt: agent.aiTabs[0].createdAt,
						provider: 'codex',
						agentSessionId: null,
						open: true,
					});
					return { agentId, tabId, currentTurn, messages: currentTurnMessages(currentTurn) };
				};
				const readTranscript = vi.fn(async () => readCurrentTurn());
				const nativeSettings =
					migrating &&
					vi.spyOn(appStores, 'getSettingsStore').mockReturnValue({
						get: () => ({ pianola: true }),
					} as never);
				let delayedRuleStart: Promise<void> | undefined;
				const dispatch = vi.fn<PianolaScopeCycleDeps['dispatch']>(
					async (_target, answer, guard) => {
						return deliverPianolaScopeDecision(
							{
								listDesktopSessions: callbacks.listDesktopSessions as never,
								getStoredSessionHistory: readCurrentTurn as never,
								executeCommand: async (
									_agent,
									text,
									_mode,
									_tab,
									_autorun,
									_workflow,
									_background,
									_logSource,
									_suppress,
									dispatchId
								) => {
									const { currentTurn } = readCurrentTurn();
									const replyId = 'fixture-reply';
									const start = () => {
										publish(
											[{ id: replyId, source: 'user', text, timestamp: 13 }],
											[...currentTurn.messages.map((row) => row.id), replyId]
										);
										const processId = `${agentId}-ai-${tabId}`;
										const spawnGuard = pianolaNewTabSpawns.claim(
											processId,
											dispatchId,
											undefined,
											replyId
										);
										spawnGuard();
										pianolaNewTabSpawns.started(processId, undefined, dispatchId);
									};
									if (adapter === 'legacy-incomplete') {
										// Renderer hands over before the 3s host receipt deadline. Native
										// preflight reaches the actual armed guard after that deadline.
										delayedRuleStart = new Promise<void>((resolve) =>
											setTimeout(resolve, 3400)
										).then(start);
									} else start();
									return { accepted: true };
								},
							},
							guard,
							answer,
							false,
							store
						);
					}
				);
				const requestJudgment = vi.fn<NonNullable<PianolaScopeCycleDeps['requestJudgment']>>(
					async () => ({ status: 'accepted' as const })
				);
				const cycle = () =>
					runPianolaScopeCycle(
						scopeId,
						{
							store,
							readSnapshot: async () => census(),
							readTranscript,
							watch,
							dispatch,
							requestJudgment,
						},
						{ dryRun: false }
					);
				try {
					if (adapter === 'plugin') {
						expect(await configure()).toMatchObject({ status: 'registered' });
						const selection = store.readSupervisorTargets()[0].selection;
						expect(
							selection?.mode === 'agents-and-groups' && selection.futureAgentBaselineIds
						).toEqual(['manager']);
						const result = await plugin.create({
							id: agentId,
							title: 'Plugin child',
							agentId: 'codex',
							projectPath: directory,
						});
						expect(result).toMatchObject({
							id: agentId,
							title: 'Plugin child',
							agentId: 'codex',
							status: 'idle',
						});
						agent = sessions.find((s) => s.id === agentId)! as typeof agent;
						tabId = agent.aiTabs[0].id;
						const before = readFileSync(disk.path, 'utf8');
						const checkpoint = store.readScopeCheckpoint(scopeId);
						disk.set('activeSessionId', 'manager');
						const durable = readFileSync(disk.path, 'utf8');
						await expect(plugin.create({ id: agentId, title: 'Duplicate' })).rejects.toThrow(
							'Session already exists'
						);
						expect(readFileSync(disk.path, 'utf8')).toBe(durable);
						expect(disk.get('activeSessionId')).toBe('manager');
						expect(store.readScopeCheckpoint(scopeId)).toEqual(checkpoint);
						expect(
							JSON.parse(before).sessions.filter((s: { id: string }) => s.id === agentId)
						).toHaveLength(1);
						expect(spawn).toHaveBeenCalledOnce();
					} else {
						expect(await handlers.get('sessions:setMany')!({}, [agent], [])).toBe(true);
					}
					expect(
						JSON.parse(readFileSync(file, 'utf8')).map((row: { id: string }) => row.id)
					).toContain(agentId);
					expect(consumer).toHaveBeenCalledTimes(adapter !== 'plugin' ? 1 : 0);
					expect(spawn).toHaveBeenCalledTimes(adapter !== 'plugin' ? 0 : 1);
					// An unknown empty disk window and a non-owner publisher never become a baseline.
					// The choice of agents is saved, with this chat blocked: nothing of it is read
					// or judged until the owner's window vouches for it. Taking the chat over from a
					// legacy watch without a boundary is refused outright, below.
					expect(census().tabs.find((tab) => tab.tabId === tabId)?.cursorAvailable).toBe(false);
					publish([], [], true, 99);
					if (!migrating) {
						if (adapter === 'persistence')
							expect(await configure()).toMatchObject({ status: 'registered' });
						await cycle();
						expect(store.readScopeCheckpoint(scopeId)?.tabs[0]).toMatchObject({
							baseline: null,
							lastSeen: null,
							coverage: { status: 'blocked' },
						});
						expect(store.readScopeCheckpoint(scopeId)?.tabs[0]).not.toHaveProperty(
							'emptyEnrollment'
						);
						expect(readTranscript).not.toHaveBeenCalled();
					}
					if (migrating) {
						const legacy = {
							id: generateUUID(),
							kind: 'watch' as const,
							agentId,
							tabId,
							enabled: true,
							createdAt: 1,
						};
						store.upsertSupervisorTarget(legacy);
						expect(await configure()).toMatchObject({
							status: 'NeedsConfiguration',
							reason: expect.stringContaining('Migration cursor unavailable'),
						});
						expect(store.readSupervisorTargets()).toEqual([legacy]);
						expect(store.readScopeCheckpoint(scopeId)).toBeNull();
					}
					if (adapter === 'legacy-consult') {
						agent = {
							...agent,
							aiTabs: [
								...agent.aiTabs,
								{
									...agent.aiTabs[0],
									...{
										id: generateUUID(),
										name: '↩ Pianola',
										hidden: true,
										consultOrigin: { sourceSessionId: 'manager', sourceTabId: 'manager-tab' },
									},
								},
							],
						};
						sessions = sessions.map((row) => (row.id === agentId ? agent : row));
						expect(census().tabs.find((tab) => tab.tabId === agent.aiTabs[1].id)).toMatchObject({
							consult: true,
							cursorAvailable: false,
						});
					}
					if (adapter === 'legacy-incomplete') {
						const historical = {
							id: 'historical',
							source: 'ai',
							text: 'Should I name it old or older?',
							timestamp: 10,
						};
						publish([historical], [historical.id], true);
						const existing = sessions.find((row) => row.id === agentId)!;
						existing.aiTabs[0] = { ...existing.aiTabs[0], ...{ logs: [historical] } };
						const native = callbacks.listDesktopSessions() as {
							sessions: Array<{ tabId: string; supervision: unknown }>;
						};
						expect(native.sessions.find((tab) => tab.tabId === tabId)?.supervision).toMatchObject({
							cursor: { id: historical.id },
							currentTurn: { status: 'incomplete' },
						});
					} else {
						publish([], [], true);
						expect(census().tabs.find((tab) => tab.tabId === tabId)).toMatchObject({
							cursorAvailable: true,
							cursor: null,
						});
					}
					if (adapter !== 'plugin')
						expect(await configure()).toMatchObject({
							status: migrating ? 'migrated' : 'registered',
						});
					// Saving again leaves a blocked chat to the worker. Resetting its boundary here
					// would skip a question asked since the first save.
					if (!migrating) await cycle();
					expect(store.readScopeCheckpoint(scopeId)?.tabs).toHaveLength(1);
					if (adapter !== 'legacy-incomplete')
						expect(store.readScopeCheckpoint(scopeId)?.tabs[0]).toMatchObject({
							baseline: null,
							emptyEnrollment: { runId: null, turnId: null },
						});
					await cycle();
					expect(readTranscript).not.toHaveBeenCalled();
					expect(requestJudgment).not.toHaveBeenCalled();
					// Duplicate durable notifications reconcile one scope, never initial tab watches.
					await handlers.get('sessions:setMany')!({}, [agent], []);
					await handlers.get('sessions:setMany')!({}, [agent], []);
					expect(spawn).toHaveBeenCalledTimes(1);
					expect(
						store
							.readSupervisorTargets()
							.filter((target) => target.enabled)
							.map((target) => target.kind)
					).toEqual(['watch-scope']);
					const captureFirstQuestion = async () => {
						const user = {
							id: 'first-user',
							source: 'user',
							text: 'Inspect naming',
							timestamp: 11,
						};
						publish([user], adapter === 'legacy-incomplete' ? ['historical', user.id] : [user.id]);
						await cycle(); // First user row is not yet a captured turn.
						expect(requestJudgment).not.toHaveBeenCalled();
						const capture = makeNoopCapture();
						const run = capture.captureSpawn({
							sessionId: `${agentId}-ai-${tabId}`,
							toolType: 'codex',
							cwd: directory,
							transcriptBoundaryId: user.id,
							nativeTabSession: { agentId, tabId, createdAt: agent.aiTabs[0].createdAt },
						})!;
						nativeCurrentTurns.begin(run, user.id);
						const question = {
							id: 'first-question',
							source: 'ai',
							text: 'Should I name it count or total?',
							timestamp: 12,
						};
						publish([question], [user.id, question.id]);
						const result = await cycle();
						expect(result.issues).toEqual([]);
						expect(readTranscript).toHaveBeenCalledOnce();
						expect(
							store
								.readDecisions()
								.some((decision) => decision.classification.evidence.messageId === question.id)
						).toBe(true);
					};
					if (adapter !== 'plugin') {
						await captureFirstQuestion();
						if (adapter === 'legacy-incomplete') {
							expect(delayedRuleStart).toBeDefined();
							expect(store.readDecisions()[0].lifecycle?.delivery).toBe('accepted');
							await delayedRuleStart;
						}
						await cycle();
						expect(store.readDecisions()).toHaveLength(1);
						if (migrating) expect(store.readDecisions()[0]).toMatchObject({ dispatched: true });
						if (migrating) {
							expect(dispatch).toHaveBeenCalledExactlyOnceWith(
								expect.objectContaining({ agentId, tabId }),
								'Use count.',
								expect.objectContaining({ messageId: 'first-question' })
							);
							expect(await configure()).toMatchObject({ status: 'already-migrated' });
						}
					}
					// Later sibling and worktree inventory uses the same persisted owner census.
					const sibling = { id: generateUUID(), createdAt: 20, state: 'idle', logs: [] };
					const child = make(generateUUID(), generateUUID(), { parentSessionId: agentId });
					const publishEmptySnapshot = (
						sessionId: string,
						tab: { id: string; createdAt: number },
						sourceGeneration: string,
						emptyCreation?: boolean
					) =>
						invokeWith(
							'sessions:publishTranscript',
							{ sender: { id: 42 } },
							{
								sessionId,
								tabId: tab.id,
								field: 'logs',
								snapshot: true,
								upserts: [],
								removedIds: [],
								orderIds: [],
								runtime: { state: 'idle' },
								observation: {
									sourceGeneration,
									sequence: 1,
									createdAt: tab.createdAt,
									provider: 'codex',
									...(emptyCreation !== undefined && { emptyCreation }),
								},
							}
						);
					if (adapter === 'plugin') {
						const futureId = generateUUID();
						await plugin.create({ id: futureId, agentId: 'codex', projectPath: directory });
						expect(store.readSupervisorTargets()).toHaveLength(1);
						// No owner snapshot yet: even a host-born tab cannot be classified.
						await cycle();
						expect(
							store.readScopeCheckpoint(scopeId)?.tabs.find((t) => t.agentId === futureId)?.coverage
								?.status
						).toBe('blocked');
						const future = sessions.find((s) => s.id === futureId)!;
						await publishEmptySnapshot(futureId, future.aiTabs[0], futureId);
						await cycle();
						expect(
							store.readScopeCheckpoint(scopeId)?.tabs.find((t) => t.agentId === futureId)
						).toMatchObject({ baseline: null, emptyEnrollment: { runId: null, turnId: null } });
					}
					const updated = { ...agent, aiTabs: [...agent.aiTabs, sibling] };
					await invoke('sessions:setMany', [updated, child], []);
					for (const [id, tab] of [
						[agentId, sibling],
						[child.id, child.aiTabs[0]],
					] as const) {
						await publishEmptySnapshot(id, tab, id + tab.id, true);
					}
					await cycle();
					expect(store.readScopeCheckpoint(scopeId)?.tabs).toEqual(
						expect.arrayContaining([
							expect.objectContaining({ agentId, tabId: sibling.id, baseline: null }),
							expect.objectContaining({
								agentId: child.id,
								tabId: child.aiTabs[0].id,
								baseline: null,
							}),
						])
					);
					expect(spawn).toHaveBeenCalledOnce();
					// Paused tabs stay nonactionable; exclusion removes ownership on the next census.
					await handlers.get('sessions:setMany')!({}, [{ ...updated, agentErrorPaused: true }], []);
					await cycle();
					expect(
						store.readScopeCheckpoint(scopeId)?.tabs.find((tab) => tab.tabId === sibling.id)?.status
					).toBe('suspended');
					const targets = store.readSupervisorTargets();
					targets
						.find((target) => target.id === scopeId)!
						.selection!.excludedAgentIds.push(child.id);
					store.writeSupervisorTargets(targets);
					await cycle();
					expect(
						store.readScopeCheckpoint(scopeId)?.tabs.find((tab) => tab.agentId === child.id)
							?.coverage?.status
					).toBe('excluded');
					const before = consumer.mock.calls.length;
					mockFlushSessionWrites.mockRejectedValueOnce(
						Object.assign(new Error('disk full'), { code: 'ENOSPC' })
					);
					expect(
						await handlers.get('sessions:setMany')!({}, [make('failed', 'failed-tab')], [])
					).toBe(false);
					expect(consumer).toHaveBeenCalledTimes(before);
					if (adapter === 'plugin') {
						await handlers.get('sessions:setMany')!({}, [updated], ['failed']);
						await cycle();
						await captureFirstQuestion();
						expect(requestJudgment).toHaveBeenCalledOnce();
						const guard = requestJudgment.mock.calls[0]?.[1];
						expect(guard).toBeDefined();
						expect(() => validatePianolaScopeDelivery(guard, census(), store, false)).not.toThrow();
						expect(await plugin.remove(agentId)).toBe(true);
						expect(() => validatePianolaScopeDelivery(guard, census(), store)).toThrow(
							'Scope or pending ask changed'
						);
						expect(await plugin.remove(agentId)).toBe(false);
						expect(census().owners.some((o) => o.id === agentId)).toBe(false);
					} else await handlers.get('sessions:setMany')!({}, [], [agentId]);
					await cycle();
					expect(store.readScopeCheckpoint(scopeId)?.tabs[0].status).toBe('closed');
					// Feature-off persistence cannot start a watcher or retain a native empty baseline.
					enabled = false;
					nativeCurrentTurns.setEnabled(false);
					if (adapter === 'plugin')
						await plugin.create({ id: 'off-agent', agentId: 'codex', projectPath: directory });
					else await handlers.get('sessions:setMany')!({}, [make('off-agent', 'off-tab')], []);
					expect(spawn).toHaveBeenCalledOnce();
					expect(store.readScopeCheckpoint(scopeId)?.status).toBe('suspended');
					expect(census().tabs.find((tab) => tab.agentId === 'off-agent')?.cursorAvailable).toBe(
						false
					);
				} finally {
					if (nativeSettings) nativeSettings.mockRestore();
					supervisor.stopAll();
					expect(supervisor.getHealth()).toEqual([]);
					nativeCurrentTurns.setEnabled(true);
					vi.unstubAllEnvs();
					rmSync(directory, { recursive: true, force: true });
				}
			}
		);

		it('writes the merged sessions array to the store', async () => {
			mockSessionsStore.get.mockReturnValue([makeSession()]);
			await invoke('sessions:setMany', [makeSession({ name: 'Updated' })], []);
			expect(mockSessionsStore.set).toHaveBeenCalledWith(
				'sessions',
				expect.arrayContaining([expect.objectContaining({ id: 's1', name: 'Updated' })])
			);
		});

		it('normalizes the closed-tab stack of a raw write with no baseline', async () => {
			mockSessionsStore.get.mockReturnValue([makeSession()]);
			await invoke(
				'sessions:setMany',
				[
					makeSession({
						toolType: 'claude-code',
						closedTabHistory: [{ tab: { id: 'closed', logs: [] }, index: 0, closedAt: 1 }],
						unifiedClosedTabHistory: [
							{
								type: 'ai',
								tab: {
									id: 'closed',
									agentSessionId: 'provider-1',
									logs: [{ id: 'l1' }],
									state: 'busy',
								},
								unifiedIndex: 0,
								closedAt: 1,
							},
						],
					}),
				],
				[]
			);
			const [persisted] = lastSavedSessions();
			expect(persisted).not.toHaveProperty('closedTabHistory');
			expect(persisted.unifiedClosedTabHistory[0].tab).toMatchObject({
				id: 'closed',
				logs: [],
				state: 'idle',
			});
		});

		it('compacts oversized tool output before writing merged sessions', async () => {
			mockSessionsStore.get.mockReturnValue([]);
			await invoke(
				'sessions:setMany',
				[
					makeSession({
						aiTabs: [
							{
								id: 'tab-1',
								logs: [{ metadata: { toolState: { output: 'x'.repeat(50_000) } } }],
							},
						],
					}),
				],
				[]
			);
			const output = lastSavedSessions()[0].aiTabs[0].logs[0].metadata.toolState.output;
			expect(output.length).toBeLessThan(5_000);
			expect(output).toContain('[tool output truncated');
		});

		it.each(['sessions:setAll', 'sessions:setMany'])(
			'%s never persists a file-tree scan, whichever caller skipped the renderer prep',
			async (channel) => {
				mockSessionsStore.get.mockReturnValue([]);
				await saveViaChannel(channel, {}, [
					makeSession({
						fileTree: [{ name: 'src', type: 'folder', children: [] }],
						fileTreeStats: { fileCount: 1, folderCount: 1, totalSize: 1 },
						fileTreeLoadedCap: 250000,
					}),
				]);
				const [persisted] = lastSavedSessions();
				expect(persisted.fileTree).toEqual([]);
				expect(persisted.fileTreeStats).toBeUndefined();
				expect(persisted.fileTreeLoadedCap).toBeUndefined();
			}
		);

		it('returns true on success', async () => {
			mockSessionsStore.get.mockReturnValue([]);
			expect(await invoke('sessions:setMany', [], [])).toBe(true);
		});

		it.each([
			{
				label: 'is a no-op when given empty updates and empty removeIds',
				initial: [makeSession()],
				updates: [],
				removeIds: [],
				expectedIds: ['s1'],
			},
			{
				label: 'replaces an existing session by id',
				initial: [makeSession({ name: 'Old' }), makeSession({ id: 's2', name: 'Other' })],
				updates: [makeSession({ name: 'New' })],
				removeIds: [],
				expectedIds: ['s1', 's2'],
				expectedNames: { s1: 'New', s2: 'Other' },
			},
			{
				label: 'appends a new session to the end',
				initial: [makeSession()],
				updates: [makeSession({ id: 's2', name: 'Two' })],
				removeIds: [],
				expectedIds: ['s1', 's2'],
			},
			{
				label: 'removes sessions whose id is in removeIds',
				initial: [makeSession({ id: 's1' }), makeSession({ id: 's2' })],
				updates: [],
				removeIds: ['s1'],
				expectedIds: ['s2'],
			},
			{
				label: 'handles mixed updates and removes in one call',
				initial: [makeSession({ id: 's1' }), makeSession({ id: 's2' }), makeSession({ id: 's3' })],
				updates: [
					makeSession({ id: 's2', name: 'Updated' }),
					makeSession({ id: 's4', name: 'New' }),
				],
				removeIds: ['s1'],
				expectedIds: ['s2', 's3', 's4'],
				expectedNames: { s2: 'Updated' },
			},
			{
				label: 'preserves existing order when updating',
				initial: [makeSession({ id: 'a' }), makeSession({ id: 'b' }), makeSession({ id: 'c' })],
				updates: [makeSession({ id: 'b', name: 'B-updated' })],
				removeIds: [],
				expectedIds: ['a', 'b', 'c'],
			},
			{
				label: 'lets remove win when an id appears in both updates and removeIds',
				initial: [makeSession()],
				updates: [makeSession({ name: 'Should be ignored' })],
				removeIds: ['s1'],
				expectedIds: [],
			},
		])('$label', async ({ initial, updates, removeIds, expectedIds, expectedNames }) => {
			mockSessionsStore.get.mockReturnValue(initial);
			await invoke('sessions:setMany', updates, removeIds);
			const merged = lastSavedSessions();
			expect(merged.map((s) => s.id)).toEqual(expectedIds);
			for (const [id, name] of Object.entries(expectedNames ?? {})) {
				expect(merged.find((s) => s.id === id)?.name).toBe(name);
			}
		});

		it('backs up before explicit removals empty the registry', async () => {
			const stored = [makeSession()];
			mockSessionsStore.get.mockReturnValue(stored);
			await invoke('sessions:setMany', [], ['s1']);
			expect(backupSessionsBeforeWipeMock).toHaveBeenCalledWith(
				stored,
				[],
				'/mock/maestro-sessions.json'
			);
			expect(mockSessionsStore.set).toHaveBeenCalledWith('sessions', []);
		});

		it('serializes additions behind a final-agent backup', async () => {
			const store = backSessionsStore([makeSession()]);
			let releaseBackup: (() => void) | undefined;
			backupSessionsBeforeWipeMock.mockImplementationOnce(
				() =>
					new Promise<void>((resolve) => {
						releaseBackup = resolve;
					})
			);

			const removal = invoke('sessions:setMany', [], ['s1']);
			await vi.waitFor(() => expect(backupSessionsBeforeWipeMock).toHaveBeenCalled());

			const addition = invoke('sessions:setAll', [makeSession({ id: 'created-concurrently' })]);
			await Promise.resolve();
			expect(mockSessionsStore.set).not.toHaveBeenCalled();

			releaseBackup?.();
			await Promise.all([removal, addition]);
			expect(store.get().map((s) => s.id)).toEqual(['created-concurrently']);
		});

		it.each([
			{
				label: 'treats updates with unseen ids as adds (broadcastSessionAdded)',
				webClients: 2,
				initial: [],
				updates: [makeSession({ id: 'new1' })],
				removeIds: [],
				addedId: 'new1',
			},
			{
				label: 'broadcasts state changes for updated sessions when web clients connected',
				webClients: 2,
				initial: [makeSession({ state: 'idle' })],
				updates: [makeSession({ state: 'busy' })],
				removeIds: [],
				stateChange: ['s1', 'busy'] as const,
			},
			{
				label: 'broadcasts removals for ids that existed',
				webClients: 2,
				initial: [makeSession()],
				updates: [],
				removeIds: ['s1'],
				removedId: 's1',
			},
			{
				label: 'does not broadcast removals for ids that did not exist',
				webClients: 2,
				initial: [makeSession({ id: 's1' })],
				updates: [],
				removeIds: ['nonexistent'],
			},
			{
				label: 'does not broadcast when no web clients are connected',
				webClients: 0,
				initial: [makeSession()],
				updates: [makeSession({ state: 'busy' })],
				removeIds: ['nonexistent'],
			},
			{
				label: 'does not broadcast state-change for an unchanged session',
				webClients: 2,
				initial: [makeSession()],
				updates: [makeSession()],
				removeIds: [],
			},
		])(
			'$label',
			async ({ webClients, initial, updates, removeIds, addedId, stateChange, removedId }) => {
				mockWebServer.getWebClientCount.mockReturnValue(webClients);
				mockSessionsStore.get.mockReturnValue(initial);
				await invoke('sessions:setMany', updates, removeIds);
				if (addedId) {
					expect(mockWebServer.broadcastSessionAdded).toHaveBeenCalledWith(
						expect.objectContaining({ id: addedId })
					);
				} else {
					expect(mockWebServer.broadcastSessionAdded).not.toHaveBeenCalled();
				}
				if (stateChange) {
					expect(mockWebServer.broadcastSessionStateChange).toHaveBeenCalledWith(
						stateChange[0],
						stateChange[1],
						expect.any(Object)
					);
				} else {
					expect(mockWebServer.broadcastSessionStateChange).not.toHaveBeenCalled();
				}
				if (removedId) {
					expect(mockWebServer.broadcastSessionRemoved).toHaveBeenCalledWith(removedId);
				} else {
					expect(mockWebServer.broadcastSessionRemoved).not.toHaveBeenCalled();
				}
			}
		);

		it("deletes a removed agent's User Journey, and only for ids that existed", async () => {
			deleteJourneyMock.mockClear();
			mockSessionsStore.get.mockReturnValue([makeSession({ id: 's1' })]);
			await invoke('sessions:setMany', [], ['s1', 'nonexistent']);
			expect(deleteJourneyMock).toHaveBeenCalledTimes(1);
			expect(deleteJourneyMock).toHaveBeenCalledWith('s1');
		});

		it.each([
			['ENOSPC', 'ENOSPC: no space left on device'],
			['ENFILE', 'ENFILE: too many open files'],
		])('returns false on %s write error (recoverable)', async (code, message) => {
			mockSessionsStore.set.mockImplementation(() => {
				throw errnoError(message, code);
			});
			mockSessionsStore.get.mockReturnValue([]);
			expect(await invoke('sessions:setMany', [makeSession()], [])).toBe(false);
		});

		it('returns false when a deferred write reports a recoverable disk error', async () => {
			mockFlushSessionWrites.mockRejectedValueOnce(
				errnoError('ENOSPC: no space left on device', 'ENOSPC')
			);
			mockSessionsStore.get.mockReturnValue([]);
			expect(await invoke('sessions:setMany', [makeSession()], [])).toBe(false);
			// Written, then put back: a refused revision is not left for a later save (#2199).
			expect(mockSessionsStore.set.mock.calls).toEqual([
				['sessions', [expect.objectContaining({ id: 's1' })]],
				['sessions', []],
			]);
			expect(mockFlushSessionWrites).toHaveBeenCalledOnce();
		});

		it.each([
			['a recoverable', 'ENOSPC', false],
			['an unexpected', 'EIO', true],
		])(
			'%s flush failure leaves the store as it was, so a later save does not write the refused record (#2199)',
			async (_label, code, throws) => {
				const store = backSessionsStore([makeSession({ name: 'Before' })]);
				mockFlushSessionWrites.mockRejectedValueOnce(errnoError(`${code}: refused`, code));
				const refused = invoke('sessions:setMany', [makeSession({ name: 'Refused' })], []);
				if (throws) await expect(refused).rejects.toThrow('refused');
				else expect(await refused).toBe(false);
				expect(store.get()).toEqual([expect.objectContaining({ id: 's1', name: 'Before' })]);

				// A later save of another agent writes what the store holds: not the refused record.
				expect(
					await invoke('sessions:setMany', [makeSession({ id: 's2', name: 'Other' })], [])
				).toBe(true);
				expect(store.get()).toEqual([
					expect.objectContaining({ id: 's1', name: 'Before' }),
					expect.objectContaining({ id: 's2', name: 'Other' }),
				]);
			}
		);

		it('a refused save takes back only its own records: an edit another writer made during the flush stays (#2199)', async () => {
			const store = backSessionsStore([
				makeSession({ name: 'Before' }),
				makeSession({ id: 's2', name: 'Other' }),
				makeSession({ id: 's3', name: 'Closed by this save' }),
			]);
			mockFlushSessionWrites.mockImplementationOnce(async () => {
				// A plugin action writes the store directly, outside the save queue.
				store.set(
					store.get().map((s) => (s.id === 's2' ? { ...s, name: 'Renamed by plugin' } : s))
				);
				throw errnoError('ENOSPC: refused', 'ENOSPC');
			});
			expect(
				await invoke(
					'sessions:setMany',
					[makeSession({ name: 'Refused' }), makeSession({ id: 's4', name: 'New' })],
					['s3']
				)
			).toBe(false);
			expect(store.get()).toEqual([
				expect.objectContaining({ id: 's1', name: 'Before' }),
				expect.objectContaining({ id: 's2', name: 'Renamed by plugin' }),
				expect.objectContaining({ id: 's3', name: 'Closed by this save' }),
			]);
		});

		it('a refused save on an agent another writer edited during the flush takes back only its own fields (#2203)', async () => {
			const store = backSessionsStore([
				makeSession({ name: 'Before', liftedTo: { peer: 'box', agentId: 'h1', at: 1 } }),
			]);
			mockFlushSessionWrites.mockImplementationOnce(async () => {
				// A plugin renames the agent the refused Move Back restore wrote.
				store.set(store.get().map((s) => ({ ...s, name: 'Renamed by plugin' })));
				throw errnoError('ENOSPC: refused', 'ENOSPC');
			});
			const returned = { id: 'q-home', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'hi' };
			expect(
				await invoke('sessions:setMany', [
					makeSession({ name: 'Before', executionQueue: [returned] }),
				])
			).toBe(false);
			expect(store.get()).toHaveLength(1);
			expect(store.get()[0]).toMatchObject({
				name: 'Renamed by plugin',
				liftedTo: { peer: 'box', agentId: 'h1', at: 1 },
			});
			expect(store.get()[0].executionQueue ?? []).toEqual(
				(BASE_SESSION as Record<string, unknown>).executionQueue ?? []
			);
		});

		it('a refused save sends the queue frames that take its queue change back (#2203)', async () => {
			const queued = { id: 'q-wait', timestamp: 1, tabId: 'tab-1', type: 'message', text: 'wait' };
			const store = backSessionsStore([makeSession({ executionQueue: [queued] })]);
			const frames: Array<Record<string, unknown>> = [];
			Object.assign(mockWebServer, {
				getWebClientCount: vi.fn().mockReturnValue(1),
				broadcastToCliClients: vi.fn((message: Record<string, unknown>) => frames.push(message)),
			});
			mockFlushSessionWrites.mockRejectedValueOnce(errnoError('ENOSPC: refused', 'ENOSPC'));
			expect(await invoke('sessions:setMany', [makeSession({ executionQueue: [] })])).toBe(false);
			// The save's frame said the queue emptied; the rollback's frame puts the item back.
			await vi.waitFor(() => {
				const whole = frames.filter((f) => f.type === 'queue_changed' && Array.isArray(f.items));
				expect(whole.length).toBeGreaterThanOrEqual(2);
				expect(whole[0].items).toEqual([]);
				expect(whole.at(-1)!.items).toEqual([expect.objectContaining({ id: 'q-wait' })]);
			});
			expect(store.get()[0].executionQueue).toEqual([queued]);
		});

		it.each(['sessions:setMany', 'sessions:setAll'])(
			'%s pushes a renamed tab from the stored record while Live Mode is off (#2462)',
			async (channel) => {
				const tab = { id: 'tab-1', name: 'Old', logs: [] };
				const store = backSessionsStore([makeSession({ aiTabs: [tab] })]);
				mockWebServer.getWebClientCount.mockReturnValue(1);
				let nameAtSend: unknown;
				mockWebServer.broadcastStoredTabs.mockImplementation(() => {
					nameAtSend = store.get()[0].aiTabs[0].name;
				});
				await invoke(channel, [makeSession({ aiTabs: [{ ...tab, name: 'New' }] })]);
				const id = store.get()[0].id;
				expect(mockWebServer.broadcastStoredTabs.mock.calls).toEqual([[new Set([id])]]);
				expect(nameAtSend).toBe('New');
			}
		);

		it('a refused save leaves removed a row whose admission it cancelled, and keeps the rest of the queue (#2203)', async () => {
			const held = {
				id: 'q-held',
				timestamp: 1,
				tabId: 'tab-1',
				type: 'message',
				text: 'held',
				pendingAdmissionId: 'dispatch-1',
			};
			const plain = { id: 'q-plain', timestamp: 2, tabId: 'tab-1', type: 'message', text: 'plain' };
			const store = backSessionsStore([
				makeSession({ aiTabs: [{ id: 'tab-1', logs: [] }], executionQueue: [held, plain] }),
			]);
			mockFlushSessionWrites.mockRejectedValueOnce(errnoError('ENOSPC: refused', 'ENOSPC'));
			expect(
				await invoke('sessions:setMany', [
					makeSession({ aiTabs: [{ id: 'tab-1', logs: [] }], executionQueue: [] }),
				])
			).toBe(false);
			expect(store.get()[0].executionQueue).toEqual([plain]);
		});

		it('does not acknowledge an unexpected deferred write failure', async () => {
			const error = errnoError('EIO: input/output error', 'EIO');
			mockFlushSessionWrites.mockRejectedValueOnce(error);
			mockSessionsStore.get.mockReturnValue([]);
			await expect(invoke('sessions:setMany', [makeSession()], [])).rejects.toBe(error);
			// Written, then put back (#2199).
			expect(mockSessionsStore.set).toHaveBeenLastCalledWith('sessions', []);
			expect(mockFlushSessionWrites).toHaveBeenCalledOnce();
		});

		it('rethrows unexpected errors so withIpcErrorLogging can surface them to Sentry', async () => {
			mockSessionsStore.set.mockImplementation(() => {
				throw new TypeError('Converting circular structure to JSON');
			});
			mockSessionsStore.get.mockReturnValue([]);
			await expect(invoke('sessions:setMany', [makeSession()], [])).rejects.toThrow(
				'Converting circular structure to JSON'
			);
		});
	});

	// One store, several renderers: each desktop window and every web-desktop
	// browser tab keeps its own session tree and flushes it back here. These
	// tests cover the delta that tells the others what entered and left, plus the
	// guard that stops a stale peer flush from resurrecting a closed agent
	// (issues #1398 / #1492).
	describe('cross-client agent lifecycle sync', () => {
		/** The payload of the last `sessions:lifecycleSync` bridge push, if any. */
		const lastBridgePayload = () => {
			const calls = vi
				.mocked(broadcastBridgeEvent)
				.mock.calls.filter(([channel]) => channel === SESSION_LIFECYCLE_SYNC_CHANNEL);
			if (calls.length === 0) return null;
			return (calls[calls.length - 1][1] as [{ added: any[]; removedIds: string[] }])[0];
		};

		it('tells peers about an agent another client just created', async () => {
			mockSessionsStore.get.mockReturnValue([]);
			await invoke('sessions:setMany', [makeSession({ id: 'from-web' })], []);
			expect(lastBridgePayload()).toEqual({
				added: [expect.objectContaining({ id: 'from-web' })],
				removedIds: [],
			});
		});

		it('sends full new agents to desktop windows and thin agents to browsers', async () => {
			const peer = makeWindow(7);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([peer] as any);
			mockSessionsStore.get.mockReturnValue([]);
			await invoke('sessions:setMany', [
				makeSession({ aiTabs: [{ id: 't1', state: 'idle', logs: [{ id: 'l1', text: 'saved' }] }] }),
			]);
			expect(peer.webContents.send).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				expect.objectContaining({
					added: [
						expect.objectContaining({
							aiTabs: [{ id: 't1', state: 'idle', logs: [{ id: 'l1', text: 'saved' }] }],
						}),
					],
				})
			);
			expect(lastBridgePayload()?.added[0].aiTabs[0].logs).toEqual([]);
			expect(lastBridgePayload()?.added[0].deferredContent.tabIds).toEqual(['t1']);
		});

		it('keeps station pointers in desktop and browser state and out of the host roster', async () => {
			const pointer = makeSession({
				id: 'station-row',
				liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'ssh-1' },
			});
			const desktop = makeWindow(7);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([desktop] as any);
			mockSessionsStore.get.mockReturnValue([]);
			await invoke('sessions:setMany', [BASE_SESSION, pointer]);

			expect(desktop.webContents.send).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				expect.objectContaining({
					added: [expect.objectContaining(BASE_SESSION), expect.objectContaining(pointer)],
				})
			);
			expect(broadcastBridgeEvent).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				[
					{
						added: [expect.objectContaining({ id: 's1' }), expect.objectContaining(pointer)],
						removedIds: [],
					},
				],
				undefined,
				'browser'
			);
			expect(broadcastBridgeEvent).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				[{ added: [expect.objectContaining({ id: 's1' })], removedIds: [] }],
				undefined,
				'cli'
			);
			mockSessionsStore.get.mockReturnValue([BASE_SESSION, pointer]);
			await expect(invokeWith('sessions:getAll', { type: 'bridge', cli: true })).resolves.toEqual([
				expect.objectContaining(BASE_SESSION),
				expect.objectContaining(pointer),
			]);
			vi.useFakeTimers();
			try {
				const cli = invokeWith('sessions:getBootstrap', { type: 'bridge', cli: true });
				const browser = invokeWith('sessions:getBootstrap', { type: 'bridge' });
				await vi.advanceTimersByTimeAsync(5_000);
				await expect(cli).resolves.toEqual([expect.objectContaining({ id: 's1' })]);
				await expect(browser).resolves.toEqual([
					expect.objectContaining({ id: 's1' }),
					expect.objectContaining(pointer),
				]);
			} finally {
				vi.useRealTimers();
			}
		});

		it('keeps station updates and their baselines in both browser projections only', async () => {
			const local = makeSession({ createdAt: 1 });
			const pointer = {
				...local,
				id: 'station-row',
				name: 'Station before',
				liftedTo: { peer: 'station', agentId: 'host-agent', at: 1, stationRemoteId: 'ssh-1' },
			};
			const stationUpdate = { ...pointer, name: 'Station after' };
			const localUpdate = { ...local, name: 'Local after' };
			mockSessionsStore.get.mockReturnValue([local, pointer]);
			await invoke('sessions:setMany', [stationUpdate, localUpdate]);

			expect(broadcastBridgeEvent).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				[
					{
						added: [],
						removedIds: [],
						updated: [expect.objectContaining(localUpdate), expect.objectContaining(stationUpdate)],
						baselines: [expect.objectContaining(local), expect.objectContaining(pointer)],
					},
				],
				[
					{
						added: [],
						removedIds: [],
						updated: [
							{ id: 's1', name: 'Local after' },
							{ id: 'station-row', name: 'Station after' },
						],
						baselines: [
							{ id: 's1', name: 'Session 1' },
							{ id: 'station-row', name: 'Station before' },
						],
					},
				],
				'browser'
			);
			expect(broadcastBridgeEvent).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				[
					{
						added: [],
						removedIds: [],
						updated: [expect.objectContaining(localUpdate)],
						baselines: [expect.objectContaining(local)],
					},
				],
				undefined,
				'cli'
			);
		});

		it('omits log-only updated sessions and baselines from bridge payload even when another session is added', async () => {
			const existing = makeSession({
				createdAt: 1,
				id: 'existing-agent',
				aiTabs: [{ id: 't1', state: 'idle', logs: [{ id: 'l1', text: 'before' }] }],
			});
			mockSessionsStore.get.mockReturnValue([existing]);
			await invoke('sessions:setMany', [
				{
					...existing,
					aiTabs: [
						{
							id: 't1',
							state: 'idle',
							logs: [
								{ id: 'l1', text: 'before' },
								{ id: 'l2', text: 'streamed-only' },
							],
						},
					],
				},
				makeSession({ id: 'brand-new' }),
			]);
			const payload = lastBridgePayload() as Record<string, unknown> | null;
			expect(payload).not.toBeNull();
			expect((payload?.added as Array<{ id: string }>).map((s) => s.id)).toEqual(['brand-new']);
			expect(payload?.updated).toBeUndefined();
			expect(payload?.baselines).toBeUndefined();
		});

		it('ships full projected records to standard bridge clients and sparse field-only deltas to sparse-capable bridge clients', async () => {
			const existing = makeSession({
				createdAt: 1,
				id: 'sparse-agent',
				name: 'Before',
				aiTabs: [
					{ id: 't1', state: 'idle', name: 'Heavy Tab', logs: [{ id: 'l1', text: 'saved' }] },
				],
			});
			mockSessionsStore.get.mockReturnValue([existing]);
			await invoke('sessions:setMany', [{ ...existing, name: 'After' }]);
			const lastCall = vi
				.mocked(broadcastBridgeEvent)
				.mock.calls.filter(([channel]) => channel === SESSION_LIFECYCLE_SYNC_CHANNEL)
				.at(-1)!;
			const fullPayload = (lastCall[1] as Array<Record<string, unknown>>)[0] as {
				updated?: Array<Record<string, unknown>>;
				baselines?: Array<Record<string, unknown>>;
			};
			const sparsePayload = (lastCall[2] as Array<Record<string, unknown>>)[0] as {
				updated?: Array<Record<string, unknown>>;
				baselines?: Array<Record<string, unknown>>;
			};
			// Standard/Federation/CLI bridge clients still receive full projected records with id/name/toolType
			expect(fullPayload.updated?.[0]).toMatchObject({
				id: 'sparse-agent',
				name: 'After',
				toolType: 'claude-code',
			});
			// Sparse-capable (`?sparseLifecycle=1`) clients receive only changed fields + baseline values
			expect(sparsePayload.updated).toEqual([{ id: 'sparse-agent', name: 'After' }]);
			expect(sparsePayload.baselines).toEqual([{ id: 'sparse-agent', name: 'Before' }]);
		});

		it('skips windows the recipient filter rejects (feature windows never listen)', async () => {
			const appWindow = makeWindow(7);
			const featureWindow = makeWindow(8);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([appWindow, featureWindow] as any);
			setSessionLifecycleRecipientFilter((win) => win !== (featureWindow as any));
			try {
				mockSessionsStore.get.mockReturnValue([]);
				await invoke('sessions:setMany', [makeSession({ id: 'new' })]);
				expect(appWindow.webContents.send).toHaveBeenCalledWith(
					SESSION_LIFECYCLE_SYNC_CHANNEL,
					expect.anything()
				);
				expect(featureWindow.webContents.send).not.toHaveBeenCalledWith(
					SESSION_LIFECYCLE_SYNC_CHANNEL,
					expect.anything()
				);
			} finally {
				setSessionLifecycleRecipientFilter(() => true);
			}
		});

		it('sends sparse updated/baselines deltas to peer desktop windows too', async () => {
			const sender = makeWindow(1);
			const peer = makeWindow(2);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([sender, peer] as any);
			const existing = makeSession({
				id: 'desktop-sparse',
				name: 'Before',
				aiTabs: [
					{ id: 't1', state: 'idle', name: 'Heavy Tab', logs: [{ id: 'l1', text: 'unchanged' }] },
				],
			});
			mockSessionsStore.get.mockReturnValue([existing]);
			await invokeWith('sessions:setMany', { sender: sender.webContents }, [
				{ ...existing, name: 'After' },
			]);
			expect(peer.webContents.send).toHaveBeenCalledWith(SESSION_LIFECYCLE_SYNC_CHANNEL, {
				added: [],
				removedIds: [],
				updated: [{ id: 'desktop-sparse', name: 'After' }],
				baselines: [{ id: 'desktop-sparse', name: 'Before' }],
			});
		});

		it('filters sessions:transcriptSync with the session lifecycle recipient filter', async () => {
			const sender = makeWindow(1);
			const appWindow = makeWindow(2);
			const featureWindow = makeWindow(3);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([
				sender,
				appWindow,
				featureWindow,
			] as any);
			setSessionLifecycleRecipientFilter((win) => win !== (featureWindow as any));
			try {
				const patch = {
					sessionId: 's1',
					tabId: 't1',
					field: 'logs',
					upserts: [],
					removedIds: [],
					orderIds: [],
				};
				await invokeWith('sessions:publishTranscript', { sender: sender.webContents }, patch);
				expect(appWindow.webContents.send).toHaveBeenCalledWith('sessions:transcriptSync', patch);
				expect(featureWindow.webContents.send).not.toHaveBeenCalledWith(
					'sessions:transcriptSync',
					expect.anything()
				);
			} finally {
				setSessionLifecycleRecipientFilter(() => true);
			}
		});

		it('tracks transcript subscriber activity across peer windows, web/bridge clients, and Pianola', async () => {
			const appWindow = makeWindow(10);
			(appWindow.webContents as any).once = vi.fn();
			const peerWindow = makeWindow(11);
			(peerWindow.webContents as any).once = vi.fn();
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([appWindow] as any);
			mockWebServer.getWebClientCount.mockReturnValue(0);
			mockSettingsStore.get.mockReturnValue(undefined);
			vi.mocked(hasBridgeSubscribers).mockReturnValue(false);

			try {
				await expect(
					invokeWith('sessions:hasTranscriptSubscribers', { sender: appWindow.webContents })
				).resolves.toBe(false);

				// Repeated queries from the same WebContents attach only ONE destroyed listener.
				await expect(
					invokeWith('sessions:hasTranscriptSubscribers', { sender: appWindow.webContents })
				).resolves.toBe(false);
				expect((appWindow.webContents as any).once).toHaveBeenCalledTimes(1);
				expect((appWindow.webContents as any).once).toHaveBeenCalledWith(
					'destroyed',
					expect.any(Function)
				);

				// Resumable bridge client counts as an active transcript subscriber even with 0 live sockets.
				vi.mocked(hasBridgeSubscribers).mockReturnValue(true);
				await expect(
					invokeWith('sessions:hasTranscriptSubscribers', { sender: appWindow.webContents })
				).resolves.toBe(true);
				vi.mocked(hasBridgeSubscribers).mockReturnValue(false);
				await expect(
					invokeWith('sessions:hasTranscriptSubscribers', { sender: appWindow.webContents })
				).resolves.toBe(false);

				// Opening a peer app window flips window 10 to active.
				appWindow.webContents.send.mockClear();
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([appWindow, peerWindow] as any);
				await expect(
					invokeWith('sessions:hasTranscriptSubscribers', { sender: peerWindow.webContents })
				).resolves.toBe(true);
				expect(appWindow.webContents.send).toHaveBeenCalledWith(
					'sessions:transcriptSubscribersChanged',
					true
				);

				// Turning Pianola on while single-window also flips active to true.
				appWindow.webContents.send.mockClear();
				vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([appWindow] as any);
				mockSettingsStore.get.mockImplementation((key: string) =>
					key === 'encoreFeatures' ? { pianola: false } : undefined
				);
				await invokeWith('settings:set', { sender: appWindow.webContents }, 'encoreFeatures', {
					pianola: false,
				});
				expect(appWindow.webContents.send).toHaveBeenCalledWith(
					'sessions:transcriptSubscribersChanged',
					false
				);

				appWindow.webContents.send.mockClear();
				mockSettingsStore.get.mockImplementation((key: string) =>
					key === 'encoreFeatures' ? { pianola: true } : undefined
				);
				await invokeWith('settings:set', { sender: appWindow.webContents }, 'encoreFeatures', {
					pianola: true,
				});
				expect(appWindow.webContents.send).toHaveBeenCalledWith(
					'sessions:transcriptSubscribersChanged',
					true
				);

				// Reconnecting a web client during replay grace (when hasBridgeSubscribers stays true)
				// coalesces rapid flaps via a 75ms debounce and still notifies on settled 1 -> 0 and 0 -> 1 transitions.
				vi.useFakeTimers();
				try {
					mockSettingsStore.get.mockReturnValue(undefined);
					vi.mocked(hasBridgeSubscribers).mockReturnValue(true);
					mockWebServer.getWebClientCount.mockReturnValue(1);
					appWindow.webContents.send.mockClear();
					for (const listener of bridgeConnectedClientsListeners) listener(true);
					expect(appWindow.webContents.send).not.toHaveBeenCalled();
					vi.advanceTimersByTime(75);
					expect(appWindow.webContents.send).toHaveBeenCalledWith(
						'sessions:transcriptSubscribersChanged',
						true
					);

					// Rapid mobile sleep/wake flap (1 -> 0 -> 1 within <75ms) coalesces with zero storm.
					appWindow.webContents.send.mockClear();
					mockWebServer.getWebClientCount.mockReturnValue(0);
					for (const listener of bridgeConnectedClientsListeners) listener(false);
					vi.advanceTimersByTime(30);
					mockWebServer.getWebClientCount.mockReturnValue(1);
					for (const listener of bridgeConnectedClientsListeners) listener(true);
					vi.advanceTimersByTime(75);
					expect(appWindow.webContents.send).not.toHaveBeenCalled();

					// Settled 1 -> 0 transition fires once after 75ms.
					appWindow.webContents.send.mockClear();
					mockWebServer.getWebClientCount.mockReturnValue(0);
					for (const listener of bridgeConnectedClientsListeners) listener(false);
					vi.advanceTimersByTime(74);
					expect(appWindow.webContents.send).not.toHaveBeenCalled();
					vi.advanceTimersByTime(1);
					expect(appWindow.webContents.send).toHaveBeenCalledTimes(1);
					expect(appWindow.webContents.send).toHaveBeenCalledWith(
						'sessions:transcriptSubscribersChanged',
						true
					);

					// Settled 0 -> 1 transition fires once after 75ms.
					appWindow.webContents.send.mockClear();
					mockWebServer.getWebClientCount.mockReturnValue(1);
					for (const listener of bridgeConnectedClientsListeners) listener(true);
					vi.advanceTimersByTime(75);
					expect(appWindow.webContents.send).toHaveBeenCalledTimes(1);
					expect(appWindow.webContents.send).toHaveBeenCalledWith(
						'sessions:transcriptSubscribersChanged',
						true
					);
				} finally {
					vi.useRealTimers();
				}
			} finally {
				vi.mocked(hasBridgeSubscribers).mockReturnValue(true);
			}
		});

		it('notifies renderers when hasNonBridgeClients flips while overall connected web clients stay > 0', async () => {
			vi.useFakeTimers();
			const appWindow = makeWindow(12);
			(appWindow.webContents as any).once = vi.fn();
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([appWindow] as any);
			mockSettingsStore.get.mockReturnValue(undefined);
			vi.mocked(hasBridgeSubscribers).mockReturnValue(true);
			let nonBridge = false;
			(mockWebServer as any).hasNonBridgeClients = vi.fn(() => nonBridge);
			mockWebServer.getWebClientCount.mockReturnValue(1);

			try {
				// Register renderer while only a bridge client is connected (hasNonBridgeClients === false).
				await expect(
					invokeWith('sessions:hasTranscriptSubscribers', { sender: appWindow.webContents })
				).resolves.toBe(true);

				// First legacy/CLI client joins (total clients 1 -> 2, hasNonBridgeClients false -> true).
				appWindow.webContents.send.mockClear();
				nonBridge = true;
				mockWebServer.getWebClientCount.mockReturnValue(2);
				vi.advanceTimersByTime(5_000);
				expect(appWindow.webContents.send).toHaveBeenCalledWith(
					'sessions:transcriptSubscribersChanged',
					true
				);

				// Steady state (still true) does not re-emit.
				appWindow.webContents.send.mockClear();
				vi.advanceTimersByTime(5_000);
				expect(appWindow.webContents.send).not.toHaveBeenCalled();

				// Last legacy/CLI client disconnects while bridge client stays connected (true -> false).
				nonBridge = false;
				mockWebServer.getWebClientCount.mockReturnValue(1);
				vi.advanceTimersByTime(5_000);
				expect(appWindow.webContents.send).toHaveBeenCalledWith(
					'sessions:transcriptSubscribersChanged',
					true
				);
			} finally {
				delete (mockWebServer as any).hasNonBridgeClients;
				vi.mocked(hasBridgeSubscribers).mockReturnValue(true);
				vi.useRealTimers();
			}
		});

		it('tells peers about an agent another client just closed', async () => {
			mockSessionsStore.get.mockReturnValue([makeSession()]);
			await invoke('sessions:setMany', [], ['s1']);
			expect(lastBridgePayload()).toEqual({ added: [], removedIds: ['s1'] });
		});

		it('reaches every window except the one that wrote', async () => {
			const sender = makeWindow(1);
			const peer = makeWindow(2);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([sender, peer] as any);
			mockSessionsStore.get.mockReturnValue([makeSession()]);
			await invokeWith('sessions:setMany', { sender: sender.webContents }, [], ['s1']);
			expect(sender.webContents.send).not.toHaveBeenCalled();
			expect(peer.webContents.send).toHaveBeenCalledWith(SESSION_LIFECYCLE_SYNC_CHANNEL, {
				added: [],
				removedIds: ['s1'],
			});
		});

		it('survives a bridge call that carries no sender', async () => {
			const peer = makeWindow(7);
			vi.mocked(BrowserWindow.getAllWindows).mockReturnValue([peer] as any);
			mockSessionsStore.get.mockReturnValue([makeSession()]);
			// The web bridge dispatches with a synthetic event that has no `sender`.
			await invokeWith('sessions:setMany', { senderFrame: null }, [], ['s1']);
			expect(peer.webContents.send).toHaveBeenCalledWith(
				SESSION_LIFECYCLE_SYNC_CHANNEL,
				expect.objectContaining({ removedIds: ['s1'] })
			);
		});

		it.each([
			{
				label: 'refuses to re-add an agent a peer closed moments ago',
				channel: 'sessions:setMany',
				advanceMs: 0,
			},
			{
				label: 'keeps refusing a resurrection long after the close',
				channel: 'sessions:setMany',
				advanceMs: 6 * 60 * 60 * 1000,
			},
			{
				label: 'blocks a resurrection arriving through the bootstrap setAll path too',
				channel: 'sessions:setAll',
				advanceMs: 0,
			},
		])('$label', async ({ channel, advanceMs }) => {
			if (advanceMs > 0) vi.useFakeTimers();
			try {
				mockSessionsStore.get.mockReturnValue([makeSession()]);
				await invoke('sessions:setMany', [], ['s1']);
				if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
				mockSessionsStore.get.mockReturnValue([]);
				await saveViaChannel(channel, {}, [makeSession()]);
				expect(lastSavedSessions()).toEqual([]);
			} finally {
				if (advanceMs > 0) vi.useRealTimers();
			}
		});

		it('still accepts updates for an agent that is legitimately live', async () => {
			mockSessionsStore.get.mockReturnValue([makeSession({ id: 'other' })]);
			await invoke('sessions:setMany', [], ['s1']);
			// 's1' was never stored, so nothing was tombstoned and a later write
			// naming it is an ordinary add, not a resurrection.
			mockSessionsStore.get.mockReturnValue([makeSession({ id: 'other' })]);
			await invoke('sessions:setMany', [makeSession()], []);
			expect(lastSavedSessions().map((s) => s.id)).toEqual(['other', 's1']);
		});

		it("preserves agents omitted from one client's opening snapshot", async () => {
			// A client that loaded before a peer created an agent has no idea it
			// exists; treating its absence as a close would delete a live agent.
			mockSessionsStore.get.mockReturnValue([
				makeSession({ id: 's1' }),
				makeSession({ id: 'created-elsewhere' }),
			]);
			await invoke('sessions:setAll', [makeSession({ id: 's1' })]);
			expect(lastSavedSessions().map((s) => s.id)).toEqual(['s1', 'created-elsewhere']);
			expect(lastBridgePayload()).toBeNull();
		});

		it('reports agents a bootstrap snapshot introduces', async () => {
			mockSessionsStore.get.mockReturnValue([]);
			await invoke('sessions:setAll', [makeSession({ id: 'fresh' })]);
			expect(lastBridgePayload()).toEqual({
				added: [expect.objectContaining({ id: 'fresh' })],
				removedIds: [],
			});
		});
	});

	// The desktop owns the AI tab inventory. A web-desktop client mirrors it, so
	// its copy is never newer than the store - and after a long mobile suspend it
	// can be hours older (issue #1985). A bridge write carries the state the
	// browser observed, and only the fields it changed since then land.
	describe('web-desktop writes keep the stored AI tab inventory', () => {
		const bridgeEvent = { type: 'bridge', senderFrame: null } as any;
		const storedAgent = makeSession({
			name: 'Agent',
			aiTabs: [
				{ id: 'old', name: 'Renamed on desktop', logs: [] },
				{ id: 'opened-while-away', name: 'New tab', logs: [] },
			],
		});
		// What the browser saw before it was suspended.
		const observedByBrowser = {
			...storedAgent,
			aiTabs: [{ id: 'old', name: null, logs: [] }],
		};
		const staleBrowserCopy = { ...observedByBrowser, name: 'Agent renamed in browser' };
		const tabsOf = (session: any) =>
			session.aiTabs.map((tab: { id: string; name: string | null }) => [tab.id, tab.name]);

		it.each(['sessions:setMany', 'sessions:setAll'])(
			'%s from a resumed browser cannot close or rename desktop tabs',
			async (channel) => {
				mockSessionsStore.get.mockReturnValue([storedAgent]);
				await saveViaChannel(channel, bridgeEvent, [staleBrowserCopy], [observedByBrowser]);
				const [saved] = lastSavedSessions();
				expect(tabsOf(saved)).toEqual([
					['old', 'Renamed on desktop'],
					['opened-while-away', 'New tab'],
				]);
				// The rest of the browser's write still lands.
				expect(saved.name).toBe('Agent renamed in browser');
			}
		);

		it.each([
			{
				label: 'keeps the browser tabs of an agent the store does not hold yet',
				initial: [],
				event: bridgeEvent,
			},
			{
				label: 'still lets a desktop window rewrite its own tabs',
				initial: [storedAgent],
				event: {},
			},
		])('$label', async ({ initial, event }) => {
			mockSessionsStore.get.mockReturnValue(initial);
			await invokeWith('sessions:setMany', event, [staleBrowserCopy], []);
			expect(tabsOf(lastSavedSessions()[0])).toEqual([['old', null]]);
		});
	});

	describe('groups:getAll', () => {
		it.each([
			{
				label: 'should load groups from store',
				groups: [
					{ id: 'group-1', name: 'Group 1' },
					{ id: 'group-2', name: 'Group 2' },
				],
			},
			{
				label: 'should return empty array for missing groups',
				groups: [],
			},
		])('$label', async ({ groups }) => {
			mockGroupsStore.get.mockReturnValue(groups);
			const result = await invoke('groups:getAll');
			expect(mockGroupsStore.get).toHaveBeenCalledWith('groups', []);
			expect(result).toEqual(groups);
		});
	});

	describe('groups:setAll', () => {
		it('orders recovery reads after an accepted group deletion awaiting its backup', async () => {
			const original = [{ id: 'last', name: 'Last group', emoji: 'G', collapsed: false }];
			backGroupsStore(original);
			let release!: () => void;
			let started!: () => void;
			const backingUp = new Promise<void>((resolve) => {
				started = resolve;
			});
			backupGroupsBeforeWipeMock.mockImplementationOnce(() => {
				started();
				return new Promise<void>((resolve) => {
					release = resolve;
				});
			});
			const accepted = invoke('groups:setAll', [], original);
			await backingUp;
			let readSettled = false;
			const recovery = invoke('groups:getAll').then((value: unknown) => {
				readSettled = true;
				return value;
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(readSettled).toBe(false);
			} finally {
				release();
				await accepted;
			}
			expect(await recovery).toEqual([]);
		});

		it('merges concurrent fields and preserves groups the writer never saw', async () => {
			const baseline = [{ id: 'base', name: 'Original', emoji: 'A', collapsed: false }];
			const store = backGroupsStore(baseline);
			expect(
				await invoke(
					'groups:setAll',
					[...baseline, { id: 'peer', name: 'Peer', emoji: 'P', collapsed: false }],
					baseline
				)
			).toBe(true);
			await Promise.all([
				invoke('groups:setAll', [{ ...baseline[0], emoji: 'B' }], baseline),
				invoke('groups:setAll', [{ ...baseline[0], name: 'Renamed' }], baseline),
			]);
			expect(store.get()).toEqual([
				{ id: 'base', name: 'Renamed', emoji: 'B', collapsed: false },
				{ id: 'peer', name: 'Peer', emoji: 'P', collapsed: false },
			]);
		});

		it('deletes only observed groups, promotes children, and does not resurrect peer deletions', async () => {
			const root = { id: 'root', name: 'Root', emoji: 'R', collapsed: false };
			const child = {
				id: 'child',
				name: 'Child',
				emoji: 'C',
				collapsed: false,
				parentGroupId: 'root',
			};
			const store = backGroupsStore([root, child]);
			await invoke('groups:setAll', [], [root]);
			expect(store.get()).toEqual([{ id: 'child', name: 'Child', emoji: 'C', collapsed: false }]);
			await invoke('groups:setAll', [{ ...root, name: 'Stale rename' }], [root]);
			expect(store.get()).toEqual([{ id: 'child', name: 'Child', emoji: 'C', collapsed: false }]);
		});

		it('refuses writes without a baseline and reports disk failure', async () => {
			expect(await invoke('groups:setAll', [])).toBe(false);
			expect(mockGroupsStore.set).not.toHaveBeenCalled();
			mockGroupsStore.set.mockImplementation(() => {
				throw errnoError('Disk full', 'ENOSPC');
			});
			expect(
				await invoke('groups:setAll', [{ id: 'g1', name: 'G1', emoji: 'G', collapsed: false }], [])
			).toBe(false);
		});
	});

	describe('cli:getActivity', () => {
		it('should return activities from CLI activity file', async () => {
			const mockActivities = [
				{ sessionId: 'session-1', action: 'started', timestamp: Date.now() },
				{ sessionId: 'session-2', action: 'completed', timestamp: Date.now() },
			];
			vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ activities: mockActivities }));
			const result = await invoke('cli:getActivity');
			expect(app.getPath).toHaveBeenCalledWith('userData');
			expect(fs.readFile).toHaveBeenCalledWith(
				path.join('/mock/user/data', 'cli-activity.json'),
				'utf-8'
			);
			expect(result).toEqual(mockActivities);
		});

		it.each([
			{
				label: 'should return empty array when file does not exist',
				setup: () =>
					vi
						.mocked(fs.readFile)
						.mockRejectedValue(errnoError('ENOENT: no such file or directory', 'ENOENT')),
			},
			{
				label: 'should return empty array for corrupted JSON',
				setup: () => vi.mocked(fs.readFile).mockResolvedValue('not valid json'),
			},
			{
				label: 'should return empty array when activities property is missing',
				setup: () => vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({})),
			},
			{
				label: 'should return empty array for empty activities',
				setup: () => vi.mocked(fs.readFile).mockResolvedValue(JSON.stringify({ activities: [] })),
			},
		])('$label', async ({ setup }) => {
			setup();
			expect(await invoke('cli:getActivity')).toEqual([]);
		});
	});

	describe('multi-client observed writes', () => {
		it.each(['sessions:setMany', 'sessions:setAll'])(
			'keeps an ended turn clear when a stale web transcript is saved after it (%s)',
			async (channel) => {
				const store = backSessionsStore([], '');
				const session = (logs: LogEntry[]): StoredSession => ({
					id: 'shared',
					name: 'Agent',
					toolType: 'codex',
					cwd: '/host',
					aiTabs: [{ id: 'tab', showThinking: 'on', logs }],
				});
				const user: LogEntry = { id: 'prompt', source: 'user', text: 'Work', timestamp: 1 };
				const tool: LogEntry = { id: 'tool', source: 'tool', text: 'Read', timestamp: 2 };
				const thinking: LogEntry = {
					id: 'thinking',
					source: 'thinking',
					text: 'Working',
					timestamp: 3,
				};
				const running = session([user, tool, thinking]);
				expect(await saveViaChannel(channel, {}, [running], [])).toBe(true);
				const [browserBaseline] = await invoke('sessions:getBootstrap');
				expect(browserBaseline.aiTabs[0].logs).toEqual([]);

				const reply: LogEntry = { id: 'reply', source: 'stdout', text: 'Done', timestamp: 4 };
				const ended = session(
					cleanupExitedTabLogs([user, tool, thinking, reply], 'tab', { showThinking: 'on' })
				);
				expect(await saveViaChannel(channel, {}, [ended], [running])).toBe(true);
				expect(store.get()[0].aiTabs[0].logs.map((log: LogEntry) => log.id)).toEqual([
					'prompt',
					'tool',
					'reply',
				]);
				expect(store.get()[0].aiTabs[0].logs[2].turnEnded).toBe(true);

				// A browser's first hydrated snapshot can still hold cards that the owner
				// has since cleared. Its baseline is the metadata-only bootstrap record.
				expect(
					await saveViaChannel(
						channel,
						{ type: 'bridge' },
						[{ ...running, name: 'Renamed' }],
						[browserBaseline]
					)
				).toBe(true);
				expect(store.get()[0].name).toBe('Renamed');
				expect(store.get()[0].aiTabs[0].logs.map((log: LogEntry) => log.id)).toEqual([
					'prompt',
					'tool',
					'reply',
				]);
			}
		);

		it('repairs a saved non-sticky turn without changing sticky or following activity', async () => {
			const logs = [
				{ id: 'prompt', source: 'user', timestamp: 10 },
				{ id: 'legitimate-tool', source: 'tool', timestamp: 20 },
				{ id: 'reply', source: 'stdout', timestamp: 50, turnEnded: true },
				{ id: 'resent-tool', source: 'tool', timestamp: 40 },
				{ id: 'resent-thinking', source: 'thinking', timestamp: 30 },
				{ id: 'next-prompt', source: 'user', timestamp: 60 },
				{ id: 'next-tool', source: 'tool', timestamp: 70 },
				{ id: 'next-answer', source: 'stdout', timestamp: 80 },
				{ id: 'next-thinking', source: 'thinking', timestamp: 90 },
			];
			mockSessionsStore.get.mockReturnValue([
				{
					id: 'agent',
					aiTabs: [
						{ id: 'non-sticky', showThinking: 'on', logs },
						{ id: 'sticky', showThinking: 'sticky', logs },
					],
				},
			]);

			const [restored] = await invoke('sessions:getAll');
			expect(restored.aiTabs[0].logs).toEqual(logs.filter((log) => !log.id.startsWith('resent-')));
			expect(restored.aiTabs[1].logs).toEqual(logs);
		});

		it.each(['sessions:setMany', 'sessions:setAll'])(
			'clears a sent image whose baseline still holds it inline (%s)',
			async (channel) => {
				// The renderer keeps the pasted image as a data URL; disk holds its ref.
				configureImageStore(path.join(os.tmpdir(), `maestro-image-store-${process.pid}`));
				const pasted = 'data:image/png;base64,iVBORw0KGgo=';
				const drafted = {
					id: 'shared',
					name: 'Agent',
					toolType: 'claude-code',
					cwd: '/host',
					aiTabs: [{ id: 'one', logs: [], inputValue: 'look', stagedImages: [pasted] }],
					executionQueue: [{ id: 'queued', type: 'message', text: 'look', images: [pasted] }],
				};
				const store = backSessionsStore([], '');

				try {
					await saveViaChannel(channel, {}, [drafted], []);
					expect(store.get()[0].aiTabs[0].stagedImages?.[0]).toMatch(/^maestro-image:\/\//);

					const sent = {
						...drafted,
						aiTabs: [
							{
								id: 'one',
								logs: [{ id: 'user', text: 'look', images: [pasted] }],
								inputValue: '',
								stagedImages: [],
							},
						],
						executionQueue: [],
					};
					await saveViaChannel(channel, {}, [sent], [drafted]);
					expect(store.get()[0].aiTabs[0].stagedImages).toEqual([]);
					expect(store.get()[0].executionQueue).toEqual([]);
				} finally {
					__resetImageStoreCacheForTests();
				}
			}
		);

		it('broadcasts merged host state instead of stale fields from a remote save', async () => {
			const baseline = {
				id: 'shared',
				name: 'Before',
				toolType: 'claude-code',
				cwd: path.join('synthetic', 'before'),
				state: 'idle',
				inputMode: 'ai',
			};
			mockSessionsStore.get.mockReturnValue([{ ...baseline, name: 'Host renamed', state: 'busy' }]);
			mockWebServer.getWebClientCount.mockReturnValue(1);
			const cwd = path.join('synthetic', 'after');
			await invokeWith(
				'sessions:setMany',
				{ type: 'bridge' },
				[{ ...baseline, name: 'Stale client rename', inputMode: 'terminal', cwd }],
				[],
				[baseline]
			);
			const persisted = mockSessionsStore.set.mock.calls.find(([key]) => key === 'sessions')![1][0];
			expect(persisted).toMatchObject({
				name: 'Host renamed',
				// The turn state rests on disk; the client still hears the live one below.
				state: 'idle',
				inputMode: 'ai',
				cwd,
			});
			expect(mockWebServer.broadcastSessionStateChange).toHaveBeenCalledWith(
				'shared',
				'busy',
				expect.objectContaining({ name: 'Host renamed', inputMode: 'ai', cwd })
			);
		});

		it.each(['sessions:setMany', 'sessions:setAll'])(
			'retains host transcript, new tabs, consumed queue and read-state across stale %s',
			async (channel) => {
				const baseline = {
					id: 'shared',
					name: 'Before',
					toolType: 'claude-code',
					cwd: '/host',
					activeTabId: 'one',
					aiTabs: [
						{
							id: 'one',
							state: 'idle',
							logs: [{ id: 'log', text: 'old' }],
							hasUnread: true,
							inputValue: 'host draft',
						},
					],
					executionQueue: [{ id: 'accepted', type: 'message', text: 'already running' }],
				};
				const store = backSessionsStore(
					[
						{
							...baseline,
							aiTabs: [
								{
									...baseline.aiTabs[0],
									logs: [
										{ id: 'log', text: 'finished' },
										{ id: 'reply', text: 'host response' },
									],
									hasUnread: false,
								},
								{ id: 'host-new-tab', state: 'idle', logs: [] },
							],
							executionQueue: [],
						},
					],
					'host-focus'
				);
				const stale = {
					...baseline,
					name: 'Renamed remotely',
					activeTabId: 'other',
					aiTabs: [{ ...baseline.aiTabs[0], inputValue: 'client draft' }],
				};
				await saveViaChannel(channel, { type: 'bridge' }, [stale], [baseline]);
				expect(store.get()[0].name).toBe('Renamed remotely');
				expect(store.get()[0].executionQueue).toEqual([]);
				expect(store.get()[0].activeTabId).toBe('one');
				expect(store.get()[0].aiTabs).toEqual([
					{
						...baseline.aiTabs[0],
						logs: [
							{ id: 'log', text: 'finished' },
							{ id: 'reply', text: 'host response' },
						],
						hasUnread: false,
					},
					{ id: 'host-new-tab', state: 'idle', logs: [] },
				]);
			}
		);

		it('merges simultaneous queue additions without resurrecting a consumed item or closed tab', async () => {
			const baseline = {
				id: 'shared',
				name: 'Agent',
				toolType: 'claude-code',
				cwd: '/host',
				aiTabs: [
					{ id: 'closed', logs: [] },
					{ id: 'open', logs: [] },
				],
				executionQueue: [{ id: 'consumed', type: 'message' }],
			};
			const store = backSessionsStore([
				{
					...baseline,
					aiTabs: [baseline.aiTabs[1]],
					executionQueue: [{ id: 'host-item', type: 'message' }],
				},
			]);
			await invokeWith(
				'sessions:setMany',
				{ type: 'bridge' },
				[
					{
						...baseline,
						executionQueue: [...baseline.executionQueue, { id: 'client-item', type: 'message' }],
					},
				],
				[],
				[baseline]
			);
			expect(store.get()[0].executionQueue.map((item: { id: string }) => item.id)).toEqual([
				'host-item',
				'client-item',
			]);
			expect(store.get()[0].aiTabs.map((tab: { id: string }) => tab.id)).toEqual(['open']);
		});

		it('does not erase host-only credentials omitted from masked bootstrap and save', async () => {
			const baseline = { id: 'shared', name: 'Before', toolType: 'claude-code', cwd: '/host' };
			mockSessionsStore.get.mockReturnValue([
				{ ...baseline, customEnvVars: { API_KEY: 'host-only' }, remoteEnv: { TOKEN: 'private' } },
			]);
			await invokeWith(
				'sessions:setMany',
				{ type: 'bridge' },
				[{ ...baseline, name: 'After' }],
				[],
				[baseline]
			);
			const persisted = mockSessionsStore.set.mock.calls.find(([key]) => key === 'sessions')![1][0];
			expect(persisted).toMatchObject({
				name: 'After',
				customEnvVars: { API_KEY: 'host-only' },
				remoteEnv: { TOKEN: 'private' },
			});
		});

		it('remote navigation never replaces the host pointer', async () => {
			await invoke('sessions:setActiveSessionId', 'host-agent');
			await invokeWith('sessions:setActiveSessionId', { type: 'bridge' }, 'remote-agent');
			expect(await invoke('sessions:getActiveSessionId')).toBe('host-agent');
		});

		it('handles sparse remote save rescheduling a snoozed AI tab alongside a log update on another tab', async () => {
			const stored = {
				id: 'shared-snooze',
				name: 'Agent',
				toolType: 'claude-code',
				cwd: '/host',
				aiTabs: [
					{
						id: 'tab-open',
						logs: [{ id: 'h1', timestamp: 100, source: 'ai', text: 'hello' }],
					},
				],
				snoozedTabs: [
					{
						id: 'snz-1',
						type: 'ai',
						wakeAt: 1000,
						tab: {
							id: 'tab-snoozed',
							name: 'Snoozed Tab',
							logs: [{ id: 's1', timestamp: 50, source: 'ai', text: 'kept' }],
						},
					},
				],
			};
			const store = backSessionsStore([stored]);
			const sparseUpdate = {
				id: 'shared-snooze',
				aiTabs: [
					{
						id: 'tab-open',
						logs: [
							{ id: 'h1', timestamp: 100, source: 'ai', text: 'hello' },
							{ id: 'cmd-1', timestamp: 200, source: 'user', shellCommand: '!ls' },
						],
						__sparseRow: true,
					},
				],
				snoozedTabs: [
					{
						id: 'snz-1',
						type: 'ai',
						wakeAt: 5000,
						__sparseRow: true,
					},
				],
			};
			const sparseBaseline = {
				id: 'shared-snooze',
				aiTabs: [
					{
						id: 'tab-open',
						logs: [{ id: 'h1', timestamp: 100, source: 'ai', text: 'hello' }],
						__sparseRow: true,
					},
				],
				snoozedTabs: [
					{
						id: 'snz-1',
						type: 'ai',
						wakeAt: 1000,
						__sparseRow: true,
					},
				],
			};

			await invokeWith(
				'sessions:setMany',
				{ type: 'bridge' },
				[sparseUpdate],
				[],
				[sparseBaseline]
			);

			const persisted = store.get()[0];
			expect(persisted.snoozedTabs).toEqual([
				{
					id: 'snz-1',
					type: 'ai',
					wakeAt: 5000,
					tab: {
						id: 'tab-snoozed',
						name: 'Snoozed Tab',
						logs: [{ id: 's1', timestamp: 50, source: 'ai', text: 'kept' }],
					},
				},
			]);
			expect(persisted.aiTabs[0].logs.map((l: { id: string }) => l.id)).toEqual(['h1', 'cmd-1']);
		});

		it('preserves first imported transcript in a sparse remote save when agentSessionId is already bound on host', async () => {
			const stored = {
				id: 'bound-import',
				name: 'Agent',
				toolType: 'claude-code',
				cwd: '/host',
				aiTabs: [{ id: 'tab-1', agentSessionId: 'ext-cli-99', logs: [] }],
			};
			const store = backSessionsStore([stored]);
			const importedLogs = [
				{ id: 'imp-1', timestamp: 100, source: 'user', text: 'imported prompt' },
				{ id: 'imp-2', timestamp: 200, source: 'ai', text: 'imported reply' },
			];
			const sparseUpdate = {
				id: 'bound-import',
				aiTabs: [{ id: 'tab-1', logs: importedLogs, __sparseRow: true }],
			};
			const sparseBaseline = {
				id: 'bound-import',
				aiTabs: [{ id: 'tab-1', logs: [], __sparseRow: true }],
			};

			await invokeWith(
				'sessions:setMany',
				{ type: 'bridge' },
				[sparseUpdate],
				[],
				[sparseBaseline]
			);

			expect(store.get()[0].aiTabs[0].logs).toEqual(importedLogs);
			expect(store.get()[0].aiTabs[0].agentSessionId).toBe('ext-cli-99');
		});
	});
});
