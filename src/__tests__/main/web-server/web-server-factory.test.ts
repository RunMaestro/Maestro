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
vi.mock('electron', () => ({
	ipcMain: {
		once: vi.fn(),
		removeListener: vi.fn(),
		on: vi.fn(),
		handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
			ipcHandlers.set(channel, handler);
		},
	},
	app: {
		getPath: vi.fn().mockReturnValue('/tmp/userData'),
		getVersion: vi.fn().mockReturnValue('0.16.17'),
		on: vi.fn(),
	},
	BrowserWindow: {
		getAllWindows: vi.fn().mockReturnValue([]),
	},
}));

// Mock WebServer - use class syntax to make it a proper constructor
// Note: Mock the specific file path that web-server-factory.ts imports from
vi.mock('../../../main/web-server/WebServer', () => {
	return {
		WebServer: class MockWebServer {
			port: number;
			securityToken: string | undefined;
			setRemoteHostStatusProvider = vi.fn();
			setStartAutoRunCallback = vi.fn();
			setControlAutoRunCallback = vi.fn();
			options: { lanAccess?: boolean } | undefined;
			// Origin policy: the factory points this at the tunnel's public URL.
			setTrustedOriginsProvider = vi.fn();
			setGetSessionsCallback = vi.fn();
			setGetSessionDetailCallback = vi.fn();
			setGetThemeCallback = vi.fn();
			setGetBionifyReadingModeCallback = vi.fn();
			setGetCustomCommandsCallback = vi.fn();
			setGetHistoryCallback = vi.fn();
			setWriteToSessionCallback = vi.fn();
			setExecuteCommandCallback = vi.fn();
			setInterruptSessionCallback = vi.fn();
			setSwitchModeCallback = vi.fn();
			setSelectSessionCallback = vi.fn();
			setSelectTabCallback = vi.fn();
			setNewTabCallback = vi.fn();
			setCloseTabCallback = vi.fn();
			setReopenTabCallback = vi.fn();
			setRenameTabCallback = vi.fn();
			setStarTabCallback = vi.fn();
			setSnoozeCommandCallback = vi.fn();
			setClosedTabCommandCallback = vi.fn();
			setRecallCommandCallback = vi.fn();
			setMessagePinCommandCallback = vi.fn();
			setAccountCommandCallback = vi.fn();
			setAutoRunSteeringCommandCallback = vi.fn();
			setDiffReviewCommandCallback = vi.fn();
			setWindowCommandCallback = vi.fn();
			setThroughputGaugeCommandCallback = vi.fn();
			setReorderTabCallback = vi.fn();
			setToggleBookmarkCallback = vi.fn();
			setOpenFileTabCallback = vi.fn();
			setOpenBrowserTabCallback = vi.fn();
			setCloseBrowserTabCallback = vi.fn();
			setPickBrowserElementCallback = vi.fn();
			setBrowserViewportCallback = vi.fn();
			setDesignPickCommandCallback = vi.fn();
			setOpenTerminalTabCallback = vi.fn();
			setWriteTerminalTabCallback = vi.fn();
			setListTerminalTabsCallback = vi.fn();
			setReadTerminalTabCallback = vi.fn();
			setNewAITabWithPromptCallback = vi.fn();
			setConsultAgentCallback = vi.fn();
			setNoteAgentDelegationCallback = vi.fn();
			setReleaseQueueItemCallback = vi.fn();
			setConfirmQueueItemCallback = vi.fn();
			setEnqueueCommandCallback = vi.fn();
			setListQueueCallback = vi.fn();
			setRemoveQueueItemCallback = vi.fn();
			setMergeQueueItemCallback = vi.fn();
			setEditQueueItemCallback = vi.fn();
			setMoveQueueItemCallback = vi.fn();
			setSendQueueItemNowCallback = vi.fn();
			setSteerQueueItemCallback = vi.fn();
			setSetQueueItemPausedCallback = vi.fn();
			setRefreshFileTreeCallback = vi.fn();
			setRefreshAutoRunDocsCallback = vi.fn();
			setConfigureAutoRunCallback = vi.fn();
			setLaunchGoalRunCallback = vi.fn();
			setSessionAutoRunFolderCallback = vi.fn();
			setGetAutoRunDocsCallback = vi.fn();
			setGetAutoRunDocContentCallback = vi.fn();
			setSaveAutoRunDocCallback = vi.fn();
			setStopAutoRunCallback = vi.fn();
			// Auto Run parity additions - task reset, error recovery, playbook CRUD.
			// The factory wires these during createWebServer; without the stubs
			// the module-under-test throws TypeError on startup.
			setResetAutoRunDocTasksCallback = vi.fn();
			setResumeAutoRunErrorCallback = vi.fn();
			setSkipAutoRunDocumentCallback = vi.fn();
			setAbortAutoRunErrorCallback = vi.fn();
			setListPlaybooksCallback = vi.fn();
			setCreatePlaybookCallback = vi.fn();
			setUpdatePlaybookCallback = vi.fn();
			setDeletePlaybookCallback = vi.fn();
			setGetSettingsCallback = vi.fn();
			setSetSettingCallback = vi.fn();
			// Added with `maestro-cli open`: the factory wires this on every build,
			// so omitting it makes every test in this file throw.
			setOpenModalCallback = vi.fn();
			setNotificationInboxCallback = vi.fn();
			// Network-roam handling: the factory subscribes so it can push the new
			// LAN URL to every window when the machine changes networks.
			setOnLocalAddressChanged = vi.fn();
			setOpenDocumentGraphCallback = vi.fn();
			setGetGroupsCallback = vi.fn();
			broadcastSettingsChanged = vi.fn();
			setCreateGroupCallback = vi.fn();
			setRenameGroupCallback = vi.fn();
			setUpdateGroupCallback = vi.fn();
			setUpdateGroupSettingsCallback = vi.fn();
			setDeleteGroupCallback = vi.fn();
			setMoveSessionToGroupCallback = vi.fn();
			setCreateSessionCallback = vi.fn();
			setCreateWorktreeSessionCallback = vi.fn();
			setDeleteSessionCallback = vi.fn();
			setRenameSessionCallback = vi.fn();
			setUpdateSessionCwdCallback = vi.fn();
			setUpdateSessionSshCallback = vi.fn();
			setUpdateSessionConfigCallback = vi.fn();
			setGetGitStatusCallback = vi.fn();
			setGetGitDiffCallback = vi.fn();
			setGetGitBranchesForSessionCallback = vi.fn();
			setListWorktreesForSessionCallback = vi.fn();
			setGetGroupChatsCallback = vi.fn();
			setStartGroupChatCallback = vi.fn();
			setGetGroupChatStateCallback = vi.fn();
			setStopGroupChatCallback = vi.fn();
			setArchiveGroupChatCallback = vi.fn();
			setSetGroupChatUnreadCallback = vi.fn();
			setSendGroupChatMessageCallback = vi.fn();
			setSteerGroupChatCallback = vi.fn();
			setEditGroupChatQueuedItemCallback = vi.fn();
			setGroupChatWorkflowCallback = vi.fn();
			setTabContextOpCallback = vi.fn();
			setCreateGistCallback = vi.fn();
			setGetCueStatusCallback = vi.fn();
			setGetCueSubscriptionsCallback = vi.fn();
			setToggleCueSubscriptionCallback = vi.fn();
			setSetCueSubscriptionGateCallback = vi.fn();
			setSetCueSubscriptionInjectionScreenCallback = vi.fn();
			setGetCueActivityCallback = vi.fn();
			setTriggerCueSubscriptionCallback = vi.fn();
			setCueParityActionCallback = vi.fn();
			setGetUsageDashboardCallback = vi.fn();
			setGetAchievementsCallback = vi.fn();
			setGenerateDirectorNotesSynopsisCallback = vi.fn();
			setWriteToTerminalCallback = vi.fn();
			setResizeTerminalCallback = vi.fn();
			setSpawnTerminalForWebCallback = vi.fn();
			setKillTerminalForWebCallback = vi.fn();
			setNotifyToastCallback = vi.fn();
			setNotifyCenterFlashCallback = vi.fn();
			setGetMarketplaceManifestCallback = vi.fn();
			setGetMarketplaceDocumentCallback = vi.fn();
			setGetMarketplaceReadmeCallback = vi.fn();
			setImportMarketplacePlaybookCallback = vi.fn();
			setListDesktopSessionsCallback = vi.fn();
			setGetSessionHistoryCallback = vi.fn();
			// Concerto: Movement (in-app panels) + Cadenza (HUD cards) bridge callbacks.
			// The factory wires these during createWebServer; without the stubs the
			// module-under-test throws TypeError on startup.
			setCadenzaViewCallback = vi.fn();
			setMovementViewCallback = vi.fn();
			setGetMovementStateCallback = vi.fn();
			setGetMovementDesignerInspectionCallback = vi.fn();
			setInteractMovementDesignerCallback = vi.fn();

			constructor(port: number, securityToken?: string, options?: { lanAccess?: boolean }) {
				this.port = port;
				this.securityToken = securityToken;
				this.options = options;
			}
		},
	};
});

// Mock themes
// Mock the tunnel manager: the factory reads its URL for the origin policy.
vi.mock('../../../main/tunnel-manager', () => ({
	tunnelManager: {
		getStatus: vi.fn().mockReturnValue({ isRunning: false, url: null, error: null }),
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

// Mock logger
vi.mock('../../../main/utils/logger', () => ({
	logger: {
		debug: vi.fn(),
		info: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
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
vi.mock('../../../main/utils/sentry', () => ({
	captureException: vi.fn(),
}));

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
		};
	});

	describe('createWebServerFactory', () => {
		it('should create a loopback-only server unless LAN access is asked for', () => {
			const createWebServer = createWebServerFactory(deps);

			expect((createWebServer() as any).options).toEqual({});
			expect((createWebServer({ lanAccess: true }) as any).options).toEqual({ lanAccess: true });
		});

		it('should trust the running tunnel origin and nothing when no tunnel is up', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;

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
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'bionifyReadingMode') return true;
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;

			expect(server.setGetBionifyReadingModeCallback).toHaveBeenCalledTimes(1);
			const callback = server.setGetBionifyReadingModeCallback.mock.calls[0][0];
			expect(callback()).toBe(true);
			expect(mockSettingsStore.get).toHaveBeenCalledWith('bionifyReadingMode', false);
		});

		it('should use random port (0) when custom port is disabled', () => {
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'webInterfaceUseCustomPort') return false;
				if (key === 'webInterfaceCustomPort') return 9999;
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			// Check that the server was created with port 0 (random)
			expect((server as any).port).toBe(0);
		});

		it('should use custom port when enabled', () => {
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'webInterfaceUseCustomPort') return true;
				if (key === 'webInterfaceCustomPort') return 9999;
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			// Check that the server was created with custom port
			expect((server as any).port).toBe(9999);
		});

		describe('persistent web link port', () => {
			function settings(values: Record<string, unknown>) {
				vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) =>
					key in values ? values[key] : defaultValue
				);
			}

			it('binds the Live Mode port it held last time, so the URL survives a restart', () => {
				settings({ persistentWebLink: true, webInterfaceLastPort: 51234 });

				const server = createWebServerFactory(deps)({ lanAccess: true });

				expect((server as any).port).toBe(51234);
			});

			it('keeps the loopback CLI server on a random port', () => {
				settings({ persistentWebLink: true, webInterfaceLastPort: 51234 });

				const server = createWebServerFactory(deps)();

				expect((server as any).port).toBe(0);
			});

			it('uses a random port when the link is not persistent', () => {
				settings({ persistentWebLink: false, webInterfaceLastPort: 51234 });

				const server = createWebServerFactory(deps)({ lanAccess: true });

				expect((server as any).port).toBe(0);
			});

			it('lets a custom port win over the remembered one', () => {
				settings({
					persistentWebLink: true,
					webInterfaceLastPort: 51234,
					webInterfaceUseCustomPort: true,
					webInterfaceCustomPort: 9999,
				});

				const server = createWebServerFactory(deps)({ lanAccess: true });

				expect((server as any).port).toBe(9999);
			});

			it.each([null, 0, -1, 70000, 1.5, '51234'])(
				'ignores a remembered port that cannot be bound (%s)',
				(lastPort) => {
					settings({ persistentWebLink: true, webInterfaceLastPort: lastPort });

					const server = createWebServerFactory(deps)({ lanAccess: true });

					expect((server as any).port).toBe(0);
				}
			);
		});

		it('should not pass security token when persistentWebLink is false', () => {
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'persistentWebLink') return false;
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			expect((server as any).securityToken).toBeUndefined();
		});

		it('should use stored token when persistentWebLink is true and token is a valid UUID', () => {
			const validUuid = '550e8400-e29b-4bd4-a716-446655440000';
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'persistentWebLink') return true;
				if (key === 'webAuthToken') return validUuid;
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			expect((server as any).securityToken).toBe(validUuid);
		});

		it('should reject invalid stored token and generate a new UUID', () => {
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'persistentWebLink') return true;
				if (key === 'webAuthToken') return 'not-a-valid-uuid';
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			// Should have generated a new token, not used the invalid one
			expect((server as any).securityToken).not.toBe('not-a-valid-uuid');
			expect((server as any).securityToken).toBeDefined();
			expect(mockSettingsStore.set).toHaveBeenCalledWith('webAuthToken', expect.any(String));
			// Token written to settings must match the one given to the server
			const storedToken = vi
				.mocked(mockSettingsStore.set)
				.mock.calls.find(([key]) => key === 'webAuthToken')?.[1];
			expect((server as any).securityToken).toBe(storedToken);
			// Generated replacement must be a valid UUID v4
			expect(storedToken).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
			);
		});

		it('should generate and store new token when persistentWebLink is true and no token exists', () => {
			vi.mocked(mockSettingsStore.get).mockImplementation((key: string, defaultValue?: any) => {
				if (key === 'persistentWebLink') return true;
				if (key === 'webAuthToken') return null;
				return defaultValue;
			});

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			// Should have generated a token and stored it
			expect((server as any).securityToken).toBeDefined();
			expect(typeof (server as any).securityToken).toBe('string');
			expect(mockSettingsStore.set).toHaveBeenCalledWith('webAuthToken', expect.any(String));
			// Token written to settings must match the one given to the server
			const storedToken = vi
				.mocked(mockSettingsStore.set)
				.mock.calls.find(([key]) => key === 'webAuthToken')?.[1];
			expect((server as any).securityToken).toBe(storedToken);
			// Generated token must be a valid UUID v4
			expect(storedToken).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
			);
		});
	});

	describe('Concerto movement callback behavior', () => {
		beforeEach(() => {
			mockSettingsStore.get = vi.fn((key: string, defaultValue?: unknown) => {
				if (key === 'encoreFeatures') return { concerto: true };
				return defaultValue;
			}) as WebServerFactoryDependencies['settingsStore']['get'];
		});

		it('rejects a bodyless transition to HTML when no document exists', async () => {
			const server = createWebServerFactory(deps)() as any;
			const callback = server.setMovementViewCallback.mock.calls[0][0];

			await expect(callback({ op: 'update', id: 'native-panel', viewType: 'html' })).resolves.toBe(
				false
			);

			expect(
				(mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.some(
					([channel]) => channel === 'remote:movement'
				)
			).toBe(false);
		});

		it('defers concurrent HTML updates until the active inspection completes', async () => {
			applyMovementHtmlPayload({
				op: 'add',
				id: 'mockup',
				viewType: 'html',
				body: '<button>Original</button>',
			});
			const server = createWebServerFactory(deps)() as any;
			const inspectionCallback = server.setGetMovementDesignerInspectionCallback.mock.calls[0][0];
			const movementCallback = server.setMovementViewCallback.mock.calls[0][0];

			const inspectionPromise = inspectionCallback('mockup');
			const inspectionRequest = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:getMovementDesignerInspection'
			);
			expect(inspectionRequest).toEqual([
				'remote:getMovementDesignerInspection',
				'mockup',
				1,
				expect.any(String),
			]);

			const updatePromise = movementCallback({
				op: 'update',
				id: 'mockup',
				viewType: 'html',
				body: '<button>Updated</button>',
			});
			expect(getConcertoHtmlDocumentRevision('movement', 'mockup')).toBe(1);
			expect(
				(mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.some(
					([channel]) => channel === 'remote:movement'
				)
			).toBe(false);

			(mockWebContents.send as ReturnType<typeof vi.fn>).mockImplementation(
				(channel: string, ...args: unknown[]) => {
					if (channel !== 'remote:movement') return;
					const responseChannel = args[1] as string;
					const responseListener = vi
						.mocked(ipcMain.on)
						.mock.calls.find((call) => call[0] === responseChannel)?.[1];
					queueMicrotask(() => responseListener?.({ sender: mockWebContents } as never, true));
				}
			);
			const inspectionResponseChannel = inspectionRequest?.[3] as string;
			const inspectionResponseListener = vi
				.mocked(ipcMain.on)
				.mock.calls.find((call) => call[0] === inspectionResponseChannel)?.[1];
			inspectionResponseListener?.({ sender: mockWebContents } as never, null);

			await expect(Promise.all([inspectionPromise, updatePromise])).resolves.toEqual([null, true]);
			expect(getConcertoHtmlDocumentRevision('movement', 'mockup')).toBe(2);
		});
	});

	describe('getSessionsCallback behavior', () => {
		it('should return sessions with mapped data', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			// Get the callback that was registered
			const setGetSessionsCallback = server.setGetSessionsCallback as ReturnType<typeof vi.fn>;
			const callback = setGetSessionsCallback.mock.calls[0][0];

			const sessions = callback();

			expect(Array.isArray(sessions)).toBe(true);
			expect(sessions.length).toBeGreaterThan(0);
			expect(sessions[0]).toHaveProperty('id');
			expect(sessions[0]).toHaveProperty('name');
			expect(sessions[0]).toHaveProperty('toolType');
		});
	});

	describe('listDesktopSessionsCallback behavior', () => {
		const getCallback = () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const setter = server.setListDesktopSessionsCallback as ReturnType<typeof vi.fn>;
			return setter.mock.calls[0][0];
		};
		const getListing = () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const setter = server.setListDesktopSessionsCallback as ReturnType<typeof vi.fn>;
			return setter.mock.calls[0][0]();
		};

		it('reports a persisted busy tab as busy without a managed process', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
					activeTabId: 'tab-a',
					aiTabs: [{ id: 'tab-a', state: 'busy' }],
				},
			]);

			expect(getCallback()().sessions[0].state).toBe('busy');
		});

		it('overrides stale idle when the tab has a live managed process', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
					activeTabId: 'tab-a',
					aiTabs: [{ id: 'tab-a', state: 'idle' }],
				},
			]);
			mockProcessManager.get.mockImplementation((id: string) =>
				id === 'agent-a-ai-tab-a' ? { pid: 123 } : undefined
			);

			expect(getCallback()().sessions[0].state).toBe('busy');
		});

		it('keeps an inactive sibling idle when only the active tab is running', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
					activeTabId: 'tab-a',
					aiTabs: [
						{ id: 'tab-a', state: 'idle' },
						{ id: 'tab-b', state: 'idle' },
					],
				},
			]);
			mockProcessManager.get.mockImplementation((id: string) =>
				id === 'agent-a-ai-tab-a' ? { pid: 123 } : undefined
			);

			const entries = getCallback()().sessions;
			expect(entries.map((entry: { state: string }) => entry.state)).toEqual(['busy', 'idle']);
		});

		it('uses active CLI activity and preserves unknown state when evidence is absent', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
					activeTabId: 'tab-a',
					aiTabs: [{ id: 'tab-a' }, { id: 'tab-b' }],
				},
			]);
			vi.mocked(getSessionIdsBusyWithCli).mockReturnValue(new Set(['agent-a']));

			const entries = getCallback()().sessions;
			expect(entries.map((entry: { state: string }) => entry.state)).toEqual(['busy', 'unknown']);
		});

		it('reports hidden and tab-order membership for every stored AI tab (#2008)', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
					activeTabId: 'tab-a',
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
				},
			]);

			const entries = getCallback()().sessions;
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
				{
					id: 'agent-a',
					name: 'Backend',
					toolType: 'claude-code',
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
				},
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
					visibility: 'visible',
				},
				expect.objectContaining({ tabId: 'b1', name: 'Docs', target: 'https://example.test/' }),
				expect.objectContaining({ tabId: 't1', target: '/repo', visibility: 'orphaned' }),
			]);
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
					{ id: 'parent', cwd: '/project', aiTabs: [] },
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
				const callback = (server.setListDesktopSessionsCallback as ReturnType<typeof vi.fn>).mock
					.calls[0][0];
				const readSnapshot = async () =>
					pianolaScopeSnapshotFromDesktop({ success: true, ...callback() });
				const snapshot = await readSnapshot();
				expect(snapshot.owners.map((owner) => owner.id)).toEqual(['parent', 'child']);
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
			const callback = (server.setListDesktopSessionsCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];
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
			const callback = (server.setListDesktopSessionsCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];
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
		// Session shape with three logs at known timestamps so --since / --tail
		// boundaries are unambiguous. Stored on `mockSessionsStore` per-test so
		// we can vary the ordering / source mix without churning the outer
		// fixture.
		const stockSession = (logs: Array<Record<string, unknown>>) => [
			{
				id: 'agent-a',
				name: 'Backend',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/test/path',
				aiTabs: [
					{
						id: 'tab-1',
						agentSessionId: 'claude-uuid-1',
						logs,
					},
				],
				activeTabId: 'tab-1',
			},
		];

		const getCallback = () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const setGetSessionHistoryCallback = server.setGetSessionHistoryCallback as ReturnType<
				typeof vi.fn
			>;
			return setGetSessionHistoryCallback.mock.calls[0][0];
		};

		it('returns null when the tab id does not match any open tab', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue(
				stockSession([{ id: 'log-1', source: 'user', text: 'hi', timestamp: 100 }])
			);

			const callback = getCallback();
			expect(callback('tab-bogus')).toBeNull();
		});

		it('returns the full transcript with derived roles when no filters are passed', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue(
				stockSession([
					{ id: 'log-1', source: 'user', text: 'hi', timestamp: 100 },
					{ id: 'log-2', source: 'ai', text: 'hello', timestamp: 200 },
					{ id: 'log-3', source: 'stdout', text: 'legacy reply', timestamp: 300 },
				])
			);

			const callback = getCallback();
			const result = callback('tab-1');

			expect(result).not.toBeNull();
			expect(result.tabId).toBe('tab-1');
			expect(result.agentId).toBe('agent-a');
			expect(result.agentSessionId).toBe('claude-uuid-1');
			expect(result.messages).toHaveLength(3);
			expect(result.messages.map((m: { role: string }) => m.role)).toEqual([
				'user',
				'assistant',
				// `stdout` collapses to `assistant` because legacy / non-AI agent
				// flows store assistant replies under that source.
				'assistant',
			]);
		});

		it('drops messages at or before --sinceMs (cursor is exclusive)', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue(
				stockSession([
					{ id: 'log-1', source: 'user', text: 'a', timestamp: 100 },
					{ id: 'log-2', source: 'ai', text: 'b', timestamp: 200 },
					{ id: 'log-3', source: 'user', text: 'c', timestamp: 300 },
				])
			);

			const callback = getCallback();
			const result = callback('tab-1', { sinceMs: 200 });

			// `> sinceMs` (not `>=`) keeps the cursor exclusive so a Discord
			// bot can reuse the last received timestamp without seeing the
			// same message twice on the next poll.
			expect(result.messages).toHaveLength(1);
			expect(result.messages[0].id).toBe('log-3');
		});

		it('returns an empty array for --tail 0 (the slice(-0) foot-gun)', () => {
			// Regression guard for the original `slice(-options.tail)` bug:
			// `-0 === 0`, so `slice(-0)` returned the full array and `--tail 0`
			// silently shipped the entire transcript instead of nothing.
			vi.mocked(mockSessionsStore.get).mockReturnValue(
				stockSession([
					{ id: 'log-1', source: 'user', text: 'a', timestamp: 100 },
					{ id: 'log-2', source: 'ai', text: 'b', timestamp: 200 },
				])
			);

			const callback = getCallback();
			const result = callback('tab-1', { tail: 0 });

			expect(result.messages).toEqual([]);
		});

		it('returns the last N messages when --tail is positive', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue(
				stockSession([
					{ id: 'log-1', source: 'user', text: 'a', timestamp: 100 },
					{ id: 'log-2', source: 'ai', text: 'b', timestamp: 200 },
					{ id: 'log-3', source: 'user', text: 'c', timestamp: 300 },
				])
			);

			const callback = getCallback();
			const result = callback('tab-1', { tail: 2 });

			expect(result.messages).toHaveLength(2);
			expect(result.messages.map((m: { id: string }) => m.id)).toEqual(['log-2', 'log-3']);
		});

		it('clamps --tail above the transcript length to the full transcript', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue(
				stockSession([
					{ id: 'log-1', source: 'user', text: 'a', timestamp: 100 },
					{ id: 'log-2', source: 'ai', text: 'b', timestamp: 200 },
				])
			);

			const callback = getCallback();
			const result = callback('tab-1', { tail: 99 });

			expect(result.messages).toHaveLength(2);
		});
	});

	describe('writeToSessionCallback behavior', () => {
		it('should return false when processManager is null', () => {
			deps.getProcessManager = vi.fn().mockReturnValue(null);
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setWriteCallback = server.setWriteToSessionCallback as ReturnType<typeof vi.fn>;
			const callback = setWriteCallback.mock.calls[0][0];

			const result = callback('session-1', 'test data');

			expect(result).toBe(false);
			expect(logger.warn).toHaveBeenCalled();
		});

		it('should return false when session not found', () => {
			vi.mocked(mockSessionsStore.get).mockReturnValue([]);
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setWriteCallback = server.setWriteToSessionCallback as ReturnType<typeof vi.fn>;
			const callback = setWriteCallback.mock.calls[0][0];

			const result = callback('non-existent-session', 'test data');

			expect(result).toBe(false);
		});

		it('should write to AI process when inputMode is ai', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setWriteCallback = server.setWriteToSessionCallback as ReturnType<typeof vi.fn>;
			const callback = setWriteCallback.mock.calls[0][0];

			callback('session-1', 'test data');

			expect(mockProcessManager.write).toHaveBeenCalledWith('session-1-ai', 'test data');
		});
	});

	describe('executeCommandCallback behavior', () => {
		/**
		 * Answer the delivery-receipt channel the factory minted for the most
		 * recent `remote:executeCommand` send, standing in for the renderer.
		 * The acknowledgement must originate from the owning webContents.
		 */
		const answerReceipt = (accepted: boolean, reason?: string, queued?: unknown): unknown[] => {
			const send = mockWebContents.send as ReturnType<typeof vi.fn>;
			const call = [...send.mock.calls]
				.reverse()
				.find((c: unknown[]) => c[0] === 'remote:executeCommand');
			if (!call) throw new Error('no remote:executeCommand send was issued');
			const receiptChannel = call[call.length - 1] as string;
			const listener = vi.mocked(ipcMain.on).mock.calls.find((c) => c[0] === receiptChannel)?.[1];
			listener?.(
				{ sender: mockWebContents } as never,
				queued === undefined ? { accepted, reason } : { accepted, reason, queued }
			);
			// What the renderer was sent, without the receipt channel.
			return call.slice(0, -1);
		};

		// M19: a hosted agent's host queued a forced message behind its running turn.
		it('answers a receipt that says the host queued it with the queued item', async () => {
			const server = createWebServerFactory(deps)();
			const callback = (server.setExecuteCommandCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];
			const pending = callback('session-1', 'work', 'ai', 'tab', true);
			answerReceipt(true, undefined, { itemId: 'q-7', position: 2 });
			await expect(pending).resolves.toEqual({ queued: true, itemId: 'q-7', queuePosition: 2 });
		});

		it.each([
			['a non-object', 'q-7'],
			['an empty item id', { itemId: '', position: 1 }],
			['an overlong item id', { itemId: 'x'.repeat(201), position: 1 }],
			['a position below 1', { itemId: 'q-7', position: 0 }],
			['a fractional position', { itemId: 'q-7', position: 1.5 }],
		])('reads a receipt whose queued field is %s as plainly accepted', async (_label, queued) => {
			const server = createWebServerFactory(deps)();
			const callback = (server.setExecuteCommandCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];
			const pending = callback('session-1', 'work', 'ai', 'tab', true);
			answerReceipt(true, undefined, queued);
			await expect(pending).resolves.toBe(true);
		});

		it('forwards the host dispatch marker and waits for the owning renderer receipt', async () => {
			const server = createWebServerFactory(deps)();
			const callback = (server.setExecuteCommandCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];
			const pending = callback(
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
				expect.any(String)
			);
			answerReceipt(true);
			await expect(pending).resolves.toBe(true);
		});

		it('should return false when mainWindow is null', async () => {
			deps.getMainWindow = vi.fn().mockReturnValue(null);
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const result = await callback('session-1', 'test command');

			expect(result).toBe(false);
			expect(logger.warn).toHaveBeenCalled();
		});

		it('should send command to renderer (omitting tabId routes to active tab)', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'test command', 'ai');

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
			]);
			await expect(resultPromise).resolves.toBe(true);
		});

		it('forwards tabId to the renderer so `dispatch --session <tabId>` writes into the requested tab', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'follow up', 'ai', 'tab-7');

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
			]);
			await expect(resultPromise).resolves.toBe(true);
		});

		it('forwards force=true to the renderer so `dispatch --force` bypasses the renderer busy guard', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'concurrent write', 'ai', undefined, true);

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
			]);
			await expect(resultPromise).resolves.toBe(true);
		});

		it('forwards images so pasted attachments reach the renderer alongside the prompt', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const images = ['data:image/png;base64,abc', 'data:image/png;base64,def'];
			const resultPromise = callback(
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
			]);
			await expect(resultPromise).resolves.toBe(true);
		});

		// V1 secondary defect: `success` used to mean "an IPC send was issued", so
		// a dispatch to a tab that does not exist was acknowledged as success.
		// `success` now means the renderer accepted the command for execution.
		it('resolves false when the renderer rejects the command (nonexistent target)', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'test command', 'ai', 'no-such-tab');
			answerReceipt(false, 'tab-not-found:no-such-tab');

			await expect(resultPromise).resolves.toBe(false);
			// Only the reason CODE is logged. The detail half is dropped because
			// this line is persisted at warn level and a reason can carry remote
			// input or a path-bearing error string (CWE-532, review of PR #1357).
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
				vi.useFakeTimers();
				try {
					const server = createWebServerFactory(deps)();
					const callback = vi.mocked(server.setExecuteCommandCallback).mock.calls[0][0];
					const receipt = vi.fn();
					const result = callback(
						'session-1',
						'delayed command',
						'ai',
						'tab-1',
						false,
						undefined,
						true,
						undefined,
						true
					).then(receipt);
					await vi.advanceTimersByTimeAsync(2200);
					expect(receipt).not.toHaveBeenCalled();
					answerReceipt(accepted, accepted ? undefined : 'remote-spawn-error:Native refusal');
					await result;
					expect(receipt).toHaveBeenCalledExactlyOnceWith(accepted);
				} finally {
					vi.useRealTimers();
				}
			}
		);

		it('resolves false when no renderer claims the command within the window', async () => {
			vi.useFakeTimers();
			try {
				const createWebServer = createWebServerFactory(deps);
				const server = createWebServer();

				const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
				const callback = setExecuteCallback.mock.calls[0][0];

				const resultPromise = callback('session-1', 'test command', 'ai');
				// No renderer claim at all - a wedged renderer. Must not hang the
				// CLI, must not lie: an unclaimed command is never run.
				await vi.advanceTimersByTimeAsync(3000);

				await expect(resultPromise).resolves.toBe(false);
				expect(logger.warn).toHaveBeenCalledWith(
					expect.stringContaining('No renderer claimed the command'),
					'WebServer'
				);
			} finally {
				vi.useRealTimers();
			}
		});

		// The renderer has the command and is still starting the turn (a slow
		// `git status`, a spawn held behind a synopsis writer). The CLI has its
		// own 10s reply deadline, so main reports the handover instead of the
		// failure a single reply timer used to report for a prompt that ran.
		it('reports a claimed command that is slow to start as delivered', async () => {
			vi.useFakeTimers();
			try {
				const server = createWebServerFactory(deps)();
				const callback = (server.setExecuteCommandCallback as ReturnType<typeof vi.fn>).mock
					.calls[0][0];

				const resultPromise = callback('session-1', 'test command', 'ai');
				const send = mockWebContents.send as ReturnType<typeof vi.fn>;
				const call = [...send.mock.calls]
					.reverse()
					.find((c: unknown[]) => c[0] === 'remote:executeCommand');
				const receiptChannel = call?.[call.length - 1] as string;
				expect(
					ipcHandlers.get(REMOTE_COMMAND_CLAIM_CHANNEL)?.(
						{ sender: mockWebContents },
						receiptChannel
					)
				).toBe(true);

				// Past the claim window, and past the outcome window after it.
				await vi.advanceTimersByTimeAsync(3000 + 4000);

				await expect(resultPromise).resolves.toBe(true);
				expect(logger.warn).not.toHaveBeenCalledWith(
					expect.stringContaining('No renderer claimed the command'),
					'WebServer'
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it('resolves false when the renderer answers with a malformed receipt', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'test command', 'ai');
			const send = mockWebContents.send as ReturnType<typeof vi.fn>;
			const call = [...send.mock.calls]
				.reverse()
				.find((c: unknown[]) => c[0] === 'remote:executeCommand');
			const receiptChannel = call?.[call.length - 1] as string;
			vi.mocked(ipcMain.on).mock.calls.find((c) => c[0] === receiptChannel)?.[1]?.(
				{ sender: mockWebContents } as never,
				'sure thing'
			);

			await expect(resultPromise).resolves.toBe(false);
		});

		it('preserves consult chains and mention routing while strict native delivery requires a receipt', async () => {
			vi.useFakeTimers();
			try {
				const server = createWebServerFactory(deps)();
				const callback = vi.mocked(server.setExecuteCommandCallback).mock.calls[0][0];
				const routing = 'consult-first' as const;
				const consultChain = { chainId: 'chain-native', depth: 2 };
				const result = callback(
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
					expect.any(String)
				);
				await vi.advanceTimersByTimeAsync(3000);
				await rejected;
			} finally {
				vi.useRealTimers();
			}
		});

		it('does not log raw command text at info level (info shows length only)', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setExecuteCallback = server.setExecuteCommandCallback as ReturnType<typeof vi.fn>;
			const callback = setExecuteCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'super-secret-token-do-not-leak', 'ai');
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
		/**
		 * Reply to the response channel the factory minted for the most recent
		 * `remote:enqueueCommand` send, standing in for the renderer.
		 */
		const answerEnqueue = (result: unknown): void => {
			const send = mockWebContents.send as ReturnType<typeof vi.fn>;
			const call = [...send.mock.calls]
				.reverse()
				.find((c: unknown[]) => c[0] === 'remote:enqueueCommand');
			if (!call) throw new Error('no remote:enqueueCommand send was issued');
			// Send args: (channel, sessionId, command, responseChannel, ...)
			const responseChannel = call[3] as string;
			const listener = vi
				.mocked(ipcMain.once)
				.mock.calls.find((c) => c[0] === responseChannel)?.[1];
			listener?.({} as never, result);
		};

		const invokeEnqueue = (server: ReturnType<ReturnType<typeof createWebServerFactory>>) => {
			const setEnqueue = server.setEnqueueCommandCallback as ReturnType<typeof vi.fn>;
			return setEnqueue.mock.calls[0][0]('session-1', 'wake up', 'ai', 'ghost-tab');
		};

		// Task 7b: the reason is what lets a dispatch callback tell "the caller's
		// --callback-tab is gone" apart from every other failure, so it has to
		// survive the renderer -> main hop rather than being parsed away.
		it('forwards a machine-readable failure reason from the renderer', async () => {
			const server = createWebServerFactory(deps)();
			const resultPromise = invokeEnqueue(server);

			answerEnqueue({ success: false, error: 'Tab not found: ghost-tab', reason: 'tab-not-found' });

			await expect(resultPromise).resolves.toEqual(
				expect.objectContaining({
					success: false,
					error: 'Tab not found: ghost-tab',
					reason: 'tab-not-found',
				})
			);
		});

		it('carries ran: true when the renderer ran one of its own commands (/history)', async () => {
			const server = createWebServerFactory(deps)();
			const resultPromise = invokeEnqueue(server);

			answerEnqueue({ success: true, tabId: 'tab-1', queued: false, ran: true });

			await expect(resultPromise).resolves.toEqual(
				expect.objectContaining({ success: true, queued: false, ran: true })
			);
		});

		it('drops an unrecognised reason instead of passing it through', async () => {
			const server = createWebServerFactory(deps)();
			const resultPromise = invokeEnqueue(server);

			answerEnqueue({ success: false, error: 'boom', reason: 'something-new' });

			await expect(resultPromise).resolves.toEqual(
				expect.objectContaining({ success: false, reason: undefined })
			);
		});

		it('leaves the reason undefined on a successful enqueue', async () => {
			const server = createWebServerFactory(deps)();
			const resultPromise = invokeEnqueue(server);

			answerEnqueue({ success: true, tabId: 'tab-1', queued: true, queuePosition: 2 });

			await expect(resultPromise).resolves.toEqual(
				expect.objectContaining({ success: true, tabId: 'tab-1', queued: true, reason: undefined })
			);
		});
	});

	describe('interruptSessionCallback behavior', () => {
		const interruptCallback = () => {
			const server = createWebServerFactory(deps)();
			const setInterruptCallback = server.setInterruptSessionCallback as ReturnType<typeof vi.fn>;
			return setInterruptCallback.mock.calls[0][0];
		};
		/** Answer the renderer side of the `remote:interrupt` request. */
		const answerInterrupt = (reply: unknown) => {
			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:interrupt'
			);
			const responseChannel = request?.[request.length - 1];
			vi.mocked(ipcMain.on).mock.calls.find((call) => call[0] === responseChannel)?.[1]?.(
				{ sender: mockWebContents } as never,
				reply
			);
			return request;
		};

		it('answers RENDERER_UNAVAILABLE when no window owns the agent', async () => {
			deps.getMainWindow = vi.fn().mockReturnValue(null);

			const result = await interruptCallback()('session-1');

			expect(result).toMatchObject({
				success: false,
				code: 'RENDERER_UNAVAILABLE',
				sessionId: 'session-1',
				tabId: null,
			});
		});

		it('forwards the tab to the renderer and reports exited once its turn is gone', async () => {
			// The turn is live when the request arrives and gone when main checks.
			mockProcessManager.getAll = vi
				.fn()
				.mockReturnValue([{ sessionId: 'session-1-ai-tab-1', startTime: 5, isTerminal: false }]);

			const resultPromise = interruptCallback()('session-1', 'tab-1');
			const request = answerInterrupt({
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

			const resultPromise = interruptCallback()('session-1');
			const request = answerInterrupt({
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
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setSwitchModeCallback = server.setSwitchModeCallback as ReturnType<typeof vi.fn>;
			const callback = setSwitchModeCallback.mock.calls[0][0];

			const result = await callback('session-1', 'terminal');

			expect(result).toBe(true);
			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:switchMode',
				'session-1',
				'terminal',
				// Placement rides along on the IPC hop. switch_mode defaults to
				// foreground because background would make the verb a no-op against
				// the agent on screen.
				false
			);
		});
	});

	describe('getThemeCallback behavior', () => {
		it('should return theme from getThemeById', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setThemeCallback = server.setGetThemeCallback as ReturnType<typeof vi.fn>;
			const callback = setThemeCallback.mock.calls[0][0];

			const theme = callback();

			expect(getThemeById).toHaveBeenCalled();
			expect(theme).toEqual({ id: 'dracula', name: 'Dracula' });
		});
	});

	describe('getHistoryCallback behavior', () => {
		it('should get entries for specific session', () => {
			const mockHistoryManager = {
				getEntries: vi.fn().mockReturnValue([{ id: 1 }]),
				getEntriesByProjectPath: vi.fn(),
				getAllEntries: vi.fn(),
			};
			vi.mocked(getHistoryManager).mockReturnValue(mockHistoryManager as any);

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setHistoryCallback = server.setGetHistoryCallback as ReturnType<typeof vi.fn>;
			const callback = setHistoryCallback.mock.calls[0][0];

			callback(undefined, 'session-1');

			expect(mockHistoryManager.getEntries).toHaveBeenCalledWith('session-1');
		});

		it('should get entries by project path', () => {
			const mockHistoryManager = {
				getEntries: vi.fn(),
				getEntriesByProjectPath: vi.fn().mockReturnValue([{ id: 1 }]),
				getAllEntries: vi.fn(),
			};
			vi.mocked(getHistoryManager).mockReturnValue(mockHistoryManager as any);

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setHistoryCallback = server.setGetHistoryCallback as ReturnType<typeof vi.fn>;
			const callback = setHistoryCallback.mock.calls[0][0];

			callback('/test/project');

			expect(mockHistoryManager.getEntriesByProjectPath).toHaveBeenCalledWith('/test/project');
		});

		it('should get all entries when no filter', () => {
			const mockHistoryManager = {
				getEntries: vi.fn(),
				getEntriesByProjectPath: vi.fn(),
				getAllEntries: vi.fn().mockReturnValue([{ id: 1 }]),
			};
			vi.mocked(getHistoryManager).mockReturnValue(mockHistoryManager as any);

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();

			const setHistoryCallback = server.setGetHistoryCallback as ReturnType<typeof vi.fn>;
			const callback = setHistoryCallback.mock.calls[0][0];

			callback();

			expect(mockHistoryManager.getAllEntries).toHaveBeenCalled();
		});
	});

	describe('importMarketplacePlaybookCallback behavior', () => {
		// Helper that wires deps to a sessions array + sshRemotes array, builds
		// the factory, and returns the registered import callback.
		const setupImportCallback = (
			sessions: Array<Record<string, unknown>>,
			sshRemotes: Array<Record<string, unknown>>
		) => {
			mockSessionsStore.get = vi.fn((key: string, defaultValue?: any) => {
				if (key === 'sessions') return sessions;
				return defaultValue;
			}) as any;
			const originalSettingsGet = mockSettingsStore.get as (
				key: string,
				defaultValue?: unknown
			) => unknown;
			mockSettingsStore.get = vi.fn((key: string, defaultValue?: any) => {
				if (key === 'sshRemotes') return sshRemotes;
				return originalSettingsGet(key, defaultValue);
			}) as any;
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const setImport = server.setImportMarketplacePlaybookCallback as ReturnType<typeof vi.fn>;
			return setImport.mock.calls[0][0] as (
				sessionId: string,
				playbookId: string,
				targetFolderName: string
			) => Promise<{ success: boolean; error?: string }>;
		};

		it('should fail loudly when sessionSshRemoteConfig.enabled but remoteId points at no entry', async () => {
			// Mirrors the desktop IPC test: a session with SSH explicitly
			// enabled but an unresolvable remoteId must NOT silently land the
			// playbook on the local filesystem.
			const callback = setupImportCallback(
				[
					{
						id: 'session-1',
						autoRunFolderPath: '/auto-run',
						sessionSshRemoteConfig: {
							enabled: true,
							remoteId: 'non-existent-remote',
						},
					},
				],
				[]
			);

			const result = await callback('session-1', 'pb', 'dest');

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found or disabled');
			expect(importMarketplacePlaybook).not.toHaveBeenCalled();
		});

		it('should fail loudly when the matching SSH remote entry is disabled', async () => {
			const callback = setupImportCallback(
				[
					{
						id: 'session-1',
						autoRunFolderPath: '/auto-run',
						sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					},
				],
				[{ id: 'remote-1', enabled: false }]
			);

			const result = await callback('session-1', 'pb', 'dest');

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found or disabled');
			expect(importMarketplacePlaybook).not.toHaveBeenCalled();
		});

		it('should fail loudly when sessionSshRemoteConfig.enabled but remoteId is null', async () => {
			const callback = setupImportCallback(
				[
					{
						id: 'session-1',
						autoRunFolderPath: '/auto-run',
						sessionSshRemoteConfig: { enabled: true, remoteId: null },
					},
				],
				[]
			);

			const result = await callback('session-1', 'pb', 'dest');

			expect(result.success).toBe(false);
			expect(result.error).toContain('SSH remote not found or disabled');
			expect(importMarketplacePlaybook).not.toHaveBeenCalled();
		});

		it('should treat sessionSshRemoteConfig.enabled === false as no SSH and import locally', async () => {
			// A session with `enabled: false` and a populated remoteId must
			// NOT be treated as remote - `enabled` is the source of truth.
			// We assert the resolver returned `undefined` for sshConfig (i.e.
			// no remote was looked up); whether the downstream import call
			// succeeds is irrelevant - we only care that the SSH gate let it
			// through as a local import.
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
		// Regression: previously this callback forwarded the request to the
		// renderer via `remote:getCueSubscriptions` and waited 30 s for a
		it('registers getCueStatus callback returning engine status and leaseBlockedReason', async () => {
			const getCueStatus = vi.fn().mockReturnValue({
				enabled: false,
				leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 42)',
			});

			const createWebServer = createWebServerFactory({ ...deps, getCueStatus });
			const server = createWebServer() as any;

			expect(server.setGetCueStatusCallback).toHaveBeenCalledTimes(1);
			const callback = server.setGetCueStatusCallback.mock.calls[0][0];
			await expect(callback()).resolves.toEqual({
				enabled: false,
				leaseBlockedReason: 'Cue engine lease is held by another Maestro process (pid 42)',
			});
			expect(getCueStatus).toHaveBeenCalledTimes(1);
		});

		it('falls back to { enabled: false, leaseBlockedReason: null } when getCueStatus is absent', async () => {
			const createWebServer = createWebServerFactory({ ...deps });
			const server = createWebServer() as any;

			const callback = server.setGetCueStatusCallback.mock.calls[0][0];
			await expect(callback()).resolves.toEqual({
				enabled: false,
				leaseBlockedReason: null,
			});
		});

		// response, but no renderer handler existed. Every `maestro-cli cue
		// list` call timed out. Now it must call the injected graph-data
		// dependency directly and flatten the result.
		it('flattens engine graph data into CueSubscriptionInfo[] without any IPC bounce', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Obsidian Digest',
					toolType: 'claude-code',
					subscriptions: [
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
					],
				},
				{
					sessionId: 'agent-2',
					sessionName: 'Obsidian Git',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'Git Script',
							event: 'time.scheduled',
							enabled: false,
							prompt: '',
							schedule_times: ['07:00'],
							action: 'command',
							pipeline_name: 'Obsidian Daily Pipe',
						},
					],
				},
			]);

			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;

			expect(server.setGetCueSubscriptionsCallback).toHaveBeenCalledTimes(1);
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];

			const all = await callback();
			expect(getCueGraphData).toHaveBeenCalledTimes(1);
			expect(all).toHaveLength(3);
			expect(all[0]).toMatchObject({
				// `sessionId::pipeline::name` - the pipeline discriminator
				// prevents collisions when two pipelines in the same session
				// each define a sub with the same name.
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
			// CodeRabbit #983 (major): without the pipeline discriminator,
			// both rows would emit id `agent-1::Foo` and a downstream toggle
			// would mutate the wrong subscription. Lock in distinct ids.
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Worker',
					toolType: 'claude-code',
					subscriptions: [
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
					],
				},
			]);
			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];
			const all = await callback();
			expect(all).toHaveLength(2);
			expect(all[0].id).toBe('agent-1::Pipeline A::Foo');
			expect(all[1].id).toBe('agent-1::Pipeline B::Foo');
			expect(new Set(all.map((s: { id: string }) => s.id)).size).toBe(2);
		});

		it('falls back to the -chain-N stripped base name when pipeline_name is absent (legacy YAML)', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Worker',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'LegacyPipe-chain-2',
							event: 'agent.completed',
							enabled: true,
							prompt: '',
							source_session: 'Worker',
						},
					],
				},
			]);
			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];
			const [entry] = await callback();
			expect(entry.id).toBe('agent-1::LegacyPipe::LegacyPipe-chain-2');
		});

		it('renders schedule_days alongside schedule_times in the CLI schedule string', async () => {
			// Greptile #982 + Pedram: previously `schedule_days` was silently
			// dropped from the flattened output, so day-pinned schedules
			// looked indistinguishable from every-day schedules in `cue list`.
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Worker',
					toolType: 'claude-code',
					subscriptions: [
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
					],
				},
			]);
			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];
			const all = await callback();
			expect(all[0].schedule).toBe('07:00 (Mon, Wed, Fri)');
			expect(all[1].schedule).toBe('days: Sat, Sun');
		});

		it('filters by sessionId when one is supplied', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Obsidian Digest',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'Digest Script',
							event: 'time.scheduled',
							enabled: true,
							prompt: '',
							schedule_times: ['07:00'],
						},
					],
				},
				{
					sessionId: 'agent-2',
					sessionName: 'Obsidian Git',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'Git Script',
							event: 'time.scheduled',
							enabled: true,
							prompt: '',
							schedule_times: ['07:00'],
						},
					],
				},
			]);

			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];

			const filtered = await callback('agent-2');
			expect(filtered).toHaveLength(1);
			expect(filtered[0].sessionId).toBe('agent-2');
		});

		// Issue #2046: every heartbeat showed "never triggered" because the
		// callback hard-coded triggerCount 0 and never set lastTriggered.
		it('fills lastTriggered and triggerCount from the event journal per session and name', async () => {
			const getCueGraphData = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					sessionName: 'Ops',
					toolType: 'claude-code',
					subscriptions: [
						{
							name: 'hourly-heartbeat',
							event: 'time.heartbeat',
							enabled: true,
							prompt: '',
							interval_minutes: 60,
						},
						{ name: 'idle', event: 'time.heartbeat', enabled: true, prompt: '' },
					],
				},
				{
					sessionId: 'agent-2',
					sessionName: 'Other',
					toolType: 'claude-code',
					subscriptions: [
						{ name: 'hourly-heartbeat', event: 'time.heartbeat', enabled: true, prompt: '' },
					],
				},
			]);
			const getCueSubscriptionTriggerStats = vi.fn().mockReturnValue([
				{
					sessionId: 'agent-1',
					subscriptionName: 'hourly-heartbeat',
					triggerCount: 312,
					lastTriggered: 1_700_000_000_000,
				},
			]);

			const createWebServer = createWebServerFactory({
				...deps,
				getCueGraphData,
				getCueSubscriptionTriggerStats,
			});
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];

			const all = await callback();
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
				{
					sessionId: 'agent-1',
					sessionName: 'Pedsidian',
					toolType: 'claude-code',
					subscriptions: [
						{ name: 'sms-poll', event: 'time.heartbeat', enabled: true, prompt: '' },
						{ name: 'flaky', event: 'time.heartbeat', enabled: true, prompt: '' },
						{ name: 'fine', event: 'time.heartbeat', enabled: true, prompt: '' },
					],
				},
				{
					sessionId: 'agent-2',
					sessionName: 'Other',
					toolType: 'claude-code',
					subscriptions: [{ name: 'sms-poll', event: 'time.heartbeat', enabled: true, prompt: '' }],
				},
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

			const createWebServer = createWebServerFactory({
				...deps,
				getCueGraphData,
				getCueFailureStreaks,
			});
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];

			const all = await callback();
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
			// Below the threshold: the streak is visible, health stays ok.
			expect(all[1]).toMatchObject({
				name: 'flaky',
				health: 'ok',
				failureStreak: { consecutiveFailures: 1 },
			});
			expect(all[2]).toMatchObject({ name: 'fine', health: 'ok' });
			expect(all[2].failureStreak).toBeUndefined();
			// Same name on another agent does not inherit agent-1's streak.
			expect(all[3]).toMatchObject({ sessionId: 'agent-2', health: 'ok' });
			expect(all[3].failureStreak).toBeUndefined();
		});

		it('returns [] and warns when the engine dependency is missing', async () => {
			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData: undefined });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];

			const result = await callback();
			expect(result).toEqual([]);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('getCueGraphData dependency not available'),
				'WebServer'
			);
		});
	});

	describe('Cue toggle callback', () => {
		// Regression: previously this callback forwarded the request to the
		// renderer via `remote:toggleCueSubscription` and waited 10 s for a
		// response, but no renderer handler existed. Every web-UI toggle
		// silently no-op'd. Now it must call the injected dep directly.
		// Subscription ids follow `${sessionId}::${pipeline}::${name}` so
		// two pipelines under one session that share a sub name don't
		// collide (CodeRabbit #983 major).
		it('delegates straight to setCueSubscriptionEnabled without any IPC bounce', async () => {
			const setCueSubscriptionEnabled = vi.fn().mockResolvedValue(true);
			const createWebServer = createWebServerFactory({ ...deps, setCueSubscriptionEnabled });
			const server = createWebServer() as any;

			expect(server.setToggleCueSubscriptionCallback).toHaveBeenCalledTimes(1);
			const callback = server.setToggleCueSubscriptionCallback.mock.calls[0][0];

			const ok = await callback('agent-1::Obsidian Daily Pipe::Digest Script', false);
			expect(setCueSubscriptionEnabled).toHaveBeenCalledWith(
				'agent-1::Obsidian Daily Pipe::Digest Script',
				false
			);
			expect(ok).toBe(true);
		});

		it('propagates a false return when the engine cannot find the subscription', async () => {
			const setCueSubscriptionEnabled = vi.fn().mockResolvedValue(false);
			const createWebServer = createWebServerFactory({ ...deps, setCueSubscriptionEnabled });
			const server = createWebServer() as any;
			const callback = server.setToggleCueSubscriptionCallback.mock.calls[0][0];

			const ok = await callback('agent-1::P::Missing', true);
			expect(ok).toBe(false);
		});

		it('returns false and warns when the dep is missing', async () => {
			const createWebServer = createWebServerFactory({
				...deps,
				setCueSubscriptionEnabled: undefined,
			});
			const server = createWebServer() as any;
			const callback = server.setToggleCueSubscriptionCallback.mock.calls[0][0];

			const ok = await callback('agent-1::P::Digest Script', false);
			expect(ok).toBe(false);
			expect(logger.warn).toHaveBeenCalledWith(
				expect.stringContaining('setCueSubscriptionEnabled dependency not available'),
				'WebServer'
			);
		});
	});

	describe('Cue gate callback', () => {
		it('delegates to setCueSubscriptionGate, for a set and for a removal', async () => {
			const setCueSubscriptionGate = vi.fn().mockResolvedValue({ ok: true, updated: ['Triage'] });
			const createWebServer = createWebServerFactory({ ...deps, setCueSubscriptionGate });
			const server = createWebServer() as any;

			expect(server.setSetCueSubscriptionGateCallback).toHaveBeenCalledTimes(1);
			const callback = server.setSetCueSubscriptionGateCallback.mock.calls[0][0];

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
			const createWebServer = createWebServerFactory({
				...deps,
				setCueSubscriptionGate: undefined,
			});
			const server = createWebServer() as any;
			const callback = server.setSetCueSubscriptionGateCallback.mock.calls[0][0];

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
			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];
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
			const createWebServer = createWebServerFactory({
				...deps,
				setCueSubscriptionInjectionScreen,
			});
			const server = createWebServer() as any;

			expect(server.setSetCueSubscriptionInjectionScreenCallback).toHaveBeenCalledTimes(1);
			const callback = server.setSetCueSubscriptionInjectionScreenCallback.mock.calls[0][0];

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
			const createWebServer = createWebServerFactory({
				...deps,
				setCueSubscriptionInjectionScreen: undefined,
			});
			const server = createWebServer() as any;
			const callback = server.setSetCueSubscriptionInjectionScreenCallback.mock.calls[0][0];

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
			const createWebServer = createWebServerFactory({ ...deps, getCueGraphData });
			const server = createWebServer() as any;
			const callback = server.setGetCueSubscriptionsCallback.mock.calls[0][0];
			const [screened, plain] = await callback();

			// `false` is a setting the caller has to be able to read back.
			expect(screened).toMatchObject({ screenInjection: false, injectionThreshold: 0.6 });
			expect(plain).not.toHaveProperty('screenInjection');
			expect(plain).not.toHaveProperty('injectionThreshold');
		});
	});

	describe('Cue activity callback', () => {
		// Same dead-bridge fix as the subscriptions callback: previously this
		// forwarded `remote:getCueActivity` to the renderer with no listener,
		// so the web UI activity tab always rendered empty after a 30 s stall.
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
			const createWebServer = createWebServerFactory({ ...deps, getCueActivityLog });
			const server = createWebServer() as any;

			expect(server.setGetCueActivityCallback).toHaveBeenCalledTimes(1);
			const callback = server.setGetCueActivityCallback.mock.calls[0][0];

			const entries = await callback();
			expect(getCueActivityLog).toHaveBeenCalledTimes(1);
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				id: 'run-1',
				// Same identity contract as the subscriptions list, so a
				// web UI could navigate from an activity row to the toggle
				// callback without re-deriving the id.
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
			const getCueActivityLog = vi.fn().mockReturnValue([
				{
					...sampleRun,
					pipelineName: undefined,
					subscriptionName: 'LegacyPipe-chain-2',
				},
			]);
			const createWebServer = createWebServerFactory({ ...deps, getCueActivityLog });
			const server = createWebServer() as any;
			const callback = server.setGetCueActivityCallback.mock.calls[0][0];

			const [entry] = await callback();
			expect(entry.subscriptionId).toBe('agent-1::LegacyPipe::LegacyPipe-chain-2');
		});

		it('filters by sessionId before applying limit, keeping the newest runs', async () => {
			// The engine's log is oldest first; the view is newest first, and
			// `limit` keeps the newest N (see toCueActivityEntries).
			const getCueActivityLog = vi.fn().mockReturnValue([
				{ ...sampleRun, runId: 'run-a', sessionId: 'agent-1' },
				{ ...sampleRun, runId: 'run-b', sessionId: 'agent-2' },
				{ ...sampleRun, runId: 'run-c', sessionId: 'agent-1' },
			]);
			const createWebServer = createWebServerFactory({ ...deps, getCueActivityLog });
			const server = createWebServer() as any;
			const callback = server.setGetCueActivityCallback.mock.calls[0][0];

			const filtered = await callback('agent-1', 1);
			expect(filtered).toHaveLength(1);
			expect(filtered[0].id).toBe('run-c');
		});

		it('collapses timeout / stopped engine statuses into the web "failed" enum', async () => {
			const getCueActivityLog = vi.fn().mockReturnValue([
				{ ...sampleRun, runId: 'r1', status: 'timeout', stderr: 'took too long' },
				{ ...sampleRun, runId: 'r2', status: 'stopped', stderr: 'user kill' },
				{ ...sampleRun, runId: 'r3', status: 'failed', stderr: 'oops' },
			]);
			const createWebServer = createWebServerFactory({ ...deps, getCueActivityLog });
			const server = createWebServer() as any;
			const callback = server.setGetCueActivityCallback.mock.calls[0][0];

			const entries = await callback();
			expect(entries.map((e: any) => e.status)).toEqual(['failed', 'failed', 'failed']);
			// stderr should surface as `result` for non-completed runs so the
			// dashboard can show why it failed without re-fetching stdout.
			expect(entries.find((e: any) => e.id === 'r1').result).toBe('took too long');
		});

		it('returns [] and warns when the dep is missing', async () => {
			const createWebServer = createWebServerFactory({
				...deps,
				getCueActivityLog: undefined,
			});
			const server = createWebServer() as any;
			const callback = server.setGetCueActivityCallback.mock.calls[0][0];

			const entries = await callback();
			expect(entries).toEqual([]);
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
		it('setEnqueueCommandCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setEnqueueCommandCallback.mock.calls[0][0];

			const chain = { chainId: 'chain-queued', depth: 2 };
			void callback('session-1', 'do the thing', 'ai', 'tab-1', undefined, true, true, chain);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:enqueueCommand',
				'session-1',
				'do the thing',
				expect.any(String),
				'ai',
				'tab-1',
				undefined,
				true,
				true,
				chain,
				undefined,
				undefined
			);
		});

		it("setEnqueueCommandCallback forwards a Federation sender's turn overrides after the control slot", () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const callback = (server.setEnqueueCommandCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];
			const overrides = { model: 'opus', readOnly: true };

			void callback(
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
				overrides
			);

			expect(mockWebContents.send).toHaveBeenCalledWith(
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
				overrides
			);
		});

		it('setEnqueueCommandCallback forwards a dispatch --routing to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const callback = (server.setEnqueueCommandCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];

			void callback(
				'session-1',
				'tell @Backend',
				'ai',
				'tab-1',
				undefined,
				true,
				false,
				undefined,
				'handoff'
			);

			expect(mockWebContents.send).toHaveBeenCalledWith(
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
				undefined
			);
		});

		// main's own dispatch-callback delivery marks the item so the renderer never
		// offers Steer on it; the flag has to survive the hop to the renderer.
		it('setEnqueueCommandCallback forwards the dispatch-callback mark to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer();
			const callback = (server.setEnqueueCommandCallback as ReturnType<typeof vi.fn>).mock
				.calls[0][0];

			void callback(
				'session-1',
				'[Maestro dispatch callback]',
				'ai',
				'tab-1',
				undefined,
				true,
				undefined,
				{ chainId: 'chain', depth: 1 },
				undefined,
				true
			);

			expect(mockWebContents.send).toHaveBeenCalledWith(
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
				true
			);
		});

		it('setListQueueCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setListQueueCallback.mock.calls[0][0];

			void callback('session-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:listQueue',
				'session-1',
				expect.any(String)
			);
		});

		it('setRemoveQueueItemCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setRemoveQueueItemCallback.mock.calls[0][0];

			void callback('session-1', 'item-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:removeQueueItem',
				'session-1',
				'item-1',
				expect.any(String)
			);
		});

		it('setSetQueueItemPausedCallback forwards hold / resume to the renderer', () => {
			const server = createWebServerFactory(deps)() as any;
			const callback = server.setSetQueueItemPausedCallback.mock.calls[0][0];

			void callback('session-1', 'item-1', true);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:setQueueItemPaused',
				'session-1',
				'item-1',
				true,
				expect.any(String)
			);
		});

		it('setSteerQueueItemCallback forwards to the renderer and validates its reply', async () => {
			const server = createWebServerFactory(deps)() as any;
			const callback = server.setSteerQueueItemCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'item-1');
			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:steerQueueItem'
			);
			expect(request).toEqual(['remote:steerQueueItem', 'session-1', 'item-1', expect.any(String)]);
			const responseListener = vi
				.mocked(ipcMain.once)
				.mock.calls.find((call) => call[0] === request?.[3])?.[1];
			responseListener?.({} as never, {
				success: true,
				result: { outcome: 'delivered', verdict: 'delivered' },
			});

			await expect(resultPromise).resolves.toEqual({
				success: true,
				result: { outcome: 'delivered', verdict: 'delivered' },
			});
		});

		it('setSteerQueueItemCallback reports a malformed reply as a failure, not an outcome', async () => {
			const server = createWebServerFactory(deps)() as any;
			const callback = server.setSteerQueueItemCallback.mock.calls[0][0];

			const resultPromise = callback('session-1', 'item-1');
			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:steerQueueItem'
			);
			const responseListener = vi
				.mocked(ipcMain.once)
				.mock.calls.find((call) => call[0] === request?.[3])?.[1];
			responseListener?.({} as never, { success: true, result: { outcome: 'exploded' } });

			await expect(resultPromise).resolves.toMatchObject({ success: false });
		});

		it('routes agent-scoped queue requests to the window that owns the agent', () => {
			const secondaryWebContents = {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			};
			const secondaryWindow = {
				isDestroyed: vi.fn().mockReturnValue(false),
				webContents: secondaryWebContents,
			};
			deps.getWindowForSession = vi
				.fn()
				.mockReturnValue(secondaryWindow as unknown as BrowserWindow);
			const server = createWebServerFactory(deps)() as any;

			void server.setSteerQueueItemCallback.mock.calls[0][0]('session-2', 'item-1');
			void server.setRemoveQueueItemCallback.mock.calls[0][0]('session-2', 'item-2');
			void server.setEnqueueCommandCallback.mock.calls[0][0]('session-2', 'hi', 'ai');

			const channels = secondaryWebContents.send.mock.calls.map((call) => call[0]);
			expect(channels).toEqual([
				'remote:steerQueueItem',
				'remote:removeQueueItem',
				'remote:enqueueCommand',
			]);
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});
	});

	describe('gistCallbacks smoke', () => {
		it('setCreateGistCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setCreateGistCallback.mock.calls[0][0];

			void callback('session-1', 'a description', true);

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
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setCreateGistCallback.mock.calls[0][0];

			void callback('session-1', '', false, 'provider-session-9', true);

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
		const contextOpCallback = () => {
			const server = createWebServerFactory(deps)() as any;
			return server.setTabContextOpCallback.mock.calls[0][0];
		};
		/** Answer the renderer side of one context-op request. */
		const answer = (channel: string, reply: unknown, webContents = mockWebContents) => {
			const request = (webContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === channel
			);
			const responseChannel = request?.[request.length - 1];
			vi.mocked(ipcMain.on).mock.calls.find((call) => call[0] === responseChannel)?.[1]?.(
				{ sender: webContents } as never,
				reply
			);
			return request;
		};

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
			const resultPromise = contextOpCallback()(request);

			const sent = answer(channel, { success: true, newTabId: 'tab-new' });

			expect(sent?.[1]).toEqual(request);
			await expect(resultPromise).resolves.toEqual({ success: true, newTabId: 'tab-new' });
		});

		it('sends to the window that owns the source agent', () => {
			const secondaryWebContents = {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			};
			const secondaryWindow = {
				isDestroyed: vi.fn().mockReturnValue(false),
				webContents: secondaryWebContents,
			};
			deps.getWindowForSession = vi
				.fn()
				.mockReturnValue(secondaryWindow as unknown as BrowserWindow);

			void contextOpCallback()({ op: 'compact', sessionId: 'session-2' });

			expect(deps.getWindowForSession).toHaveBeenCalledWith('session-2');
			expect(secondaryWebContents.send).toHaveBeenCalledWith(
				'remote:summarizeContext',
				{ op: 'compact', sessionId: 'session-2' },
				expect.any(String)
			);
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});

		it('turns a malformed reply into a failure', async () => {
			const resultPromise = contextOpCallback()({ op: 'compact', sessionId: 'session-1' });

			answer('remote:summarizeContext', 'yes');

			await expect(resultPromise).resolves.toMatchObject({ success: false });
		});

		it('answers timedOut when the renderer outlives the budget', async () => {
			vi.useFakeTimers();
			try {
				const resultPromise = contextOpCallback()({
					op: 'merge',
					sessionId: 'source-1',
					targetSessionId: 'target-1',
				});

				await vi.advanceTimersByTimeAsync(60_000);

				await expect(resultPromise).resolves.toMatchObject({
					success: false,
					timedOut: true,
				});
			} finally {
				vi.useRealTimers();
			}
		});

		it('fails at once when no window is available', async () => {
			deps.getMainWindow = vi.fn().mockReturnValue(null);

			await expect(contextOpCallback()({ op: 'compact', sessionId: 'session-1' })).resolves.toEqual(
				{ success: false, error: 'Maestro window is not available' }
			);
		});
	});

	describe('usageAchievementsCallbacks smoke', () => {
		it('registers no usage dashboard callback (no renderer answers it)', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;

			expect(server.setGetUsageDashboardCallback).not.toHaveBeenCalled();
		});

		it('setGetAchievementsCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetAchievementsCallback.mock.calls[0][0];

			void callback();

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:getAchievements',
				expect.any(String)
			);
		});
	});

	describe('autoRunConfigCallbacks smoke', () => {
		it('setConfigureAutoRunCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setConfigureAutoRunCallback.mock.calls[0][0];

			void callback('session-1', { enabled: true });

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:configureAutoRun',
				'session-1',
				{ enabled: true },
				expect.any(String)
			);
		});

		it('setGetAutoRunDocsCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetAutoRunDocsCallback.mock.calls[0][0];

			void callback('session-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:getAutoRunDocs',
				'session-1',
				expect.any(String)
			);
		});

		it('setSaveAutoRunDocCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setSaveAutoRunDocCallback.mock.calls[0][0];

			void callback('session-1', 'doc.md', 'content');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:saveAutoRunDoc',
				'session-1',
				'doc.md',
				'content',
				expect.any(String)
			);
		});
	});

	describe('sessionCrudCallbacks smoke', () => {
		it('setCreateSessionCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setCreateSessionCallback.mock.calls[0][0];

			// No reply is sent here, so the create ends unconfirmed a minute on.
			callback('name', 'claude-code', '/cwd', null, {}).catch(() => {});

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

		// The host picks the new agent's id before the renderer is asked, so a
		// reply that never comes can still name the agent to look for.
		it('setCreateSessionCallback picks the new agent id, over one the client sent', () => {
			const server = createWebServerFactory(deps)() as any;
			const callback = server.setCreateSessionCallback.mock.calls[0][0];

			callback('name', 'claude-code', '/cwd', null, { newAgentId: 'client-chosen' }).catch(
				() => {}
			);

			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:createSession'
			);
			const sentId = request?.[5].newAgentId;
			expect(sentId).toEqual(expect.any(String));
			expect(sentId).not.toBe('client-chosen');
			expect(request?.[6]).toBe(`remote:createSession:response:${sentId}`);
		});

		it('setCreateSessionCallback answers with what the renderer reports', async () => {
			const server = createWebServerFactory(deps)() as any;
			const callback = server.setCreateSessionCallback.mock.calls[0][0];

			const result = callback('name', 'claude-code', '/cwd', null, {});
			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:createSession'
			);
			const respond = vi
				.mocked(ipcMain.once)
				.mock.calls.find((call) => call[0] === request?.[6])?.[1];
			respond?.({} as never, { sessionId: request?.[5].newAgentId });

			await expect(result).resolves.toEqual({ sessionId: request?.[5].newAgentId });
		});

		// A large roster can take longer to save than an ordinary bridge request
		// waits. Ten seconds used to report a failure for an agent that was then
		// created anyway, and a retry made a second one.
		it('setCreateSessionCallback waits a minute, then says the creation is unconfirmed and names the id', async () => {
			vi.useFakeTimers();
			try {
				const server = createWebServerFactory(deps)() as any;
				const callback = server.setCreateSessionCallback.mock.calls[0][0];
				const settled = vi.fn();
				const result = callback('name', 'claude-code', '/cwd', null, {});
				result.then(settled, settled);
				const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
					(call) => call[0] === 'remote:createSession'
				);

				await vi.advanceTimersByTimeAsync(AGENT_CREATION_REPLY_MS - 1);
				expect(settled).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(1);
				await expect(result).rejects.toThrow(
					`Creation of agent ${request?.[5].newAgentId} is unconfirmed. Check that ID before retrying.`
				);
				expect(ipcMain.removeListener).toHaveBeenCalledWith(request?.[6], expect.any(Function));
			} finally {
				vi.clearAllTimers();
				vi.useRealTimers();
			}
		});

		it('setCreateWorktreeSessionCallback waits a minute, then says the creation is unconfirmed and names the branch', async () => {
			vi.useFakeTimers();
			try {
				const server = createWebServerFactory(deps)() as any;
				const callback = server.setCreateWorktreeSessionCallback.mock.calls[0][0];
				const settled = vi.fn();
				const result = callback('parent-1', { branchName: 'feature/x' });
				result.then(settled, settled);

				await vi.advanceTimersByTimeAsync(AGENT_CREATION_REPLY_MS - 1);
				expect(settled).not.toHaveBeenCalled();

				await vi.advanceTimersByTimeAsync(1);
				await expect(result).resolves.toEqual({
					success: false,
					error:
						'Creation of worktree feature/x is unconfirmed. Check that branch before retrying.',
				});
			} finally {
				vi.clearAllTimers();
				vi.useRealTimers();
			}
		});

		// Issue #1496: the renderer gates its Left Bar switch on this last
		// argument. Dropping it here reads as a foreground create, so
		// `create-agent --background` took the window from whoever was working.
		it('setCreateSessionCallback forwards the background flag', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setCreateSessionCallback.mock.calls[0][0];

			callback('name', 'claude-code', '/cwd', null, {}, true).catch(() => {});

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
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setUpdateSessionConfigCallback.mock.calls[0][0];

			void callback('session-1', { nudge: 'be careful' });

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
				vi.useFakeTimers();
				try {
					const server = createWebServerFactory(deps)() as any;
					const callback = server.setUpdateSessionConfigCallback.mock.calls[0][0];
					const completed = vi.fn();
					const resultPromise = callback('session-1', patch);
					void resultPromise.then(completed);
					await vi.advanceTimersByTimeAsync(6000);
					expect(completed).not.toHaveBeenCalled();
					const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
						(call) => call[0] === 'remote:updateSessionConfig'
					);
					const responseListener = vi
						.mocked(ipcMain.once)
						.mock.calls.find((call) => call[0] === request?.[3])?.[1];
					const report = {
						success: true,
						plan: { id: 'migration' },
						result: { state: 'committed', mappings: [{ tabId: 'preserved-tab' }] },
					};
					responseListener?.({} as never, report);
					await expect(resultPromise).resolves.toMatchObject(report);
				} finally {
					vi.clearAllTimers();
					vi.useRealTimers();
				}
			}
		);
		it('reports migration timeout as uncertain completion and removes its response listener', async () => {
			vi.useFakeTimers();
			try {
				const server = createWebServerFactory(deps)() as any;
				const callback = server.setUpdateSessionConfigCallback.mock.calls[0][0];
				const resultPromise = callback('session-1', { toolType: 'codex' });
				const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
					(call) => call[0] === 'remote:updateSessionConfig'
				);
				await vi.advanceTimersByTimeAsync(110000);
				await expect(resultPromise).resolves.toEqual({
					success: false,
					error:
						'Provider migration response timed out. The operation may still be running; query --migration status before retrying.',
				});
				expect(ipcMain.removeListener).toHaveBeenCalledWith(request?.[3], expect.any(Function));
			} finally {
				vi.clearAllTimers();
				vi.useRealTimers();
			}
		});
		it('keeps the short response deadline for ordinary settings edits', async () => {
			vi.useFakeTimers();
			try {
				const server = createWebServerFactory(deps)() as any;
				const callback = server.setUpdateSessionConfigCallback.mock.calls[0][0];
				const resultPromise = callback('session-1', { nudge: 'be careful' });
				await vi.advanceTimersByTimeAsync(5000);
				await expect(resultPromise).resolves.toMatchObject({
					success: false,
					error: 'Renderer did not respond in time',
				});
			} finally {
				vi.clearAllTimers();
				vi.useRealTimers();
			}
		});
	});

	describe('groupCrudCallbacks smoke', () => {
		it('setCreateGroupCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setCreateGroupCallback.mock.calls[0][0];

			void callback('My Group', '🚀', null, { emoji: '🚀', color: '#EF4444' });

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:createGroup',
				'My Group',
				'🚀',
				null,
				{ emoji: '🚀', color: '#EF4444' },
				expect.any(String)
			);
		});

		it('setCreateGroupCallback sends an empty appearance when none was requested', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setCreateGroupCallback.mock.calls[0][0];

			void callback('My Group', undefined, undefined);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:createGroup',
				'My Group',
				undefined,
				undefined,
				{},
				expect.any(String)
			);
		});

		it('setUpdateGroupCallback forwards the update to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setUpdateGroupCallback.mock.calls[0][0];

			void callback('group-1', { icon: 'rocket', clear: ['color'] });

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:updateGroup',
				'group-1',
				{ icon: 'rocket', clear: ['color'] },
				expect.any(String)
			);
		});

		it('setUpdateGroupSettingsCallback forwards the request to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setUpdateGroupSettingsCallback.mock.calls[0][0];

			void callback('group-1', { configPatch: { nudgeMessage: 'N' }, publish: true });

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:updateGroupSettings',
				'group-1',
				{ configPatch: { nudgeMessage: 'N' }, publish: true },
				expect.any(String)
			);
		});

		it('setMoveSessionToGroupCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setMoveSessionToGroupCallback.mock.calls[0][0];

			void callback('session-1', 'group-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:moveSessionToGroup',
				'session-1',
				'group-1',
				expect.any(String)
			);
		});
	});

	describe('gitCallbacks smoke', () => {
		it('setGetGitStatusCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetGitStatusCallback.mock.calls[0][0];

			void callback('session-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:getGitStatus',
				'session-1',
				expect.any(String)
			);
		});

		it('setGetGitDiffCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetGitDiffCallback.mock.calls[0][0];

			void callback('session-1', 'file.ts');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:getGitDiff',
				'session-1',
				'file.ts',
				expect.any(String)
			);
		});

		it('setGetGitBranchesForSessionCallback throws when the session is not found', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetGitBranchesForSessionCallback.mock.calls[0][0];

			// Proves the real (not silently-dropped) implementation runs: the
			// registered callback does a real sessionsStore lookup and throws
			// its own specific error, rather than the CallbackRegistry's
			// generic empty-default fallback.
			await expect(callback('no-such-session')).rejects.toThrow('Session not found');
		});
	});

	describe('groupChatCallbacks smoke', () => {
		it('setStartGroupChatCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setStartGroupChatCallback.mock.calls[0][0];

			const options = { moderatorAgentId: 'claude-code', message: 'kick off' };
			void callback('topic', ['agent-1', 'agent-2'], options);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:startGroupChat',
				'topic',
				['agent-1', 'agent-2'],
				expect.any(String),
				options
			);
		});

		it('setSendGroupChatMessageCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setSendGroupChatMessageCallback.mock.calls[0][0];

			void callback('chat-1', 'hello');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:sendGroupChatMessage',
				'chat-1',
				'hello',
				expect.any(String)
			);
		});

		it('setSteerGroupChatCallback answers in main: an item id steers the queued item', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setSteerGroupChatCallback.mock.calls[0][0];

			await expect(callback('chat-1', { itemId: 'item-1' })).resolves.toMatchObject({
				outcome: 'delivered',
			});
			expect(steerQueuedItem).toHaveBeenCalledWith('chat-1', 'item-1');
			expect(steerNewMessage).not.toHaveBeenCalled();
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});

		it('setSteerGroupChatCallback steers new text, read-only when asked', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setSteerGroupChatCallback.mock.calls[0][0];

			await expect(
				callback('chat-1', { message: 'also docs', readOnly: true })
			).resolves.toMatchObject({ outcome: 'refused' });
			expect(steerNewMessage).toHaveBeenCalledWith('chat-1', 'also docs', true);
			expect(steerQueuedItem).not.toHaveBeenCalled();
		});

		it('setEditGroupChatQueuedItemCallback edits the text in main, keeping the images', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setEditGroupChatQueuedItemCallback.mock.calls[0][0];

			await expect(callback('chat-1', 'item-1', 'new text')).resolves.toEqual({ outcome: 'saved' });
			expect(editQueuedItem).toHaveBeenCalledWith('chat-1', 'item-1', { text: 'new text' });
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});

		it('setGroupChatWorkflowCallback answers in main with the Stage Strip function', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGroupChatWorkflowCallback.mock.calls[0][0];

			await expect(callback('chat-1', 'cancel')).resolves.toEqual({ ok: true, run: null });
			expect(runDesktopGroupChatWorkflowAction).toHaveBeenCalledWith('chat-1', 'cancel');
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});
	});

	describe('directorNotesCallbacks smoke', () => {
		it('setGenerateDirectorNotesSynopsisCallback runs the real implementation', async () => {
			const createWebServer = createWebServerFactory({ ...deps, getProcessManager: () => null });
			const server = createWebServer() as any;
			const callback = server.setGenerateDirectorNotesSynopsisCallback.mock.calls[0][0];

			// Proves the real implementation runs (checks processManager and
			// returns its own specific error shape) rather than silently
			// never having been registered at all.
			const result = await callback(7, 'claude-code');

			expect(result).toEqual({
				success: false,
				synopsis: '',
				error: 'Process manager not available',
			});
		});
	});

	describe('autoRunControlCallbacks smoke', () => {
		it('setStopAutoRunCallback forwards to the renderer', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setStopAutoRunCallback.mock.calls[0][0];

			void callback('session-1');

			expect(mockWebContents.send).toHaveBeenCalledWith('remote:stopAutoRun', 'session-1');
		});

		it('setResetAutoRunDocTasksCallback forwards to the renderer via the shared remoteRequest', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setResetAutoRunDocTasksCallback.mock.calls[0][0];

			void callback('session-1', 'doc.md');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:resetAutoRunDocTasks',
				'session-1',
				'doc.md',
				expect.any(String)
			);
		});
	});

	describe('autoRunSteering callback', () => {
		it('forwards the request to the renderer and waits on a response channel', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setAutoRunSteeringCommandCallback.mock.calls[0][0];
			const request = { action: 'send', sessionId: 'session-1', text: 'use the v3 endpoint' };

			void callback(request);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:autoRunSteeringCommand',
				request,
				expect.stringContaining('remote:autoRunSteeringCommand:response:')
			);
		});

		// A caller blocked on a CLI command must get an answer it can read, not a
		// rejection, when there is no window to ask.
		it('answers with a failure when no window is available', async () => {
			const createWebServer = createWebServerFactory({ ...deps, getMainWindow: () => null });
			const server = createWebServer() as any;
			const callback = server.setAutoRunSteeringCommandCallback.mock.calls[0][0];

			await expect(callback({ action: 'list', sessionId: 'session-1' })).resolves.toEqual({
				success: false,
				error: 'Maestro window is not available',
			});
		});
	});

	describe('diffReview callback', () => {
		it('forwards the request to the renderer and waits on a response channel', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setDiffReviewCommandCallback.mock.calls[0][0];
			const request = { action: 'list', sessionId: 'session-1' };

			void callback(request);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:diffReviewCommand',
				request,
				expect.stringContaining('remote:diffReviewCommand:response:')
			);
		});

		it('answers with a failure when no window is available', async () => {
			const createWebServer = createWebServerFactory({ ...deps, getMainWindow: () => null });
			const server = createWebServer() as any;
			const callback = server.setDiffReviewCommandCallback.mock.calls[0][0];

			await expect(callback({ action: 'list', sessionId: 'session-1' })).resolves.toEqual({
				success: false,
				error: 'Maestro window is not available',
			});
		});
	});

	describe('browserViewport callback', () => {
		it('is registered, and resolves a Coworking id before it reaches the renderer', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			expect(server.setBrowserViewportCallback).toHaveBeenCalledTimes(1);
			const callback = server.setBrowserViewportCallback.mock.calls[0][0];

			// No tab of this agent carries that Coworking id, so the op never goes out.
			const result = await callback({ sessionId: 'session-1', tab: 'browser:42', preset: 'phone' });

			expect(result.success).toBe(false);
			expect(result.error).toContain('No browser tab browser:42 in this agent');
			expect(mockWebContents.send).not.toHaveBeenCalled();
		});
	});

	describe('designPickCommand callback', () => {
		it('forwards the request to the renderer and waits on a response channel', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setDesignPickCommandCallback.mock.calls[0][0];
			const request = { action: 'remove', sessionId: 'session-1', pickId: 'pick-1' };

			void callback(request);

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:designPickCommand',
				request,
				expect.stringContaining('remote:designPickCommand:response:')
			);
		});

		it('answers with a failure when no window is available', async () => {
			const createWebServer = createWebServerFactory({ ...deps, getMainWindow: () => null });
			const server = createWebServer() as any;
			const callback = server.setDesignPickCommandCallback.mock.calls[0][0];

			await expect(callback({ action: 'list', sessionId: 'session-1' })).resolves.toEqual({
				success: false,
				error: 'Maestro window is not available',
			});
		});
	});

	describe('playbookCallbacks smoke', () => {
		it('setListPlaybooksCallback forwards to the renderer via the shared remoteRequest', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setListPlaybooksCallback.mock.calls[0][0];

			void callback('session-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:listPlaybooks',
				'session-1',
				expect.any(String)
			);
		});

		it('setDeletePlaybookCallback forwards to the renderer via the shared remoteRequest', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setDeletePlaybookCallback.mock.calls[0][0];

			void callback('session-1', 'playbook-1');

			expect(mockWebContents.send).toHaveBeenCalledWith(
				'remote:deletePlaybook',
				'session-1',
				'playbook-1',
				expect.any(String)
			);
		});
	});

	describe('settingsCallbacks smoke', () => {
		it('setGetSettingsCallback returns exactly buildWebSettingsSnapshot(settingsStore), so the read and broadcast paths can never silently drift apart', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetSettingsCallback.mock.calls[0][0];

			const settings = callback();

			expect(settings).toEqual(buildWebSettingsSnapshot(mockSettingsStore));
		});

		it('setSetSettingCallback broadcasts via the live server instance on success - the one callback in this file that closes over `server` at call time, not just registration time', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setSetSettingCallback.mock.calls[0][0];

			const resultPromise = callback('fontSize', 16);

			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:setSetting'
			);
			expect(request).toEqual(['remote:setSetting', 'fontSize', 16, expect.any(String)]);
			const responseChannel = request?.[3] as string;
			const responseListener = vi
				.mocked(ipcMain.once)
				.mock.calls.find((call) => call[0] === responseChannel)?.[1];
			responseListener?.({} as never, true);

			await expect(resultPromise).resolves.toBe(true);
			expect(server.broadcastSettingsChanged).toHaveBeenCalledWith(
				expect.objectContaining({ theme: 'dracula' })
			);
		});

		it('setSetSettingCallback does NOT broadcast when the renderer reports failure', async () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setSetSettingCallback.mock.calls[0][0];

			const resultPromise = callback('fontSize', 16);
			const request = (mockWebContents.send as ReturnType<typeof vi.fn>).mock.calls.find(
				(call) => call[0] === 'remote:setSetting'
			);
			const responseChannel = request?.[3] as string;
			const responseListener = vi
				.mocked(ipcMain.once)
				.mock.calls.find((call) => call[0] === responseChannel)?.[1];
			responseListener?.({} as never, false);

			await expect(resultPromise).resolves.toBe(false);
			expect(server.broadcastSettingsChanged).not.toHaveBeenCalled();
		});

		it('setGetGroupsCallback derives sessionIds from the sessions store', () => {
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setGetGroupsCallback.mock.calls[0][0];

			const groups = callback();

			expect(groups).toEqual([expect.objectContaining({ id: 'group-1', name: 'Test Group' })]);
			expect(Array.isArray(groups[0].sessionIds)).toBe(true);
		});
	});

	describe('tabCallbacks smoke', () => {
		it('does not focus a destroyed session window', async () => {
			const show = vi.fn();
			const focus = vi.fn();
			const secondaryWebContents = {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(true),
			};
			const secondaryWindow = {
				isDestroyed: vi.fn().mockReturnValue(false),
				webContents: secondaryWebContents,
				show,
				focus,
			};
			deps.getWindowForSession = vi
				.fn()
				.mockReturnValue(secondaryWindow as unknown as BrowserWindow);

			const server = createWebServerFactory(deps)() as any;
			const callback = server.setSelectSessionCallback.mock.calls[0][0];

			await expect(callback('session-in-secondary-window', undefined, true)).resolves.toBe(false);
			expect(show).not.toHaveBeenCalled();
			expect(focus).not.toHaveBeenCalled();
			expect(secondaryWebContents.send).not.toHaveBeenCalled();
		});

		it('routes command requests only to the window that owns the session', async () => {
			const secondaryWebContents = {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			};
			const secondaryWindow = {
				isDestroyed: vi.fn().mockReturnValue(false),
				webContents: secondaryWebContents,
			};
			deps.getWindowForSession = vi
				.fn()
				.mockReturnValue(secondaryWindow as unknown as BrowserWindow);

			const server = createWebServerFactory(deps)() as any;
			const callback = server.setExecuteCommandCallback.mock.calls[0][0];
			const resultPromise = callback('session-in-secondary-window', 'hello owner', 'ai', 'tab-1');

			expect(
				mockWebContents.send.mock.calls.some((call) => call[0] === 'remote:executeCommand')
			).toBe(false);
			const request = secondaryWebContents.send.mock.calls.find(
				(call) => call[0] === 'remote:executeCommand'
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
				expect.any(String),
			]);

			const responseChannel = request?.at(-1) as string;
			const responseListener = vi
				.mocked(ipcMain.on)
				.mock.calls.find((call) => call[0] === responseChannel)?.[1];
			responseListener?.({ sender: secondaryWebContents } as never, { accepted: true });

			await expect(resultPromise).resolves.toBe(true);
		});

		it('routes tab requests only to the window that owns the session', async () => {
			const secondaryWebContents = {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			};
			const secondaryWindow = {
				isDestroyed: vi.fn().mockReturnValue(false),
				webContents: secondaryWebContents,
			};
			deps.getWindowForSession = vi
				.fn()
				.mockReturnValue(secondaryWindow as unknown as BrowserWindow);

			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setNewTabCallback.mock.calls[0][0];
			const resultPromise = callback('session-in-secondary-window');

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

			const responseChannel = vi
				.mocked(secondaryWebContents.send)
				.mock.calls.find((call) => call[0] === 'remote:newTab')?.[2] as string;
			const responseListener = vi
				.mocked(ipcMain.once)
				.mock.calls.find((call) => call[0] === responseChannel)?.[1];
			responseListener?.({} as never, { tabId: 'new-tab' });

			await expect(resultPromise).resolves.toEqual({ tabId: 'new-tab' });

			const closeCallback = server.setCloseTabCallback.mock.calls[0][0];
			const closePromise = closeCallback('session-in-secondary-window', 'new-tab');
			const closeChannel = vi
				.mocked(secondaryWebContents.send)
				.mock.calls.find((call) => call[0] === 'remote:closeTab')?.[3] as string;
			const closeReply = vi
				.mocked(ipcMain.on)
				.mock.calls.find((call) => call[0] === closeChannel)?.[1];
			closeReply?.({ sender: secondaryWebContents } as never, true);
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
			const createWebServer = createWebServerFactory(deps);
			const server = createWebServer() as any;
			const callback = server.setNewTabCallback.mock.calls[0][0];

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
			const secondaryWebContents = {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			};
			const secondaryWindow = {
				isDestroyed: vi.fn().mockReturnValue(false),
				webContents: secondaryWebContents,
			};
			deps.getWindowForSession = vi
				.fn()
				.mockReturnValue(secondaryWindow as unknown as BrowserWindow);

			const server = createWebServerFactory(deps)() as any;
			const callback = server.setOpenDocumentGraphCallback.mock.calls[0][0];
			const params = {
				sessionId: 'session-in-secondary-window',
				files: ['/repo/README.md'],
			};

			await expect(callback(params)).resolves.toBe(true);
			expect(secondaryWebContents.send).toHaveBeenCalledWith('remote:openDocumentGraph', params);
			expect(mockWebContents.send).not.toHaveBeenCalledWith('remote:openDocumentGraph', params);
		});
	});
});
