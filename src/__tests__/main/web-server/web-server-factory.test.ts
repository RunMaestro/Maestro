/**
 * @file web-server-factory.test.ts
 * @description Unit tests for web server factory with dependency injection.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ipcMain, type BrowserWindow, type WebContents } from 'electron';
import { AGENT_CREATION_REPLY_MS } from '../../../shared/agentConstants';
import { nativeCurrentTurns } from '../../../main/pianola/current-turn';
import { AgentRunCaptureService } from '../../../main/agent-run/capture-service';
import { REMOTE_COMMAND_CLAIM_CHANNEL } from '../../../shared/remoteCommandReceipt';

// `ipcMain.handle` handlers by channel. Kept outside the mock's call log
// because the remote command claim handler registers once per module, and
// `clearAllMocks` would forget it after the first test.
const ipcHandlers = vi.hoisted(
	() => new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
);

// Mock electron
vi.mock('electron', async () =>
	(await import('../../helpers/mockElectron')).createMockElectron({
		ipcMain: {
			handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
				ipcHandlers.set(channel, handler);
			},
		},
		app: {
			getPath: vi.fn().mockReturnValue('/tmp/userData'),
			getVersion: vi.fn().mockReturnValue('0.16.17'),
		},
	})
);

// Mock WebServer - Proxy-based stub that records callbacks registered via
// registerCallbacks() and lazily memoizes vi.fn() stubs for non-registry methods.
vi.mock('../../../main/web-server/WebServer', () => {
	class MockWebServer {
		port: number;
		securityToken: string | undefined;
		options: { lanAccess?: boolean } | undefined;
		callbacks: Record<string, unknown> = {};
		registerCallbacks = vi.fn((partial: Record<string, unknown>) => {
			Object.assign(this.callbacks, partial);
		});

		constructor(port: number, securityToken?: string, options?: { lanAccess?: boolean }) {
			this.port = port;
			this.securityToken = securityToken;
			this.options = options;
			const methods = new Map<string | symbol, ReturnType<typeof vi.fn>>();
			return new Proxy(this, {
				get(target, prop, receiver) {
					if (prop in target) return Reflect.get(target, prop, receiver);
					let fn = methods.get(prop);
					if (!fn) {
						fn = vi.fn();
						methods.set(prop, fn);
					}
					return fn;
				},
			});
		}
	}
	return { WebServer: MockWebServer };
});

function getCallback<T = (...args: any[]) => any>(server: unknown, key: string): T {
	return (server as { callbacks: Record<string, unknown> }).callbacks[key] as T;
}

// Mock themes
// Mock the tunnel manager: the factory reads its URL for the origin policy.
vi.mock('../../../main/tunnel-manager', () => ({
	tunnelManager: {
		getStatus: vi.fn().mockReturnValue({ isRunning: false, url: null, error: null }),
		onEstablished: vi.fn(() => () => {}),
		onStateChanged: vi.fn(() => () => {}),
	},
}));

vi.mock('../../../main/themes', () => ({
	getThemeById: vi.fn().mockReturnValue({ id: 'dracula', name: 'Dracula' }),
}));

// Mock history manager
vi.mock('../../../main/history-manager', () => ({
	getHistoryManager: vi.fn().mockReturnValue({
		getEntries: vi.fn().mockReturnValue([]),
		getEntriesByProjectPath: vi.fn().mockReturnValue([]),
		getAllEntries: vi.fn().mockReturnValue([]),
	}),
}));

// Mock marketplace-service so the import callback path is testable without
// hitting GitHub / the local cache. Each test that exercises the callback
// can override the per-fn return values.
vi.mock('../../../main/services/marketplace-service', () => ({
	getMarketplaceManifest: vi.fn(),
	refreshMarketplaceManifest: vi.fn(),
	getMarketplaceDocument: vi.fn(),
	getMarketplaceReadme: vi.fn(),
	importMarketplacePlaybook: vi.fn(),
}));

// Mock Sentry - captureException is called from the import callback's
// failure branch.

vi.mock('../../../shared/cli-activity', () => ({
	isSessionBusyWithCli: vi.fn().mockReturnValue(false),
	getSessionIdsBusyWithCli: vi.fn(() => new Set<string>()),
}));

vi.mock('../../../main/group-chat/group-chat-queue', () => ({
	steerQueuedItem: vi.fn().mockResolvedValue({ outcome: 'delivered', targets: ['Moderator'] }),
	steerNewMessage: vi.fn().mockResolvedValue({ outcome: 'refused', verdict: 'refused' }),
	editQueuedItem: vi
		.fn()
		.mockResolvedValue({ state: { items: [], paused: false }, outcome: 'saved' }),
}));

vi.mock('../../../main/group-chat/group-chat-workflow', () => ({
	runDesktopGroupChatWorkflowAction: vi.fn().mockResolvedValue({ ok: true, run: null }),
}));

import {
	createWebServerFactory,
	type WebServerFactoryDependencies,
} from '../../../main/web-server/web-server-factory';
import { tunnelManager } from '../../../main/tunnel-manager';
import { buildWebSettingsSnapshot } from '../../../main/web-server/web-settings-snapshot';
import { getThemeById } from '../../../main/themes';
import { parseConsultAgentResult } from '../../../main/web-server/callbacks/commandCallbacks';
import { getHistoryManager } from '../../../main/history-manager';
import { logger } from '../../../main/utils/logger';
import { importMarketplacePlaybook } from '../../../main/services/marketplace-service';
import {
	applyMovementHtmlPayload,
	clearConcertoHtmlDocumentsForTests,
	getConcertoHtmlDocumentRevision,
} from '../../../main/concerto-html';
import { getSessionIdsBusyWithCli } from '../../../shared/cli-activity';
import {
	editQueuedItem,
	steerNewMessage,
	steerQueuedItem,
} from '../../../main/group-chat/group-chat-queue';
import { runDesktopGroupChatWorkflowAction } from '../../../main/group-chat/group-chat-workflow';
import {
	getAutoRunStateTracker,
	resetAutoRunStateTracker,
} from '../../../main/autorun/autorun-state-tracker';
import {
	pianolaScopeSnapshotFromDesktop,
	runPianolaScopeCycle,
} from '../../../shared/pianola/pianola-scope-cycle';

describe('web-server/web-server-factory', () => {
	it('retains the captured consult provider in the renderer reply', () => {
		expect(
			parseConsultAgentResult({
				success: true,
				answer: 'reply',
				targetToolType: 'codex',
				targetTabId: 'consult',
			})
		).toMatchObject({ success: true, targetToolType: 'codex', targetTabId: 'consult' });
		expect(
			parseConsultAgentResult({ success: true, targetToolType: 5 }).targetToolType
		).toBeUndefined();
	});
	let mockSettingsStore: WebServerFactoryDependencies['settingsStore'];
	let mockSessionsStore: WebServerFactoryDependencies['sessionsStore'];
	let mockGroupsStore: WebServerFactoryDependencies['groupsStore'];
	let mockMainWindow: Partial<BrowserWindow>;
	let mockWebContents: Partial<WebContents>;
	let mockProcessManager: {
		write: ReturnType<typeof vi.fn>;
		get: ReturnType<typeof vi.fn>;
		getAll: ReturnType<typeof vi.fn>;
	};
	let deps: WebServerFactoryDependencies;

	beforeEach(() => {
		vi.clearAllMocks();
		clearConcertoHtmlDocumentsForTests();
		resetAutoRunStateTracker();
		vi.mocked(getSessionIdsBusyWithCli).mockReturnValue(new Set<string>());

		mockSettingsStore = {
			get: vi.fn((key: string, defaultValue?: any) => {
				const values: Record<string, any> = {
					webInterfaceUseCustomPort: false,
					webInterfaceCustomPort: 8080,
					persistentWebLink: false,
					webAuthToken: null,
					activeThemeId: 'dracula',
					customAICommands: [],
				};
				return values[key] ?? defaultValue;
			}),
			set: vi.fn(),
		};

		mockSessionsStore = {
			get: vi.fn((key: string, defaultValue?: any) => {
				if (key === 'sessions') {
					return [
						{
							id: 'session-1',
							name: 'Test Session',
							toolType: 'claude-code',
							state: 'idle',
							inputMode: 'ai',
							cwd: '/test/path',
							aiTabs: [
								{
									id: 'tab-1',
									logs: [{ source: 'stdout', text: 'Hello', timestamp: Date.now() }],
								},
							],
							activeTabId: 'tab-1',
						},
					];
				}
				return defaultValue;
			}),
		};

		mockGroupsStore = {
			get: vi.fn((key: string, defaultValue?: any) => {
				if (key === 'groups') {
					return [{ id: 'group-1', name: 'Test Group', emoji: '🧪' }];
				}
				return defaultValue;
			}),
		};

		mockWebContents = {
			send: vi.fn(),
			isDestroyed: vi.fn().mockReturnValue(false),
		};

		mockMainWindow = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents: mockWebContents as WebContents,
		};

		mockProcessManager = {
			write: vi.fn().mockReturnValue(true),
			get: vi.fn().mockReturnValue(undefined),
			getAll: vi.fn().mockReturnValue([]),
		};

		deps = {
			settingsStore: mockSettingsStore,
			sessionsStore: mockSessionsStore,
			groupsStore: mockGroupsStore,
			getMainWindow: vi.fn().mockReturnValue(mockMainWindow as BrowserWindow),
			getProcessManager: vi.fn().mockReturnValue(mockProcessManager),
			getAgentDetector: vi.fn().mockReturnValue(null),
		};
	});

	const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

	const buildServer = (
		overrides?: Partial<WebServerFactoryDependencies>,
		options?: { lanAccess?: boolean }
	) => createWebServerFactory(overrides ? { ...deps, ...overrides } : deps)(options) as any;

	const callbackOf = <T = (...args: any[]) => any>(
		key: string,
		overrides?: Partial<WebServerFactoryDependencies>
	): T => getCallback<T>(buildServer(overrides), key);

	const setSettings = (values: Record<string, unknown>) => {
		vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) =>
			key in values ? values[key] : defaultValue
		);
	};

	const setupSecondaryWindow = (destroyed = false, extras: Record<string, unknown> = {}) => {
		const webContents = {
			send: vi.fn(),
			isDestroyed: vi.fn().mockReturnValue(destroyed),
		};
		const window = {
			isDestroyed: vi.fn().mockReturnValue(false),
			webContents,
			...extras,
		};
		deps.getWindowForSession = vi.fn().mockReturnValue(window as unknown as BrowserWindow);
		return { webContents, window };
	};

	const findSentCall = (channel: string, webContents = mockWebContents) =>
		[...(webContents.send as ReturnType<typeof vi.fn>).mock.calls]
			.reverse()
			.find((call: unknown[]) => call[0] === channel);

	const replyToIpcChannel = (
		channel: string | undefined,
		payload: unknown,
		webContents = mockWebContents
	) => {
		const listener = vi.mocked(ipcMain.on).mock.calls.find((call) => call[0] === channel)?.[1];
		listener?.({ sender: webContents } as never, payload);
	};

	const answerRemoteRequest = (
		channel: string,
		payload: unknown,
		channelIndex = -1,
		webContents = mockWebContents
	) => {
		const call = findSentCall(channel, webContents);
		if (!call) throw new Error(`no ${channel} send was issued`);
		replyToIpcChannel(call.at(channelIndex) as string, payload, webContents);
		return call;
	};

	const withFakeTimers = async (fn: () => Promise<void>) => {
		vi.useFakeTimers();
		try {
			await fn();
		} finally {
			vi.clearAllTimers();
			vi.useRealTimers();
		}
	};

	describe('createWebServerFactory', () => {
		it('should create a loopback-only server unless LAN access is asked for', () => {
			const createWebServer = createWebServerFactory(deps);

			expect((createWebServer() as any).options).toEqual({});
			expect((createWebServer({ lanAccess: true }) as any).options).toEqual({ lanAccess: true });
		});

		it('should trust the running tunnel origin and nothing when no tunnel is up', () => {
			const server = buildServer();

			expect(server.setTrustedOriginsProvider).toHaveBeenCalledTimes(1);
			const provider = server.setTrustedOriginsProvider.mock.calls[0][0];
			expect(provider()).toEqual([]);

			vi.mocked(tunnelManager.getStatus).mockReturnValueOnce({
				isRunning: true,
				url: 'https://abc-def.trycloudflare.com',
				error: null,
			});
			expect(provider()).toEqual(['https://abc-def.trycloudflare.com']);
		});

		it('should register a bionify reading mode callback sourced from settings', () => {
			setSettings({ bionifyReadingMode: true });
			const callback = callbackOf('getBionifyReadingMode');

			expect(callback).toBeTypeOf('function');
			expect(callback()).toBe(true);
			expect(mockSettingsStore.get).toHaveBeenCalledWith('bionifyReadingMode', false);
		});

		it.each([
			['random port (0) when custom port is disabled', false, 0],
			['custom port when enabled', true, 9999],
		] as const)('should use %s', (_label, useCustomPort, expectedPort) => {
			setSettings({ webInterfaceUseCustomPort: useCustomPort, webInterfaceCustomPort: 9999 });

			expect(buildServer().port).toBe(expectedPort);
		});

		describe('persistent web link port', () => {
			it.each([
				[
					'binds the Live Mode port it held last time, so the URL survives a restart',
					{ persistentWebLink: true, webInterfaceLastPort: 51234 },
					{ lanAccess: true },
					51234,
				],
				[
					'keeps the loopback CLI server on a random port',
					{ persistentWebLink: true, webInterfaceLastPort: 51234 },
					undefined,
					0,
				],
				[
					'uses a random port when the link is not persistent',
					{ persistentWebLink: false, webInterfaceLastPort: 51234 },
					{ lanAccess: true },
					0,
				],
				[
					'lets a custom port win over the remembered one',
					{
						persistentWebLink: true,
						webInterfaceLastPort: 51234,
						webInterfaceUseCustomPort: true,
						webInterfaceCustomPort: 9999,
					},
					{ lanAccess: true },
					9999,
				],
			] as const)('%s', (_label, values, options, expectedPort) => {
				setSettings(values);

				expect(buildServer(undefined, options).port).toBe(expectedPort);
			});

			it.each([null, 0, -1, 70000, 1.5, '51234'])(
				'ignores a remembered port that cannot be bound (%s)',
				(lastPort) => {
					setSettings({ persistentWebLink: true, webInterfaceLastPort: lastPort });

					expect(buildServer(undefined, { lanAccess: true }).port).toBe(0);
				}
			);
		});

		it('should not pass security token when persistentWebLink is false', () => {
			setSettings({ persistentWebLink: false });

			expect(buildServer().securityToken).toBeUndefined();
		});

		it('should use stored token when persistentWebLink is true and token is a valid UUID', () => {
			const validUuid = '550e8400-e29b-4bd4-a716-446655440000';
			setSettings({ persistentWebLink: true, webAuthToken: validUuid });

			expect(buildServer().securityToken).toBe(validUuid);
		});

		it.each([
			['reject invalid stored token and generate a new UUID', 'not-a-valid-uuid'],
			['generate and store new token when persistentWebLink is true and no token exists', null],
		] as const)('should %s', (_label, storedInput) => {
			setSettings({ persistentWebLink: true, webAuthToken: storedInput });
			const server = buildServer();

			expect(server.securityToken).toBeDefined();
			expect(typeof server.securityToken).toBe('string');
			if (storedInput !== null) {
				expect(server.securityToken).not.toBe(storedInput);
			}
			expect(mockSettingsStore.set).toHaveBeenCalledWith('webAuthToken', expect.any(String));
			// Token written to settings must match the one given to the server and be a valid UUID v4
			const storedToken = vi
				.mocked(mockSettingsStore.set)
				.mock.calls.find(([key]) => key === 'webAuthToken')?.[1];
			expect(server.securityToken).toBe(storedToken);
			expect(storedToken).toMatch(UUID_V4_RE);
		});
	});

	describe('Concerto movement callback behavior', () => {
		beforeEach(() => {
			setSettings({ encoreFeatures: { concerto: true } });
		});

		it('rejects a bodyless transition to HTML when no document exists', async () => {
			const callback = callbackOf('movementView');

			await expect(callback({ op: 'update', id: 'native-panel', viewType: 'html' })).resolves.toBe(
				false
			);
			expect(findSentCall('remote:movement')).toBeUndefined();
		});

		it('defers concurrent HTML updates until the active inspection completes', async () => {
			applyMovementHtmlPayload({
				op: 'add',
				id: 'mockup',
				viewType: 'html',
				body: '<button>Original</button>',
			});
			const server = buildServer();
			const inspectionPromise = getCallback(server, 'getMovementDesignerInspection')('mockup');
			const inspectionRequest = findSentCall('remote:getMovementDesignerInspection');
			expect(inspectionRequest).toEqual([
				'remote:getMovementDesignerInspection',
				'mockup',
				1,
				expect.any(String),
			]);

			const updatePromise = getCallback(
				server,
				'movementView'
			)({
				op: 'update',
				id: 'mockup',
				viewType: 'html',
				body: '<button>Updated</button>',
			});
			expect(getConcertoHtmlDocumentRevision('movement', 'mockup')).toBe(1);
			expect(findSentCall('remote:movement')).toBeUndefined();

			(mockWebContents.send as ReturnType<typeof vi.fn>).mockImplementation(
				(channel: string, ...args: unknown[]) => {
					if (channel !== 'remote:movement') return;
					queueMicrotask(() => replyToIpcChannel(args[1] as string, true));
				}
			);
			replyToIpcChannel(inspectionRequest?.[3] as string, null);

			await expect(Promise.all([inspectionPromise, updatePromise])).resolves.toEqual([null, true]);
			expect(getConcertoHtmlDocumentRevision('movement', 'mockup')).toBe(2);
		});
	});

	describe('getSessionsCallback behavior', () => {
		it('should return sessions with mapped data', () => {
			const sessions = callbackOf('getSessions')();

			expect(Array.isArray(sessions)).toBe(true);
			expect(sessions.length).toBeGreaterThan(0);
			expect(sessions[0]).toHaveProperty('id');
			expect(sessions[0]).toHaveProperty('name');
			expect(sessions[0]).toHaveProperty('toolType');
		});
	});

	describe('listDesktopSessionsCallback behavior', () => {
		const getListing = () => callbackOf('listDesktopSessions')();
		const makeAgent = (overrides: Record<string, unknown>) => ({
			id: 'agent-a',
			name: 'Backend',
			toolType: 'claude-code',
			activeTabId: 'tab-a',
			...overrides,
		});

		// A turn lives in a process. A stored `busy` with nothing running is a record a raw
		// mid-turn save left behind, and reporting it drew a finished tab as working for hours.
		it('reports a persisted busy tab as idle when no process runs it', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				makeAgent({ aiTabs: [{ id: 'tab-a', state: 'busy' }] }),
			]);

			expect(getListing().sessions[0].state).toBe('idle');
		});

		it('overrides stale idle when the tab has a live managed process', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				makeAgent({ aiTabs: [{ id: 'tab-a', state: 'idle' }] }),
			]);
			mockProcessManager.get.mockImplementation((id: string) =>
				id === 'agent-a-ai-tab-a' ? { pid: 123 } : undefined
			);

			expect(getListing().sessions[0].state).toBe('busy');
		});

		it('keeps an inactive sibling idle when only the active tab is running', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				makeAgent({
					aiTabs: [
						{ id: 'tab-a', state: 'idle' },
						{ id: 'tab-b', state: 'idle' },
					],
				}),
			]);
			mockProcessManager.get.mockImplementation((id: string) =>
				id === 'agent-a-ai-tab-a' ? { pid: 123 } : undefined
			);

			expect(getListing().sessions.map((entry: { state: string }) => entry.state)).toEqual([
				'busy',
				'idle',
			]);
		});

		it('uses active CLI activity and preserves unknown state when evidence is absent', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				makeAgent({ aiTabs: [{ id: 'tab-a' }, { id: 'tab-b' }] }),
			]);
			vi.mocked(getSessionIdsBusyWithCli).mockReturnValue(new Set(['agent-a']));

			expect(getListing().sessions.map((entry: { state: string }) => entry.state)).toEqual([
				'busy',
				'unknown',
			]);
		});

		it('reports hidden and tab-order membership for every stored AI tab (#2008)', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				makeAgent({
					aiTabs: [
						{ id: 'tab-a', state: 'idle' },
						{ id: 'tab-consult', state: 'idle', hidden: true },
						{ id: 'tab-orphan', state: 'idle' },
					],
					unifiedTabOrder: [
						{ type: 'ai', id: 'tab-a' },
						{ type: 'ai', id: 'tab-consult' },
						{ type: 'file', id: 'tab-orphan' },
					],
				}),
			]);

			const entries = getListing().sessions;
			expect(
				entries.map((e: { tabId: string; hidden: boolean; inTabOrder: boolean }) => [
					e.tabId,
					e.hidden,
					e.inTabOrder,
				])
			).toEqual([
				['tab-a', false, true],
				['tab-consult', true, true],
				['tab-orphan', false, false],
			]);
			expect(entries.map((e: { visibility: string }) => e.visibility)).toEqual([
				'visible',
				'hidden',
				'orphaned',
			]);
		});

		it('lists file, browser and terminal tabs with their visibility (#2008)', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				makeAgent({
					activeTabId: undefined,
					aiTabs: [{ id: 'tab-a' }],
					filePreviewTabs: [{ id: 'f1', name: 'README.md', path: '/repo/README.md' }],
					browserTabs: [{ id: 'b1', title: 'Docs', url: 'https://example.test/' }],
					terminalTabs: [{ id: 't1', name: 'Shell', cwd: '/repo' }],
					activeFileTabId: 'f1',
					unifiedTabOrder: [
						{ type: 'ai', id: 'tab-a' },
						{ type: 'file', id: 'f1' },
						{ type: 'browser', id: 'b1' },
					],
				}),
			]);

			const { tabs } = getListing();
			expect(tabs).toEqual([
				{
					tabId: 'f1',
					tabType: 'file',
					agentId: 'agent-a',
					agentName: 'Backend',
					name: 'README.md',
					target: '/repo/README.md',
					active: true,
					front: true,
					visibility: 'visible',
				},
				expect.objectContaining({ tabId: 'b1', name: 'Docs', target: 'https://example.test/' }),
				expect.objectContaining({ tabId: 't1', target: '/repo', visibility: 'orphaned' }),
			]);
		});

		it.each([
			['ai', false],
			['terminal', true],
		])('a selected terminal in %s mode reports front: %s', (inputMode, front) => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
					inputMode,
					aiTabs: [{ id: 'tab-a' }],
					activeTabId: 'tab-a',
					terminalTabs: [{ id: 't1', name: 'Shell', cwd: '/repo' }],
					activeTerminalTabId: 't1',
				},
			]);

			expect(getListing().tabs).toEqual([expect.objectContaining({ active: true, front })]);
		});
	});

	describe('native scope census', () => {
		afterEach(() => nativeCurrentTurns.setEnabled(false));
		it.each([
			'stream',
			'unchanged',
			'timestamp',
			'metadata',
			'risk',
			'restart',
			'reorder',
		] as const)(
			'consumes native streaming freshness through census and worker: %s',
			async (mode) => {
				nativeCurrentTurns.setEnabled(true);
				const observation = {
					sourceGeneration: 'fixture-renderer',
					createdAt: 10,
					provider: 'codex',
				};
				const user = { id: 'user', source: 'user', text: 'Work on this', timestamp: 19 };
				const stream = {
					id: 'stream',
					source: 'ai',
					text: ['unchanged', 'timestamp', 'metadata'].includes(mode)
						? 'Should I run tests?'
						: 'Working.',
					timestamp: 20,
				};
				nativeCurrentTurns.commit({
					sessionId: 'child',
					tabId: 'background',
					field: 'logs',
					snapshot: true,
					upserts: [user],
					removedIds: [],
					orderIds: ['user'],
					observation: { ...observation, sequence: 1 },
				});
				const capture = new AgentRunCaptureService({
					getAgentRun: () => undefined,
					upsertAgentRun: (run) => run,
					appendAgentRunEvent: (event) => event,
					findActiveRunBySession: () => undefined,
				});
				const run = capture.captureSpawn({
					sessionId: 'child-ai-background',
					toolType: 'codex',
					cwd: '/worktrees/child',
					transcriptBoundaryId: 'user',
					nativeTabSession: { agentId: 'child', tabId: 'background', createdAt: 10 },
				})!;
				nativeCurrentTurns.begin(run, 'user');
				nativeCurrentTurns.commit({
					sessionId: 'child',
					tabId: 'background',
					field: 'logs',
					upserts: [stream],
					removedIds: [],
					orderIds: ['user', 'stream'],
					observation: { ...observation, sequence: 2 },
				});
				const sessions = [
					{
						id: 'parent',
						cwd: '/project',
						aiTabs: [],
						autoDrive: { enabled: true, instructions: 'If it is cheap, go ahead.' },
					},
					{
						id: 'child',
						toolType: 'codex',
						cwd: '/worktrees/child',
						parentSessionId: 'parent',
						activeTabId: 'active',
						aiTabs: [
							{
								id: 'background',
								state: 'idle',
								createdAt: 10,
								logs: [user, stream],
							},
						],
					},
				];
				vi.mocked(mockSessionsStore.get).mockReturnValue(sessions);
				mockProcessManager.get.mockImplementation((id: string) =>
					id === 'child-ai-background' ? { pid: 1 } : undefined
				);
				const server = createWebServerFactory(deps)();
				const callback = getCallback(server, 'listDesktopSessions');
				const readSnapshot = async () =>
					pianolaScopeSnapshotFromDesktop({ success: true, ...callback() });
				const snapshot = await readSnapshot();
				expect(snapshot.owners.map((owner) => owner.id)).toEqual(['parent', 'child']);
				expect(snapshot.owners.map((owner) => owner.autoDrive)).toEqual([true, false]);
				expect(snapshot.tabs[0]).toMatchObject({ tabId: 'background', busy: true, paused: false });
				const scopeId = '11111111-1111-4111-8111-111111111111';
				let checkpoint: any = null;
				const decisions: any[] = [];
				const dispatch = vi.fn(async () => ({ status: 'accepted' as const }));
				const cycleDeps = {
					store: {
						readSupervisorTargets: () => [
							{
								id: scopeId,
								kind: 'watch-scope' as const,
								enabled: true,
								createdAt: 1,
								managerAgentId: 'manager',
								selection: {
									label: 'parent agent',
									mode: 'agents-and-groups' as const,
									agentIds: ['parent'],
									groupIds: [],
									excludedAgentIds: [],
								},
							},
						],
						readScopeCheckpoint: () => structuredClone(checkpoint),
						writeScopeCheckpoint: (value: any) => {
							checkpoint = structuredClone(value);
						},
						readDecisions: () => decisions,
					},
					readSnapshot,
					readTranscript: async () => ({
						agentId: 'child',
						tabId: 'background',
						currentTurn: nativeCurrentTurns.read({
							agentId: 'child',
							tabId: 'background',
							createdAt: 10,
							provider: 'codex',
							agentSessionId: null,
							open: true,
						}),
						messages: sessions[1].aiTabs
							.map((tab) =>
								tab.logs!.map((log) => ({
									id: log.id,
									role: log.source === 'user' ? ('user' as const) : ('assistant' as const),
									source: log.source,
									content: log.text,
									timestamp: new Date(log.timestamp).toISOString(),
								}))
							)
							.flat(),
					}),
					watch: {
						readRules: () => [
							{
								id: 'rule',
								enabled: true,
								scope: 'global' as const,
								match: { kinds: ['question' as const], maxRisk: 'low' as const },
								action: 'auto_answer' as const,
								answer: 'Controlled reply.',
								priority: 1,
								createdAt: 1,
								updatedAt: 1,
							},
						],
						recordDecision: (record: any) => {
							decisions.push(record);
						},
						now: () => new Date().toISOString(),
						genId: () => String(decisions.length + 1),
						log: () => {},
					},
					dispatch,
				};
				await runPianolaScopeCycle(scopeId, cycleDeps, { dryRun: false });
				expect(dispatch).not.toHaveBeenCalled();
				mockProcessManager.get.mockReturnValue(undefined);
				stream.text = 'Should I run tests?';
				if (mode === 'timestamp') stream.timestamp = 999999;
				if (mode === 'metadata') Object.assign(stream, { metadata: { systemUpdate: true } });
				if (mode === 'risk') stream.text = 'Delete production data. Should I run tests?';
				nativeCurrentTurns.commit({
					sessionId: 'child',
					tabId: 'background',
					field: 'logs',
					upserts: [stream],
					removedIds: [],
					orderIds: ['user', 'stream'],
					observation: {
						...observation,
						sourceGeneration: mode === 'restart' ? 'replacement' : observation.sourceGeneration,
						sequence: 3,
					},
				});
				if (mode === 'reorder') {
					for (const orderIds of [
						['stream', 'user'],
						['user', 'stream'],
					])
						nativeCurrentTurns.commit({
							sessionId: 'child',
							tabId: 'background',
							field: 'logs',
							upserts: [],
							removedIds: [],
							orderIds,
							observation: { ...observation, sequence: orderIds[0] === 'stream' ? 4 : 5 },
						});
				}
				await runPianolaScopeCycle(scopeId, cycleDeps, { dryRun: false });
				await runPianolaScopeCycle(scopeId, cycleDeps, { dryRun: false });
				expect(dispatch).toHaveBeenCalledTimes(mode === 'stream' ? 1 : 0);
				if (mode === 'stream')
					expect(dispatch.mock.calls[0]).toMatchObject([
						{ agentId: 'child', tabId: 'background' },
						'Controlled reply.',
						{ scopeId, messageId: 'stream' },
					]);
			}
		);

		it.each([
			{ isRunning: true },
			{ isRunning: true, errorPaused: true },
			{ isRunning: true, isStopping: true },
		])('excludes Auto Run ownership between processes: %j', (state) => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'owner',
					cwd: '/project',
					aiTabs: [{ id: 'tab', state: 'idle', createdAt: 1, logs: [] }],
				},
			]);
			getAutoRunStateTracker().update('owner', state);
			const server = createWebServerFactory(deps)();
			const callback = getCallback(server, 'listDesktopSessions');
			expect(
				pianolaScopeSnapshotFromDesktop({ success: true, ...callback() }).tabs[0]
			).toMatchObject({ paused: true, busy: false });
		});

		it('refuses unavailable liveness and never includes snoozed or closed tab payloads', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'owner',
					cwd: '/project',
					aiTabs: [],
					snoozedTabs: [{ type: 'ai', tab: { id: 'parked' } }],
					closedTabHistory: [{ tab: { id: 'closed' } }],
				},
			]);
			deps.getProcessManager = vi.fn().mockReturnValue(null);
			const server = createWebServerFactory(deps)();
			const callback = getCallback(server, 'listDesktopSessions');
			const snapshot = callback();
			expect(snapshot.sessions).toEqual([]);
			expect(snapshot.owners).toHaveLength(1);
			expect(() => pianolaScopeSnapshotFromDesktop({ success: true, ...snapshot })).toThrow(
				'census'
			);
		});
	});

	// PR2 of the CLI surface refactor: read-only conversation-state inspection
	// surfaced via `maestro-cli session show <tabId>`. The callback wired here
	// is the desktop-side half of the contract; the CLI half is tested in
	// `src/__tests__/cli/commands/session.test.ts`.
	describe('getSessionHistoryCallback behavior', () => {
		const stockSession = (logs: Array<Record<string, unknown>>) => [
			{
				id: 'agent-a',
				name: 'Backend',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/test/path',
				aiTabs: [{ id: 'tab-1', agentSessionId: 'claude-uuid-1', logs }],
				activeTabId: 'tab-1',
			},
		];

		const runHistory = (
			logs: Array<Record<string, unknown>>,
			tabId: string,
			options?: Record<string, unknown>
		) => {
			// No window to ask, so the persisted store answers.
			deps.getMainWindow = vi.fn().mockReturnValue(null);
			vi.mocked(mockSessionsStore.get).mockReturnValue(stockSession(logs));
			return callbackOf('getSessionHistory')(tabId, options);
		};

		const threeLogs = [
			{ id: 'log-1', source: 'user', text: 'a', timestamp: 100 },
			{ id: 'log-2', source: 'ai', text: 'b', timestamp: 200 },
			{ id: 'log-3', source: 'user', text: 'c', timestamp: 300 },
		];

		it('returns null when the tab id does not match any open tab', async () => {
			expect(await runHistory([threeLogs[0]], 'tab-bogus')).toBeNull();
		});

		it('returns the full transcript with derived roles when no filters are passed', async () => {
			const result = await runHistory(
				[
					{ id: 'log-1', source: 'user', text: 'hi', timestamp: 100 },
					{ id: 'log-2', source: 'ai', text: 'hello', timestamp: 200 },
					{ id: 'log-3', source: 'stdout', text: 'legacy reply', timestamp: 300 },
				],
				'tab-1'
			);

			expect(result).not.toBeNull();
			expect(result.tabId).toBe('tab-1');
			expect(result.agentId).toBe('agent-a');
			expect(result.agentSessionId).toBe('claude-uuid-1');
			expect(result.messages).toHaveLength(3);
			// `stdout` collapses to `assistant` for legacy / non-AI agent flows.
			expect(result.messages.map((m: { role: string }) => m.role)).toEqual([
				'user',
				'assistant',
				'assistant',
			]);
		});

		it('drops messages at or before --sinceMs (cursor is exclusive)', async () => {
			// `> sinceMs` (not `>=`) keeps the cursor exclusive for polling bots.
			const result = await runHistory(threeLogs, 'tab-1', { sinceMs: 200 });

			expect(result.messages.map((m: { id: string }) => m.id)).toEqual(['log-3']);
		});

		it.each([
			[
				'returns an empty array for --tail 0 (the slice(-0) foot-gun)',
				threeLogs.slice(0, 2),
				0,
				[],
			],
			['returns the last N messages when --tail is positive', threeLogs, 2, ['log-2', 'log-3']],
			[
				'clamps --tail above the transcript length to the full transcript',
				threeLogs.slice(0, 2),
				99,
				['log-1', 'log-2'],
			],
		] as const)('%s', async (_label, logs, tail, expectedIds) => {
			const result = await runHistory(logs, 'tab-1', { tail });

			expect(result.messages.map((m: { id: string }) => m.id)).toEqual(expectedIds);
		});
	});

	describe('writeToSessionCallback behavior', () => {
		it('should return false when processManager is null', () => {
			deps.getProcessManager = vi.fn().mockReturnValue(null);

			expect(callbackOf('writeToSession')('session-1', 'test data')).toBe(false);
			expect(logger.warn).toHaveBeenCalled();
		});

		it('should return false when session not found', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([]);

			expect(callbackOf('writeToSession')('non-existent-session', 'test data')).toBe(false);
		});

		it('should write to AI process when inputMode is ai', () => {
			callbackOf('writeToSession')('session-1', 'test data');

			expect(mockProcessManager.write).toHaveBeenCalledWith('session-1-ai', 'test data');
		});
	});

	describe('consultAgentCallback behavior', () => {
		it('sends the renderer the moment its own wait ends', async () => {
			const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
			const result = callbackOf('consultAgent')({
				targetSessionId: 'session-1',
				question: 'q',
				timeoutMs: 60_000,
			});
			now.mockRestore();

			const call = answerRemoteRequest('remote:crossAgentAsk', { success: true, answer: 'a' });
			expect(call[1]).toMatchObject({ question: 'q', startBefore: 1_700_000_060_000 });
			await expect(result).resolves.toMatchObject({ success: true });
		});
	});

	describe('executeCommandCallback behavior', () => {
		/**
		 * Answer the delivery-receipt channel the factory minted for the most
		 * recent `remote:executeCommand` send, standing in for the renderer, and
		 * return what the renderer was sent, without the receipt channel.
		 */
		const answerReceipt = (accepted: boolean, reason?: string, queued?: unknown): unknown[] => {
			const call = answerRemoteRequest(
				'remote:executeCommand',
				queued === undefined ? { accepted, reason } : { accepted, reason, queued }
			);
			return call.slice(0, -1);
		};

		// M19: a hosted agent's host queued a forced message behind its running turn.
		it('answers a receipt that says the host queued it with the queued item', async () => {
			const pending = callbackOf('executeCommand')('session-1', 'work', 'ai', 'tab', true);
			answerReceipt(true, undefined, { itemId: 'q-7', position: 2 });
			await expect(pending).resolves.toMatchObject({
				accepted: true,
				queued: { itemId: 'q-7', queuePosition: 2 },
			});
		});

		it.each([
			['a non-object', 'q-7'],
			['an empty item id', { itemId: '', position: 1 }],
			['an overlong item id', { itemId: 'x'.repeat(201), position: 1 }],
			['a position below 1', { itemId: 'q-7', position: 0 }],
			['a fractional position', { itemId: 'q-7', position: 1.5 }],
		])('reads a receipt whose queued field is %s as plainly accepted', async (_label, queued) => {
			const pending = callbackOf('executeCommand')('session-1', 'work', 'ai', 'tab', true);
			answerReceipt(true, undefined, queued);
			await expect(pending).resolves.toEqual({ accepted: true, reason: undefined });
		});

		it('forwards the host dispatch marker and waits for the owning renderer receipt', async () => {
			const pending = callbackOf('executeCommand')(
				'session-1',
				'work',
				'ai',
				'tab',
				false,
				undefined,
				true,
				{ chainId: 'chain', depth: 1 },
				undefined,
				true,
				'dispatch-id'
			);
			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:executeCommand',
				'session-1',
				'work',
				'ai',
				'tab',
				false,
				undefined,
				true,
				{ chainId: 'chain', depth: 1 },
				undefined,
				'dispatch-id',
				undefined,
				expect.any(String)
			);
			answerReceipt(true);
			await expect(pending).resolves.toEqual({ accepted: true, reason: undefined });
		});

		it('should refuse when mainWindow is null', async () => {
			deps.getMainWindow = vi.fn().mockReturnValue(null);

			await expect(
				callbackOf('executeCommand')('session-1', 'test command')
			).resolves.toMatchObject({ accepted: false });
			expect(logger.warn).toHaveBeenCalled();
		});

		it('should send command to renderer (omitting tabId routes to active tab)', async () => {
			const resultPromise = callbackOf('executeCommand')('session-1', 'test command', 'ai');

			expect(answerReceipt(true)).toEqual([
				'remote:executeCommand',
				'session-1',
				'test command',
				'ai',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			]);
			await expect(resultPromise).resolves.toMatchObject({ accepted: true });
		});

		it('forwards tabId to the renderer so `dispatch --session <tabId>` writes into the requested tab', async () => {
			const resultPromise = callbackOf('executeCommand')('session-1', 'follow up', 'ai', 'tab-7');

			expect(answerReceipt(true)).toEqual([
				'remote:executeCommand',
				'session-1',
				'follow up',
				'ai',
				'tab-7',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			]);
			await expect(resultPromise).resolves.toMatchObject({ accepted: true });
		});

		it('forwards force=true to the renderer so `dispatch --force` bypasses the renderer busy guard', async () => {
			const resultPromise = callbackOf('executeCommand')(
				'session-1',
				'concurrent write',
				'ai',
				undefined,
				true
			);

			expect(answerReceipt(true)).toEqual([
				'remote:executeCommand',
				'session-1',
				'concurrent write',
				'ai',
				undefined,
				true,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			]);
			await expect(resultPromise).resolves.toMatchObject({ accepted: true });
		});

		it('forwards images so pasted attachments reach the renderer alongside the prompt', async () => {
			const images = ['data:image/png;base64,abc', 'data:image/png;base64,def'];
			const resultPromise = callbackOf('executeCommand')(
				'session-1',
				'look at this',
				'ai',
				undefined,
				undefined,
				images
			);

			expect(answerReceipt(true)).toEqual([
				'remote:executeCommand',
				'session-1',
				'look at this',
				'ai',
				undefined,
				undefined,
				images,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
			]);
			await expect(resultPromise).resolves.toMatchObject({ accepted: true });
		});

		// V1 secondary defect: `success` now means the renderer accepted the command.
		it('refuses when the renderer rejects the command (nonexistent target)', async () => {
			const resultPromise = callbackOf('executeCommand')(
				'session-1',
				'test command',
				'ai',
				'no-such-tab'
			);
			answerReceipt(false, 'tab-not-found:no-such-tab');

			await expect(resultPromise).resolves.toMatchObject({ accepted: false });
			// Only the reason CODE is logged (CWE-532, review of PR #1357).
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('tab-not-found'),
				'WebServer'
			);
			expect(logger.warn).not.toHaveBeenCalledWith(
				expect.stringContaining('no-such-tab'),
				'WebServer'
			);
		});

		it.each([true, false])(
			'keeps a strict delivery request open for the delayed native result (%s)',
			async (accepted) => {
				await withFakeTimers(async () => {
					const receipt = vi.fn();
					const result = callbackOf('executeCommand')(
						'session-1',
						'delayed command',
						'ai',
						'tab-1',
						false,
						undefined,
						true,
						undefined,
						undefined,
						true
					).then(receipt);
					await vi.advanceTimersByTimeAsync(2200);
					expect(receipt).not.toHaveBeenCalled();
					answerReceipt(accepted, accepted ? undefined : 'remote-spawn-error:Native refusal');
					await result;
					expect(receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ accepted }));
				});
			}
		);

		it('refuses when no renderer claims the command within the window', async () => {
			await withFakeTimers(async () => {
				const resultPromise = callbackOf('executeCommand')('session-1', 'test command', 'ai');
				// No renderer claim at all - a wedged renderer. Must not hang the
				// CLI, must not lie: an unclaimed command is never run.
				await vi.advanceTimersByTimeAsync(3000);

				await expect(resultPromise).resolves.toMatchObject({ accepted: false });
				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('No renderer claimed the command'),
					'WebServer'
				);
			});
		});

		// The renderer has the command and is still starting the turn (a slow
		// `git status`, a spawn held behind a synopsis writer). The CLI has its
		// own 10s reply deadline, so main reports the handover instead of the
		// failure a single reply timer used to report for a prompt that ran.
		it('reports a claimed command that is slow to start as delivered', async () => {
			await withFakeTimers(async () => {
				const resultPromise = callbackOf('executeCommand')('session-1', 'test command', 'ai');
				const call = findSentCall('remote:executeCommand');
				const receiptChannel = call?.[call.length - 1] as string;
				expect(
					ipcHandlers.get(REMOTE_COMMAND_CLAIM_CHANNEL)?.(
						{ sender: mockWebContents },
						receiptChannel
					)
				).toBe(true);

				// Past the claim window, and past the outcome window after it.
				await vi.advanceTimersByTimeAsync(3000 + 4000);

				await expect(resultPromise).resolves.toMatchObject({ accepted: true });
				expect(logger.warn).not.toHaveBeenCalledWith(
					expect.stringContaining('No renderer claimed the command'),
					'WebServer'
				);
			});
		});

		it('refuses when the renderer answers with a malformed receipt', async () => {
			const resultPromise = callbackOf('executeCommand')('session-1', 'test command', 'ai');
			answerRemoteRequest('remote:executeCommand', 'sure thing');

			await expect(resultPromise).resolves.toMatchObject({ accepted: false });
		});

		it('preserves consult chains and mention routing while strict native delivery requires a receipt', async () => {
			await withFakeTimers(async () => {
				const routing = 'consult-first' as const;
				const consultChain = { chainId: 'chain-native', depth: 2 };
				const result = callbackOf('executeCommand')(
					'session-1',
					'test command',
					'ai',
					'tab-1',
					false,
					undefined,
					true,
					consultChain,
					routing,
					true
				);
				const rejected = expect(result).rejects.toThrow('Renderer delivery outcome unknown');
				expect(mockWebContents.send).toHaveBeenCalledWith(
					'remote:executeCommand',
					'session-1',
					'test command',
					'ai',
					'tab-1',
					false,
					undefined,
					true,
					consultChain,
					routing,
					undefined,
					undefined,
					expect.any(String)
				);
				await vi.advanceTimersByTimeAsync(3000);
				await rejected;
			});
		});

		it('does not log raw command text at info level (info shows length only)', async () => {
			const resultPromise = callbackOf('executeCommand')(
				'session-1',
				'super-secret-token-do-not-leak',
				'ai'
			);
			answerReceipt(true);
			await resultPromise;

			const infoCalls = (logger.info as ReturnType<typeof vi.fn>).mock.calls;
			const forwardingInfoCall = infoCalls.find(
				(c: unknown[]) => typeof c[0] === 'string' && c[0].includes('[Web → Renderer]')
			);
			expect(forwardingInfoCall).toBeDefined();
			expect(forwardingInfoCall?.[0]).not.toContain('super-secret-token-do-not-leak');
			expect(forwardingInfoCall?.[0]).toContain('CommandLength: 30');
		});
	});

	describe('enqueueCommandCallback behavior', () => {
		it.each([
			[
				'forwards a machine-readable failure reason from the renderer',
				{ success: false, error: 'Tab not found: ghost-tab', reason: 'tab-not-found' },
				{ success: false, error: 'Tab not found: ghost-tab', reason: 'tab-not-found' },
			],
			[
				'carries ran: true when the renderer ran one of its own commands (/history)',
				{ success: true, tabId: 'tab-1', queued: false, ran: true },
				{ success: true, queued: false, ran: true },
			],
			[
				'carries answered: true when the tab already ran the message',
				{ success: true, tabId: 'tab-1', queued: false, answered: true },
				{ success: true, queued: false, answered: true },
			],
			[
				'drops an unrecognised reason instead of passing it through',
				{ success: false, error: 'boom', reason: 'something-new' },
				{ success: false, reason: undefined },
			],
			[
				'leaves the reason undefined on a successful enqueue',
				{ success: true, tabId: 'tab-1', queued: true, queuePosition: 2 },
				{ success: true, tabId: 'tab-1', queued: true, reason: undefined },
			],
		] as const)('%s', async (_label, reply, expected) => {
			const resultPromise = callbackOf('enqueueCommand')('session-1', 'wake up', 'ai', 'ghost-tab');
			answerRemoteRequest('remote:enqueueCommand', reply, 3);

			await expect(resultPromise).resolves.toEqual(expect.objectContaining(expected));
		});

		it('says a window that does not answer in time may still take the message', async () => {
			await withFakeTimers(async () => {
				const resultPromise = callbackOf('enqueueCommand')('session-1', 'wake up', 'ai', 'tab-1');
				await vi.advanceTimersByTimeAsync(5000);
				await expect(resultPromise).resolves.toMatchObject({ success: false, unknown: true });
			});
		});
	});

	describe('interruptSessionCallback behavior', () => {
		it('answers RENDERER_UNAVAILABLE when no window owns the agent', async () => {
			deps.getMainWindow = vi.fn().mockReturnValue(null);

			await expect(callbackOf('interruptSession')('session-1')).resolves.toMatchObject({
				success: false,
				code: 'RENDERER_UNAVAILABLE',
				sessionId: 'session-1',
				tabId: null,
			});
		});

		it('forwards the tab to the renderer and reports exited once its turn is gone', async () => {
			mockProcessManager.getAll = vi
				.fn()
				.mockReturnValue([{ sessionId: 'session-1-ai-tab-1', startTime: 5, isTerminal: false }]);

			const resultPromise = callbackOf('interruptSession')('session-1', 'tab-1');
			const request = answerRemoteRequest('remote:interrupt', {
				success: true,
				sessionId: 'spoofed',
				tabId: 'spoofed',
				wasBusy: true,
				interrupted: true,
				stoppedTabIds: ['tab-1'],
				exited: true,
			});

			expect(request).toEqual(['remote:interrupt', 'session-1', 'tab-1', expect.any(String)]);
			// Ids come from the request, never the reply; `exited` is main's own read.
			await expect(resultPromise).resolves.toEqual({
				success: true,
				sessionId: 'session-1',
				tabId: 'tab-1',
				wasBusy: true,
				interrupted: true,
				stoppedTabIds: ['tab-1'],
				exited: true,
			});
		});

		it('sends a null tab for an agent-level stop and returns a failure without waiting', async () => {
			mockProcessManager.getAll = vi.fn().mockReturnValue([]);

			const resultPromise = callbackOf('interruptSession')('session-1');
			const request = answerRemoteRequest('remote:interrupt', {
				success: false,
				code: 'SIGNAL_FAILED',
				error: 'kill failed',
			});

			expect(request).toEqual(['remote:interrupt', 'session-1', null, expect.any(String)]);
			await expect(resultPromise).resolves.toMatchObject({
				success: false,
				code: 'SIGNAL_FAILED',
				error: 'kill failed',
				exited: false,
			});
		});
	});

	describe('switchModeCallback behavior', () => {
		it('should send mode switch to renderer', async () => {
			const result = await callbackOf('switchMode')('session-1', 'terminal');

			expect(result).toBe(true);
			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:switchMode',
				'session-1',
				'terminal',
				// Placement rides along on the IPC hop; switch_mode defaults to foreground.
				false
			);
		});
	});

	describe('getThemeCallback behavior', () => {
		it('should return theme from getThemeById', () => {
			const theme = callbackOf('getTheme')();

			expect(getThemeById).toHaveBeenCalled();
			expect(theme).toEqual({ id: 'dracula', name: 'Dracula' });
		});
	});

	describe('getHistoryCallback behavior', () => {
		it.each([
			['entries for specific session', [undefined, 'session-1'], 'getEntries', ['session-1']],
			['entries by project path', ['/test/project'], 'getEntriesByProjectPath', ['/test/project']],
			['all entries when no filter', [], 'getAllEntries', []],
		] as const)('should get %s', (_label, args, method, expectedArgs) => {
			const mockHistoryManager = {
				getEntries: vi.fn().mockReturnValue([{ id: 1 }]),
				getEntriesByProjectPath: vi.fn().mockReturnValue([{ id: 1 }]),
				getAllEntries: vi.fn().mockReturnValue([{ id: 1 }]),
			};
			vi.mocked(getHistoryManager).mockReturnValue(mockHistoryManager as any);

			callbackOf('getHistory')(...args);

			expect(mockHistoryManager[method]).toHaveBeenCalledWith(...expectedArgs);
		});
	});

	describe('importMarketplacePlaybookCallback behavior', () => {
		const setupImportCallback = (
			sessions: Array<Record<string, unknown>>,
			sshRemotes: Array<Record<string, unknown>>
		) => {
			mockSessionsStore.get = vi.fn((key: string, defaultValue?: any) =>
				key === 'sessions' ? sessions : defaultValue
			) as any;
			const originalSettingsGet = mockSettingsStore.get as (
				key: string,
				defaultValue?: unknown
			) => unknown;
			mockSettingsStore.get = vi.fn((key: string, defaultValue?: any) =>
				key === 'sshRemotes' ? sshRemotes : originalSettingsGet(key, defaultValue)
			) as any;
			return callbackOf<
				(
					sessionId: string,
					playbookId: string,
					targetFolderName: string
				) => Promise<{ success: boolean; error?: string }>
			>('importMarketplacePlaybook');
		};

		it.each([
			['sessionSshRemoteConfig.enabled but remoteId points at no entry', 'non-existent-remote', []],
			[
				'the matching SSH remote entry is disabled',
				'remote-1',
				[{ id: 'remote-1', enabled: false }],
			],
			['sessionSshRemoteConfig.enabled but remoteId is null', null, []],
		] as const)('should fail loudly when %s', async (_label, remoteId, sshRemotes) => {
			const callback = setupImportCallback(
				[
					{
						id: 'session-1',
						autoRunFolderPath: '/auto-run',
						sessionSshRemoteConfig: { enabled: true, remoteId },
					},
				],
				sshRemotes as unknown as Array<Record<string, unknown>>
			);

			const result = await callback('session-1', 'pb', 'dest');

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found or disabled');
			expect(importMarketplacePlaybook).not.toHaveBeenCalled();
		});

		it('should treat sessionSshRemoteConfig.enabled === false as no SSH and import locally', async () => {
			vi.mocked(importMarketplacePlaybook).mockResolvedValueOnce({
				playbook: { id: 'pb-1', name: 'pb', createdAt: 0, updatedAt: 0, documents: [] } as any,
				importedDocs: [],
				importedAssets: [],
			});
			const callback = setupImportCallback(
				[
					{
						id: 'session-1',
						autoRunFolderPath: '/auto-run',
						sessionSshRemoteConfig: { enabled: false, remoteId: 'remote-1' },
					},
				],
				[{ id: 'remote-1', enabled: true }]
			);

			await callback('session-1', 'pb', 'dest');

			expect(importMarketplacePlaybook).toHaveBeenCalledTimes(1);
			expect(importMarketplacePlaybook).toHaveBeenCalledWith(
				expect.objectContaining({ sshConfig: undefined })
			);
		});
	});

	describe('Cue subscription callbacks', () => {
		const cueSession = (
			sessionId: string,
			sessionName: string,
			subscriptions: Array<Record<string, unknown>>
		) => ({
			sessionId,
			sessionName,
			toolType: 'claude-code',
			subscriptions,
		});

		it('registers getCueStatus callback returning engine status and leaseBlockedReason', async () => {
			const getCueStatus = vi.fn().mockReturnValue({
				enabled: false,
				leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 42)',
			});
			const callback = callbackOf('getCueStatus', { getCueStatus });

			expect(callback).toBeTypeOf('function');
			await expect(callback()).resolves.toEqual({
				enabled: false,
				leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 42)',
			});
			expect(getCueStatus).toHaveBeenCalledTimes(1);
		});

		it('falls back to a stopped engine that holds nothing when getCueStatus is absent', async () => {
			await expect(callbackOf('getCueStatus')()).resolves.toEqual({
				enabled: false,
				leaseBlockedReason: null,
				battery: null,
			});
		});

		it('names what waits for power on the subscription that holds it', async () => {
			const waiting = {
				sessionId: 'agent-1',
				sessionName: 'Demo',
				subscriptionName: 'Beat',
				waitingSince: 1,
				fires: 3,
				runs: 1,
				reason: 'Waiting for power.',
			};
			const callback = callbackOf('getCueSubscriptions', {
				getCueGraphData: vi.fn().mockReturnValue([
					cueSession('agent-1', 'Demo', [
						{
							name: 'Beat',
							event: 'time.heartbeat',
							enabled: true,
							prompt: 'x',
							on_battery: 'hold',
						},
						{ name: 'Other', event: 'time.heartbeat', enabled: true, prompt: 'x' },
					]),
				]),
				getCueStatus: () => ({
					enabled: true,
					leaseBlockedReason: null,
					battery: { saveBattery: true, onBattery: true, subscriptions: 1, waiting: [waiting] },
				}),
			});
			const [beat, other] = await callback();
			expect(beat).toMatchObject({
				onBattery: 'hold',
				batteryWaiting: { waitingSince: 1, fires: 3, runs: 1, reason: 'Waiting for power.' },
			});
			expect(other).not.toHaveProperty('onBattery');
			expect(other).not.toHaveProperty('batteryWaiting');
		});

		it('flattens engine graph data into CueSubscriptionInfo[] without any IPC bounce', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Obsidian Digest', [
					{
						name: 'Digest Script',
						event: 'time.scheduled',
						enabled: true,
						prompt: '',
						schedule_times: ['07:00'],
						action: 'command',
						pipeline_name: 'Obsidian Daily Pipe',
					},
					{
						name: 'Obsidian Daily Pipe-chain-1',
						event: 'agent.completed',
						enabled: true,
						prompt: 'follow up',
						source_session: 'Obsidian Digest',
						source_sub: 'Digest Script',
						pipeline_name: 'Obsidian Daily Pipe',
					},
				]),
				cueSession('agent-2', 'Obsidian Git', [
					{
						name: 'Git Script',
						event: 'time.scheduled',
						enabled: false,
						prompt: '',
						schedule_times: ['07:00'],
						action: 'command',
						pipeline_name: 'Obsidian Daily Pipe',
					},
				]),
			]);

			const callback = callbackOf('getCueSubscriptions', { getCueGraphData });
			expect(callback).toBeTypeOf('function');

			const all = await callback();
			expect(getCueGraphData).toHaveBeenCalledTimes(1);
			expect(all).toHaveLength(3);
			expect(all[0]).toMatchObject({
				id: 'agent-1::Obsidian Daily Pipe::Digest Script',
				name: 'Digest Script',
				eventType: 'time.scheduled',
				sessionId: 'agent-1',
				sessionName: 'Obsidian Digest',
				enabled: true,
				schedule: '07:00',
				triggerCount: 0,
			});
			expect(all[2]).toMatchObject({
				id: 'agent-2::Obsidian Daily Pipe::Git Script',
				name: 'Git Script',
				sessionId: 'agent-2',
				enabled: false,
			});
		});

		it('disambiguates ids when two pipelines in the same session share a sub name', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Worker', [
					{
						name: 'Foo',
						event: 'time.heartbeat',
						enabled: true,
						prompt: '',
						interval_minutes: 5,
						pipeline_name: 'Pipeline A',
					},
					{
						name: 'Foo',
						event: 'time.heartbeat',
						enabled: true,
						prompt: '',
						interval_minutes: 5,
						pipeline_name: 'Pipeline B',
					},
				]),
			]);
			const all = await callbackOf('getCueSubscriptions', { getCueGraphData })();
			expect(all).toHaveLength(2);
			expect(all[0].id).toBe('agent-1::Pipeline A::Foo');
			expect(all[1].id).toBe('agent-1::Pipeline B::Foo');
			expect(new Set(all.map((s: { id: string }) => s.id)).size).toBe(2);
		});

		it('falls back to the -chain-N stripped base name when pipeline_name is absent (legacy YAML)', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Worker', [
					{
						name: 'LegacyPipe-chain-2',
						event: 'agent.completed',
						enabled: true,
						prompt: '',
						source_session: 'Worker',
					},
				]),
			]);
			const [entry] = await callbackOf('getCueSubscriptions', { getCueGraphData })();
			expect(entry.id).toBe('agent-1::LegacyPipe::LegacyPipe-chain-2');
		});

		it('renders schedule_days alongside schedule_times in the CLI schedule string', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Worker', [
					{
						name: 'WeekdayMorning',
						event: 'time.scheduled',
						enabled: true,
						prompt: '',
						schedule_times: ['07:00'],
						schedule_days: ['mon', 'wed', 'fri'],
						pipeline_name: 'Sched',
					},
					{
						name: 'DaysOnly',
						event: 'time.scheduled',
						enabled: true,
						prompt: '',
						schedule_days: ['sat', 'sun'],
						pipeline_name: 'Sched',
					},
				]),
			]);
			const all = await callbackOf('getCueSubscriptions', { getCueGraphData })();
			expect(all[0].schedule).toBe('07:00 (Mon, Wed, Fri)');
			expect(all[1].schedule).toBe('days: Sat, Sun');
		});

		it('filters by sessionId when one is supplied', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Obsidian Digest', [
					{
						name: 'Digest Script',
						event: 'time.scheduled',
						enabled: true,
						prompt: '',
						schedule_times: ['07:00'],
					},
				]),
				cueSession('agent-2', 'Obsidian Git', [
					{
						name: 'Git Script',
						event: 'time.scheduled',
						enabled: true,
						prompt: '',
						schedule_times: ['07:00'],
					},
				]),
			]);

			const filtered = await callbackOf('getCueSubscriptions', { getCueGraphData })('agent-2');
			expect(filtered).toHaveLength(1);
			expect(filtered[0].sessionId).toBe('agent-2');
		});

		// Issue #2046: fill trigger stats from the event journal per session and name.
		it('fills lastTriggered and triggerCount from the event journal per session and name', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Ops', [
					{
						name: 'hourly-heartbeat',
						event: 'time.heartbeat',
						enabled: true,
						prompt: '',
						interval_minutes: 60,
					},
					{ name: 'idle', event: 'time.heartbeat', enabled: true, prompt: '' },
				]),
				cueSession('agent-2', 'Other', [
					{ name: 'hourly-heartbeat', event: 'time.heartbeat', enabled: true, prompt: '' },
				]),
			]);
			const getCueSubscriptionTriggerStats = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					subscriptionName: 'hourly-heartbeat',
					triggerCount: 312,
					lastTriggered: 1_700_000_000_000,
				},
			]);

			const all = await callbackOf('getCueSubscriptions', {
				getCueGraphData,
				getCueSubscriptionTriggerStats,
			})();
			expect(all[0]).toMatchObject({
				sessionId: 'agent-1',
				name: 'hourly-heartbeat',
				triggerCount: 312,
				lastTriggered: 1_700_000_000_000,
			});
			// Same name on another agent must not borrow agent-1's runs.
			expect(all[1]).toMatchObject({ name: 'idle', triggerCount: 0 });
			expect(all[1].lastTriggered).toBeUndefined();
			expect(all[2]).toMatchObject({ sessionId: 'agent-2', triggerCount: 0 });
			expect(all[2].lastTriggered).toBeUndefined();
		});

		it('reports health and the failure streak per agent and subscription', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				cueSession('agent-1', 'Pedsidian', [
					{ name: 'sms-poll', event: 'time.heartbeat', enabled: true, prompt: '' },
					{ name: 'flaky', event: 'time.heartbeat', enabled: true, prompt: '' },
					{ name: 'fine', event: 'time.heartbeat', enabled: true, prompt: '' },
				]),
				cueSession('agent-2', 'Other', [
					{ name: 'sms-poll', event: 'time.heartbeat', enabled: true, prompt: '' },
				]),
			]);
			const streak = (subscriptionName: string, consecutiveFailures: number, failing: boolean) => ({
				sessionId: 'agent-1',
				sessionName: 'Pedsidian',
				subscriptionName,
				consecutiveFailures,
				firstFailedAt: '2026-11-17T03:32:35.000Z',
				lastFailedAt: '2026-11-17T23:59:15.000Z',
				lastStatus: 'failed',
				lastError: 'No, exit',
				alertThreshold: 3,
				failing,
			});
			const getCueFailureStreaks = vi
				.fn()
				.mockReturnValue([streak('sms-poll', 134, true), streak('flaky', 1, false)]);

			const all = await callbackOf('getCueSubscriptions', {
				getCueGraphData,
				getCueFailureStreaks,
			})();
			expect(all[0]).toMatchObject({
				name: 'sms-poll',
				health: 'failing',
				failureStreak: {
					consecutiveFailures: 134,
					firstFailedAt: '2026-11-17T03:32:35.000Z',
					lastFailedAt: '2026-11-17T23:59:15.000Z',
					lastStatus: 'failed',
					lastError: 'No, exit',
					alertThreshold: 3,
				},
			});
			expect(all[1]).toMatchObject({
				name: 'flaky',
				health: 'ok',
				failureStreak: { consecutiveFailures: 1 },
			});
			expect(all[2]).toMatchObject({ name: 'fine', health: 'ok' });
			expect(all[2].failureStreak).toBeUndefined();
			expect(all[3]).toMatchObject({ sessionId: 'agent-2', health: 'ok' });
			expect(all[3].failureStreak).toBeUndefined();
		});

		it('returns [] and warns when the engine dependency is missing', async () => {
			await expect(
				callbackOf('getCueSubscriptions', { getCueGraphData: undefined })()
			).resolves.toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('getCueGraphData dependency not available'),
				'WebServer'
			);
		});
	});

	describe('Cue toggle callback', () => {
		it('delegates straight to setCueSubscriptionEnabled without any IPC bounce', async () => {
			const setCueSubscriptionEnabled = vi.fn().mockResolvedValue(true);
			const callback = callbackOf('toggleCueSubscription', { setCueSubscriptionEnabled });

			expect(callback).toBeTypeOf('function');
			await expect(callback('agent-1::Obsidian Daily Pipe::Digest Script', false)).resolves.toBe(
				true
			);
			expect(setCueSubscriptionEnabled).toHaveBeenCalledWith(
				'agent-1::Obsidian Daily Pipe::Digest Script',
				false
			);
		});

		it('propagates a false return when the engine cannot find the subscription', async () => {
			const setCueSubscriptionEnabled = vi.fn().mockResolvedValue(false);
			await expect(
				callbackOf('toggleCueSubscription', { setCueSubscriptionEnabled })(
					'agent-1::P::Missing',
					true
				)
			).resolves.toBe(false);
		});

		it('returns false and warns when the dep is missing', async () => {
			await expect(
				callbackOf('toggleCueSubscription', { setCueSubscriptionEnabled: undefined })(
					'agent-1::P::Digest Script',
					false
				)
			).resolves.toBe(false);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('setCueSubscriptionEnabled dependency not available'),
				'WebServer'
			);
		});
	});

	describe('Cue gate callback', () => {
		it('delegates to setCueSubscriptionGate, for a set and for a removal', async () => {
			const setCueSubscriptionGate = vi.fn().mockResolvedValue({ ok: true, updated: ['Triage'] });
			const callback = callbackOf('setCueSubscriptionGate', { setCueSubscriptionGate });
			expect(callback).toBeTypeOf('function');

			const gate = { condition: 'the issue reports a bug', onUnavailable: 'skip' };
			expect(await callback('agent-1::Triage::Triage', gate)).toEqual({
				ok: true,
				updated: ['Triage'],
			});
			expect(setCueSubscriptionGate).toHaveBeenCalledWith('agent-1::Triage::Triage', gate);

			await callback('agent-1::Triage::Triage', null);
			expect(setCueSubscriptionGate).toHaveBeenLastCalledWith('agent-1::Triage::Triage', null);
		});

		it('answers with a printable refusal when the dep is missing', async () => {
			const callback = callbackOf('setCueSubscriptionGate', {
				setCueSubscriptionGate: undefined,
			});

			expect(await callback('agent-1::P::Triage', null)).toEqual({
				ok: false,
				error: 'Cue gate editing is not available.',
			});
		});

		it('lists a gate back on the subscription, and leaves an ungated one without the keys', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Worker',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'Triage',
							event: 'github.issue',
							enabled: true,
							prompt: 'triage it',
							pipeline_name: 'Triage',
							gate: 'the issue reports a bug',
							gate_on_unavailable: 'skip',
						},
						{
							name: 'Plain',
							event: 'github.issue',
							enabled: true,
							prompt: 'x',
							pipeline_name: 'Plain',
						},
					],
				},
			]);
			const callback = callbackOf('getCueSubscriptions', { getCueGraphData });
			const [gated, plain] = await callback();

			expect(gated).toMatchObject({ gate: 'the issue reports a bug', gateOnUnavailable: 'skip' });
			expect(plain).not.toHaveProperty('gate');
			expect(plain).not.toHaveProperty('gateOnUnavailable');
		});
	});

	describe('Cue injection screen callback', () => {
		it('delegates to setCueSubscriptionInjectionScreen', async () => {
			const setCueSubscriptionInjectionScreen = vi
				.fn()
				.mockResolvedValue({ ok: true, updated: ['Triage'] });
			const callback = callbackOf('setCueSubscriptionInjectionScreen', {
				setCueSubscriptionInjectionScreen,
			});
			expect(callback).toBeTypeOf('function');

			const setting = { mode: 'on', threshold: 0.6 };
			expect(await callback('agent-1::Triage::Triage', setting)).toEqual({
				ok: true,
				updated: ['Triage'],
			});
			expect(setCueSubscriptionInjectionScreen).toHaveBeenCalledWith(
				'agent-1::Triage::Triage',
				setting
			);
		});

		it('answers with a printable refusal when the dep is missing', async () => {
			const callback = callbackOf('setCueSubscriptionInjectionScreen', {
				setCueSubscriptionInjectionScreen: undefined,
			});

			expect(await callback('agent-1::P::Triage', { mode: 'on' })).toEqual({
				ok: false,
				error: 'Cue injection screen editing is not available.',
			});
		});

		it('lists the screen back as written, and leaves a default one without the keys', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Worker',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'Screened',
							event: 'github.issue',
							enabled: true,
							prompt: 'triage it',
							pipeline_name: 'Screened',
							screen_injection: false,
							injection_threshold: 0.6,
						},
						{
							name: 'Plain',
							event: 'github.issue',
							enabled: true,
							prompt: 'x',
							pipeline_name: 'Plain',
						},
					],
				},
			]);
			const callback = callbackOf('getCueSubscriptions', { getCueGraphData });
			const [screened, plain] = await callback();

			// `false` is a setting the caller has to be able to read back.
			expect(screened).toMatchObject({ screenInjection: false, injectionThreshold: 0.6 });
			expect(plain).not.toHaveProperty('screenInjection');
			expect(plain).not.toHaveProperty('injectionThreshold');
		});
	});

	describe('Cue fleet callback', () => {
		// `maestro-cli cue fleet` reads the engine directly through this dep; the
		// WebSocket handler turns a null answer into "engine is not running".
		it('answers with the engine summary for the request it is given', async () => {
			const response = { summary: { pipelineCount: 2 }, hourRuns: [] };
			const getCueFleet = vi.fn().mockReturnValue(response);
			const callback = callbackOf('getCueFleet', { getCueFleet });
			const request = { hourStartMs: 1_700_000_000_000, includeHeartbeats: true };

			await expect(callback(request)).resolves.toEqual(response);
			expect(getCueFleet).toHaveBeenCalledWith(request);
		});

		it('answers null when the engine is not initialized', async () => {
			const getCueFleet = vi.fn().mockReturnValue(null);
			const callback = callbackOf('getCueFleet', { getCueFleet });

			await expect(callback({ includeHeartbeats: false })).resolves.toBeNull();
		});

		it('answers null when the dependency is missing', async () => {
			const callback = callbackOf('getCueFleet', { getCueFleet: undefined });

			await expect(callback({ includeHeartbeats: false })).resolves.toBeNull();
		});
	});

	describe('Cue activity callback', () => {
		const sampleRun = {
			runId: 'run-1',
			sessionId: 'agent-1',
			sessionName: 'Obsidian Digest',
			subscriptionName: 'Digest Script',
			pipelineName: 'Obsidian Daily Pipe',
			event: { type: 'time.scheduled' } as any,
			status: 'completed' as const,
			stdout: 'all good',
			stderr: '',
			exitCode: 0,
			durationMs: 1234,
			startedAt: '2026-05-11T07:00:00.000Z',
			endedAt: '2026-05-11T07:00:01.234Z',
		};

		it('maps engine CueRunResult[] into CueActivityEntry[] without IPC', async () => {
			const getCueActivityLog = vi.fn().mockReturnValue([sampleRun]);
			const callback = callbackOf('getCueActivity', { getCueActivityLog });

			expect(callback).toBeTypeOf('function');
			const entries = await callback();
			expect(getCueActivityLog).toHaveBeenCalledTimes(1);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				id: 'run-1',
				subscriptionId: 'agent-1::Obsidian Daily Pipe::Digest Script',
				subscriptionName: 'Digest Script',
				eventType: 'time.scheduled',
				sessionId: 'agent-1',
				status: 'completed',
				duration: 1234,
				result: 'all good',
			});
			expect(entries[0].timestamp).toBe(Date.parse('2026-05-11T07:00:00.000Z'));
		});

		it('falls back to base-name stripping for the subscriptionId when pipelineName is absent', async () => {
			const getCueActivityLog = vi
				.fn()
				.mockReturnValue([
					{ ...sampleRun, pipelineName: undefined, subscriptionName: 'LegacyPipe-chain-2' },
				]);
			const [entry] = await callbackOf('getCueActivity', { getCueActivityLog })();
			expect(entry.subscriptionId).toBe('agent-1::LegacyPipe::LegacyPipe-chain-2');
		});

		it('filters by sessionId before applying limit, keeping the newest runs', async () => {
			const getCueActivityLog = vi.fn().mockReturnValue([
				{ ...sampleRun, runId: 'run-a', sessionId: 'agent-1' },
				{ ...sampleRun, runId: 'run-b', sessionId: 'agent-2' },
				{ ...sampleRun, runId: 'run-c', sessionId: 'agent-1' },
			]);
			const filtered = await callbackOf('getCueActivity', { getCueActivityLog })('agent-1', 1);
			expect(filtered).toHaveLength(1);
			expect(filtered[0].id).toBe('run-c');
		});

		it('collapses timeout / stopped engine statuses into the web "failed" enum', async () => {
			const getCueActivityLog = vi.fn().mockReturnValue([
				{ ...sampleRun, runId: 'r1', status: 'timeout', stderr: 'took too long' },
				{ ...sampleRun, runId: 'r2', status: 'stopped', stderr: 'user kill' },
				{ ...sampleRun, runId: 'r3', status: 'failed', stderr: 'oops' },
			]);
			const entries = await callbackOf('getCueActivity', { getCueActivityLog })();
			expect(entries.map((e: any) => e.status)).toEqual(['failed', 'failed', 'failed']);
			expect(entries.find((e: any) => e.id === 'r1').result).toBe('took too long');
		});

		it('returns [] and warns when the dep is missing', async () => {
			await expect(
				callbackOf('getCueActivity', { getCueActivityLog: undefined })()
			).resolves.toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('getCueActivityLog dependency not available'),
				'WebServer'
			);
		});
	});

	// Smoke tests added during the web-server-factory.ts -> callbacks/*.ts
	// decomposition (Phase 6 refactoring). These domains had zero behavior
	// coverage before the split - only the vi.fn() mock stub above kept
	// createWebServer() from throwing. Each test proves the registered
	// callback is the REAL implementation (calls webContents.send with the
	// right channel), not a silently-dropped no-op - the one failure mode
	// tsc and the completeness diff can't catch on their own.
	describe('queueCallbacks smoke', () => {
		it.each([
			[
				'setEnqueueCommandCallback forwards to the renderer',
				'enqueueCommand',
				[
					'session-1',
					'do the thing',
					'ai',
					'tab-1',
					undefined,
					true,
					true,
					{ chainId: 'chain-queued', depth: 2 },
				],
				[
					'remote:enqueueCommand',
					'session-1',
					'do the thing',
					expect.any(String),
					'ai',
					'tab-1',
					undefined,
					true,
					true,
					{ chainId: 'chain-queued', depth: 2 },
					undefined,
					undefined,
				],
			],
			[
				"setEnqueueCommandCallback forwards a Federation sender's turn overrides after the control slot",
				'enqueueCommand',
				[
					'session-1',
					'mine',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					{ model: 'opus', readOnly: true },
				],
				[
					'remote:enqueueCommand',
					'session-1',
					'mine',
					expect.any(String),
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					{ model: 'opus', readOnly: true },
				],
			],
			[
				"setEnqueueCommandCallback forwards the sender's computer last, over the empty slots",
				'enqueueCommand',
				['session-1', 'mine', 'ai', 'tab-1', ...Array(9).fill(undefined), 'laptop.local'],
				[
					'remote:enqueueCommand',
					'session-1',
					'mine',
					expect.any(String),
					'ai',
					'tab-1',
					...Array(9).fill(undefined),
					'laptop.local',
				],
			],
			[
				'setEnqueueCommandCallback forwards a dispatch --routing to the renderer',
				'enqueueCommand',
				['session-1', 'tell @Backend', 'ai', 'tab-1', undefined, true, false, undefined, 'handoff'],
				[
					'remote:enqueueCommand',
					'session-1',
					'tell @Backend',
					expect.any(String),
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined,
					'handoff',
					undefined,
				],
			],
			[
				'setEnqueueCommandCallback forwards the dispatch-callback mark to the renderer',
				'enqueueCommand',
				[
					'session-1',
					'[Maestro dispatch callback]',
					'ai',
					'tab-1',
					undefined,
					true,
					undefined,
					{ chainId: 'chain', depth: 1 },
					undefined,
					true,
				],
				[
					'remote:enqueueCommand',
					'session-1',
					'[Maestro dispatch callback]',
					expect.any(String),
					'ai',
					'tab-1',
					undefined,
					true,
					undefined,
					{ chainId: 'chain', depth: 1 },
					undefined,
					true,
				],
			],
			[
				'setEnqueueCommandCallback forwards the automated mark behind the origin host',
				'enqueueCommand',
				[
					'session-1',
					'hello',
					'ai',
					'tab-1',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'laptop.local',
					true,
				],
				[
					'remote:enqueueCommand',
					'session-1',
					'hello',
					expect.any(String),
					'ai',
					'tab-1',
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					undefined,
					'laptop.local',
					true,
				],
			],
			[
				'setListQueueCallback forwards to the renderer',
				'listQueue',
				['session-1'],
				['remote:listQueue', 'session-1', expect.any(String)],
			],
			[
				'setRemoveQueueItemCallback forwards to the renderer',
				'removeQueueItem',
				['session-1', 'item-1'],
				['remote:removeQueueItem', 'session-1', 'item-1', expect.any(String)],
			],
			[
				'setSetQueueItemPausedCallback forwards hold / resume to the renderer',
				'setQueueItemPaused',
				['session-1', 'item-1', true],
				['remote:setQueueItemPaused', 'session-1', 'item-1', true, expect.any(String)],
			],
		] as const)('%s', (_label, key, args, expectedSend) => {
			void callbackOf(key)(...args);

			expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
		});

		it('setSteerQueueItemCallback forwards to the renderer and validates its reply', async () => {
			const resultPromise = callbackOf('steerQueueItem')('session-1', 'item-1');
			const request = answerRemoteRequest('remote:steerQueueItem', {
				success: true,
				result: { outcome: 'delivered', verdict: 'delivered' },
			});
			expect(request).toEqual(['remote:steerQueueItem', 'session-1', 'item-1', expect.any(String)]);

			await expect(resultPromise).resolves.toEqual({
				success: true,
				result: { outcome: 'delivered', verdict: 'delivered' },
			});
		});

		it('setSteerQueueItemCallback reports a malformed reply as a failure, not an outcome', async () => {
			const resultPromise = callbackOf('steerQueueItem')('session-1', 'item-1');
			answerRemoteRequest('remote:steerQueueItem', {
				success: true,
				result: { outcome: 'exploded' },
			});

			await expect(resultPromise).resolves.toMatchObject({ success: false });
		});

		it('routes agent-scoped queue requests to the window that owns the agent', () => {
			const { webContents: secondaryWebContents } = setupSecondaryWindow();
			const server = buildServer();

			void getCallback(server, 'steerQueueItem')('session-2', 'item-1');
			void getCallback(server, 'removeQueueItem')('session-2', 'item-2');
			void getCallback(server, 'enqueueCommand')('session-2', 'hi', 'ai');

			expect(secondaryWebContents.send.mock.calls.map((call) => call[0])).toEqual([
				'remote:steerQueueItem',
				'remote:removeQueueItem',
				'remote:enqueueCommand',
			]);
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});
	});

	describe('gistCallbacks smoke', () => {
		it('setCreateGistCallback forwards to the renderer', () => {
			void callbackOf('createGist')('session-1', 'a description', true);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:createGist',
				'session-1',
				'a description',
				true,
				undefined,
				false,
				expect.any(String)
			);
		});

		// `--allow-secrets` is the only thing that publishes past the secret
		// screen, so it has to survive the hop to the renderer as a boolean.
		it('carries allowSecrets to the renderer ahead of the response channel', () => {
			void callbackOf('createGist')('session-1', '', false, 'provider-session-9', true);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:createGist',
				'session-1',
				'',
				false,
				'provider-session-9',
				true,
				expect.any(String)
			);
		});
	});

	describe('contextOpsCallbacks', () => {
		it.each([
			['compact', 'remote:summarizeContext'],
			['merge', 'remote:mergeContext'],
			['transfer', 'remote:transferContext'],
		] as const)('forwards %s on %s with the request object', async (op, channel) => {
			const request = {
				op,
				sessionId: 'source-1',
				tabId: 'tab-1',
				...(op !== 'compact' ? { targetSessionId: 'target-1' } : {}),
			};
			const resultPromise = callbackOf('tabContextOp')(request);
			const sent = answerRemoteRequest(channel, { success: true, newTabId: 'tab-new' });

			expect(sent[1]).toEqual(request);
			await expect(resultPromise).resolves.toEqual({ success: true, newTabId: 'tab-new' });
		});

		it('sends to the window that owns the source agent', () => {
			const { webContents: secondaryWebContents } = setupSecondaryWindow();

			void callbackOf('tabContextOp')({ op: 'compact', sessionId: 'session-2' });

			expect(deps.getWindowForSession).toHaveBeenCalledWith('session-2');
			expect(secondaryWebContents.send).toHaveBeenCalledWith(
				'remote:summarizeContext',
				{ op: 'compact', sessionId: 'session-2' },
				expect.any(String)
			);
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});

		it('turns a malformed reply into a failure', async () => {
			const resultPromise = callbackOf('tabContextOp')({ op: 'compact', sessionId: 'session-1' });
			answerRemoteRequest('remote:summarizeContext', 'yes');

			await expect(resultPromise).resolves.toMatchObject({ success: false });
		});

		it('answers timedOut when the renderer outlives the budget', async () => {
			await withFakeTimers(async () => {
				const resultPromise = callbackOf('tabContextOp')({
					op: 'merge',
					sessionId: 'source-1',
					targetSessionId: 'target-1',
				});
				await vi.advanceTimersByTimeAsync(60_000);

				await expect(resultPromise).resolves.toMatchObject({ success: false, timedOut: true });
			});
		});

		it('fails at once when no window is available', async () => {
			deps.getMainWindow = vi.fn().mockReturnValue(null);

			await expect(
				callbackOf('tabContextOp')({ op: 'compact', sessionId: 'session-1' })
			).resolves.toEqual({ success: false, error: 'Maestro window is not available' });
		});
	});

	describe('usageAchievementsCallbacks smoke', () => {
		it('registers no usage dashboard callback (no renderer answers it)', () => {
			expect(callbackOf('getUsageDashboard')).toBeUndefined();
		});

		it('setGetAchievementsCallback forwards to the renderer', () => {
			void callbackOf('getAchievements')();

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:getAchievements',
				expect.any(String)
			);
		});
	});

	describe('autoRunConfigCallbacks smoke', () => {
		it.each([
			[
				'setConfigureAutoRunCallback',
				'configureAutoRun',
				['session-1', { enabled: true }],
				['remote:configureAutoRun', 'session-1', { enabled: true }, expect.any(String)],
			],
			[
				'setGetAutoRunDocsCallback',
				'getAutoRunDocs',
				['session-1'],
				['remote:getAutoRunDocs', 'session-1', expect.any(String)],
			],
			[
				'setSaveAutoRunDocCallback',
				'saveAutoRunDoc',
				['session-1', 'doc.md', 'content'],
				['remote:saveAutoRunDoc', 'session-1', 'doc.md', 'content', expect.any(String)],
			],
		] as const)('%s forwards to the renderer', (_label, key, args, expectedSend) => {
			void callbackOf(key)(...args);

			expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
		});
	});

	describe('sessionCrudCallbacks smoke', () => {
		it('setCreateSessionCallback forwards to the renderer', () => {
			callbackOf('createSession')('name', 'claude-code', '/cwd', null, {}).catch(() => {});

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:createSession',
				'name',
				'claude-code',
				'/cwd',
				null,
				{ newAgentId: expect.any(String) },
				expect.any(String),
				false
			);
		});

		it('setCreateSessionCallback picks the new agent id, over one the client sent', () => {
			callbackOf('createSession')('name', 'claude-code', '/cwd', null, {
				newAgentId: 'client-chosen',
			}).catch(() => {});

			const request = findSentCall('remote:createSession');
			const sentId = request?.[5].newAgentId;
			expect(sentId).toEqual(expect.any(String));
			expect(sentId).not.toBe('client-chosen');
			expect(request?.[6]).toBe(`remote:createSession:response:${sentId}`);
		});

		it('setCreateSessionCallback answers with what the renderer reports', async () => {
			const result = callbackOf('createSession')('name', 'claude-code', '/cwd', null, {});
			const request = findSentCall('remote:createSession');
			replyToIpcChannel(request?.[6] as string, { sessionId: request?.[5].newAgentId });

			await expect(result).resolves.toEqual({ sessionId: request?.[5].newAgentId });
		});

		it('setCreateSessionCallback waits a minute, then says the creation is unconfirmed and names the id', async () => {
			await withFakeTimers(async () => {
				const settled = vi.fn();
				const result = callbackOf('createSession')('name', 'claude-code', '/cwd', null, {});
				result.then(settled, settled);
				const request = findSentCall('remote:createSession');

				await vi.advanceTimersByTimeAsync(AGENT_CREATION_REPLY_MS - 1);
				expect(settled).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(1);
				await expect(result).rejects.toThrow(
					`Creation of agent ${request?.[5].newAgentId} is unconfirmed. Check that ID before retrying.`
				);
				expect(ipcMain.removeListener).toHaveBeenCalledWith(request?.[6], expect.any(Function));
			});
		});

		it('setCreateWorktreeSessionCallback waits a minute, then says the creation is unconfirmed and names the branch', async () => {
			await withFakeTimers(async () => {
				const settled = vi.fn();
				const result = callbackOf('createWorktreeSession')('parent-1', { branchName: 'feature/x' });
				result.then(settled, settled);

				await vi.advanceTimersByTimeAsync(AGENT_CREATION_REPLY_MS - 1);
				expect(settled).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(1);
				await expect(result).resolves.toEqual({
					success: false,
					error:
						'Creation of worktree feature/x is unconfirmed. Check that branch before retrying.',
				});
			});
		});

		// Issue #1496: preserve the background flag so create-agent --background doesn't steal focus.
		it('setCreateSessionCallback forwards the background flag', () => {
			callbackOf('createSession')('name', 'claude-code', '/cwd', null, {}, true).catch(() => {});

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:createSession',
				'name',
				'claude-code',
				'/cwd',
				null,
				{ newAgentId: expect.any(String) },
				expect.any(String),
				true
			);
		});

		it('setUpdateSessionConfigCallback forwards to the renderer', () => {
			void callbackOf('updateSessionConfig')('session-1', { nudge: 'be careful' });

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:updateSessionConfig',
				'session-1',
				{ nudge: 'be careful' },
				expect.any(String)
			);
		});

		it.each([{ toolType: 'codex' }, { migrationAction: 'recover' }])(
			'keeps the migration response channel open beyond the settings timeout for %j',
			async (patch) => {
				await withFakeTimers(async () => {
					const completed = vi.fn();
					const resultPromise = callbackOf('updateSessionConfig')('session-1', patch);
					void resultPromise.then(completed);
					await vi.advanceTimersByTimeAsync(6000);
					expect(completed).not.toHaveBeenCalled();
					const report = {
						success: true,
						plan: { id: 'migration' },
						result: { state: 'committed', mappings: [{ tabId: 'preserved-tab' }] },
					};
					answerRemoteRequest('remote:updateSessionConfig', report, 3);
					await expect(resultPromise).resolves.toMatchObject(report);
				});
			}
		);

		it('reports migration timeout as uncertain completion and removes its response listener', async () => {
			await withFakeTimers(async () => {
				const resultPromise = callbackOf('updateSessionConfig')('session-1', { toolType: 'codex' });
				const request = findSentCall('remote:updateSessionConfig');
				await vi.advanceTimersByTimeAsync(110000);
				await expect(resultPromise).resolves.toEqual({
					success: false,
					error:
						'Provider migration response timed out. The operation may still be running; query --migration status before retrying.',
				});
				expect(ipcMain.removeListener).toHaveBeenCalledWith(request?.[3], expect.any(Function));
			});
		});

		it('keeps the short response deadline for ordinary settings edits', async () => {
			await withFakeTimers(async () => {
				const resultPromise = callbackOf('updateSessionConfig')('session-1', {
					nudge: 'be careful',
				});
				await vi.advanceTimersByTimeAsync(5000);
				await expect(resultPromise).resolves.toMatchObject({
					success: false,
					error: 'Renderer did not respond in time',
				});
			});
		});
	});

	describe('groupCrudCallbacks smoke', () => {
		it.each([
			[
				'setCreateGroupCallback forwards to the renderer',
				'createGroup',
				['My Group', '🚀', null, { emoji: '🚀', color: '#EF4444' }],
				[
					'remote:createGroup',
					'My Group',
					'🚀',
					null,
					{ emoji: '🚀', color: '#EF4444' },
					expect.any(String),
				],
			],
			[
				'setCreateGroupCallback sends an empty appearance when none was requested',
				'createGroup',
				['My Group', undefined, undefined],
				['remote:createGroup', 'My Group', undefined, undefined, {}, expect.any(String)],
			],
			[
				'setUpdateGroupCallback forwards the update to the renderer',
				'updateGroup',
				['group-1', { icon: 'rocket', clear: ['color'] }],
				['remote:updateGroup', 'group-1', { icon: 'rocket', clear: ['color'] }, expect.any(String)],
			],
			[
				'setUpdateGroupSettingsCallback forwards the request to the renderer',
				'updateGroupSettings',
				['group-1', { configPatch: { nudgeMessage: 'N' }, publish: true }],
				[
					'remote:updateGroupSettings',
					'group-1',
					{ configPatch: { nudgeMessage: 'N' }, publish: true },
					expect.any(String),
				],
			],
			[
				'setMoveSessionToGroupCallback forwards to the renderer',
				'moveSessionToGroup',
				['session-1', 'group-1'],
				['remote:moveSessionToGroup', 'session-1', 'group-1', expect.any(String)],
			],
		] as const)('%s', (_label, key, args, expectedSend) => {
			void callbackOf(key)(...args);

			expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
		});
	});

	describe('gitCallbacks smoke', () => {
		it.each([
			[
				'setGetGitStatusCallback',
				'getGitStatus',
				['session-1'],
				['remote:getGitStatus', 'session-1', expect.any(String)],
			],
			[
				'setGetGitDiffCallback',
				'getGitDiff',
				['session-1', 'file.ts'],
				['remote:getGitDiff', 'session-1', 'file.ts', expect.any(String)],
			],
		] as const)('%s forwards to the renderer', (_label, key, args, expectedSend) => {
			void callbackOf(key)(...args);

			expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
		});

		it('setGetGitBranchesForSessionCallback throws when the session is not found', async () => {
			await expect(callbackOf('getGitBranchesForSession')('no-such-session')).rejects.toThrow(
				'Session not found'
			);
		});
	});

	describe('groupChatCallbacks smoke', () => {
		it.each([
			[
				'setStartGroupChatCallback',
				'startGroupChat',
				['topic', ['agent-1', 'agent-2'], { moderatorAgentId: 'claude-code', message: 'kick off' }],
				[
					'remote:startGroupChat',
					'topic',
					['agent-1', 'agent-2'],
					expect.any(String),
					{ moderatorAgentId: 'claude-code', message: 'kick off' },
				],
			],
			[
				'setSendGroupChatMessageCallback',
				'sendGroupChatMessage',
				['chat-1', 'hello'],
				['remote:sendGroupChatMessage', 'chat-1', 'hello', expect.any(String)],
			],
		] as const)('%s forwards to the renderer', (_label, key, args, expectedSend) => {
			void callbackOf(key)(...args);

			expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
		});

		it('setSteerGroupChatCallback answers in main: an item id steers the queued item', async () => {
			await expect(
				callbackOf('steerGroupChat')('chat-1', { itemId: 'item-1' })
			).resolves.toMatchObject({ outcome: 'delivered' });
			expect(steerQueuedItem).toHaveBeenCalledWith('chat-1', 'item-1');
			expect(steerNewMessage).not.toHaveBeenCalled();
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});

		it('setSteerGroupChatCallback steers new text, read-only when asked', async () => {
			await expect(
				callbackOf('steerGroupChat')('chat-1', { message: 'also docs', readOnly: true })
			).resolves.toMatchObject({ outcome: 'refused' });
			expect(steerNewMessage).toHaveBeenCalledWith('chat-1', 'also docs', true);
			expect(steerQueuedItem).not.toHaveBeenCalled();
		});

		it('setEditGroupChatQueuedItemCallback edits the text in main, keeping the images', async () => {
			await expect(
				callbackOf('editGroupChatQueuedItem')('chat-1', 'item-1', 'new text')
			).resolves.toEqual({ outcome: 'saved' });
			expect(editQueuedItem).toHaveBeenCalledWith('chat-1', 'item-1', { text: 'new text' });
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});

		it('setGroupChatWorkflowCallback answers in main with the Stage Strip function', async () => {
			await expect(callbackOf('groupChatWorkflow')('chat-1', 'cancel')).resolves.toEqual({
				ok: true,
				run: null,
			});
			expect(runDesktopGroupChatWorkflowAction).toHaveBeenCalledWith('chat-1', 'cancel');
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});
	});

	describe('directorNotesCallbacks smoke', () => {
		it('setGenerateDirectorNotesSynopsisCallback runs the real implementation', async () => {
			const result = await callbackOf('generateDirectorNotesSynopsis', {
				getProcessManager: () => null,
				getAgentDetector: () => null,
			})(7, 'claude-code');

			expect(result).toEqual({
				success: false,
				synopsis: '',
				error: 'Process manager not available',
			});
		});
	});

	describe('autoRunControlCallbacks smoke', () => {
		it.each([
			[
				'setStopAutoRunCallback forwards to the renderer',
				'stopAutoRun',
				['session-1'],
				['remote:stopAutoRun', 'session-1'],
			],
			[
				'setResetAutoRunDocTasksCallback forwards to the renderer via the shared remoteRequest',
				'resetAutoRunDocTasks',
				['session-1', 'doc.md'],
				['remote:resetAutoRunDocTasks', 'session-1', 'doc.md', expect.any(String)],
			],
		] as const)('%s', (_label, key, args, expectedSend) => {
			void callbackOf(key)(...args);

			expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
		});
	});

	describe.each([
		[
			'autoRunSteering callback',
			'autoRunSteeringCommand',
			'remote:autoRunSteeringCommand',
			{ action: 'send', sessionId: 'session-1', text: 'use the v3 endpoint' },
		],
		[
			'diffReview callback',
			'diffReviewCommand',
			'remote:diffReviewCommand',
			{ action: 'list', sessionId: 'session-1' },
		],
		[
			'designPickCommand callback',
			'designPickCommand',
			'remote:designPickCommand',
			{ action: 'remove', sessionId: 'session-1', pickId: 'pick-1' },
		],
		[
			'autoRunProgramme callback',
			'autoRunProgrammeCommand',
			'remote:autoRunProgrammeCommand',
			{ action: 'render', sessionId: 'session-1', entryId: 'entry-1' },
		],
		[
			'autoRunProgramme review queue callback (no agent: the main window)',
			'autoRunProgrammeCommand',
			'remote:autoRunProgrammeCommand',
			{ action: 'queue' },
		],
		[
			'achievementCard callback',
			'achievementCardCommand',
			'remote:achievementCardCommand',
			{ action: 'render' },
		],
	] as const)('%s', (_suiteName, callbackKey, channel, request) => {
		it('forwards the request to the renderer and waits on a response channel', () => {
			void callbackOf(callbackKey)(request);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				channel,
				request,
				expect.stringContaining(`${channel}:response:`)
			);
		});

		it('answers with a failure when no window is available', async () => {
			await expect(
				callbackOf(callbackKey, { getMainWindow: () => null })({
					action: 'list',
					sessionId: 'session-1',
				})
			).resolves.toEqual({
				success: false,
				error: 'Maestro window is not available',
			});
		});
	});

	describe('browserViewport callback', () => {
		it('is registered, and resolves a Coworking id before it reaches the renderer', async () => {
			const callback = callbackOf('browserViewport');
			expect(callback).toBeTypeOf('function');

			const result = await callback({ sessionId: 'session-1', tab: 'browser:42', preset: 'phone' });

			expect(result.success).toBe(false);
			expect(result.error).toContain('No browser tab browser:42 in this agent');
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});
	});

	describe('playbookCallbacks smoke', () => {
		it.each([
			[
				'setListPlaybooksCallback',
				'listPlaybooks',
				['session-1'],
				['remote:listPlaybooks', 'session-1', expect.any(String)],
			],
			[
				'setDeletePlaybookCallback',
				'deletePlaybook',
				['session-1', 'playbook-1'],
				['remote:deletePlaybook', 'session-1', 'playbook-1', expect.any(String)],
			],
		] as const)(
			'%s forwards to the renderer via the shared remoteRequest',
			(_label, key, args, expectedSend) => {
				void callbackOf(key)(...args);

				expect(mockWebContents.send).toHaveBeenCalledWith(...expectedSend);
			}
		);
	});

	describe('settingsCallbacks smoke', () => {
		it('setGetSettingsCallback returns exactly buildWebSettingsSnapshot(settingsStore), so the read and broadcast paths can never silently drift apart', () => {
			expect(callbackOf('getSettings')()).toEqual(buildWebSettingsSnapshot(mockSettingsStore));
		});

		it.each([
			[
				'broadcasts via the live server instance on success - the one callback in this file that closes over `server` at call time, not just registration time',
				true,
			],
			['does NOT broadcast when the renderer reports failure', false],
		] as const)('setSetSettingCallback %s', async (_label, rendererResult) => {
			const server = buildServer();
			const resultPromise = getCallback(server, 'setSetting')('fontSize', 16);
			const request = answerRemoteRequest('remote:setSetting', rendererResult, 3);
			expect(request).toEqual(['remote:setSetting', 'fontSize', 16, expect.any(String)]);

			await expect(resultPromise).resolves.toBe(rendererResult);
			if (rendererResult) {
				expect(server.broadcastSettingsChanged).toHaveBeenCalledWith(
					expect.objectContaining({ theme: 'dracula' })
				);
			} else {
				expect(server.broadcastSettingsChanged).not.toHaveBeenCalled();
			}
		});

		it('setGetGroupsCallback derives sessionIds from the sessions store', () => {
			const groups = callbackOf('getGroups')();

			expect(groups).toEqual([expect.objectContaining({ id: 'group-1', name: 'Test Group' })]);
			expect(Array.isArray(groups[0].sessionIds)).toBe(true);
		});
	});

	describe('tabCallbacks smoke', () => {
		it('does not focus a destroyed session window', async () => {
			const show = vi.fn();
			const focus = vi.fn();
			const { webContents: secondaryWebContents } = setupSecondaryWindow(true, { show, focus });

			await expect(
				callbackOf('selectSession')('session-in-secondary-window', undefined, true)
			).resolves.toBe(false);
			expect(show).not.toHaveBeenCalled();
			expect(focus).not.toHaveBeenCalled();
			expect(secondaryWebContents.send).not.toHaveBeenCalled();
		});

		it('routes command requests only to the window that owns the session', async () => {
			const { webContents: secondaryWebContents } = setupSecondaryWindow();
			const resultPromise = callbackOf('executeCommand')(
				'session-in-secondary-window',
				'hello owner',
				'ai',
				'tab-1'
			);

			expect(
				mockWebContents.send.mock.calls.some((call) => call[0] === 'remote:executeCommand')
			).toBe(false);
			const request = answerRemoteRequest(
				'remote:executeCommand',
				{ accepted: true },
				-1,
				secondaryWebContents as unknown as Partial<WebContents>
			);
			expect(request).toEqual([
				'remote:executeCommand',
				'session-in-secondary-window',
				'hello owner',
				'ai',
				'tab-1',
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				expect.any(String),
			]);
			await expect(resultPromise).resolves.toMatchObject({ accepted: true });
		});

		it('routes tab requests only to the window that owns the session', async () => {
			const { webContents: secondaryWebContents } = setupSecondaryWindow();
			const server = buildServer();
			const resultPromise = getCallback(server, 'newTab')('session-in-secondary-window');

			expect(mockWebContents.send).not.toHaveBeenCalledWith(
				'remote:newTab',
				expect.anything(),
				expect.anything(),
				expect.anything()
			);
			expect(secondaryWebContents.send).toHaveBeenCalledWith(
				'remote:newTab',
				'session-in-secondary-window',
				expect.any(String),
				false
			);
			answerRemoteRequest(
				'remote:newTab',
				{ tabId: 'new-tab' },
				2,
				secondaryWebContents as unknown as Partial<WebContents>
			);
			await expect(resultPromise).resolves.toEqual({ tabId: 'new-tab' });

			const closePromise = getCallback(server, 'closeTab')(
				'session-in-secondary-window',
				'new-tab'
			);
			answerRemoteRequest(
				'remote:closeTab',
				true,
				3,
				secondaryWebContents as unknown as Partial<WebContents>
			);
			await expect(closePromise).resolves.toBe(true);
			expect(secondaryWebContents.send).toHaveBeenCalledWith(
				'remote:closeTab',
				'session-in-secondary-window',
				'new-tab',
				expect.any(String)
			);
			expect(mockWebContents.send).not.toHaveBeenCalledWith(
				'remote:closeTab',
				expect.anything(),
				expect.anything()
			);
		});

		it('setNewTabCallback mints a distinct response channel per call, so overlapping requests cannot collide', () => {
			const callback = callbackOf('newTab');

			void callback('session-1');
			void callback('session-1');

			const newTabSends = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.filter(
				(call) => call[0] === 'remote:newTab'
			);
			expect(newTabSends).toHaveLength(2);
			const [firstChannel, secondChannel] = newTabSends.map((call) => call[2] as string);
			expect(firstChannel).not.toBe(secondChannel);
		});

		it('routes document graph requests to the window that owns the session', async () => {
			const { webContents: secondaryWebContents } = setupSecondaryWindow();
			const params = {
				sessionId: 'session-in-secondary-window',
				files: ['/repo/README.md'],
			};

			await expect(callbackOf('openDocumentGraph')(params)).resolves.toBe(true);
			expect(secondaryWebContents.send).toHaveBeenCalledWith('remote:openDocumentGraph', params);
			expect(mockWebContents.send).not.toHaveBeenCalledWith('remote:openDocumentGraph', params);
		});
	});
});
