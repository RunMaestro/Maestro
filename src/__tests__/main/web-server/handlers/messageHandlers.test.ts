const hostPaths = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', async () => ({
	app: { getPath: () => hostPaths.userData },
	ipcMain: new (await import('node:events')).EventEmitter(),
}));

const bridgeRead = vi.hoisted(() => ({ invokeAsBridge: vi.fn() }));
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/web-server/handlers/bridgeHandlers')>()),
	invokeAsBridge: bridgeRead.invokeAsBridge,
}));

vi.mock(
	'../../../../main/plugins/plugin-scan',
	async () => await import('../../../helpers/pluginScan')
);
import {
	noteAiTabRetryPending,
	resetAiTabRetryStateForTests,
} from '../../../../main/utils/ai-tab-retry-state';
import {
	recordFramedQueue,
	resetQueueChangeFrames,
} from '../../../../main/web-server/queue-change-frames';
import { MAESTRO_PUBLISHER_KEYS } from '../../../../shared/plugins/publisher-keys';
import { RELAY_PUBLISHER_KEY } from '../../../../shared/plugins/relay-identity';
/**
 * Tests for WebSocketMessageHandler
 *
 * The MessageHandler is the core of web → desktop synchronization.
 * When ANYTHING happens on the web interface (remote control), it must
 * be forwarded to the desktop and executed. This is the "remote control" contract.
 *
 * Actions that MUST work (web → desktop):
 * - Send command (AI or terminal)
 * - Switch mode (AI ↔ terminal)
 * - Select session
 * - Select tab
 * - Create new tab
 * - Close tab
 * - Rename tab
 * - Subscribe to session updates
 * - Open file tab
 * - Refresh file tree
 * - Refresh auto-run documents
 * - Select session with focus (window foregrounding)
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { WebSocket } from 'ws';
import { ipcMain } from 'electron';
import { registerCommandCallbacks } from '../../../../main/web-server/callbacks/commandCallbacks';
import { registerSessionCrudCallbacks } from '../../../../main/web-server/callbacks/sessionCrudCallbacks';
import type { WebServer } from '../../../../main/web-server/WebServer';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import {
	WebSocketMessageHandler,
	type WebClient,
	type WebClientMessage,
	type MessageHandlerCallbacks,
} from '../../../../main/web-server/handlers/messageHandlers';
import {
	getActivePluginManager,
	isPluginsFeatureEnabled,
	getHeadlessAgentRunner,
} from '../../../../main/plugins/plugin-manager-singleton';
import { PluginManager } from '../../../../main/plugins/plugin-manager';
import { PluginAuthorityError } from '../../../../main/plugins/plugin-authority';
import { pluginToolRunIdentity } from '../../../../main/plugins/plugin-tool-run-identity';
import { hostCallerRuns } from '../../../../main/agent-run/caller-identity';
import {
	initDispatchCallbacks,
	getDispatchCallbackRegistry,
	disposeDispatchCallbacks,
} from '../../../../main/dispatch-callbacks';

// The feedback service shells out to `gh` and the debug package reads real
// stores; the handler tests only care what reaches them and what comes back.
vi.mock('../../../../main/feedback', () => ({
	checkFeedbackGhAuth: vi.fn().mockResolvedValue({ authenticated: true }),
	searchFeedbackIssues: vi.fn().mockResolvedValue({ issues: [] }),
	submitFeedbackConversation: vi.fn().mockResolvedValue({
		success: true,
		issueUrl: 'https://github.com/RunMaestro/Maestro/issues/1',
	}),
	subscribeFeedbackIssue: vi.fn().mockResolvedValue({ success: true }),
}));
const cancelCrossAgentRequestsForSource = vi.hoisted(() => vi.fn(() => 2));
vi.mock('../../../../main/cross-agent/cross-agent-router', () => ({
	cancelCrossAgentRequestsForSource,
}));
vi.mock('../../../../main/debug-package', () => ({
	generateDebugPackage: vi.fn().mockResolvedValue({
		success: true,
		path: '/tmp/p.zip',
		filesIncluded: ['a'],
		totalSizeBytes: 9,
	}),
}));

import {
	searchFeedbackIssues,
	submitFeedbackConversation,
	subscribeFeedbackIssue,
} from '../../../../main/feedback';
import { generateDebugPackage } from '../../../../main/debug-package';

// The export reads a Codex install and writes a file; only the request that
// reaches it and the reply matter here.
vi.mock('../../../../main/codex-visualization', () => ({
	exportCodexVisualization: vi.fn().mockResolvedValue({
		ok: true,
		path: '/tmp/page.html',
		opened: true,
	}),
}));
import { exportCodexVisualization } from '../../../../main/codex-visualization';

// Mock the logger
vi.mock('../../../../main/utils/logger', () => ({
	logger: {
		info: vi.fn(),
		debug: vi.fn(),
		warn: vi.fn(),
		error: vi.fn(),
	},
}));

vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getActivePluginManager: vi.fn(),
	isPluginsFeatureEnabled: vi.fn(),
	getHeadlessAgentRunner: vi.fn(() => null),
}));

/**
 * Symlink creation requires elevation / Developer Mode on Windows and throws
 * EPERM otherwise. Probe once and cache so the symlink-confinement tests run on
 * Unix/CI (where they're meaningful) but skip gracefully where the OS forbids
 * creating symlinks. This is purely an environment capability check - the
 * product's realpath-based confinement is platform-neutral.
 */
let _canSymlink: boolean | undefined;
function canSymlink(): boolean {
	if (_canSymlink !== undefined) return _canSymlink;
	let probeDir: string | undefined;
	try {
		probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-symlink-probe-'));
		fs.symlinkSync(probeDir, path.join(probeDir, 'self-link'));
		_canSymlink = true;
	} catch {
		_canSymlink = false;
	} finally {
		if (probeDir) {
			try {
				fs.rmSync(probeDir, { recursive: true, force: true });
			} catch {
				// best-effort cleanup
			}
		}
	}
	return _canSymlink;
}

/**
 * Create a mock WebSocket client
 */
function createMockClient(id: string = 'test-client'): WebClient {
	return {
		id,
		connectedAt: Date.now(),
		socket: {
			readyState: WebSocket.OPEN,
			send: vi.fn(),
			once: vi.fn(),
			off: vi.fn(),
		} as unknown as WebSocket,
	};
}

/**
 * Create mock callbacks with all methods as vi.fn()
 */
function createMockCallbacks(): MessageHandlerCallbacks {
	return {
		getSessionDetail: vi.fn().mockReturnValue({
			state: 'idle',
			inputMode: 'ai',
			agentSessionId: 'claude-123',
		}),
		executeCommand: vi.fn().mockResolvedValue(true),
		consultAgent: vi.fn().mockResolvedValue({ success: true, answer: 'Because HMAC.' }),
		noteAgentDelegation: vi.fn(),
		switchMode: vi.fn().mockResolvedValue(true),
		interruptSession: vi.fn().mockResolvedValue({
			success: true,
			sessionId: 'session-1',
			tabId: null,
			wasBusy: true,
			interrupted: true,
			stoppedTabIds: ['tab-1'],
			exited: true,
		}),
		selectSession: vi.fn().mockResolvedValue(true),
		selectTab: vi.fn().mockResolvedValue(true),
		newTab: vi.fn().mockResolvedValue({ tabId: 'new-tab-123' }),
		closeTab: vi.fn().mockResolvedValue(true),
		renameTab: vi.fn().mockResolvedValue(true),
		starTab: vi.fn().mockResolvedValue(true),
		reorderTab: vi.fn().mockResolvedValue(true),
		toggleBookmark: vi.fn().mockResolvedValue(true),
		openFileTab: vi.fn().mockResolvedValue(true),
		refreshFileTree: vi.fn().mockResolvedValue(true),
		openBrowserTab: vi.fn().mockResolvedValue({ success: true, tabId: 'browser-tab-1' }),
		closeBrowserTab: vi.fn().mockResolvedValue(true),
		pickBrowserElement: vi.fn().mockResolvedValue({
			success: true,
			tabId: 'browser-tab-1',
			browserId: 'browser:1',
			text: 'Element `h1` ...',
			screenshot: true,
			aiTabId: 'ai-1',
			pickId: 'pick-1',
		}),
		browserViewport: vi.fn().mockResolvedValue({
			success: true,
			tabId: 'browser-tab-1',
			browserId: 'browser:1',
			preset: 'phone',
			previous: 'fit',
		}),
		designPickCommand: vi.fn().mockResolvedValue({ success: true, aiTabId: 'ai-1', picks: [] }),
		openTerminalTab: vi.fn().mockResolvedValue({ success: true, tabId: 'terminal-tab-1' }),
		writeTerminalTab: vi
			.fn()
			.mockResolvedValue({ success: true, tabId: 'terminal-tab-1', tabName: 'Dev server' }),
		listTerminalTabs: vi.fn().mockResolvedValue([]),
		readTerminalTab: vi.fn().mockResolvedValue({
			success: true,
			tabId: 'terminal-tab-1',
			tabName: 'Dev server',
			cwd: '/home/user/project',
			state: 'busy',
			content: 'line one\nline two',
			totalLines: 2,
		}),
		newAITabWithPrompt: vi.fn().mockResolvedValue({ success: true, tabId: 'tab-mock-123' }),
		enqueueCommand: vi.fn().mockResolvedValue({
			success: true,
			tabId: 'tab-mock-123',
			queued: true,
			queuePosition: 1,
			queueLength: 1,
			itemId: 'item-1',
		}),
		listQueue: vi.fn().mockResolvedValue({
			success: true,
			queues: [{ sessionId: 'session-1', name: 'Session 1', state: 'busy', items: [] }],
		}),
		removeQueueItem: vi.fn().mockResolvedValue({ success: true, removed: true }),
		setQueueItemPaused: vi.fn().mockResolvedValue({ success: true, found: true, paused: true }),
		mergeQueueItem: vi
			.fn()
			.mockResolvedValue({ success: true, merged: true, mergedIntoId: 'item-8' }),
		editQueueItem: vi.fn().mockResolvedValue({ success: true, found: true }),
		moveQueueItem: vi.fn().mockResolvedValue({ success: true, moved: true }),
		sendQueueItemNow: vi.fn().mockResolvedValue({ success: true, sent: true }),
		steerQueueItem: vi.fn().mockResolvedValue({
			success: true,
			result: { outcome: 'delivered', verdict: 'delivered' },
		}),
		refreshAutoRunDocs: vi.fn().mockResolvedValue(true),
		configureAutoRun: vi.fn().mockResolvedValue({ success: true }),
		getSessions: vi.fn().mockReturnValue([
			{
				id: 'session-1',
				name: 'Session 1',
				toolType: 'claude-code',
				state: 'idle',
				inputMode: 'ai',
				cwd: '/home/user/project',
			},
		]),
		getLiveSessionInfo: vi.fn().mockReturnValue(undefined),
		isSessionLive: vi.fn().mockReturnValue(false),
		getAutoRunDocs: vi.fn().mockResolvedValue([]),
		getAutoRunDocContent: vi.fn().mockResolvedValue(''),
		saveAutoRunDoc: vi.fn().mockResolvedValue(true),
		stopAutoRun: vi.fn().mockResolvedValue(true),
		getSettings: vi.fn().mockReturnValue({}),
		setSetting: vi.fn().mockResolvedValue(true),
		getGroups: vi.fn().mockReturnValue([]),
		createGroup: vi.fn().mockResolvedValue({ id: 'group-1' }),
		renameGroup: vi.fn().mockResolvedValue(true),
		updateGroup: vi.fn().mockResolvedValue(true),
		deleteGroup: vi.fn().mockResolvedValue(true),
		moveSessionToGroup: vi.fn().mockResolvedValue(true),
		createSession: vi.fn().mockResolvedValue({ sessionId: 'new-session-1' }),
		createWorktreeSession: vi
			.fn()
			.mockResolvedValue({ success: true, sessionId: 'new-worktree-1' }),
		deleteSession: vi.fn().mockResolvedValue({ success: true }),
		renameSession: vi.fn().mockResolvedValue(true),
		updateSessionCwd: vi.fn().mockResolvedValue({ success: true }),
		updateSessionConfig: vi.fn().mockResolvedValue({ success: true }),
		getGitStatus: vi.fn().mockResolvedValue({ files: [], branch: 'main' }),
		getGitDiff: vi.fn().mockResolvedValue({ diff: '' }),
		getGitBranchesForSession: vi
			.fn()
			.mockResolvedValue({ branches: ['main', 'feature/x'], currentBranch: 'main' }),
		listWorktreesForSession: vi.fn().mockResolvedValue({ worktrees: [] }),
		getGroupChats: vi.fn().mockResolvedValue([]),
		startGroupChat: vi.fn().mockResolvedValue({ chatId: 'chat-1' }),
		getGroupChatState: vi.fn().mockResolvedValue(null),
		stopGroupChat: vi.fn().mockResolvedValue(true),
		archiveGroupChat: vi.fn().mockResolvedValue(true),
		setGroupChatUnread: vi.fn().mockResolvedValue(true),
		addGroupChatParticipant: vi
			.fn()
			.mockResolvedValue({ success: true, participantName: 'Isabelle', alreadyMember: false }),
		sendGroupChatMessage: vi.fn().mockResolvedValue(true),
		steerGroupChat: vi.fn().mockResolvedValue({
			outcome: 'delivered',
			verdict: 'delivered',
			targets: ['Moderator'],
		}),
		editGroupChatQueuedItem: vi.fn().mockResolvedValue({ outcome: 'saved' }),
		groupChatWorkflow: vi.fn().mockResolvedValue({ ok: true, run: null }),
		tabContextOp: vi.fn().mockResolvedValue({ success: true }),
		createGist: vi.fn().mockResolvedValue({ success: true, gistUrl: 'https://gist.example' }),
		getCueSubscriptions: vi.fn().mockResolvedValue([]),
		toggleCueSubscription: vi.fn().mockResolvedValue(true),
		getCueActivity: vi.fn().mockResolvedValue([]),
		triggerCueSubscription: vi.fn().mockResolvedValue(true),
		listCuePipelines: vi.fn().mockResolvedValue({ pipelines: [] }),
		getCuePipeline: vi.fn().mockResolvedValue(null),
		setCuePipeline: vi.fn().mockResolvedValue({ ok: true }),
		removeCuePipeline: vi.fn().mockResolvedValue({ ok: true }),
		exportCueBundle: vi.fn().mockResolvedValue({ ok: true, outputPath: '/tmp/b.zip' }),
		importCueBundle: vi.fn().mockResolvedValue({ ok: true, applied: true, plan: {} }),
		getAchievements: vi.fn().mockResolvedValue([]),
		writeToTerminal: vi.fn().mockReturnValue(true),
		resizeTerminal: vi.fn().mockReturnValue(true),
		spawnTerminalForWeb: vi.fn().mockResolvedValue({ success: true, pid: 123 }),
		killTerminalForWeb: vi.fn().mockReturnValue(true),
		// Auto Run parity additions (playbook CRUD + task reset + error recovery)
		resetAutoRunDocTasks: vi.fn().mockResolvedValue(true),
		resumeAutoRunError: vi.fn().mockResolvedValue(true),
		skipAutoRunDocument: vi.fn().mockResolvedValue(true),
		abortAutoRunError: vi.fn().mockResolvedValue(true),
		listPlaybooks: vi.fn().mockResolvedValue([]),
		createPlaybook: vi.fn().mockResolvedValue({
			id: 'pb-1',
			name: 'My Playbook',
			createdAt: 0,
			updatedAt: 0,
			documents: [],
			loopEnabled: false,
			prompt: '',
		}),
		updatePlaybook: vi.fn().mockResolvedValue({
			id: 'pb-1',
			name: 'My Playbook',
			createdAt: 0,
			updatedAt: 0,
			documents: [],
			loopEnabled: false,
			prompt: '',
		}),
		deletePlaybook: vi.fn().mockResolvedValue(true),
		notifyToast: vi.fn().mockResolvedValue(true),
		notifyCenterFlash: vi.fn().mockResolvedValue(true),
		getDebugPackageDeps: vi.fn().mockReturnValue({ settingsStore: {} }),
		getMarketplaceManifest: vi.fn().mockResolvedValue({
			manifest: { lastUpdated: '2026-01-01', playbooks: [] },
			fromCache: false,
		}),
		getMarketplaceDocument: vi.fn().mockResolvedValue({ content: '# doc' }),
		getMarketplaceReadme: vi.fn().mockResolvedValue({ content: '# readme' }),
		importMarketplacePlaybook: vi.fn().mockResolvedValue({
			success: true,
			playbook: {
				id: 'p1',
				name: 'Sample',
				createdAt: 0,
				updatedAt: 0,
				documents: [],
				loopEnabled: false,
				prompt: '',
			},
			importedDocs: [],
			importedAssets: [],
		}),
		listDesktopSessions: vi.fn().mockReturnValue([]),
		getSessionHistory: vi.fn().mockReturnValue(null),
	};
}

beforeAll(() => {
	hostPaths.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'message-handler-host-'));
	vi.stubEnv('MAESTRO_USER_DATA', hostPaths.userData);
});
afterAll(() => {
	vi.unstubAllEnvs();
	fs.rmSync(hostPaths.userData, { recursive: true, force: true });
});

describe('WebSocketMessageHandler', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let callbacks: MessageHandlerCallbacks;

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient();
		callbacks = createMockCallbacks();
		handler.setCallbacks(callbacks);
	});

	it.each(['station', 'hosted', 'local'] as const)(
		'answers the bridge removal request for a %s row',
		async (kind) => {
			const send = vi.fn();
			const webContents = { send, isDestroyed: () => false };
			const session = {
				id: 'row-1',
				...(kind === 'local'
					? {}
					: {
							liftedTo: {
								peer: 'host',
								agentId: 'host-row',
								at: 1,
								...(kind === 'station' ? { stationRemoteId: 'ssh-1' } : {}),
							},
						}),
			};
			const server = new Proxy(
				{},
				{
					get: (_target, property) =>
						property === 'setDeleteSessionCallback'
							? (callback: MessageHandlerCallbacks['deleteSession']) => {
									callbacks.deleteSession = callback;
								}
							: vi.fn(),
				}
			) as WebServer;
			registerSessionCrudCallbacks(server, {
				getMainWindow: () => ({ webContents, isDestroyed: () => false }) as never,
				sessionsStore: { get: () => [session] } as never,
			});
			handler.setCallbacks(callbacks);
			handler.handleMessage(client, {
				type: 'delete_session',
				sessionId: session.id,
				requestId: 'remove-row',
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled(), { interval: 5 });
			const reply = JSON.parse(vi.mocked(client.socket.send).mock.lastCall![0] as string);
			expect(reply).toMatchObject({
				type: 'delete_session_result',
				success: kind !== 'station',
				sessionId: session.id,
				requestId: 'remove-row',
			});
			if (kind === 'station') {
				expect(reply.error).toContain('Unlink Station');
				expect(send).not.toHaveBeenCalled();
			} else {
				expect(send).toHaveBeenCalledExactlyOnceWith('remote:deleteSession', session.id);
			}
		}
	);

	describe('agent dispatch without native admission', () => {
		afterEach(() => vi.restoreAllMocks());

		it.each([
			['send_command', 'command_result', 'executeCommand'],
			['enqueue_command', 'enqueue_command_result', 'enqueueCommand'],
		] as const)('refuses %s for revoked bound runs before delivery', (type, result, callback) => {
			vi.spyOn(hostCallerRuns, 'resolve').mockReturnValue(undefined);
			vi.spyOn(hostCallerRuns, 'isRunClient').mockReturnValue(true);
			handler.handleMessage(client, {
				type,
				sessionId: 'session-1',
				command: 'do work',
				inputMode: 'ai',
				requestId: 'request-1',
			});
			expect(callbacks[callback]).not.toHaveBeenCalled();
			expect(JSON.parse(vi.mocked(client.socket.send).mock.lastCall![0] as string)).toMatchObject({
				type: result,
				success: false,
				error: 'CallerRunUnavailable',
				requestId: 'request-1',
			});
		});

		it('does not turn public caller attribution into authority for a human send', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'hello',
				inputMode: 'ai',
				fromSessionId: 'forged-manager',
				fromTabId: 'forged-tab',
			});
			await vi.waitFor(() => expect(callbacks.executeCommand).toHaveBeenCalledOnce());
		});

		it('cannot bypass queue admission by claiming terminal mode', () => {
			vi.spyOn(hostCallerRuns, 'isRunClient').mockReturnValue(true);
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'do work',
				inputMode: 'terminal',
			});
			expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
			expect(JSON.parse(vi.mocked(client.socket.send).mock.lastCall![0] as string)).toMatchObject({
				type: 'enqueue_command_result',
				success: false,
				error: 'CallerRunUnavailable',
			});
		});

		it('does not trust an older terminal-mode snapshot for an unspecified send mode', () => {
			vi.spyOn(hostCallerRuns, 'isRunClient').mockReturnValue(true);
			vi.mocked(callbacks.getSessionDetail!).mockReturnValueOnce({
				state: 'idle',
				inputMode: 'terminal',
			} as ReturnType<NonNullable<typeof callbacks.getSessionDetail>>);
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'do work',
			});
			expect(callbacks.executeCommand).not.toHaveBeenCalled();
			expect(JSON.parse(vi.mocked(client.socket.send).mock.lastCall![0] as string)).toMatchObject({
				type: 'command_result',
				success: false,
				error: 'CallerRunUnavailable',
			});
		});

		it('keeps terminal sends separate from agent AI delegation', async () => {
			vi.spyOn(hostCallerRuns, 'resolve').mockReturnValue(
				{} as ReturnType<typeof hostCallerRuns.resolve>
			);
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'pwd',
				inputMode: 'terminal',
			});
			await vi.waitFor(() => expect(callbacks.executeCommand).toHaveBeenCalledOnce());
		});
	});

	describe('External toast duration units', () => {
		it.each([5, 60])(
			'accepts legacy %s seconds and normalizes to renderer milliseconds',
			async (duration) => {
				handler.handleMessage(client, {
					type: 'notify_toast',
					title: 'Timeout test',
					message: 'Hello',
					duration,
					requestId: 'timeout',
				});
				await new Promise((resolve) => setTimeout(resolve, 0));
				expect(callbacks.notifyToast).toHaveBeenCalledWith(
					expect.objectContaining({ duration: duration * 1000 })
				);
				expect(
					JSON.parse(vi.mocked(client.socket.send).mock.calls.at(-1)![0] as string)
				).toMatchObject({ type: 'notify_toast_result', success: true, requestId: 'timeout' });
			}
		);
		it.each([0, -1, 61, NaN, Infinity])('rejects invalid duration %s', (duration) => {
			handler.handleMessage(client, {
				type: 'notify_toast',
				title: 'Timeout test',
				message: 'Hello',
				duration,
			});
			expect(callbacks.notifyToast).not.toHaveBeenCalled();
			expect(
				JSON.parse(vi.mocked(client.socket.send).mock.calls.at(-1)![0] as string)
			).toMatchObject({ success: false });
		});
	});

	describe('Notification inbox', () => {
		it('forwards validated actions and returns the resulting snapshot with the request ID', async () => {
			callbacks.notificationInbox = vi.fn().mockResolvedValue({
				success: true,
				unreadCount: 1,
				open: true,
				notifications: [{ id: 'n1' }],
			});
			handler.setCallbacks(callbacks);
			handler.handleMessage(client, {
				type: 'notification_inbox',
				action: 'read',
				id: 'n2',
				requestId: 'request-1',
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(callbacks.notificationInbox).toHaveBeenCalledWith({
				action: 'read',
				id: 'n2',
				unread: undefined,
			});
			expect(JSON.parse(vi.mocked(client.socket.send).mock.calls[0][0] as string)).toMatchObject({
				type: 'notification_inbox_result',
				requestId: 'request-1',
				success: true,
				unreadCount: 1,
			});
		});
		it.each([{ action: 'bogus' }, { action: 'clear', id: {} }, { action: 'list', unread: 'yes' }])(
			'rejects malformed requests: %j',
			(request) => {
				callbacks.notificationInbox = vi.fn();
				handler.handleMessage(client, { type: 'notification_inbox', ...request });
				expect(callbacks.notificationInbox).not.toHaveBeenCalled();
				expect(JSON.parse(vi.mocked(client.socket.send).mock.calls[0][0] as string).success).toBe(
					false
				);
			}
		);
		it('reports an unavailable renderer instead of claiming success', async () => {
			handler.handleMessage(client, { type: 'notification_inbox', action: 'clear' });
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(JSON.parse(vi.mocked(client.socket.send).mock.calls[0][0] as string)).toMatchObject({
				success: false,
				error: 'Notification inbox unavailable',
			});
		});
	});

	describe('Ping/Pong Health Check', () => {
		it('should respond to ping with pong', () => {
			handler.handleMessage(client, { type: 'ping' });

			expect(client.socket.send).toHaveBeenCalledTimes(1);
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('pong');
			expect(response.timestamp).toBeDefined();
		});
	});

	describe('Session Subscription', () => {
		it('should subscribe client to session updates', () => {
			handler.handleMessage(client, { type: 'subscribe', sessionId: 'session-1' });

			expect(client.subscribedSessionId).toBe('session-1');
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('subscribed');
			expect(response.sessionId).toBe('session-1');
		});

		it('should handle subscribe without sessionId', () => {
			handler.handleMessage(client, { type: 'subscribe' });

			expect(client.subscribedSessionId).toBeUndefined();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('subscribed');
		});
	});

	describe('Cross-Agent Ask (maestro-cli ask)', () => {
		it('forwards the asking agent tab so the consult pill lands in that conversation', async () => {
			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: 'q',
				fromSessionId: 'caller-1',
				fromTabId: 'caller-tab',
			});

			await vi.waitFor(() => {
				expect(callbacks.consultAgent).toHaveBeenCalledWith(
					expect.objectContaining({ fromSessionId: 'caller-1', fromTabId: 'caller-tab' })
				);
			});
			// An ask records its own pill in the renderer; the dispatch notice is not used.
			expect(callbacks.noteAgentDelegation).not.toHaveBeenCalled();
		});

		it('forwards the context, name, and hand-off of an asker on another machine (Federation)', async () => {
			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: 'q',
				transcript: [{ source: 'user', text: 'hi', timestamp: 1 }, 'junk'],
				fromAgentName: ' Laptop Agent ',
				askerKey: 'laptop/agent-a/tab-1',
				handoffAnswer: 'the plan',
			});

			await vi.waitFor(() => {
				expect(callbacks.consultAgent).toHaveBeenCalledWith(
					expect.objectContaining({
						transcript: [{ source: 'user', text: 'hi', timestamp: 1 }],
						fromAgentName: 'Laptop Agent',
						askerKey: 'laptop/agent-a/tab-1',
						handoffAnswer: 'the plan',
					})
				);
			});
		});

		it('drops an asker key it cannot read, so the consult shares the stand-in tab (G2)', async () => {
			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: 'q',
				askerKey: 'session-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.consultAgent).toHaveBeenCalled();
			});
			expect((callbacks.consultAgent as any).mock.calls[0][0]).not.toHaveProperty('askerKey');
		});

		it('consults the target and returns the answer without touching its open tab', async () => {
			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: 'How does the gate work?',
				fromSessionId: 'caller-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.consultAgent).toHaveBeenCalled();
			});
			expect(callbacks.consultAgent).toHaveBeenCalledWith(
				expect.objectContaining({
					targetSessionId: 'session-1',
					question: 'How does the gate work?',
					fromSessionId: 'caller-1',
					withContext: false,
				})
			);
			// A consult must never reach the dispatch path, which writes into the
			// target's ACTIVE tab and interrupts whatever the human has open there.
			expect(callbacks.executeCommand).not.toHaveBeenCalled();

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('cross_agent_ask_result');
			expect(response.success).toBe(true);
			expect(response.answer).toBe('Because HMAC.');
		});

		it('does not apply the busy guard - a consult spawns its own process', async () => {
			(callbacks.getSessionDetail as any).mockReturnValue({ state: 'busy', inputMode: 'ai' });

			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: 'q',
			});

			await vi.waitFor(() => {
				expect(callbacks.consultAgent).toHaveBeenCalled();
			});
		});

		it('rejects a missing question without spawning anything', () => {
			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: '   ',
			});

			expect(callbacks.consultAgent).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('cross_agent_ask_result');
			expect(response.success).toBe(false);
		});

		it('reports an unknown target rather than consulting nothing', () => {
			(callbacks.getSessionDetail as any).mockReturnValue(null);

			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'ghost',
				question: 'q',
			});

			expect(callbacks.consultAgent).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(false);
			expect(response.error).toContain('not found');
		});

		// G4: a wire hand-off may run writable (`crossAgentHandoffsWritable`, default on), so it must
		// never be open to a client that may not send a turn. Today no client kind is refused a send
		// (Web Login accounts are equal operators, the CLI and a Federation peer present the CLI
		// secret), so every kind may do both. Pinned per kind: a gate added to `send_command` for one
		// kind fails here until the wire hand-off carries the same gate.
		describe.each([
			['a web-desktop or phone client (URL token only)', {}],
			[
				'a Web Login account',
				{ user: { id: 'u1', username: 'ann', displayName: 'Ann' }, sessionId: 's1' },
			],
			['maestro-cli or a Federation peer (CLI secret)', { cli: true, cliAuthenticated: true }],
		] as Array<[string, Partial<WebClient>]>)('as %s', (_kind, fields) => {
			it('may hand off on the wire only as far as it may send a turn', async () => {
				const kindClient = { ...createMockClient('kind-client'), ...fields };
				handler.handleMessage(kindClient, {
					type: 'send_command',
					sessionId: 'session-1',
					command: 'do it',
					inputMode: 'ai',
				});
				handler.handleMessage(kindClient, {
					type: 'cross_agent_ask',
					sessionId: 'session-1',
					question: 'then pass it on',
					handoffAnswer: 'the plan',
				});

				await vi.waitFor(() => {
					expect(callbacks.consultAgent).toHaveBeenCalled();
				});
				const handedOff = (callbacks.consultAgent as any).mock.calls.some(
					([params]: [{ handoffAnswer?: string }]) => params.handoffAnswer === 'the plan'
				);
				const sent = (callbacks.executeCommand as any).mock.calls.length > 0;
				expect(handedOff).toBe(true);
				expect(sent).toBe(handedOff);
			});
		});

		// G1: Stop on an asker on another machine ends its consults here, and only its own.
		it('stops the consults one remote asker has running, keyed on its asker key', async () => {
			cancelCrossAgentRequestsForSource.mockClear();
			handler.handleMessage(client, {
				type: 'cross_agent_cancel',
				askerKey: 'laptop/agent-a/tab-1',
				requestId: 'r-stop',
			});
			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			expect(cancelCrossAgentRequestsForSource).toHaveBeenCalledWith(
				'remote-asker:laptop/agent-a/tab-1'
			);
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'cross_agent_cancel_result',
				requestId: 'r-stop',
				success: true,
				canceled: 2,
			});
		});

		it('stops nothing for a key it cannot read, never the shared stand-in tab', async () => {
			cancelCrossAgentRequestsForSource.mockClear();
			handler.handleMessage(client, { type: 'cross_agent_cancel', askerKey: 'cli-ask' });
			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			expect(cancelCrossAgentRequestsForSource).not.toHaveBeenCalled();
			expect(JSON.parse((client.socket.send as any).mock.calls[0][0]).success).toBe(false);
		});

		it('clamps an absurd timeout instead of holding a process for a day', async () => {
			handler.handleMessage(client, {
				type: 'cross_agent_ask',
				sessionId: 'session-1',
				question: 'q',
				timeoutMs: 24 * 60 * 60 * 1000,
			});

			await vi.waitFor(() => {
				expect(callbacks.consultAgent).toHaveBeenCalled();
			});
			expect((callbacks.consultAgent as any).mock.calls[0][0].timeoutMs).toBe(60 * 60 * 1000);
		});
	});

	describe('Send Command (Web → Desktop)', () => {
		it('should forward AI command to desktop', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'Hello Claude!',
				inputMode: 'ai',
			});

			// Wait for async callback
			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'Hello Claude!',
					'ai',
					undefined,
					false,
					undefined,
					false,
					undefined
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.success).toBe(true);
		});

		it('forwards a dispatch --routing to executeCommand', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'check with @Backend first',
				inputMode: 'ai',
				mentionRouting: 'consult-first',
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'check with @Backend first',
					'ai',
					undefined,
					false,
					undefined,
					false,
					'consult-first'
				);
			});
		});

		it('refuses an unknown routing instead of sending on the wording', () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'hi @Backend',
				inputMode: 'ai',
				mentionRouting: 'sideways',
			});

			expect(callbacks.executeCommand).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.success).toBe(false);
			expect(response.code).toBe('INVALID_OPTIONS');
			expect(response.error).toContain('Unknown mention routing');
		});

		it('marks a delivered CLI dispatch in the calling agent transcript', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'Take care of the advisory bug',
				inputMode: 'ai',
				tabId: 'target-tab',
				fromSessionId: 'caller-1',
				fromTabId: 'caller-tab',
			});

			await vi.waitFor(() => {
				expect(callbacks.noteAgentDelegation).toHaveBeenCalledWith({
					kind: 'dispatch',
					fromSessionId: 'caller-1',
					fromTabId: 'caller-tab',
					targetSessionId: 'session-1',
					targetTabId: 'target-tab',
					prompt: 'Take care of the advisory bug',
				});
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(true);
		});

		it('does not mark a dispatch the renderer rejected, or one with no caller', async () => {
			(callbacks.executeCommand as any).mockResolvedValueOnce(false);
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'rejected',
				inputMode: 'ai',
				fromSessionId: 'caller-1',
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(1));

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'typed by a human',
				inputMode: 'ai',
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(2));

			expect(callbacks.noteAgentDelegation).not.toHaveBeenCalled();
		});

		it('does not mark an agent dispatching into its own conversation', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'loop',
				inputMode: 'ai',
				fromSessionId: 'session-1',
				fromTabId: 'tab-a',
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(callbacks.noteAgentDelegation).not.toHaveBeenCalled();
		});

		it('should forward terminal command to desktop', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'ls -la',
				inputMode: 'terminal',
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'ls -la',
					'terminal',
					undefined,
					false,
					undefined,
					false,
					undefined
				);
			});
		});

		it('forwards to the renderer while the agent is busy - the busy guard is per tab', async () => {
			// A busy agent only means some tab of it is working. An idle tab beside
			// it takes its own turn in parallel, so main must not refuse here: only
			// the renderer knows which tab is mid-turn.
			(callbacks.getSessionDetail as any).mockReturnValue({ state: 'busy', inputMode: 'ai' });

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'parallel turn',
				inputMode: 'ai',
				tabId: 'idle-tab',
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'parallel turn',
					'ai',
					'idle-tab',
					false,
					undefined,
					false,
					undefined
				);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.success).toBe(true);
		});

		it('answers a renderer refusal as a command_result error the caller can match', async () => {
			// The CLI waits for `command_result` by requestId. A bare `error` frame
			// matched nothing and left `dispatch --tab` hanging until its timeout.
			(callbacks.executeCommand as any).mockResolvedValue(false);

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
				inputMode: 'ai',
				tabId: 'busy-tab',
				requestId: 'req-1',
			});

			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'command_result',
				success: false,
				code: 'DISPATCH_REFUSED',
				tabId: 'busy-tab',
				requestId: 'req-1',
			});
			expect(response.error).toContain('mid-turn');
		});

		// M19: a hosted agent's host has no `--force`; the CLI must print queued, not delivered.
		it('answers a command a hosted agent host queued as a queued command_result with its item', async () => {
			(callbacks.executeCommand as any).mockResolvedValue({
				queued: true,
				itemId: 'q-7',
				queuePosition: 2,
			});

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
				inputMode: 'ai',
				tabId: 'busy-tab',
				force: true,
				requestId: 'req-1',
			});

			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'command_result',
				success: true,
				queued: true,
				itemId: 'q-7',
				queuePosition: 2,
				tabId: 'busy-tab',
				requestId: 'req-1',
			});
			expect(response.error).toBeUndefined();
		});

		it('omits tabId from command_result on the no-tabId path so callers do not chain to a stale snapshot', async () => {
			// The server's `activeTabId` snapshot can diverge from the renderer's
			// actual write target if the user switches tabs between IPC send and
			// receive. Echoing it would mislead `dispatch --session <returnedTabId>`
			// callers chaining a follow-up. We only echo when the caller passed an
			// explicit, authoritative tabId.
			(callbacks.getSessionDetail as any).mockReturnValue({
				state: 'idle',
				inputMode: 'ai',
				activeTabId: 'tab-active-77',
			});

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'Hello',
				inputMode: 'ai',
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalled();
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.success).toBe(true);
			expect(response.tabId).toBeUndefined();
		});

		it('forwards an explicit tabId to the executeCommand callback and echoes it in command_result', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'Hello',
				inputMode: 'ai',
				tabId: 'tab-explicit',
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'Hello',
					'ai',
					'tab-explicit',
					false,
					undefined,
					false,
					undefined
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.tabId).toBe('tab-explicit');
		});

		it('accepts image-only sends in AI mode (no command, images present)', async () => {
			// The web composer allows submitting in AI mode when only images
			// are staged (no typed text). The server must not reject those
			// requests as "missing command" - instead it forwards an empty
			// command alongside the images so the renderer can attach them
			// to a default image-only prompt.
			const images = ['data:image/png;base64,abc'];
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				inputMode: 'ai',
				images,
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'',
					'ai',
					undefined,
					false,
					images,
					false,
					undefined
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.success).toBe(true);
		});

		it('rejects send with neither command nor images', () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				inputMode: 'ai',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({ type: 'command_result', success: false });
			expect(callbacks.executeCommand).not.toHaveBeenCalled();
		});

		it('forwards pasted images so the renderer can attach them to the prompt', async () => {
			const images = ['data:image/png;base64,abc', 'data:image/png;base64,def'];
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'look at this',
				inputMode: 'ai',
				images,
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'look at this',
					'ai',
					undefined,
					false,
					images,
					false,
					undefined
				);
			});
		});

		it('should bypass busy guard and forward command when force=true', async () => {
			(callbacks.getSessionDetail as any).mockReturnValue({ state: 'busy', inputMode: 'ai' });

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'concurrent write',
				inputMode: 'ai',
				force: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'concurrent write',
					'ai',
					undefined,
					true,
					undefined,
					false,
					undefined
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('command_result');
			expect(response.success).toBe(true);
		});

		it('forwards background=true to executeCommand (dispatch backgrounds by default)', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'quietly',
				inputMode: 'ai',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'quietly',
					'ai',
					undefined,
					false,
					undefined,
					true,
					undefined
				);
			});
		});

		it('reads a non-boolean background as no preference on send_command', async () => {
			// 'yes' / 1 / null are not an opt-in. Anything looser than a literal
			// true would stop an existing caller from focusing.
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'hello',
				inputMode: 'ai',
				background: 'yes',
			});

			await vi.waitFor(() => {
				expect(callbacks.executeCommand).toHaveBeenCalledWith(
					'session-1',
					'hello',
					'ai',
					undefined,
					false,
					undefined,
					false,
					undefined
				);
			});
		});

		it('should reject command when session not found', () => {
			(callbacks.getSessionDetail as any).mockReturnValue(null);

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'nonexistent',
				command: 'test',
				requestId: 'req-2',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'command_result',
				success: false,
				code: 'SESSION_NOT_FOUND',
				requestId: 'req-2',
			});
			expect(response.error).toContain('not found');
		});

		it('should reject command with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'send_command',
				command: 'test',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({ type: 'command_result', success: false });
			expect(response.error).toContain('Missing');
		});

		it('should reject command with missing command', () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({ type: 'command_result', success: false });
		});

		it('should handle command execution failure', async () => {
			(callbacks.executeCommand as any).mockRejectedValue(new Error('Execution failed'));

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				// The caller gets a command_result it can match, not just the
				// requestId-less error frame reportHandlerError sends.
				expect(lastResponse).toMatchObject({ type: 'command_result', success: false });
				expect(lastResponse.error).toContain('Execution failed');
			});
		});
	});

	describe('Switch Mode (Web → Desktop)', () => {
		it('should forward mode switch to AI', async () => {
			handler.handleMessage(client, {
				type: 'switch_mode',
				sessionId: 'session-1',
				mode: 'ai',
			});

			await vi.waitFor(() => {
				expect(callbacks.switchMode).toHaveBeenCalledWith('session-1', 'ai', false);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('mode_switch_result');
			expect(response.success).toBe(true);
			expect(response.mode).toBe('ai');
		});

		it('should forward mode switch to terminal', async () => {
			handler.handleMessage(client, {
				type: 'switch_mode',
				sessionId: 'session-1',
				mode: 'terminal',
			});

			await vi.waitFor(() => {
				expect(callbacks.switchMode).toHaveBeenCalledWith('session-1', 'terminal', false);
			});
		});

		it('should reject mode switch with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'switch_mode',
				mode: 'ai',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.switchMode).not.toHaveBeenCalled();
		});

		it('should reject mode switch with missing mode', () => {
			handler.handleMessage(client, {
				type: 'switch_mode',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
		});
	});

	describe('Interrupt Turn (maestro-cli interrupt)', () => {
		const lastReply = () => {
			const calls = (client.socket.send as any).mock.calls;
			return JSON.parse(calls[calls.length - 1][0]);
		};

		it('stops the whole agent when no tab is named and echoes the requestId', async () => {
			handler.handleMessage(client, {
				type: 'interrupt_turn',
				sessionId: 'session-1',
				requestId: 'req-1',
			});

			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(callbacks.interruptSession).toHaveBeenCalledWith('session-1', undefined);
			expect(lastReply()).toMatchObject({
				type: 'interrupt_turn_result',
				requestId: 'req-1',
				success: true,
				tabId: null,
				wasBusy: true,
				stoppedTabIds: ['tab-1'],
				exited: true,
			});
		});

		it('narrows the stop to the named tab', async () => {
			handler.handleMessage(client, {
				type: 'interrupt_turn',
				sessionId: 'session-1',
				tabId: 'tab-2',
				requestId: 'req-2',
			});

			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(callbacks.interruptSession).toHaveBeenCalledWith('session-1', 'tab-2');
		});

		it('passes nothing-to-stop through as a success', async () => {
			(callbacks.interruptSession as any).mockResolvedValueOnce({
				success: true,
				sessionId: 'session-1',
				tabId: null,
				wasBusy: false,
				interrupted: false,
				stoppedTabIds: [],
				exited: false,
			});
			handler.handleMessage(client, { type: 'interrupt_turn', sessionId: 'session-1' });

			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(lastReply()).toMatchObject({ success: true, wasBusy: false });
		});

		it('rejects a missing sessionId without calling the desktop', () => {
			handler.handleMessage(client, { type: 'interrupt_turn', requestId: 'req-3' });

			expect(lastReply()).toMatchObject({
				type: 'interrupt_turn_result',
				success: false,
				error: 'Missing sessionId',
				requestId: 'req-3',
			});
			expect(callbacks.interruptSession).not.toHaveBeenCalled();
		});

		it('answers RENDERER_UNAVAILABLE when no desktop callback is wired', () => {
			const bare = new WebSocketMessageHandler();
			bare.setCallbacks({ ...createMockCallbacks(), interruptSession: undefined } as any);
			bare.handleMessage(client, { type: 'interrupt_turn', sessionId: 'session-1' });

			expect(lastReply()).toMatchObject({
				type: 'interrupt_turn_result',
				success: false,
				code: 'RENDERER_UNAVAILABLE',
			});
		});

		it('reports a thrown callback as an error frame', async () => {
			(callbacks.interruptSession as any).mockRejectedValueOnce(new Error('bridge down'));
			handler.handleMessage(client, { type: 'interrupt_turn', sessionId: 'session-1' });

			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(lastReply()).toMatchObject({
				type: 'error',
				message: expect.stringContaining('bridge down'),
			});
		});
	});

	describe('Select Session (Web → Desktop)', () => {
		it('should forward session selection to desktop', async () => {
			handler.handleMessage(client, {
				type: 'select_session',
				sessionId: 'session-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', undefined, undefined);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('select_session_result');
			expect(response.success).toBe(true);
		});

		it('should forward session selection with tabId', async () => {
			handler.handleMessage(client, {
				type: 'select_session',
				sessionId: 'session-2',
				tabId: 'tab-5',
			});

			await vi.waitFor(() => {
				expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', 'tab-5', undefined);
			});
		});

		it('should reject session selection with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'select_session',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.selectSession).not.toHaveBeenCalled();
		});
	});

	describe('Select Tab (Web → Desktop)', () => {
		it('should forward tab selection to desktop', async () => {
			handler.handleMessage(client, {
				type: 'select_tab',
				sessionId: 'session-1',
				tabId: 'tab-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.selectTab).toHaveBeenCalledWith('session-1', 'tab-2');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('select_tab_result');
			expect(response.success).toBe(true);
			expect(response.tabId).toBe('tab-2');
		});

		it('should reject tab selection with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'select_tab',
				tabId: 'tab-2',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.selectTab).not.toHaveBeenCalled();
		});

		it('should reject tab selection with missing tabId', () => {
			handler.handleMessage(client, {
				type: 'select_tab',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
		});

		it('should handle tab selection failure', async () => {
			(callbacks.selectTab as any).mockRejectedValue(new Error('Tab not found'));

			handler.handleMessage(client, {
				type: 'select_tab',
				sessionId: 'session-1',
				tabId: 'nonexistent',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('error');
				expect(lastResponse.message).toContain('Tab not found');
			});
		});
	});

	describe('New Tab (Web → Desktop)', () => {
		it('should create new tab and return tabId', async () => {
			handler.handleMessage(client, {
				type: 'new_tab',
				sessionId: 'session-1',
			});

			// Nothing on the wire means today's behaviour: the tab is focused.
			// `--background` is additive, so an absent field is never an opt-in.
			await vi.waitFor(() => {
				expect(callbacks.newTab).toHaveBeenCalledWith('session-1', false);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_tab_result');
			expect(response.success).toBe(true);
			expect(response.tabId).toBe('new-tab-123');
			expect(response.background).toBe(false);
		});

		it('creates the tab in the background when asked', async () => {
			handler.handleMessage(client, {
				type: 'new_tab',
				sessionId: 'session-1',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.newTab).toHaveBeenCalledWith('session-1', true);
			});
		});

		it('asks for the tab under the id a Federation client sent, and ignores one that is not an id (R15)', async () => {
			handler.handleMessage(client, {
				type: 'new_tab',
				sessionId: 'session-1',
				background: true,
				tabId: 'drawn-here-1',
			});
			await vi.waitFor(() => {
				expect(callbacks.newTab).toHaveBeenCalledWith('session-1', true, 'drawn-here-1');
			});
			(callbacks.newTab as any).mockClear();
			handler.handleMessage(client, {
				type: 'new_tab',
				sessionId: 'session-1',
				tabId: '../not an id',
			});
			await vi.waitFor(() => {
				expect(callbacks.newTab).toHaveBeenCalledWith('session-1', false);
			});
		});

		it('should reject new tab with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'new_tab',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.newTab).not.toHaveBeenCalled();
		});

		it('should handle new tab creation failure', async () => {
			(callbacks.newTab as any).mockResolvedValue(null);

			handler.handleMessage(client, {
				type: 'new_tab',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.type).toBe('new_tab_result');
				expect(response.success).toBe(false);
			});
		});
	});

	describe('Close Tab (Web → Desktop)', () => {
		it('should close tab on desktop', async () => {
			handler.handleMessage(client, {
				type: 'close_tab',
				sessionId: 'session-1',
				tabId: 'tab-to-close',
			});

			await vi.waitFor(() => {
				expect(callbacks.closeTab).toHaveBeenCalledWith('session-1', 'tab-to-close');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('close_tab_result');
			expect(response.success).toBe(true);
		});

		it('should reject close tab with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'close_tab',
				tabId: 'tab-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
		});

		it('should reject close tab with missing tabId', () => {
			handler.handleMessage(client, {
				type: 'close_tab',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
		});
	});

	describe('Rename Tab (Web → Desktop)', () => {
		it('should rename tab on desktop', async () => {
			handler.handleMessage(client, {
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-to-rename',
				newName: 'New Tab Name',
			});

			await vi.waitFor(() => {
				expect(callbacks.renameTab).toHaveBeenCalledWith(
					'session-1',
					'tab-to-rename',
					'New Tab Name'
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('rename_tab_result');
			expect(response.success).toBe(true);
			expect(response.newName).toBe('New Tab Name');
		});

		it('should allow renaming to empty string (clear name)', async () => {
			handler.handleMessage(client, {
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				newName: '',
			});

			await vi.waitFor(() => {
				expect(callbacks.renameTab).toHaveBeenCalledWith('session-1', 'tab-1', '');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('rename_tab_result');
			expect(response.success).toBe(true);
		});

		it('should return explicit failure when desktop rename fails', async () => {
			vi.mocked(callbacks.renameTab).mockResolvedValueOnce({
				success: false,
				error: 'Tab not found: tab-1',
			});

			handler.handleMessage(client, {
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				newName: 'New Name',
			});

			await vi.waitFor(() => {
				expect(callbacks.renameTab).toHaveBeenCalledWith('session-1', 'tab-1', 'New Name');
			});
			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('rename_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Tab not found: tab-1');
		});

		it('should not report a definitive rename result while desktop confirmation is unknown', async () => {
			vi.mocked(callbacks.renameTab).mockResolvedValueOnce({
				success: false,
				error: 'The desktop did not confirm the rename; it may still be applying',
				unconfirmed: true,
			});

			handler.handleMessage(client, {
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				newName: 'Slow Name',
			});

			await vi.waitFor(() => {
				expect(callbacks.renameTab).toHaveBeenCalledWith('session-1', 'tab-1', 'Slow Name');
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			expect(client.socket.send).not.toHaveBeenCalled();
		});

		it('should return explicit failure when desktop rename throws', async () => {
			vi.mocked(callbacks.renameTab).mockRejectedValueOnce(new Error('disk full'));

			handler.handleMessage(client, {
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				newName: 'New Name',
			});

			await vi.waitFor(() => {
				expect(callbacks.renameTab).toHaveBeenCalledWith('session-1', 'tab-1', 'New Name');
			});
			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('rename_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Failed to rename tab: disk full');
		});

		it('should reject rename tab with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'rename_tab',
				tabId: 'tab-1',
				newName: 'New Name',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId or tabId');
		});

		it('should reject rename tab with missing tabId', () => {
			handler.handleMessage(client, {
				type: 'rename_tab',
				sessionId: 'session-1',
				newName: 'New Name',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId or tabId');
		});
	});

	describe('Get Sessions', () => {
		it('should return sessions list with live info', () => {
			(callbacks.getLiveSessionInfo as any).mockReturnValue({
				sessionId: 'session-1',
				agentSessionId: 'live-claude-456',
				enabledAt: 123456789,
			});
			(callbacks.isSessionLive as any).mockReturnValue(true);

			handler.handleMessage(client, { type: 'get_sessions' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('sessions_list');
			expect(response.sessions).toHaveLength(1);
			expect(response.sessions[0].agentSessionId).toBe('live-claude-456');
			expect(response.sessions[0].isLive).toBe(true);
		});
	});

	describe('Open File Tab (Web → Desktop)', () => {
		it('should forward open file tab to desktop with sessionId and filePath', async () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/src/index.ts',
			});

			await vi.waitFor(() => {
				// The handler forwards `path.resolve(sessionRoot, filePath)`, which on
				// Windows carries the CWD drive letter. Route the expectation through
				// the same primitive so it stays platform-symmetric (no-op on POSIX).
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/src/index.ts'),
					{ background: false, switchToAgent: true, mediaMode: 'play' }
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_file_tab_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
			expect(response.filePath).toBe('/home/user/project/src/index.ts');
		});

		it('keeps switchToAgent=false meaning --no-switch, NOT --background', async () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/src/index.ts',
				switchToAgent: false,
			});

			// The weaker, older ask: stay on the current agent, but still activate
			// the tab in the target one. Folding it into `background` would silently
			// change behaviour for every caller already passing `--no-switch`.
			await vi.waitFor(() => {
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/src/index.ts'),
					{ background: false, switchToAgent: false, mediaMode: 'play' }
				);
			});
		});

		it('forwards background:true as the stronger, independent ask', async () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/src/index.ts',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/src/index.ts'),
					{ background: true, switchToAgent: true, mediaMode: 'play' }
				);
			});
		});

		it('carries both flags when both are passed, background being stronger', async () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/src/index.ts',
				background: true,
				switchToAgent: false,
			});

			await vi.waitFor(() => {
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/src/index.ts'),
					{ background: true, switchToAgent: false, mediaMode: 'play' }
				);
			});
		});

		it("forwards mediaMode 'queue' so audio/video is queued without playing", async () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/ep1.mp3',
				mediaMode: 'queue',
			});

			await vi.waitFor(() => {
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/ep1.mp3'),
					{ background: false, switchToAgent: true, mediaMode: 'queue' }
				);
			});
		});

		it("treats any mediaMode other than 'queue' as play", async () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/ep1.mp3',
				// Untrusted wire input: the handler narrows anything unknown to play.
				mediaMode: 'shuffle' as never,
			});

			await vi.waitFor(() => {
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/ep1.mp3'),
					{ background: false, switchToAgent: true, mediaMode: 'play' }
				);
			});
		});

		it('should reject open file tab with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				filePath: '/home/user/project/src/index.ts',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_file_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or filePath');
			expect(callbacks.openFileTab).not.toHaveBeenCalled();
		});

		it('should reject open file tab with missing filePath', () => {
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_file_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or filePath');
			expect(callbacks.openFileTab).not.toHaveBeenCalled();
		});

		it('should handle open file tab callback failure', async () => {
			(callbacks.openFileTab as any).mockRejectedValue(new Error('File not found'));

			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/nonexistent/file.ts',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('open_file_tab_result');
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('File not found');
			});
		});

		it('should forward paths that resolve outside the worktree', async () => {
			// Opening files outside the worktree is intentionally allowed - a paired
			// client already has shell-level access (execute_command), so confining
			// preview tabs to the worktree gated nothing the connection token didn't.
			handler.handleMessage(client, {
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/../../etc/passwd',
			});

			await vi.waitFor(() => {
				expect(callbacks.openFileTab).toHaveBeenCalledWith(
					'session-1',
					path.resolve(path.resolve('/home/user/project'), '/home/user/project/../../etc/passwd'),
					{ background: false, switchToAgent: true, mediaMode: 'play' }
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_file_tab_result');
			expect(response.success).toBe(true);
		});
	});

	describe('Open Browser Tab (Web → Desktop)', () => {
		it('should forward open browser tab with sessionId and url', async () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'https://example.com/',
			});

			// An absent field is not an opt-in: today's behaviour is preserved.
			await vi.waitFor(() => {
				expect(callbacks.openBrowserTab).toHaveBeenCalledWith('session-1', 'https://example.com/', {
					background: false,
				});
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_browser_tab_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
			expect(response.url).toBe('https://example.com/');
			expect(response.background).toBe(false);
		});

		it('should forward the background flag and return the created tab id', async () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'https://example.com/',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.openBrowserTab).toHaveBeenCalledWith('session-1', 'https://example.com/', {
					background: true,
				});
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(true);
			expect(response.background).toBe(true);
			// The tab id is the handle the caller needs to close it again.
			expect(response.tabId).toBe('browser-tab-1');
		});

		it('treats a non-boolean background as no preference', async () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'https://example.com/',
				background: 'yes',
			});

			// Only a literal `true` opts in. Anything else leaves the verb doing
			// exactly what it does today.
			await vi.waitFor(() => {
				expect(callbacks.openBrowserTab).toHaveBeenCalledWith('session-1', 'https://example.com/', {
					background: false,
				});
			});
		});

		it('should reject missing sessionId or url', () => {
			handler.handleMessage(client, { type: 'open_browser_tab', sessionId: 'session-1' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_browser_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or url');
			expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
		});

		it('should reject invalid URL', () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'not a url',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_browser_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid URL');
			expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
		});

		it('should reject non-http(s) protocols', () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'file:///etc/passwd',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_browser_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Unsupported URL protocol');
			expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
		});

		it('should normalize bare host:port as http://', async () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'localhost:3000',
			});

			await vi.waitFor(() => {
				expect(callbacks.openBrowserTab).toHaveBeenCalledWith(
					'session-1',
					'http://localhost:3000/',
					{ background: false }
				);
			});
		});

		it('should reject when session does not exist', () => {
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'ghost-session',
				url: 'https://example.com/',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_browser_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Session not found');
			expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
		});

		it('should handle callback failure', async () => {
			(callbacks.openBrowserTab as any).mockRejectedValue(new Error('boom'));
			handler.handleMessage(client, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'https://example.com/',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('open_browser_tab_result');
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('boom');
			});
		});
	});

	describe('Close Browser Tab (Web → Desktop)', () => {
		it('should forward close browser tab with the tab id', async () => {
			handler.handleMessage(client, { type: 'close_browser_tab', tabId: 'browser-tab-1' });

			await vi.waitFor(() => {
				expect(callbacks.closeBrowserTab).toHaveBeenCalledWith('browser-tab-1');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('close_browser_tab_result');
			expect(response.success).toBe(true);
			expect(response.tabId).toBe('browser-tab-1');
		});

		it('should reject a missing tab id', () => {
			handler.handleMessage(client, { type: 'close_browser_tab' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('close_browser_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing tabId');
			expect(callbacks.closeBrowserTab).not.toHaveBeenCalled();
		});

		it('should report not-found rather than a false success when no such tab exists', async () => {
			(callbacks.closeBrowserTab as any).mockResolvedValue(false);
			handler.handleMessage(client, { type: 'close_browser_tab', tabId: 'ghost-tab' });

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('ghost-tab');
			});
		});

		it('should handle callback failure', async () => {
			(callbacks.closeBrowserTab as any).mockRejectedValue(new Error('boom'));
			handler.handleMessage(client, { type: 'close_browser_tab', tabId: 'browser-tab-1' });

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('close_browser_tab_result');
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('boom');
			});
		});
	});

	describe('Pick Browser Element (Web → Desktop)', () => {
		it('should forward the pick with selector, note, and placement', async () => {
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'browser:1',
				selector: ' h1 ',
				note: 'bigger',
				background: true,
				requestId: 'r1',
			});

			await vi.waitFor(() => {
				expect(callbacks.pickBrowserElement).toHaveBeenCalledWith({
					sessionId: 'session-1',
					tab: 'browser:1',
					selector: 'h1',
					note: 'bigger',
					background: true,
				});
			});
			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'pick_browser_element_result',
				success: true,
				tabId: 'browser-tab-1',
				browserId: 'browser:1',
				screenshot: true,
				aiTabId: 'ai-1',
				pickId: 'pick-1',
				sessionId: 'session-1',
				background: true,
				requestId: 'r1',
			});
		});

		it('should default to foreground when no placement is sent', async () => {
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				selector: 'button',
			});
			await vi.waitFor(() => {
				expect(callbacks.pickBrowserElement).toHaveBeenCalledWith({
					sessionId: 'session-1',
					tab: 'tab-uuid',
					selector: 'button',
					note: undefined,
					background: false,
				});
			});
		});

		it('should forward a trimmed AI tab, and drop a blank or non-string one', async () => {
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				selector: 'button',
				aiTabId: ' ai-2 ',
			});
			await vi.waitFor(() => {
				expect(callbacks.pickBrowserElement).toHaveBeenCalledWith({
					sessionId: 'session-1',
					tab: 'tab-uuid',
					selector: 'button',
					note: undefined,
					background: false,
					aiTabId: 'ai-2',
				});
			});

			for (const aiTabId of ['   ', 42]) {
				(callbacks.pickBrowserElement as any).mockClear();
				handler.handleMessage(client, {
					type: 'pick_browser_element',
					sessionId: 'session-1',
					tab: 'tab-uuid',
					selector: 'button',
					aiTabId,
				});
				await vi.waitFor(() => {
					expect(callbacks.pickBrowserElement).toHaveBeenCalledTimes(1);
				});
				expect((callbacks.pickBrowserElement as any).mock.calls[0][0]).not.toHaveProperty(
					'aiTabId'
				);
			}
		});

		it('should forward a queue request and answer with the queued message id', async () => {
			(callbacks.pickBrowserElement as any).mockResolvedValueOnce({
				success: true,
				tabId: 'browser-tab-1',
				text: 'Element `h1` ...',
				screenshot: true,
				aiTabId: 'ai-1',
				queueItemId: 'queue-1',
			});
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'browser:1',
				selector: 'h1',
				queue: true,
				requestId: 'r2',
			});

			await vi.waitFor(() => {
				expect(callbacks.pickBrowserElement).toHaveBeenCalledWith({
					sessionId: 'session-1',
					tab: 'browser:1',
					selector: 'h1',
					note: undefined,
					background: false,
					queue: true,
				});
			});
			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'pick_browser_element_result',
				success: true,
				aiTabId: 'ai-1',
				queueItemId: 'queue-1',
				requestId: 'r2',
			});
			// A queued pick stages no chip.
			expect(response).not.toHaveProperty('pickId');
		});

		it('should treat only a literal true as a queue request', async () => {
			// Same rule as `background`: a value that is not clearly an opt-in must
			// leave the safe form, a staged chip that sends nothing, in force.
			for (const queue of ['true', 'yes', 1, false, null]) {
				(callbacks.pickBrowserElement as any).mockClear();
				handler.handleMessage(client, {
					type: 'pick_browser_element',
					sessionId: 'session-1',
					tab: 'tab-uuid',
					selector: 'button',
					queue,
				});
				await vi.waitFor(() => {
					expect(callbacks.pickBrowserElement).toHaveBeenCalledTimes(1);
				});
				const request = (callbacks.pickBrowserElement as any).mock.calls[0][0];
				expect(request, `queue: ${String(queue)}`).not.toHaveProperty('queue');
			}
		});

		it('should reject a missing selector without calling the desktop', () => {
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				selector: '   ',
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('pick_browser_element_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Missing selector or rect');
			expect(response.screenshot).toBe(false);
			expect(callbacks.pickBrowserElement).not.toHaveBeenCalled();
		});

		it('should forward a region (--rect) in place of a selector, queue included', async () => {
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'browser:1',
				// Only the four numbers travel on; anything else the client sent stays here.
				rect: { x: 0, y: 120, width: 1280, height: 400, frame: { width: 1, height: 1 } },
				note: 'tighten',
				queue: true,
				requestId: 'r3',
			});

			await vi.waitFor(() => {
				expect(callbacks.pickBrowserElement).toHaveBeenCalledTimes(1);
			});
			expect((callbacks.pickBrowserElement as any).mock.calls[0][0]).toStrictEqual({
				sessionId: 'session-1',
				tab: 'browser:1',
				rect: { x: 0, y: 120, width: 1280, height: 400 },
				note: 'tighten',
				background: false,
				queue: true,
			});
			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			expect(JSON.parse((client.socket.send as any).mock.calls[0][0])).toMatchObject({
				type: 'pick_browser_element_result',
				success: true,
				requestId: 'r3',
			});
		});

		it('should reject a selector and a rect together, or a malformed rect', () => {
			for (const [fields, error] of [
				[
					{ selector: 'h1', rect: { x: 0, y: 0, width: 10, height: 10 } },
					'Send a selector or a rect, not both',
				],
				[{ rect: { x: 0, y: 0, width: 0, height: 10 } }, 'Invalid rect'],
				[{ rect: '0,0,10,10' }, 'Invalid rect'],
				[{ rect: { x: 'a', y: 0, width: 10, height: 10 } }, 'Invalid rect'],
			] as const) {
				(client.socket.send as any).mockClear();
				handler.handleMessage(client, {
					type: 'pick_browser_element',
					sessionId: 'session-1',
					tab: 'tab-uuid',
					...fields,
				});
				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.type).toBe('pick_browser_element_result');
				expect(response.success).toBe(false);
				expect(response.error).toContain(error);
			}
			expect(callbacks.pickBrowserElement).not.toHaveBeenCalled();
		});

		it('should reject a missing tab', () => {
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				selector: 'h1',
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or tab');
		});

		it('should handle callback failure', async () => {
			(callbacks.pickBrowserElement as any).mockRejectedValue(new Error('boom'));
			handler.handleMessage(client, {
				type: 'pick_browser_element',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				selector: 'h1',
			});
			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('pick_browser_element_result');
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('boom');
			});
		});
	});

	describe('Browser Viewport (Web → Desktop)', () => {
		const lastResponse = () => {
			const calls = (client.socket.send as any).mock.calls;
			return JSON.parse(calls[calls.length - 1][0]);
		};

		it('forwards a set with the trimmed tab and a normalized preset, and answers with both presets', async () => {
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: ' browser:1 ',
				preset: ' Phone ',
				requestId: 'r1',
			});

			await vi.waitFor(() => {
				expect(callbacks.browserViewport).toHaveBeenCalledWith({
					sessionId: 'session-1',
					tab: 'browser:1',
					preset: 'phone',
				});
			});
			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			expect(lastResponse()).toEqual({
				type: 'browser_viewport_result',
				success: true,
				tabId: 'browser-tab-1',
				browserId: 'browser:1',
				preset: 'phone',
				previous: 'fit',
				sessionId: 'session-1',
				requestId: 'r1',
				timestamp: expect.any(Number),
			});
		});

		it('forwards a read with no preset key at all', async () => {
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});

			await vi.waitFor(() => {
				expect(callbacks.browserViewport).toHaveBeenCalledTimes(1);
			});
			expect((callbacks.browserViewport as any).mock.calls[0][0]).toStrictEqual({
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});
		});

		it('treats a null preset as a read', async () => {
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				preset: null,
			});

			await vi.waitFor(() => {
				expect(callbacks.browserViewport).toHaveBeenCalledTimes(1);
			});
			expect((callbacks.browserViewport as any).mock.calls[0][0]).toStrictEqual({
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});
		});

		it.each([['wide'], [390], [''], [{ preset: 'phone' }]])(
			'refuses the preset %j rather than reading the tab',
			(preset) => {
				handler.handleMessage(client, {
					type: 'browser_viewport',
					sessionId: 'session-1',
					tab: 'tab-uuid',
					preset,
					requestId: 'r2',
				});

				expect(callbacks.browserViewport).not.toHaveBeenCalled();
				expect(lastResponse()).toMatchObject({
					type: 'browser_viewport_result',
					success: false,
					requestId: 'r2',
				});
				expect(lastResponse().error).toBe(
					'Unknown viewport preset. Use one of: fit, desktop, laptop, tablet, phone'
				);
			}
		);

		it.each([
			[{ tab: 'tab-uuid' }],
			[{ sessionId: 'session-1' }],
			[{ sessionId: 'session-1', tab: '   ' }],
		])('refuses a request missing the agent or the tab: %j', (fields) => {
			handler.handleMessage(client, { type: 'browser_viewport', preset: 'phone', ...fields });

			expect(callbacks.browserViewport).not.toHaveBeenCalled();
			expect(lastResponse().success).toBe(false);
			expect(lastResponse().error).toBe('Missing sessionId or tab');
		});

		it('answers with the failure the callback reports', async () => {
			(callbacks.browserViewport as any).mockResolvedValueOnce({
				success: false,
				error: 'Browser tab not found in your session (it may have been closed).',
				tabId: 'tab-uuid',
			});
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				preset: 'phone',
			});

			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'browser_viewport_result',
					success: false,
					error: 'Browser tab not found in your session (it may have been closed).',
					tabId: 'tab-uuid',
				});
			});
		});

		it('says the viewport is not configured when the callback is absent', () => {
			const bare = new WebSocketMessageHandler();
			bare.setCallbacks({});
			bare.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});

			expect(lastResponse()).toMatchObject({
				type: 'browser_viewport_result',
				success: false,
				error: 'Browser viewport not configured',
			});
		});

		it('names a set or a read in the failure when the callback rejects', async () => {
			(callbacks.browserViewport as any).mockRejectedValueOnce(new Error('boom'));
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				preset: 'phone',
			});
			await vi.waitFor(() => {
				expect(lastResponse().error).toBe('Failed to set the viewport: boom');
			});

			(callbacks.browserViewport as any).mockRejectedValueOnce(new Error('boom'));
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});
			await vi.waitFor(() => {
				expect(lastResponse().error).toBe('Failed to read the viewport: boom');
			});
		});
	});

	describe('Design Mode chips (Web → Desktop)', () => {
		// The chips are renderer state: this hop validates, refuses an unknown
		// agent, and always answers with the request id, because the CLI blocks on it.
		const lastResponse = () => {
			const calls = (client.socket.send as any).mock.calls;
			return JSON.parse(calls[calls.length - 1][0]);
		};

		it('forwards a list and answers with what the renderer found', async () => {
			const chip = { id: 'pick-1', kind: 'element', label: 'h1', url: '', note: '', text: 'B' };
			(callbacks.designPickCommand as any).mockResolvedValueOnce({
				success: true,
				aiTabId: 'ai-1',
				picks: [chip],
			});
			handler.handleMessage(client, {
				type: 'design_pick_command',
				action: 'list',
				sessionId: 'session-1',
				requestId: 'r1',
			});

			await vi.waitFor(() => {
				expect(lastResponse()).toEqual({
					type: 'design_pick_command_result',
					success: true,
					aiTabId: 'ai-1',
					picks: [chip],
					requestId: 'r1',
					timestamp: expect.any(Number),
				});
			});
			expect(callbacks.designPickCommand).toHaveBeenCalledWith({
				action: 'list',
				sessionId: 'session-1',
			});
		});

		it('forwards a remove with its trimmed chip id', async () => {
			handler.handleMessage(client, {
				type: 'design_pick_command',
				action: 'remove',
				sessionId: 'session-1',
				pickId: ' pick-1 ',
			});
			await vi.waitFor(() => {
				expect(callbacks.designPickCommand).toHaveBeenCalledWith({
					action: 'remove',
					sessionId: 'session-1',
					pickId: 'pick-1',
				});
			});
		});

		it('refuses a malformed request before it reaches the renderer', () => {
			handler.handleMessage(client, {
				type: 'design_pick_command',
				action: 'remove',
				sessionId: 'session-1',
				requestId: 'r2',
			});
			expect(lastResponse()).toEqual({
				type: 'design_pick_command_result',
				success: false,
				error: 'browser-picks remove requires a chip id',
				requestId: 'r2',
				timestamp: expect.any(Number),
			});
			expect(callbacks.designPickCommand).not.toHaveBeenCalled();
		});

		it('refuses an unknown agent', () => {
			(callbacks.getSessionDetail as any).mockReturnValueOnce(null);
			handler.handleMessage(client, {
				type: 'design_pick_command',
				action: 'list',
				sessionId: 'ghost',
				requestId: 'r3',
			});
			expect(lastResponse()).toMatchObject({
				success: false,
				error: 'Session not found: ghost',
				requestId: 'r3',
			});
			expect(callbacks.designPickCommand).not.toHaveBeenCalled();
		});

		it('answers a renderer failure instead of hanging', async () => {
			(callbacks.designPickCommand as any).mockRejectedValueOnce(new Error('boom'));
			handler.handleMessage(client, {
				type: 'design_pick_command',
				action: 'list',
				sessionId: 'session-1',
				requestId: 'r4',
			});
			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'design_pick_command_result',
					success: false,
					error: 'Design Mode chip list failed: boom',
					requestId: 'r4',
				});
			});
		});
	});

	describe('Open Terminal Tab (Web → Desktop)', () => {
		it('forwards an explicit human-input request to the terminal opener', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				inputRequired: true,
			});
			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({ inputRequired: true }),
					{ background: false }
				);
			});
		});

		it('rejects a malformed human-input signal', () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				inputRequired: 'yes',
			});
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
			expect((client.socket.send as any).mock.calls[0][0]).toContain('Invalid inputRequired');
		});

		it('should forward open terminal tab with sessionId', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
			});

			// open_terminal_tab carried no placement field at all before this. It now
			// carries one, and an absent value still means "switch", as it always did.
			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
					'session-1',
					{
						cwd: undefined,
						shell: undefined,
						name: undefined,
						command: undefined,
					},
					{ background: false }
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
			expect(response.background).toBe(false);
			// The id is the handle for send-terminal, so it has to survive the hop.
			expect(response.tabId).toBe('terminal-tab-1');
		});

		it('creates the terminal in the background when asked', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith('session-1', expect.anything(), {
					background: true,
				});
			});
		});

		it('should forward optional shell and name', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				shell: 'bash',
				name: 'build logs',
			});

			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
					'session-1',
					{
						cwd: undefined,
						shell: 'bash',
						name: 'build logs',
						command: undefined,
					},
					{ background: false }
				);
			});
		});

		it('should forward a startup command', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				name: 'Dev server',
				command: 'npm run dev',
			});

			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({ name: 'Dev server', command: 'npm run dev' }),
					{ background: false }
				);
			});
		});

		it('should treat a whitespace-only command as no command', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				command: '   ',
			});

			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({ command: undefined }),
					{ background: false }
				);
			});
		});

		it('should reject non-string command', () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				command: 42 as unknown as string,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid command');
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject cwd outside the agent working directory', async () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				cwd: '/home/user/project/../../etc',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('open_terminal_tab_result');
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('Invalid cwd');
			});
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});

		// Skipped where the OS forbids symlink creation (e.g. Windows without
		// Developer Mode), since the `beforeEach` below calls `fs.symlinkSync`.
		describe.skipIf(!canSymlink())('symlink-safe cwd confinement', () => {
			let sessionRoot: string;
			let outside: string;
			const createdPaths: string[] = [];

			beforeEach(() => {
				const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-openterm-'));
				sessionRoot = fs.mkdtempSync(path.join(tmpBase, 'root-'));
				outside = fs.mkdtempSync(path.join(tmpBase, 'outside-'));
				fs.mkdirSync(path.join(sessionRoot, 'sub'));
				fs.symlinkSync(outside, path.join(sessionRoot, 'link-to-outside'));
				createdPaths.push(tmpBase);

				(callbacks.getSessions as any).mockReturnValue([
					{
						id: 'session-real',
						name: 'Real Session',
						toolType: 'claude-code',
						state: 'idle',
						inputMode: 'ai',
						cwd: sessionRoot,
					},
				]);
			});

			afterAll(() => {
				for (const p of createdPaths) {
					try {
						fs.rmSync(p, { recursive: true, force: true });
					} catch {
						// best-effort cleanup
					}
				}
			});

			it('should allow a real subdirectory of the session root', async () => {
				handler.handleMessage(client, {
					type: 'open_terminal_tab',
					sessionId: 'session-real',
					cwd: 'sub',
				});

				await vi.waitFor(() => {
					expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
						'session-real',
						expect.objectContaining({
							// realpathSync.native, not realpathSync: the product resolves via
							// fs.promises.realpath (native), which expands Windows 8.3 short
							// names (RUNNER~1 -> runneradmin); the JS realpathSync does not.
							cwd: fs.realpathSync.native(path.join(sessionRoot, 'sub')),
						}),
						{ background: false }
					);
				});
			});

			it('should reject a symlink pointing outside the session root', async () => {
				handler.handleMessage(client, {
					type: 'open_terminal_tab',
					sessionId: 'session-real',
					cwd: 'link-to-outside',
				});

				await vi.waitFor(() => {
					const calls = (client.socket.send as any).mock.calls;
					const lastResponse = JSON.parse(calls[calls.length - 1][0]);
					expect(lastResponse.type).toBe('open_terminal_tab_result');
					expect(lastResponse.success).toBe(false);
					expect(lastResponse.error).toContain('outside the agent working directory');
				});
				expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
			});
		});

		it('should reject missing sessionId', () => {
			handler.handleMessage(client, { type: 'open_terminal_tab' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId');
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject when session does not exist', () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'ghost-session',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Session not found');
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject non-string cwd', () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				cwd: 42 as unknown as string,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid cwd');
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject non-string shell', () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				shell: true as unknown as string,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid shell');
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject non-string/non-null name', () => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				name: 123 as unknown as string,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid name');
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});
	});

	describe('Write Terminal Tab (Web → Desktop)', () => {
		it('should forward the data and echo back the tab that received it', async () => {
			handler.handleMessage(client, {
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				data: 'npm run dev\n',
			});

			await vi.waitFor(() => {
				expect(callbacks.writeTerminalTab).toHaveBeenCalledWith('session-1', {
					tabRef: undefined,
					data: 'npm run dev\n',
				});
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const response = JSON.parse(calls[calls.length - 1][0]);
				expect(response.type).toBe('write_terminal_tab_result');
				expect(response.success).toBe(true);
				expect(response.tabId).toBe('terminal-tab-1');
				expect(response.tabName).toBe('Dev server');
			});
		});

		it('should forward an explicit tabRef', async () => {
			handler.handleMessage(client, {
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				tabRef: 'Dev server',
				data: '',
			});

			await vi.waitFor(() => {
				expect(callbacks.writeTerminalTab).toHaveBeenCalledWith('session-1', {
					tabRef: 'Dev server',
					data: '',
				});
			});
		});

		it('should surface the resolution error from the desktop app', async () => {
			(callbacks.writeTerminalTab as any).mockResolvedValue({
				success: false,
				error: 'No terminal tab is open for this agent. Use open-terminal first.',
			});
			handler.handleMessage(client, {
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				data: 'ls\n',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const response = JSON.parse(calls[calls.length - 1][0]);
				expect(response.type).toBe('write_terminal_tab_result');
				expect(response.success).toBe(false);
				expect(response.error).toContain('No terminal tab is open');
			});
		});

		it('should reject empty data rather than writing a bare newline', () => {
			handler.handleMessage(client, {
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				data: '',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('write_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid data');
			expect(callbacks.writeTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject non-string tabRef', () => {
			handler.handleMessage(client, {
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				tabRef: 7 as unknown as string,
				data: 'ls\n',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid tabRef');
			expect(callbacks.writeTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject when the session does not exist', () => {
			handler.handleMessage(client, {
				type: 'write_terminal_tab',
				sessionId: 'ghost-session',
				data: 'ls\n',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(false);
			expect(response.error).toBe('Session not found');
			expect(callbacks.writeTerminalTab).not.toHaveBeenCalled();
		});
	});

	describe('List Terminal Tabs (Web → Desktop)', () => {
		it('should return the tabs the desktop app reports', async () => {
			(callbacks.listTerminalTabs as any).mockResolvedValue([
				{
					tabId: 'terminal-tab-1',
					agentId: 'session-1',
					agentName: 'Test Session',
					name: 'Dev server',
					cwd: '/home/user/project',
					pid: 4242,
					state: 'busy',
					active: true,
					startupCommand: 'npm run dev',
				},
			]);
			handler.handleMessage(client, { type: 'list_terminal_tabs', sessionId: 'session-1' });

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const response = JSON.parse(calls[calls.length - 1][0]);
				expect(response.type).toBe('list_terminal_tabs_result');
				expect(response.success).toBe(true);
				expect(response.tabs).toHaveLength(1);
				expect(response.tabs[0].tabId).toBe('terminal-tab-1');
			});
			expect(callbacks.listTerminalTabs).toHaveBeenCalledWith('session-1');
		});

		it('should list every agent when no sessionId is given', async () => {
			handler.handleMessage(client, { type: 'list_terminal_tabs' });

			await vi.waitFor(() => {
				expect(callbacks.listTerminalTabs).toHaveBeenCalledWith(undefined);
			});
		});
	});

	describe('Group Chat (CLI/Web → Desktop)', () => {
		const lastResponse = () => {
			const calls = (client.socket.send as any).mock.calls;
			return JSON.parse(calls[calls.length - 1][0]);
		};

		it('starts a chat with one participant and forwards the moderator and opening message', async () => {
			handler.handleMessage(client, {
				type: 'start_group_chat',
				topic: 'Release rc',
				participantIds: ['session-1'],
				moderatorAgentId: 'claude-code',
				message: '@rc cut the release',
				requestId: 'req-1',
			});

			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'start_group_chat_result',
					success: true,
					chatId: 'chat-1',
					requestId: 'req-1',
				});
			});
			expect(callbacks.startGroupChat).toHaveBeenCalledWith('Release rc', ['session-1'], {
				moderatorAgentId: 'claude-code',
				message: '@rc cut the release',
			});
		});

		it('reports the renderer error, with the chat id when the chat was created', async () => {
			(callbacks.startGroupChat as any).mockResolvedValue({
				chatId: 'chat-2',
				error: 'Chat created, but the opening message failed: boom',
			});
			handler.handleMessage(client, {
				type: 'start_group_chat',
				topic: 'Release',
				participantIds: ['session-1'],
				requestId: 'req-2',
			});

			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'start_group_chat_result',
					success: false,
					chatId: 'chat-2',
					error: 'Chat created, but the opening message failed: boom',
				});
			});
		});

		it('says the app did not answer when the renderer times out', async () => {
			(callbacks.startGroupChat as any).mockResolvedValue(null);
			handler.handleMessage(client, {
				type: 'start_group_chat',
				topic: 'Release',
				participantIds: ['session-1'],
			});

			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					success: false,
					error: 'The desktop app did not answer',
				});
			});
		});

		it('refuses a start with no participants, tagging the error with the requestId', () => {
			handler.handleMessage(client, {
				type: 'start_group_chat',
				topic: 'Release',
				participantIds: [],
				requestId: 'req-3',
			});

			expect(lastResponse()).toMatchObject({
				type: 'error',
				message: 'At least 1 participant is required',
				requestId: 'req-3',
			});
			expect(callbacks.startGroupChat).not.toHaveBeenCalled();
		});

		it('tags a missing chatId error with the requestId so the CLI does not time out', () => {
			handler.handleMessage(client, { type: 'get_group_chat_state', requestId: 'req-4' });

			expect(lastResponse()).toMatchObject({
				type: 'error',
				message: 'Missing chatId',
				requestId: 'req-4',
			});
		});

		describe('group_chat_workflow', () => {
			it('runs the action in main and answers with the run', async () => {
				const run = { status: 'running' };
				(callbacks.groupChatWorkflow as any).mockResolvedValue({ ok: true, run });
				handler.handleMessage(client, {
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'approve',
					requestId: 'req-w1',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'group_chat_workflow_result',
						success: true,
						chatId: 'chat-1',
						action: 'approve',
						run,
						requestId: 'req-w1',
					});
				});
				expect(callbacks.groupChatWorkflow).toHaveBeenCalledWith('chat-1', 'approve');
			});

			it('answers a refusal as a result with its reason', async () => {
				(callbacks.groupChatWorkflow as any).mockResolvedValue({
					ok: false,
					error: 'Nothing to cancel.',
					run: null,
				});
				handler.handleMessage(client, {
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'cancel',
					requestId: 'req-w2',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'group_chat_workflow_result',
						success: false,
						error: 'Nothing to cancel.',
						requestId: 'req-w2',
					});
				});
			});

			it('refuses an unknown action without calling main', () => {
				handler.handleMessage(client, {
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'delete',
					requestId: 'req-w3',
				});

				expect(lastResponse()).toMatchObject({ type: 'error', requestId: 'req-w3' });
				expect(callbacks.groupChatWorkflow).not.toHaveBeenCalled();
			});
		});

		describe('edit_group_chat_queued_item', () => {
			it('edits the queued message and answers with the outcome', async () => {
				const edit = callbacks.editGroupChatQueuedItem as any;
				handler.handleMessage(client, {
					type: 'edit_group_chat_queued_item',
					chatId: 'chat-1',
					itemId: 'item-1',
					message: 'new text',
					requestId: 'req-e1',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'edit_group_chat_queued_item_result',
						success: true,
						chatId: 'chat-1',
						itemId: 'item-1',
						outcome: 'saved',
						requestId: 'req-e1',
					});
				});
				expect(edit).toHaveBeenCalledWith('chat-1', 'item-1', 'new text');
			});

			it('answers a refusal as a result, not an error', async () => {
				(callbacks.editGroupChatQueuedItem as any).mockResolvedValue({ outcome: 'sending' });
				handler.handleMessage(client, {
					type: 'edit_group_chat_queued_item',
					chatId: 'chat-1',
					itemId: 'item-1',
					message: 'x',
					requestId: 'req-e2',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'edit_group_chat_queued_item_result',
						success: false,
						outcome: 'sending',
					});
				});
			});

			it('refuses a request with no item id', () => {
				handler.handleMessage(client, {
					type: 'edit_group_chat_queued_item',
					chatId: 'chat-1',
					message: 'x',
					requestId: 'req-e3',
				});

				expect(lastResponse()).toMatchObject({ type: 'error', requestId: 'req-e3' });
				expect(callbacks.editGroupChatQueuedItem).not.toHaveBeenCalled();
			});
		});

		describe('steer_group_chat', () => {
			it('steers new text and answers with the result', async () => {
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					chatId: 'chat-1',
					message: 'also check the docs',
					readOnly: true,
					requestId: 'req-s1',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'steer_group_chat_result',
						success: true,
						chatId: 'chat-1',
						result: { outcome: 'delivered', verdict: 'delivered', targets: ['Moderator'] },
						requestId: 'req-s1',
					});
				});
				expect(callbacks.steerGroupChat).toHaveBeenCalledWith('chat-1', {
					message: 'also check the docs',
					readOnly: true,
				});
			});

			it('steers a queued item by id', async () => {
				(callbacks.steerGroupChat as any).mockResolvedValue({
					outcome: 'settled',
					verdict: 'absorbed',
					targets: ['Alice'],
				});
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					chatId: 'chat-1',
					itemId: 'item-1',
					requestId: 'req-s2',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'steer_group_chat_result',
						success: true,
						requestId: 'req-s2',
					});
				});
				expect(callbacks.steerGroupChat).toHaveBeenCalledWith('chat-1', { itemId: 'item-1' });
			});

			it('answers a refusal as a result, not an error', async () => {
				(callbacks.steerGroupChat as any).mockResolvedValue({
					outcome: 'not-steerable',
					blockedReason: 'room-idle',
					detail: 'Nothing is running in this room, so there is nothing to steer.',
				});
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					chatId: 'chat-1',
					message: 'hello',
					requestId: 'req-s3',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'steer_group_chat_result',
						success: false,
						result: { outcome: 'not-steerable', blockedReason: 'room-idle' },
						requestId: 'req-s3',
					});
				});
			});

			it('rejects a missing chatId', () => {
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					message: 'hello',
					requestId: 'req-s4',
				});

				expect(lastResponse()).toMatchObject({
					type: 'error',
					message: 'Missing chatId',
					requestId: 'req-s4',
				});
				expect(callbacks.steerGroupChat).not.toHaveBeenCalled();
			});

			it.each([
				['neither', {}],
				['only blank text', { message: '   ' }],
				['both', { message: 'hello', itemId: 'item-1' }],
			])('rejects %s a message and an item id', (_label, fields) => {
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					chatId: 'chat-1',
					requestId: 'req-s5',
					...fields,
				});

				expect(lastResponse()).toMatchObject({
					type: 'error',
					message: 'Pass a queued item id or a message, not both',
					requestId: 'req-s5',
				});
				expect(callbacks.steerGroupChat).not.toHaveBeenCalled();
			});

			it('rejects readOnly together with a queued item id', () => {
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					chatId: 'chat-1',
					itemId: 'item-1',
					readOnly: true,
					requestId: 'req-s7',
				});

				expect(lastResponse()).toMatchObject({
					type: 'error',
					message: 'readOnly applies to new text; a queued item keeps its own',
					requestId: 'req-s7',
				});
				expect(callbacks.steerGroupChat).not.toHaveBeenCalled();
			});

			it('reports a callback that throws, tagged with the requestId', async () => {
				(callbacks.steerGroupChat as any).mockRejectedValue(new Error('queue gone'));
				handler.handleMessage(client, {
					type: 'steer_group_chat',
					chatId: 'chat-1',
					message: 'hello',
					requestId: 'req-s6',
				});

				await vi.waitFor(() => {
					expect(lastResponse()).toMatchObject({
						type: 'error',
						message: 'Failed to steer group chat: queue gone',
						requestId: 'req-s6',
					});
				});
			});
		});

		it('archives a chat, and only a literal archived: false restores it', async () => {
			handler.handleMessage(client, {
				type: 'archive_group_chat',
				chatId: 'chat-1',
				requestId: 'req-5',
			});
			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'archive_group_chat_result',
					success: true,
					chatId: 'chat-1',
					archived: true,
					requestId: 'req-5',
				});
			});
			expect(callbacks.archiveGroupChat).toHaveBeenLastCalledWith('chat-1', true);

			handler.handleMessage(client, {
				type: 'archive_group_chat',
				chatId: 'chat-1',
				archived: false,
				requestId: 'req-6',
			});
			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({ archived: false, requestId: 'req-6' });
			});
			expect(callbacks.archiveGroupChat).toHaveBeenLastCalledWith('chat-1', false);
		});

		it('marks a chat unread, and only a literal unread: false marks it read', async () => {
			handler.handleMessage(client, {
				type: 'set_group_chat_unread',
				chatId: 'chat-1',
				requestId: 'req-u1',
			});
			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'set_group_chat_unread_result',
					success: true,
					chatId: 'chat-1',
					unread: true,
					requestId: 'req-u1',
				});
			});
			expect(callbacks.setGroupChatUnread).toHaveBeenLastCalledWith('chat-1', true);

			handler.handleMessage(client, {
				type: 'set_group_chat_unread',
				chatId: 'chat-1',
				unread: false,
				requestId: 'req-u2',
			});
			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({ unread: false, requestId: 'req-u2' });
			});
			expect(callbacks.setGroupChatUnread).toHaveBeenLastCalledWith('chat-1', false);
		});

		it('tags a missing chatId on set_group_chat_unread with the requestId', () => {
			handler.handleMessage(client, { type: 'set_group_chat_unread', requestId: 'req-u3' });

			expect(lastResponse()).toMatchObject({
				type: 'error',
				message: 'Missing chatId',
				requestId: 'req-u3',
			});
			expect(callbacks.setGroupChatUnread).not.toHaveBeenCalled();
		});

		it('adds a participant by agent ID and answers with the result', async () => {
			handler.handleMessage(client, {
				type: 'add_group_chat_participant',
				chatId: 'chat-1',
				agentId: '8dac9050-cc32-4bfa-a0e3-33bd62d8a503',
				requestId: 'req-7',
			});
			await vi.waitFor(() => {
				expect(lastResponse()).toMatchObject({
					type: 'add_group_chat_participant_result',
					success: true,
					participantName: 'Isabelle',
					alreadyMember: false,
					chatId: 'chat-1',
					requestId: 'req-7',
				});
			});
			expect(callbacks.addGroupChatParticipant).toHaveBeenCalledWith(
				'chat-1',
				'8dac9050-cc32-4bfa-a0e3-33bd62d8a503'
			);
		});

		it('refuses an add with no agentId, tagged with the requestId', () => {
			handler.handleMessage(client, {
				type: 'add_group_chat_participant',
				chatId: 'chat-1',
				requestId: 'req-8',
			});

			expect(lastResponse()).toMatchObject({
				type: 'error',
				message: 'Missing agentId',
				requestId: 'req-8',
			});
		});
	});

	describe('Read Terminal Tab (Web → Desktop)', () => {
		it('should return the scrollback along with the tab it came from', async () => {
			handler.handleMessage(client, {
				type: 'read_terminal_tab',
				sessionId: 'session-1',
				tail: 50,
			});

			await vi.waitFor(() => {
				expect(callbacks.readTerminalTab).toHaveBeenCalledWith('session-1', {
					tabRef: undefined,
					tail: 50,
				});
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const response = JSON.parse(calls[calls.length - 1][0]);
				expect(response.type).toBe('read_terminal_tab_result');
				expect(response.success).toBe(true);
				expect(response.content).toBe('line one\nline two');
				expect(response.tabName).toBe('Dev server');
				// `state` is what lets a caller tell a finished command from a
				// running one, so it has to survive the hop.
				expect(response.state).toBe('busy');
				expect(response.totalLines).toBe(2);
			});
		});

		it('should forward an explicit tabRef', async () => {
			handler.handleMessage(client, {
				type: 'read_terminal_tab',
				sessionId: 'session-1',
				tabRef: 'Dev server',
			});

			await vi.waitFor(() => {
				expect(callbacks.readTerminalTab).toHaveBeenCalledWith('session-1', {
					tabRef: 'Dev server',
					tail: undefined,
				});
			});
		});

		it('should reject a missing sessionId', async () => {
			handler.handleMessage(client, { type: 'read_terminal_tab' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('read_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId');
			expect(callbacks.readTerminalTab).not.toHaveBeenCalled();
		});

		it('should reject a non-positive tail', async () => {
			handler.handleMessage(client, {
				type: 'read_terminal_tab',
				sessionId: 'session-1',
				tail: 0,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid tail');
			expect(callbacks.readTerminalTab).not.toHaveBeenCalled();
		});

		it('should surface a failed read rather than reporting empty output', async () => {
			(callbacks.readTerminalTab as any).mockResolvedValue({
				success: false,
				error: 'Terminal "Dev server" has no live buffer yet.',
			});
			handler.handleMessage(client, {
				type: 'read_terminal_tab',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const response = JSON.parse(calls[calls.length - 1][0]);
				expect(response.success).toBe(false);
				expect(response.error).toContain('no live buffer');
				expect(response.content).toBeUndefined();
			});
		});
	});

	describe('New AI Tab With Prompt (Web → Desktop)', () => {
		it('marks a CLI dispatch into a fresh tab with the new tab id', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Build it',
				fromSessionId: 'caller-1',
				fromTabId: 'caller-tab',
			});

			await vi.waitFor(() => {
				expect(callbacks.noteAgentDelegation).toHaveBeenCalledWith({
					kind: 'dispatch',
					fromSessionId: 'caller-1',
					fromTabId: 'caller-tab',
					targetSessionId: 'session-1',
					targetTabId: 'tab-mock-123',
					prompt: 'Build it',
					newTab: true,
				});
			});
		});

		it('forwards a dispatch --new-tab --routing to newAITabWithPrompt', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: '@Backend look',
				mentionRouting: 'only',
			});

			await vi.waitFor(() => {
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					'@Backend look',
					false,
					false,
					'only'
				);
			});
		});

		it('refuses an unknown routing before creating the tab', () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: '@Backend look',
				mentionRouting: 'all',
			});

			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Unknown mention routing');
		});

		it('should forward sessionId and prompt to callback', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Summarize the repo',
			});

			await vi.waitFor(() => {
				// The MESSAGE default is foreground. `dispatch --new-tab` sends
				// background:true explicitly; `tab new --prompt` sends false.
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					'Summarize the repo',
					false,
					false,
					undefined
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
			// PR1: surface the freshly-created tabId so `dispatch --new-tab`
			// can return an addressable id without owning a persistent channel.
			expect(response.tabId).toBe('tab-mock-123');
		});

		it('forwards background=true to newAITabWithPrompt (dispatch --new-tab backgrounds by default)', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Summarize the repo',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					'Summarize the repo',
					true,
					false,
					undefined
				);
			});
		});

		it('forwards hidden=true for a background dispatch (dispatch --new-tab hides by default)', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Summarize the repo',
				background: true,
				hidden: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					'Summarize the repo',
					true,
					true,
					undefined
				);
			});
		});

		it('never hides a foreground tab, even when asked', async () => {
			// A focused tab the strip does not draw would strand the user on it.
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Summarize the repo',
				hidden: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					'Summarize the repo',
					false,
					false,
					undefined
				);
			});
		});

		it('should reject missing sessionId', () => {
			handler.handleMessage(client, { type: 'new_ai_tab_with_prompt', prompt: 'hello' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or prompt');
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('should reject missing prompt', () => {
			handler.handleMessage(client, { type: 'new_ai_tab_with_prompt', sessionId: 'session-1' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or prompt');
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('should reject non-string prompt without throwing', () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 42 as unknown as string,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or prompt');
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('should reject when session does not exist', () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'ghost-session',
				prompt: 'hello',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Session not found');
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('should handle callback failure', async () => {
			(callbacks.newAITabWithPrompt as any).mockRejectedValue(new Error('boom'));
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'hello',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('new_ai_tab_with_prompt_result');
				expect(lastResponse.success).toBe(false);
				expect(lastResponse.error).toContain('boom');
			});
		});
	});

	describe('Dispatch Callbacks (dispatch --notify-on-complete)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		const enqueueCallback = vi.fn().mockResolvedValue({ success: true });
		beforeEach(() => {
			enqueueCallback.mockClear();
			initDispatchCallbacks({
				enqueue: enqueueCallback,
				openTab: vi.fn().mockResolvedValue({ success: true }),
			});
		});

		afterEach(() => {
			disposeDispatchCallbacks();
		});

		it('arms a callback on new_ai_tab_with_prompt and echoes the callbackId', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
				notifyOnComplete: 'caller-1',
			});

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('new_ai_tab_with_prompt_result');
				expect(response.success).toBe(true);
				expect(response.callbackId).toBeTruthy();
			});
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-mock-123')).toBe(true);
		});

		it('arms a callback on send_command for an explicit tab', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('command_result');
				expect(response.callbackId).toBeTruthy();
			});
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-7')).toBe(true);
		});

		it('rejects send_command without an explicit target tab', () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				notifyOnComplete: 'caller-1',
			});

			const response = lastSend();
			expect(response).toMatchObject({ type: 'command_result', success: false });
			expect(String(response.error)).toContain('requires an explicit target tab');
			expect(callbacks.executeCommand).not.toHaveBeenCalled();
		});

		it('cancels the armed callback when the dispatch is rejected', async () => {
			vi.mocked(callbacks.executeCommand!).mockResolvedValue(false);
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});

			await vi.waitFor(() => expect(lastSend().type).toBe('command_result'));
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-7')).toBe(false);
			// A rejected dispatch must not read as success, and must not hand back
			// a callbackId the caller would then wait on forever. This path was
			// dead until `executeCommand` started reporting real delivery.
			const response = lastSend();
			expect(response.success).toBe(false);
			expect(response.callbackId).toBeUndefined();
		});

		it('drops a timed-out callback before a late nonstart and a later independent turn', async () => {
			vi.useFakeTimers();
			try {
				let responseChannel = '';
				const webContents = {
					isDestroyed: () => false,
					send: (_channel: string, ...args: string[]) => {
						responseChannel = args.at(-1)!;
					},
				};
				const server = new Proxy(
					{},
					{
						get: (_target, property) =>
							property === 'setExecuteCommandCallback'
								? (executeCommand: MessageHandlerCallbacks['executeCommand']) => {
										callbacks.executeCommand = executeCommand;
									}
								: vi.fn(),
					}
				) as WebServer;
				registerCommandCallbacks(server, {
					getMainWindow: () => ({ isDestroyed: () => false, webContents }) as never,
					getProcessManager: () => undefined,
					sessionsStore: { get: (_name: string, fallback: unknown) => fallback } as never,
				});
				handler.setCallbacks(callbacks);
				const registry = getDispatchCallbackRegistry()!;
				handler.handleMessage(client, {
					type: 'send_command',
					sessionId: 'session-1',
					command: 'late nonstart',
					inputMode: 'ai',
					tabId: 'tab-7',
					notifyOnComplete: 'caller-1',
				});
				expect(registry.hasArmedFor('session-1', 'tab-7')).toBe(true);
				expect(responseChannel).toContain('remote:executeCommand:response:');
				await vi.advanceTimersByTimeAsync(3000);
				expect(lastSend()).toMatchObject({
					type: 'command_result',
					success: false,
					code: 'DISPATCH_REFUSED',
				});
				await vi.advanceTimersByTimeAsync(400);
				expect(
					ipcMain.emit(
						responseChannel,
						{ sender: webContents },
						{
							accepted: false,
							reason: 'remote-spawn-error:Native refusal',
						}
					)
				).toBe(false);
				const processId = 'session-1-ai-tab-7';
				registry.noteSpawn(processId);
				registry.noteExit(processId, 0);
				expect(enqueueCallback).not.toHaveBeenCalled();
				expect(registry.hasArmedFor('session-1', 'tab-7')).toBe(false);
				expect(lastSend().callbackId).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		});

		it('refuses a second callback on the same tab', async () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});
			await vi.waitFor(() => expect(lastSend().type).toBe('command_result'));

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'again',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});
			expect(String(lastSend().error)).toContain('CALLBACK_ALREADY_ARMED');
		});

		it('refuses a callback that would wake the dispatch target itself', () => {
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'session-1',
			});
			expect(String(lastSend().error)).toContain('cannot be the dispatch target itself');
		});

		it('refuses an unknown callback agent', () => {
			vi.mocked(callbacks.getSessionDetail!).mockImplementation((id: string) =>
				id === 'session-1' ? ({ state: 'idle', inputMode: 'ai' } as never) : null
			);
			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'ghost',
			});
			expect(String(lastSend().error)).toContain('Callback agent not found');
		});

		it('arms a callback on enqueue_command for an explicit tab', async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-9',
				notifyOnComplete: 'caller-1',
			});

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('enqueue_command_result');
				expect(response.callbackId).toBeTruthy();
			});
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-9')).toBe(true);
		});

		it('rejects an unknown callback agent BEFORE creating the new tab', async () => {
			vi.mocked(callbacks.getSessionDetail!).mockImplementation((id: string) =>
				id === 'session-1' ? ({ state: 'idle', inputMode: 'ai' } as never) : null
			);
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
				notifyOnComplete: 'ghost',
			});

			const response = lastSend();
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(String(response.error)).toContain('Callback agent not found');
			// The whole point: no orphaned tab running a prompt nobody is waiting on.
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('rejects a self-targeting new-tab callback before creating the tab', () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
				notifyOnComplete: 'session-1',
			});

			expect(String(lastSend().error)).toContain('cannot be the dispatch target itself');
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('leaves plain dispatches untouched', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
			});
			await vi.waitFor(() => expect(lastSend().type).toBe('new_ai_tab_with_prompt_result'));
			expect(lastSend().callbackId).toBeUndefined();
			expect(getDispatchCallbackRegistry()!.list()).toHaveLength(0);
		});
	});

	describe('Enqueue Command (dispatch --queue)', () => {
		it('marks a queued CLI dispatch as queued', async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'Later please',
				inputMode: 'ai',
				fromSessionId: 'caller-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.noteAgentDelegation).toHaveBeenCalledWith({
					kind: 'dispatch',
					fromSessionId: 'caller-1',
					targetSessionId: 'session-1',
					targetTabId: 'tab-mock-123',
					prompt: 'Later please',
					queued: true,
				});
			});
		});

		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it("forwards a Federation sender's turnOverrides after the empty callback and admission slots", async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'Mine',
				inputMode: 'ai',
				tabId: 'tab-1',
				background: true,
				turnOverrides: { model: ' opus ', readOnly: true, saveToHistory: false, junk: 1 },
			});

			await vi.waitFor(() => {
				expect(callbacks.enqueueCommand).toHaveBeenCalledWith(
					'session-1',
					'Mine',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined,
					undefined,
					undefined,
					{ model: 'opus', readOnly: true, saveToHistory: false }
				);
			});
		});

		it("forwards a Federation sender's agent-only text after the overrides slot, read as the headless host reads it (M16)", async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'Mine',
				inputMode: 'ai',
				tabId: 'tab-1',
				background: true,
				agentContext: 'Replies:\nBackend: the cache is fine.',
				agentNotes: '   ',
			});

			await vi.waitFor(() => {
				expect(callbacks.enqueueCommand).toHaveBeenCalledWith(
					'session-1',
					'Mine',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined,
					undefined,
					undefined,
					undefined,
					{ agentContext: 'Replies:\nBackend: the cache is fine.' }
				);
			});
		});

		// Parity R19: the resend of a message this tab already answered (the client lost track of
		// the turn: a cut link, a restart) never runs again, as a headless host refuses it.
		describe('the resend of a message the tab already answered (entryId, R19)', () => {
			const QUESTION = { id: 'u1', timestamp: 1, source: 'user', text: 'Summarize the docs' };
			const resend = (text = 'Summarize the docs') =>
				handler.handleMessage(client, {
					type: 'enqueue_command',
					sessionId: 'session-1',
					command: text,
					inputMode: 'ai',
					tabId: 'tab-1',
					background: true,
					entryId: 'u1',
					requestId: 'r1',
				});

			afterEach(() => bridgeRead.invokeAsBridge.mockReset());

			it('answers "already ran" and queues nothing when an answer follows the entry', async () => {
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [
						QUESTION,
						// This desktop stamps a turn's end when its process exits (R36).
						{ id: 'a1', timestamp: 2, source: 'ai', text: 'The docs say...', turnEnded: true },
					],
				});
				resend();
				await vi.waitFor(() =>
					expect(lastSend()).toMatchObject({
						type: 'enqueue_command_result',
						success: true,
						queued: false,
						answered: true,
						tabId: 'tab-1',
					})
				);
				expect(bridgeRead.invokeAsBridge).toHaveBeenCalledWith(
					'sessions:getDeferredContent',
					'session-1',
					'tab-1',
					false
				);
				expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
			});

			// Parity R37: a turn that ended on the provider's own error is retried by that error's rule
			// (the client's retry sends it): the resend runs. A turn the person stopped never runs again.
			it("runs the resend when the entry's turn ended on a provider error", async () => {
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [
						QUESTION,
						{
							id: 'e1',
							timestamp: 2,
							source: 'error',
							text: 'API Error: 529 overloaded',
							turnEnded: true,
						},
					],
				});
				resend();
				await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
				expect(lastSend()).not.toHaveProperty('answered');
			});

			// Parity R38: a resend that arrives while this desktop still runs the message's turn (its
			// sender lost the link and cannot see that) is the message running: never queued to run
			// a second time, as a headless host refuses it.
			it.each([
				['runs it right now', 'busy', true],
				['is idle (the turn died with the host)', 'idle', false],
			])('answers "already ran" only when the tab %s (R38)', async (_how, state, answered) => {
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [QUESTION, { id: 'o1', timestamp: 2, source: 'stdout', text: 'The docs s' }],
					transcriptSnapshots: [{ sessionId: 'session-1', tabId: 'tab-1', runtime: { state } }],
				});
				resend();
				if (answered) {
					await vi.waitFor(() => expect(lastSend()).toMatchObject({ answered: true }));
					expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
				} else {
					await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
					expect(lastSend()).not.toHaveProperty('answered');
				}
			});

			// Parity R41: one side owns a retry. When this desktop's own Agent Resilience holds the
			// tab's failed turn for a resend, a client's resend of that message would run it twice:
			// it is refused as "the host retries it" (`answered` too, for an older client).
			it.each([
				['holds a retry of the turn', true, true],
				['holds no retry', false, false],
			])(
				'answers "the host retries it" only when the tab %s (R41)',
				async (_how, pending, retrying) => {
					noteAiTabRetryPending('session-1', 'tab-1', pending);
					bridgeRead.invokeAsBridge.mockResolvedValue({
						logs: [
							QUESTION,
							{ id: 'e1', timestamp: 2, source: 'error', text: 'API Error: 529', turnEnded: true },
						],
					});
					resend();
					try {
						if (retrying) {
							await vi.waitFor(() =>
								expect(lastSend()).toMatchObject({ answered: true, retrying: true, queued: false })
							);
							expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
						} else {
							await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
							expect(lastSend()).not.toHaveProperty('retrying');
						}
					} finally {
						resetAiTabRetryStateForTests();
					}
				}
			);

			it("runs a resend of an earlier message while the tab's retry holds a later one (R41)", async () => {
				noteAiTabRetryPending('session-1', 'tab-1', true);
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [
						QUESTION,
						{ id: 'e1', timestamp: 2, source: 'error', text: 'API Error: 529', turnEnded: true },
						{ id: 'u2', timestamp: 3, source: 'user', text: 'Next' },
					],
				});
				resend();
				try {
					await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
					expect(lastSend()).not.toHaveProperty('retrying');
				} finally {
					resetAiTabRetryStateForTests();
				}
			});

			// CodeRabbit on #2167: a busy tab whose turn began after the message (a command that writes
			// no message of its own) is not running this message: the resend runs.
			it('runs the resend when the tab is busy with a turn that began after the message', async () => {
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [QUESTION, { id: 'o1', timestamp: 2, source: 'stdout', text: 'The docs s' }],
					transcriptSnapshots: [
						{
							sessionId: 'session-1',
							tabId: 'tab-1',
							runtime: { state: 'busy', thinkingStartTime: 600_000 },
						},
					],
				});
				resend();
				await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
				expect(lastSend()).not.toHaveProperty('answered');
			});

			it('answers "already ran" when the entry\'s turn was stopped by the person', async () => {
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [
						QUESTION,
						{ id: 's1', timestamp: 2, source: 'system', text: 'Canceled by user', turnEnded: true },
					],
				});
				resend();
				await vi.waitFor(() => expect(lastSend()).toMatchObject({ answered: true }));
				expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
			});

			it.each([
				['the turn died before an answer', { logs: [QUESTION] }, 'Summarize the docs'],
				// Parity R36: this desktop writes streamed text as it arrives, so text with no end stamp
				// is a turn that died with the host part way through, never an answer.
				[
					'the turn streamed some text and died with the host (no end stamp, R36)',
					{
						logs: [
							{ id: 'u0', timestamp: 0, source: 'user', text: 'Hello' },
							{ id: 'a0', timestamp: 0, source: 'ai', text: 'Hi', turnEnded: true },
							QUESTION,
							{ id: 'o1', timestamp: 2, source: 'stdout', text: 'The docs s' },
						],
					},
					'Summarize the docs',
				],
				[
					'the turn streamed some text and died, on a host too old to stamp (R36)',
					{ logs: [QUESTION, { id: 'o1', timestamp: 2, source: 'stdout', text: 'The docs s' }] },
					'Summarize the docs',
				],
				// Parity R23: a2 answers the later u2, never u1, whose own turn died.
				[
					'only a later message was answered',
					{
						logs: [
							QUESTION,
							{ id: 'u2', timestamp: 3, source: 'user', text: 'And the tests?' },
							{ id: 'a2', timestamp: 4, source: 'ai', text: 'The tests...' },
						],
					},
					'Summarize the docs',
				],
				[
					'the message was edited while it was kept',
					{ logs: [QUESTION, { id: 'a1', timestamp: 2, source: 'ai', text: 'ok' }] },
					'Summarize the docs, briefly',
				],
			])('runs the message when %s', async (_why, read, text) => {
				bridgeRead.invokeAsBridge.mockResolvedValue(read);
				resend(text);
				await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
				expect(lastSend()).not.toHaveProperty('answered');
			});

			it('runs the message when the tab cannot be read: the client read the host first', async () => {
				bridgeRead.invokeAsBridge.mockRejectedValue(new Error('no owner'));
				resend();
				await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
			});

			// Parity R26: the desktop host writes the message under the id the client named, as a
			// headless host does, so the client's kept bubble is replaced by id, never by its words.
			it('hands the entry id to the renderer after the agent-only text slot (R26)', async () => {
				bridgeRead.invokeAsBridge.mockResolvedValue({ logs: [] });
				resend();
				await vi.waitFor(() =>
					expect(callbacks.enqueueCommand).toHaveBeenCalledWith(
						'session-1',
						'Summarize the docs',
						'ai',
						'tab-1',
						undefined,
						true,
						false,
						undefined,
						undefined,
						undefined,
						undefined,
						undefined,
						'u1'
					)
				);
			});

			it('sends no entry id slot for an id it cannot take (R26)', async () => {
				handler.handleMessage(client, {
					type: 'enqueue_command',
					sessionId: 'session-1',
					command: 'Mine',
					inputMode: 'ai',
					tabId: 'tab-1',
					background: true,
					entryId: 'not an id!',
				});
				await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
				expect(vi.mocked(callbacks.enqueueCommand).mock.calls[0]).toHaveLength(8);
			});
		});

		it.each([
			[{ agentContext: 42 }, 'agentContext must be text.'],
			[{ agentNotes: 'x'.repeat(1_000_001) }, 'agentNotes is longer than 1000000 characters.'],
		])(
			'refuses agent-only text it cannot take, and queues nothing (M16)',
			async (fields, error) => {
				handler.handleMessage(client, {
					type: 'enqueue_command',
					sessionId: 'session-1',
					command: 'Mine',
					inputMode: 'ai',
					tabId: 'tab-1',
					...fields,
				});
				await vi.waitFor(() =>
					expect(lastSend()).toMatchObject({
						type: 'enqueue_command_result',
						success: false,
						error,
					})
				);
				expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
			}
		);

		it('names what it does beyond the base protocol, as the headless host does (M16)', async () => {
			handler.handleMessage(client, { type: 'host_capabilities', requestId: 'r1' });
			await vi.waitFor(() =>
				expect(lastSend()).toMatchObject({
					type: 'host_capabilities_result',
					requestId: 'r1',
					success: true,
					capabilities: ['turn-agent-text', 'import-held', 'scoped-tab-reopen'],
				})
			);
		});

		it('forwards sessionId/command/tab/background to the callback and replies with queue info', async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'Do it',
				inputMode: 'ai',
				tabId: 'tab-1',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.enqueueCommand).toHaveBeenCalledWith(
					'session-1',
					'Do it',
					'ai',
					'tab-1',
					undefined,
					true,
					false,
					undefined
				);
			});

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('enqueue_command_result');
				expect(response.success).toBe(true);
				expect(response.queued).toBe(true);
				expect(response.queuePosition).toBe(1);
				expect(response.itemId).toBe('item-1');
				expect(response.tabId).toBe('tab-mock-123');
			});
		});

		it('replies ran when the renderer ran one of its own commands, so no turn is awaited', async () => {
			vi.mocked(callbacks.enqueueCommand).mockResolvedValueOnce({
				success: true,
				tabId: 'tab-1',
				queued: false,
				ran: true,
			});
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: '/history',
				inputMode: 'ai',
				tabId: 'tab-1',
			});

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response).toMatchObject({
					type: 'enqueue_command_result',
					success: true,
					queued: false,
					ran: true,
					tabId: 'tab-1',
				});
			});
		});

		it('forwards a dispatch --queue --routing to the callback', async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'then tell @Backend',
				inputMode: 'ai',
				mentionRouting: 'handoff',
			});

			await vi.waitFor(() => {
				expect(callbacks.enqueueCommand).toHaveBeenCalledWith(
					'session-1',
					'then tell @Backend',
					'ai',
					undefined,
					undefined,
					false,
					false,
					'handoff'
				);
			});
		});

		it('refuses an unknown routing without queuing anything', () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'then tell @Backend',
				inputMode: 'ai',
				mentionRouting: 42,
			});

			expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
			const response = lastSend();
			expect(response.type).toBe('enqueue_command_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Unknown mention routing');
		});

		it('rejects an enqueue with neither command nor images without calling the callback', () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				inputMode: 'ai',
			});

			const response = lastSend();
			expect(response.type).toBe('enqueue_command_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or command');
			expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
		});

		it('rejects when the session does not exist', () => {
			vi.mocked(callbacks.getSessionDetail).mockReturnValue(null);

			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'ghost',
				command: 'hi',
			});

			const response = lastSend();
			expect(response.type).toBe('enqueue_command_result');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Session not found');
			expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
		});

		it('replies with an error result when the callback rejects', async () => {
			vi.mocked(callbacks.enqueueCommand).mockRejectedValue(new Error('boom'));

			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'hi',
			});

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('enqueue_command_result');
				expect(response.success).toBe(false);
				expect(response.error).toContain('boom');
			});
		});
	});

	describe('List Queue (queue list)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards an optional sessionId to the callback and replies with the queues', async () => {
			handler.handleMessage(client, {
				type: 'list_queue',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.listQueue).toHaveBeenCalledWith('session-1');
			});
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('list_queue_result');
				expect(response.success).toBe(true);
				expect(Array.isArray(response.queues)).toBe(true);
			});
		});

		// Parity M28: a client that reads queue changes applies the next one over this answer.
		it('answers each queue with the seq of the last changes frame sent for it (M28)', async () => {
			resetQueueChangeFrames();
			recordFramedQueue('session-1', { seq: 4, items: new Map() });
			vi.mocked(callbacks.listQueue).mockResolvedValue({
				success: true,
				queues: [
					{ sessionId: 'session-1', name: 'A', state: 'idle', items: [] },
					{ sessionId: 'session-2', name: 'B', state: 'idle', items: [] },
				],
			});
			handler.handleMessage(client, { type: 'list_queue' });
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('list_queue_result');
				expect(response.queues).toMatchObject([
					{ sessionId: 'session-1', queueSeq: 4 },
					{ sessionId: 'session-2', queueSeq: 0 },
				]);
			});
			resetQueueChangeFrames();
		});

		// Parity M29: a frame sent while the read was out labelled the older list with its newer seq.
		it('names the seq taken before it read the queues, never one a frame sent meanwhile (M29)', async () => {
			resetQueueChangeFrames();
			recordFramedQueue('session-1', { seq: 4, items: new Map() });
			vi.mocked(callbacks.listQueue).mockImplementation(async () => {
				// A change lands while the renderer answers.
				recordFramedQueue('session-1', { seq: 5, items: new Map() });
				return {
					success: true,
					queues: [{ sessionId: 'session-1', name: 'A', state: 'idle', items: [] }],
				};
			});
			handler.handleMessage(client, { type: 'list_queue', sessionId: 'session-1' });
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('list_queue_result');
				expect(response.queues).toMatchObject([{ sessionId: 'session-1', queueSeq: 4 }]);
			});
			resetQueueChangeFrames();
		});

		it('passes undefined when no sessionId is provided (all agents)', async () => {
			handler.handleMessage(client, { type: 'list_queue' });

			await vi.waitFor(() => {
				expect(callbacks.listQueue).toHaveBeenCalledWith(undefined);
			});
		});

		it('replies with an error result when the callback rejects', async () => {
			vi.mocked(callbacks.listQueue).mockRejectedValue(new Error('boom'));

			handler.handleMessage(client, { type: 'list_queue' });

			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('list_queue_result');
				expect(response.success).toBe(false);
				expect(response.error).toContain('boom');
			});
		});
	});

	describe('Remove Queue Item (queue remove)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards sessionId + itemId to the callback and replies removed:true', async () => {
			handler.handleMessage(client, {
				type: 'remove_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			await vi.waitFor(() => {
				expect(callbacks.removeQueueItem).toHaveBeenCalledWith('session-1', 'item-9');
			});
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('remove_queue_item_result');
				expect(response.success).toBe(true);
				expect(response.removed).toBe(true);
			});
		});

		it('rejects missing sessionId or itemId without calling the callback', () => {
			handler.handleMessage(client, { type: 'remove_queue_item', sessionId: 'session-1' });

			const response = lastSend();
			expect(response.type).toBe('remove_queue_item_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or itemId');
			expect(callbacks.removeQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Set Queue Item Paused (queue hold / resume)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards sessionId, itemId, and paused to the callback', async () => {
			handler.handleMessage(client, {
				type: 'set_queue_item_paused',
				sessionId: 'session-1',
				itemId: 'item-9',
				paused: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.setQueueItemPaused).toHaveBeenCalledWith('session-1', 'item-9', true);
			});
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('set_queue_item_paused_result');
				expect(response).toMatchObject({ success: true, found: true, paused: true });
			});
		});

		it('rejects a missing paused flag without calling the callback', () => {
			handler.handleMessage(client, {
				type: 'set_queue_item_paused',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			const response = lastSend();
			expect(response.type).toBe('set_queue_item_paused_result');
			expect(response.success).toBe(false);
			expect(callbacks.setQueueItemPaused).not.toHaveBeenCalled();
		});

		it('forwards held:true on enqueue_command (dispatch --held)', async () => {
			handler.handleMessage(client, {
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'Later',
				held: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.enqueueCommand).toHaveBeenCalledWith(
					'session-1',
					'Later',
					undefined,
					undefined,
					undefined,
					false,
					true,
					undefined
				);
			});
		});
	});

	describe('Merge Queue Item (queue merge)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards sessionId and itemId and returns the item it merged into', async () => {
			handler.handleMessage(client, {
				type: 'merge_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			await vi.waitFor(() => {
				expect(callbacks.mergeQueueItem).toHaveBeenCalledWith('session-1', 'item-9');
			});
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('merge_queue_item_result');
				expect(response).toMatchObject({ success: true, merged: true, mergedIntoId: 'item-8' });
			});
		});

		it('rejects a missing itemId without calling the callback', () => {
			handler.handleMessage(client, { type: 'merge_queue_item', sessionId: 'session-1' });

			const response = lastSend();
			expect(response.type).toBe('merge_queue_item_result');
			expect(response.success).toBe(false);
			expect(callbacks.mergeQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Edit Queue Item (queue edit, a hosted queued card)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards the checked edit and answers whether the item was there', async () => {
			handler.handleMessage(client, {
				type: 'edit_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
				text: 'rewritten',
				turnSettings: { model: 'm' },
			} as never);

			await vi.waitFor(() => {
				expect(callbacks.editQueueItem).toHaveBeenCalledWith('session-1', 'item-9', {
					text: 'rewritten',
					turnSettings: { model: 'm' },
				});
			});
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('edit_queue_item_result');
				expect(response).toMatchObject({ success: true, found: true });
			});
		});

		it('rejects a missing itemId or an empty text without calling the callback', () => {
			handler.handleMessage(client, {
				type: 'edit_queue_item',
				sessionId: 'session-1',
				text: 'x',
			} as never);
			expect(lastSend()).toMatchObject({ type: 'edit_queue_item_result', success: false });
			handler.handleMessage(client, {
				type: 'edit_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
				text: ' ',
			} as never);
			expect(lastSend()).toMatchObject({ success: false, error: 'Missing text' });
			expect(callbacks.editQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Move Queue Item (queue move, a hosted queued card)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards the move and answers whether it took', async () => {
			handler.handleMessage(client, {
				type: 'move_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
				toIndex: 0,
				tabId: 'tab-1',
			} as never);
			await vi.waitFor(() => {
				expect(callbacks.moveQueueItem).toHaveBeenCalledWith('session-1', 'item-9', 0, 'tab-1');
			});
			await vi.waitFor(() => {
				expect(lastSend()).toMatchObject({
					type: 'move_queue_item_result',
					success: true,
					moved: true,
				});
			});
		});

		it('rejects a missing itemId or a bad place without calling the callback', () => {
			handler.handleMessage(client, {
				type: 'move_queue_item',
				sessionId: 'session-1',
				toIndex: 0,
			} as never);
			expect(lastSend()).toMatchObject({ type: 'move_queue_item_result', success: false });
			handler.handleMessage(client, {
				type: 'move_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
				toIndex: -1,
			} as never);
			expect(lastSend()).toMatchObject({
				success: false,
				error: 'toIndex must be a whole number, 0 or more',
			});
			expect(callbacks.moveQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Send Queue Item Now (queue send-now, a hosted queued card)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards the send and answers whether it started', async () => {
			handler.handleMessage(client, {
				type: 'send_queue_item_now',
				sessionId: 'session-1',
				itemId: 'item-9',
			} as never);
			await vi.waitFor(() => {
				expect(callbacks.sendQueueItemNow).toHaveBeenCalledWith('session-1', 'item-9');
			});
			await vi.waitFor(() => {
				expect(lastSend()).toMatchObject({
					type: 'send_queue_item_now_result',
					success: true,
					sent: true,
				});
			});
		});

		it('rejects a missing itemId without calling the callback', () => {
			handler.handleMessage(client, {
				type: 'send_queue_item_now',
				sessionId: 'session-1',
			} as never);
			expect(lastSend()).toMatchObject({ type: 'send_queue_item_now_result', success: false });
			expect(callbacks.sendQueueItemNow).not.toHaveBeenCalled();
		});
	});

	describe('Steer Queue Item (queue steer)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('forwards sessionId + itemId to the callback and relays its result', async () => {
			handler.handleMessage(client, {
				type: 'steer_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			await vi.waitFor(() => {
				expect(callbacks.steerQueueItem).toHaveBeenCalledWith('session-1', 'item-9');
			});
			await vi.waitFor(() => {
				const response = lastSend();
				expect(response.type).toBe('steer_queue_item_result');
				expect(response.success).toBe(true);
				expect(response.result).toEqual({ outcome: 'delivered', verdict: 'delivered' });
			});
		});

		it('rejects missing sessionId or itemId without calling the callback', () => {
			handler.handleMessage(client, { type: 'steer_queue_item', sessionId: 'session-1' });

			const response = lastSend();
			expect(response.type).toBe('steer_queue_item_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or itemId');
			expect(callbacks.steerQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Get Auto Run State (auto-run-status)', () => {
		const lastSend = (): Record<string, unknown> => {
			const calls = vi.mocked(client.socket.send).mock.calls;
			return JSON.parse(String(calls[calls.length - 1][0]));
		};

		it('answers with the live broadcast state, not the session detail', () => {
			// Regression: the handler read `autoRunState` off the session detail, which
			// never carries it, so a running Auto Run always read as not running.
			const live = { isRunning: true, totalTasks: 16, completedTasks: 3 };
			callbacks.getAutoRunState = vi.fn().mockReturnValue(live);
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'get_auto_run_state', sessionId: 'session-1' });

			expect(callbacks.getAutoRunState).toHaveBeenCalledWith('session-1');
			expect(lastSend()).toMatchObject({
				type: 'auto_run_state',
				sessionId: 'session-1',
				state: live,
			});
		});

		it('answers null when nothing is running', () => {
			callbacks.getAutoRunState = vi.fn().mockReturnValue(undefined);
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'get_auto_run_state', sessionId: 'session-1' });

			expect(lastSend()).toMatchObject({ type: 'auto_run_state', state: null });
		});
	});

	describe('Refresh File Tree (Web → Desktop)', () => {
		it('should forward refresh file tree to desktop', async () => {
			handler.handleMessage(client, {
				type: 'refresh_file_tree',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.refreshFileTree).toHaveBeenCalledWith('session-1');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('refresh_file_tree_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
		});

		it('should reject refresh file tree with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'refresh_file_tree',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
			expect(callbacks.refreshFileTree).not.toHaveBeenCalled();
		});

		it('should handle refresh file tree callback failure', async () => {
			(callbacks.refreshFileTree as any).mockRejectedValue(new Error('Tree refresh failed'));

			handler.handleMessage(client, {
				type: 'refresh_file_tree',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('error');
				expect(lastResponse.message).toContain('Tree refresh failed');
			});
		});
	});

	describe('Refresh Auto Run Docs (Web → Desktop)', () => {
		it('forwards background placement on refresh_auto_run_docs', async () => {
			// The renderer switches to the target agent to get it refreshed;
			// background callers get the refresh without the switch.
			handler.handleMessage(client, {
				type: 'refresh_auto_run_docs',
				sessionId: 'session-1',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.refreshAutoRunDocs).toHaveBeenCalledWith('session-1', true);
			});
		});

		it('should forward refresh auto run docs to desktop', async () => {
			handler.handleMessage(client, {
				type: 'refresh_auto_run_docs',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.refreshAutoRunDocs).toHaveBeenCalledWith('session-1', false);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('refresh_auto_run_docs_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
		});

		it('should reject refresh auto run docs with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'refresh_auto_run_docs',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
			expect(callbacks.refreshAutoRunDocs).not.toHaveBeenCalled();
		});

		it('should handle refresh auto run docs callback failure', async () => {
			(callbacks.refreshAutoRunDocs as any).mockRejectedValue(new Error('Auto-run refresh failed'));

			handler.handleMessage(client, {
				type: 'refresh_auto_run_docs',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('error');
				expect(lastResponse.message).toContain('Auto-run refresh failed');
			});
		});
	});

	describe('Configure Auto Run (Web → Desktop)', () => {
		it('should forward configure auto run with valid config', async () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }, { filename: 'doc2.md', resetOnCompletion: true }],
				prompt: 'Custom prompt',
				loopEnabled: true,
				maxLoops: 3,
				launch: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalledWith('session-1', {
					documents: [{ filename: 'doc1.md' }, { filename: 'doc2.md', resetOnCompletion: true }],
					prompt: 'Custom prompt',
					loopEnabled: true,
					maxLoops: 3,
					saveAsPlaybook: undefined,
					launch: true,
					worktree: undefined,
				});
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('configure_auto_run_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
		});

		it('should reject configure auto run with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				documents: [{ filename: 'doc1.md' }],
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject configure auto run with missing documents', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('documents');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject configure auto run with empty documents array', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [],
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('documents');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should forward configure auto run with saveAsPlaybook', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({
				success: true,
				playbookId: 'pb-123',
			});

			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				saveAsPlaybook: 'My Playbook',
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalledWith('session-1', {
					documents: [{ filename: 'doc1.md' }],
					prompt: undefined,
					loopEnabled: undefined,
					maxLoops: undefined,
					saveAsPlaybook: 'My Playbook',
					launch: undefined,
					worktree: undefined,
				});
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('configure_auto_run_result');
			expect(response.success).toBe(true);
			expect(response.playbookId).toBe('pb-123');
		});

		it('should handle configure auto run callback failure', async () => {
			(callbacks.configureAutoRun as any).mockRejectedValue(
				new Error('Auto-run configuration failed')
			);

			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
			});

			await vi.waitFor(() => {
				const calls = (client.socket.send as any).mock.calls;
				const lastResponse = JSON.parse(calls[calls.length - 1][0]);
				expect(lastResponse.type).toBe('error');
				expect(lastResponse.message).toContain('Auto-run configuration failed');
			});
		});

		it('should forward configure auto run with worktree config', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });

			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				worktree: {
					enabled: true,
					path: '/tmp/worktree',
					branchName: 'feature/auto-run',
					createPROnCompletion: true,
					prTargetBranch: 'main',
				},
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalledWith('session-1', {
					documents: [{ filename: 'doc1.md' }],
					prompt: undefined,
					loopEnabled: undefined,
					maxLoops: undefined,
					saveAsPlaybook: undefined,
					launch: true,
					worktree: {
						enabled: true,
						path: '/tmp/worktree',
						branchName: 'feature/auto-run',
						baseBranch: '',
						createPROnCompletion: true,
						prTargetBranch: 'main',
					},
				});
			});
		});

		it('should reject worktree missing required fields', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				worktree: { enabled: true, path: '/tmp/wt', branchName: '' },
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('worktree.branchName');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject non-object worktree', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				worktree: 'not-an-object',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('worktree must be an object');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should forward per-run model and effort overrides', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });

			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				model: 'opus',
				effort: 'high',
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({ model: 'opus', effort: 'high' })
				);
			});
		});

		it('should leave model and effort undefined when not provided', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });

			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalled();
			});
			const config = (callbacks.configureAutoRun as any).mock.calls[0][1];
			expect(config.model).toBeUndefined();
			expect(config.effort).toBeUndefined();
			expect(config.ignoreModelHints).toBeUndefined();
		});

		it('should forward ignoreModelHints when set', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });

			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				model: 'opus',
				ignoreModelHints: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({ model: 'opus', ignoreModelHints: true })
				);
			});
		});

		it('should reject a non-boolean ignoreModelHints', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				ignoreModelHints: 'yes',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('ignoreModelHints must be a boolean');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject non-string model', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				model: 42,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('model must be a non-empty string');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject empty/whitespace model', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				model: '   ',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('model must be a non-empty string');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject non-string effort', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				effort: { level: 'high' },
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('effort must be a non-empty string');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should reject empty effort', () => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				effort: '',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('effort must be a non-empty string');
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should handle missing configureAutoRun callback', () => {
			const handlerNoCallbacks = new WebSocketMessageHandler();
			handlerNoCallbacks.setCallbacks({
				getSessionDetail: vi.fn(),
			});

			handlerNoCallbacks.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});
	});

	describe('Run-in-Worktree git APIs (Web → Desktop)', () => {
		it('should reject get_git_branches without sessionId', () => {
			handler.handleMessage(client, { type: 'get_git_branches' });
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
		});

		it('should forward get_git_branches and emit branches list', async () => {
			handler.handleMessage(client, {
				type: 'get_git_branches',
				sessionId: 'session-1',
				requestId: 'req-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.getGitBranchesForSession).toHaveBeenCalledWith('session-1');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('git_branches');
			expect(response.branches).toEqual(['main', 'feature/x']);
			expect(response.currentBranch).toBe('main');
			expect(response.requestId).toBe('req-1');
		});

		it('should reject list_worktrees without sessionId', () => {
			handler.handleMessage(client, { type: 'list_worktrees' });
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
		});

		it('should forward list_worktrees and emit worktrees list', async () => {
			(callbacks.listWorktreesForSession as any).mockResolvedValueOnce({
				worktrees: [{ path: '/repo/wt-1', branch: 'feat/x', isBare: false }],
			});

			handler.handleMessage(client, {
				type: 'list_worktrees',
				sessionId: 'session-1',
				requestId: 'req-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.listWorktreesForSession).toHaveBeenCalledWith('session-1');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('worktrees_list');
			expect(response.worktrees).toEqual([{ path: '/repo/wt-1', branch: 'feat/x', isBare: false }]);
			expect(response.requestId).toBe('req-2');
		});

		it('should error when get_git_branches callback is not configured', () => {
			const handlerNoCb = new WebSocketMessageHandler();
			handlerNoCb.setCallbacks({});
			handlerNoCb.handleMessage(client, {
				type: 'get_git_branches',
				sessionId: 'session-1',
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});

		it('should error when list_worktrees callback is not configured', () => {
			const handlerNoCb = new WebSocketMessageHandler();
			handlerNoCb.setCallbacks({});
			handlerNoCb.handleMessage(client, {
				type: 'list_worktrees',
				sessionId: 'session-1',
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});
	});

	describe('Select Session with Focus (Web → Desktop)', () => {
		it('should forward session selection with focus flag', async () => {
			handler.handleMessage(client, {
				type: 'select_session',
				sessionId: 'session-2',
				focus: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', undefined, true);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('select_session_result');
			expect(response.success).toBe(true);
		});

		it('should forward session selection with focus and tabId', async () => {
			handler.handleMessage(client, {
				type: 'select_session',
				sessionId: 'session-2',
				tabId: 'tab-3',
				focus: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', 'tab-3', true);
			});
		});

		it('should forward session selection without focus flag', async () => {
			handler.handleMessage(client, {
				type: 'select_session',
				sessionId: 'session-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', undefined, undefined);
			});
		});
	});

	describe('Movement ID validation', () => {
		it.each(['begin', 'add', 'update', 'move', 'remove', 'progress'] as const)(
			'rejects surrounding whitespace for movement %s',
			(op) => {
				callbacks.movementView = vi.fn().mockResolvedValue(true);
				handler.handleMessage(client, {
					type: 'movement',
					op,
					id: ' item-1 ',
					body: op === 'add' ? '{}' : undefined,
					x: op === 'move' ? 10 : undefined,
					y: op === 'move' ? 20 : undefined,
					title: op === 'progress' ? 'Item 1' : undefined,
					phase: op === 'progress' ? 'composing' : undefined,
				});

				expect(callbacks.movementView).not.toHaveBeenCalled();
				const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
				expect(response).toMatchObject({
					type: 'movement_result',
					success: false,
					error: 'Movement item id must not contain surrounding whitespace',
				});
			}
		);

		it('rejects surrounding whitespace before designer inspection', () => {
			callbacks.getMovementDesignerInspection = vi.fn();
			handler.handleMessage(client, {
				type: 'get_movement_designer_inspection',
				id: ' item-1 ',
			});

			expect(callbacks.getMovementDesignerInspection).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response).toMatchObject({
				type: 'movement_designer_inspection_result',
				success: false,
				error: 'Movement item id must not contain surrounding whitespace',
			});
		});

		it('rejects surrounding whitespace before designer interaction', () => {
			callbacks.interactMovementDesigner = vi.fn();
			handler.handleMessage(client, {
				type: 'interact_movement_designer',
				id: ' item-1 ',
				action: { kind: 'click', selector: '#save' },
			});

			expect(callbacks.interactMovementDesigner).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response).toMatchObject({
				type: 'movement_designer_interaction_result',
				success: false,
				error: 'Movement item id must not contain surrounding whitespace',
			});
		});
	});

	describe('Movement progress validation', () => {
		it('forwards a valid Concerto phase without HTML content', async () => {
			callbacks.movementView = vi.fn().mockResolvedValue(true);
			handler.setCallbacks({ movementView: callbacks.movementView });
			handler.handleMessage(client, {
				type: 'movement',
				op: 'progress',
				id: 'checkout',
				title: 'Checkout flow',
				phase: 'reviewing',
				step: 2,
				steps: 3,
				notes: [
					{ value: 'eighth' },
					{ value: 'eighth', dotted: true },
					{ value: 'quarter', triad: true },
				],
			});

			await vi.waitFor(() => {
				expect(callbacks.movementView).toHaveBeenCalledWith({
					op: 'progress',
					id: 'checkout',
					title: 'Checkout flow',
					phase: 'reviewing',
					step: 2,
					steps: 3,
					notes: [
						{ value: 'eighth' },
						{ value: 'eighth', dotted: true },
						{ value: 'quarter', triad: true },
					],
					viewType: undefined,
					x: undefined,
					y: undefined,
					width: undefined,
					height: undefined,
					body: undefined,
				});
			});
		});

		it.each([
			{ phase: 'sketching', title: 'Checkout flow' },
			{ phase: 'composing', title: '   ' },
			{ phase: 'refining', title: 'Checkout flow', step: 0, steps: 4 },
			{ phase: 'refining', title: 'Checkout flow', step: 5, steps: 4 },
			{ phase: 'refining', title: 'Checkout flow', step: 1, steps: 9 },
			{
				phase: 'refining',
				title: 'Checkout flow',
				step: 1,
				steps: 2,
				notes: [{ value: 'eighth' }, { value: 'eighth', tie: true }],
			},
		])('rejects invalid progress metadata: $phase / $title', (progress) => {
			callbacks.movementView = vi.fn().mockResolvedValue(true);
			handler.handleMessage(client, {
				type: 'movement',
				op: 'progress',
				id: 'checkout',
				...progress,
			});

			expect(callbacks.movementView).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response).toMatchObject({ type: 'movement_result', success: false });
		});
	});

	describe('Movement HTML validation', () => {
		it('forwards a host-rendered begin shell without HTML content', async () => {
			callbacks.movementView = vi.fn().mockResolvedValue(true);
			handler.setCallbacks({ movementView: callbacks.movementView });
			handler.handleMessage(client, {
				type: 'movement',
				op: 'begin',
				id: 'mockup',
				title: 'Checkout mockup',
				x: 24,
				y: 32,
			});

			await vi.waitFor(() => {
				expect(callbacks.movementView).toHaveBeenCalledWith({
					op: 'begin',
					id: 'mockup',
					title: 'Checkout mockup',
					viewType: 'html',
					x: 24,
					y: 32,
					width: undefined,
					height: undefined,
					body: undefined,
					phase: undefined,
					step: undefined,
					steps: undefined,
					notes: undefined,
				});
			});
		});

		it('requires a title for a begin shell', () => {
			callbacks.movementView = vi.fn().mockResolvedValue(true);
			handler.handleMessage(client, {
				type: 'movement',
				op: 'begin',
				id: 'mockup',
			});

			expect(callbacks.movementView).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response).toMatchObject({
				type: 'movement_result',
				success: false,
				error: 'Movement begin requires a non-empty title',
			});
		});

		it.each(['add', 'update'] as const)(
			'requires HTML content for a movement %s that explicitly selects html',
			(op) => {
				callbacks.movementView = vi.fn().mockResolvedValue(true);
				handler.handleMessage(client, {
					type: 'movement',
					op,
					id: 'mockup',
					viewType: 'html',
				});

				expect(callbacks.movementView).not.toHaveBeenCalled();
				const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
				expect(response).toMatchObject({
					type: 'movement_result',
					success: false,
					error: `Movement ${op} requires HTML content when viewType is 'html'`,
				});
			}
		);
	});

	describe('Cue Pipeline Mutations (Web/CLI → Desktop)', () => {
		it('cue_pipeline_list returns the daemon-supplied list verbatim', async () => {
			const pipelines = [
				{ id: 'pipeline-Foo', name: 'Foo', color: '#06b6d4', nodes: [], edges: [] },
			];
			(callbacks.listCuePipelines as ReturnType<typeof vi.fn>).mockResolvedValue({ pipelines });

			handler.handleMessage(client, { type: 'cue_pipeline_list', requestId: 'req-1' });

			await vi.waitFor(() => {
				expect(callbacks.listCuePipelines).toHaveBeenCalledTimes(1);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_pipeline_list_result');
			expect(response.pipelines).toEqual(pipelines);
			expect(response.requestId).toBe('req-1');
		});

		it('cue_pipeline_get rejects empty identifier', () => {
			handler.handleMessage(client, { type: 'cue_pipeline_get' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing identifier');
		});

		it('cue_pipeline_get returns the daemon-supplied pipeline (or null)', async () => {
			const pipeline = { id: 'pipeline-Foo', name: 'Foo', color: '#06b6d4', nodes: [], edges: [] };
			(callbacks.getCuePipeline as ReturnType<typeof vi.fn>).mockResolvedValue(pipeline);

			handler.handleMessage(client, { type: 'cue_pipeline_get', identifier: 'Foo' });

			await vi.waitFor(() => {
				expect(callbacks.getCuePipeline).toHaveBeenCalledWith('Foo');
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_pipeline_get_result');
			expect(response.pipeline).toEqual(pipeline);
		});

		it('cue_pipeline_set forwards identifier, payload, and policy', async () => {
			const payload = { id: 'pipeline-Foo', name: 'Foo', color: '#06b6d4', nodes: [], edges: [] };
			handler.handleMessage(client, {
				type: 'cue_pipeline_set',
				identifier: 'Foo',
				pipeline: payload,
				policy: 'add',
			});

			await vi.waitFor(() => {
				expect(callbacks.setCuePipeline).toHaveBeenCalledWith('Foo', payload, 'add');
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_pipeline_set_result');
			expect(response.result).toEqual({ ok: true });
		});

		it('cue_pipeline_set rejects invalid policy', () => {
			handler.handleMessage(client, {
				type: 'cue_pipeline_set',
				identifier: 'Foo',
				pipeline: {},
				policy: 'destroy',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Invalid policy');
		});

		it('cue_pipeline_set rejects missing payload', () => {
			handler.handleMessage(client, {
				type: 'cue_pipeline_set',
				identifier: 'Foo',
				policy: 'add',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing pipeline payload');
		});

		it('cue_pipeline_set surfaces structured failure results unchanged', async () => {
			(callbacks.setCuePipeline as ReturnType<typeof vi.fn>).mockResolvedValue({
				ok: false,
				code: 'already_exists',
				message: 'pipeline "Foo" already exists',
			});
			handler.handleMessage(client, {
				type: 'cue_pipeline_set',
				identifier: 'Foo',
				pipeline: { id: 'pipeline-Foo', name: 'Foo', color: '#06b6d4', nodes: [], edges: [] },
				policy: 'add',
			});

			await vi.waitFor(() => {
				expect(callbacks.setCuePipeline).toHaveBeenCalled();
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_pipeline_set_result');
			expect(response.result.ok).toBe(false);
			expect(response.result.code).toBe('already_exists');
		});

		it('cue_pipeline_remove forwards identifier and surfaces result', async () => {
			handler.handleMessage(client, {
				type: 'cue_pipeline_remove',
				identifier: 'Foo',
			});

			await vi.waitFor(() => {
				expect(callbacks.removeCuePipeline).toHaveBeenCalledWith('Foo');
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_pipeline_remove_result');
			expect(response.result).toEqual({ ok: true });
		});

		it('cue_bundle_export runs the export and returns its outcome', async () => {
			const request = { agentId: 'a1', outputPath: '/tmp/b.zip' };
			handler.handleMessage(client, { type: 'cue_bundle_export', request, requestId: 'r1' });

			await vi.waitFor(() => {
				expect(callbacks.exportCueBundle).toHaveBeenCalledWith(request);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response).toMatchObject({
				type: 'cue_bundle_export_result',
				requestId: 'r1',
				outcome: { ok: true, outputPath: '/tmp/b.zip' },
			});
		});

		it('cue_bundle_import passes a refusal through as data', async () => {
			(callbacks.importCueBundle as ReturnType<typeof vi.fn>).mockResolvedValue({
				ok: false,
				code: 'CONFLICTS',
				message: 'conflicts',
				details: { conflicts: [{ kind: 'agent', target: 'a1', message: 'exists' }] },
			});
			const request = { bundlePath: '/tmp/b.zip', workspaces: { app: '/srv/app' } };
			handler.handleMessage(client, { type: 'cue_bundle_import', request });

			await vi.waitFor(() => {
				expect(callbacks.importCueBundle).toHaveBeenCalledWith(request);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_bundle_import_result');
			expect(response.outcome).toMatchObject({ ok: false, code: 'CONFLICTS' });
			expect(response.outcome.details.conflicts).toHaveLength(1);
		});

		it('cue_bundle_import rejects a message with no request', () => {
			handler.handleMessage(client, { type: 'cue_bundle_import' });
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing bundle request');
		});

		it('cue_bundle_export reports a failure to run as an error', async () => {
			(callbacks.exportCueBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Cue bundles are not ready yet')
			);
			handler.handleMessage(client, { type: 'cue_bundle_export', request: { agentId: 'a' } });
			await vi.waitFor(() => {
				const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
				expect(response.type).toBe('error');
				expect(response.message).toContain('not ready yet');
			});
		});
	});

	describe('Unknown Message Types', () => {
		it('should echo unknown message types for debugging', () => {
			handler.handleMessage(client, {
				type: 'unknown_type',
				someData: 'test',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('echo');
			expect(response.originalType).toBe('unknown_type');
		});
	});

	describe('Callback Not Configured', () => {
		it('should handle missing executeCommand callback', () => {
			const handlerNoCallbacks = new WebSocketMessageHandler();
			handlerNoCallbacks.setCallbacks({
				getSessionDetail: vi.fn().mockReturnValue({ state: 'idle', inputMode: 'ai' }),
			});

			handlerNoCallbacks.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({ type: 'command_result', success: false });
			expect(response.error).toContain('not configured');
		});

		it('should handle missing switchMode callback', () => {
			const handlerNoCallbacks = new WebSocketMessageHandler();

			handlerNoCallbacks.handleMessage(client, {
				type: 'switch_mode',
				sessionId: 'session-1',
				mode: 'terminal',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});

		it('should handle missing selectSession callback', () => {
			const handlerNoCallbacks = new WebSocketMessageHandler();

			handlerNoCallbacks.handleMessage(client, {
				type: 'select_session',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});

		it('should handle missing selectTab callback', () => {
			const handlerNoCallbacks = new WebSocketMessageHandler();

			handlerNoCallbacks.handleMessage(client, {
				type: 'select_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});
	});

	describe('File Tree Path Traversal Protection', () => {
		it('should reject get_file_tree when session has no cwd', () => {
			callbacks.getSessionDetail = vi.fn().mockReturnValue(null);
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, {
				type: 'get_file_tree',
				sessionId: 'session-1',
				path: '/etc/passwd',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Cannot resolve session working directory');
		});

		it('should reject get_file_tree when sessionId is empty', () => {
			callbacks.getSessionDetail = vi.fn().mockReturnValue(null);
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, {
				type: 'get_file_tree',
				sessionId: '',
				path: '/',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Cannot resolve session working directory');
		});

		it('should reject get_file_tree for path outside session cwd', () => {
			callbacks.getSessionDetail = vi.fn().mockReturnValue({
				state: 'idle',
				inputMode: 'ai',
				cwd: '/home/user/project',
			});
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, {
				type: 'get_file_tree',
				sessionId: 'session-1',
				path: '/etc',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('outside the session working directory');
		});
	});

	describe('Terminal Session Ownership', () => {
		it('should reject terminal_write when client is not subscribed to session', () => {
			client.subscribedSessionId = 'other-session';

			handler.handleMessage(client, {
				type: 'terminal_write',
				sessionId: 'session-1',
				data: 'ls\r',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('terminal_write_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Not subscribed');
		});

		it('should reject terminal_resize when client is not subscribed to session', () => {
			client.subscribedSessionId = 'other-session';

			handler.handleMessage(client, {
				type: 'terminal_resize',
				sessionId: 'session-1',
				cols: 80,
				rows: 24,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('terminal_resize_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Not subscribed');
		});

		it('should allow terminal_write when client is subscribed to the session', () => {
			client.subscribedSessionId = 'session-1';

			handler.handleMessage(client, {
				type: 'terminal_write',
				sessionId: 'session-1',
				data: 'ls\r',
			});

			expect(callbacks.writeToTerminal).toHaveBeenCalledWith('session-1', 'ls\r');
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('terminal_write_result');
			expect(response.success).toBe(true);
		});

		it('should allow terminal_resize when client is subscribed to the session', () => {
			client.subscribedSessionId = 'session-1';

			handler.handleMessage(client, {
				type: 'terminal_resize',
				sessionId: 'session-1',
				cols: 120,
				rows: 40,
			});

			expect(callbacks.resizeTerminal).toHaveBeenCalledWith('session-1', 120, 40);
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('terminal_resize_result');
			expect(response.success).toBe(true);
		});
	});

	describe('Trigger Cue Subscription (sourceAgentId)', () => {
		it('should pass sourceAgentId through to triggerCueSubscription callback', async () => {
			handler.handleMessage(client, {
				type: 'trigger_cue_subscription',
				subscriptionName: 'my-sub',
				sourceAgentId: 'agent-xyz-123',
			});

			await vi.waitFor(() => {
				expect(callbacks.triggerCueSubscription).toHaveBeenCalledWith(
					'my-sub',
					undefined,
					'agent-xyz-123'
				);
			});
		});

		it('should pass prompt and sourceAgentId together', async () => {
			handler.handleMessage(client, {
				type: 'trigger_cue_subscription',
				subscriptionName: 'my-sub',
				prompt: 'custom prompt',
				sourceAgentId: 'agent-abc',
			});

			await vi.waitFor(() => {
				expect(callbacks.triggerCueSubscription).toHaveBeenCalledWith(
					'my-sub',
					'custom prompt',
					'agent-abc'
				);
			});
		});

		it('should pass undefined sourceAgentId when not provided', async () => {
			handler.handleMessage(client, {
				type: 'trigger_cue_subscription',
				subscriptionName: 'my-sub',
			});

			await vi.waitFor(() => {
				expect(callbacks.triggerCueSubscription).toHaveBeenCalledWith(
					'my-sub',
					undefined,
					undefined
				);
			});
		});

		it('should return trigger_cue_subscription_result on success', async () => {
			handler.handleMessage(client, {
				type: 'trigger_cue_subscription',
				subscriptionName: 'my-sub',
				sourceAgentId: 'agent-xyz',
			});

			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('trigger_cue_subscription_result');
			expect(response.success).toBe(true);
			expect(response.subscriptionName).toBe('my-sub');
		});

		it('should reject missing subscriptionName', () => {
			handler.handleMessage(client, {
				type: 'trigger_cue_subscription',
				sourceAgentId: 'agent-xyz',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.triggerCueSubscription).not.toHaveBeenCalled();
		});
	});

	// ============================================================
	// Auto Run parity - reset tasks + playbook CRUD validation
	// These tests pin the path-safety rules called out in the PR
	// review: neither the web client nor a compromised dev tool may
	// escape the Auto Run root via absolute / traversal filenames.
	// ============================================================
	describe('reset_auto_run_doc_tasks path validation', () => {
		it('forwards relative subfolder paths to the callback', async () => {
			handler.handleMessage(client, {
				type: 'reset_auto_run_doc_tasks',
				sessionId: 'session-1',
				filename: 'loop/step-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.resetAutoRunDocTasks).toHaveBeenCalledWith('session-1', 'loop/step-1');
			});
		});

		it('rejects POSIX-absolute filenames', () => {
			handler.handleMessage(client, {
				type: 'reset_auto_run_doc_tasks',
				sessionId: 'session-1',
				filename: '/etc/passwd',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toMatch(/Invalid filename/);
			expect(callbacks.resetAutoRunDocTasks).not.toHaveBeenCalled();
		});

		it('rejects Windows drive-letter absolute filenames', () => {
			handler.handleMessage(client, {
				type: 'reset_auto_run_doc_tasks',
				sessionId: 'session-1',
				filename: 'C:/tmp/doc.md',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.resetAutoRunDocTasks).not.toHaveBeenCalled();
		});

		it('rejects traversal sequences', () => {
			handler.handleMessage(client, {
				type: 'reset_auto_run_doc_tasks',
				sessionId: 'session-1',
				filename: '../secrets.md',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.resetAutoRunDocTasks).not.toHaveBeenCalled();
		});
	});

	describe('playbook document validation', () => {
		const validPayload = (overrides: Partial<Record<string, unknown>> = {}) => ({
			type: 'create_playbook' as const,
			sessionId: 'session-1',
			playbook: {
				name: 'p',
				documents: [{ filename: 'a' }],
				loopEnabled: false,
				prompt: '',
				...overrides,
			},
		});

		it('accepts relative subfolder filenames', async () => {
			handler.handleMessage(client, {
				...validPayload({ documents: [{ filename: 'loop/step-1', resetOnCompletion: true }] }),
			});

			await vi.waitFor(() => {
				expect(callbacks.createPlaybook).toHaveBeenCalled();
			});
			const [, playbook] = (callbacks.createPlaybook as any).mock.calls[0];
			expect(playbook.documents).toEqual([{ filename: 'loop/step-1', resetOnCompletion: true }]);
		});

		it('rejects absolute POSIX filenames', () => {
			handler.handleMessage(client, {
				...validPayload({ documents: [{ filename: '/etc/passwd' }] }),
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(response.message).toMatch(/Invalid playbook documents/);
			expect(callbacks.createPlaybook).not.toHaveBeenCalled();
		});

		it('rejects Windows drive-letter absolute filenames', () => {
			handler.handleMessage(client, {
				...validPayload({ documents: [{ filename: 'C:\\tmp\\doc.md' }] }),
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.createPlaybook).not.toHaveBeenCalled();
		});

		it('rejects backslash separators', () => {
			handler.handleMessage(client, {
				...validPayload({ documents: [{ filename: 'loop\\step-1' }] }),
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.createPlaybook).not.toHaveBeenCalled();
		});

		it('rejects `..` traversal segments', () => {
			handler.handleMessage(client, {
				...validPayload({ documents: [{ filename: '../secrets' }] }),
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.createPlaybook).not.toHaveBeenCalled();
		});

		it('rejects non-boolean resetOnCompletion rather than coercing it', () => {
			// Review feedback - a truthy non-boolean value was being silently
			// flipped to true. The validator now refuses anything that isn't
			// strictly a boolean.
			handler.handleMessage(client, {
				...validPayload({
					documents: [{ filename: 'a', resetOnCompletion: 'yes' as unknown as boolean }],
				}),
			});
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('error');
			expect(callbacks.createPlaybook).not.toHaveBeenCalled();
		});

		it('defaults resetOnCompletion to false when omitted', async () => {
			handler.handleMessage(client, {
				...validPayload({ documents: [{ filename: 'a' }] }),
			});
			await vi.waitFor(() => {
				expect(callbacks.createPlaybook).toHaveBeenCalled();
			});
			const [, playbook] = (callbacks.createPlaybook as any).mock.calls[0];
			expect(playbook.documents[0].resetOnCompletion).toBe(false);
		});
	});

	describe('Create Gist', () => {
		it('replies with create_gist_result on success', async () => {
			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
				description: 'My gist',
				isPublic: false,
			});

			await vi.waitFor(() => {
				expect(callbacks.createGist).toHaveBeenCalledWith('session-1', 'My gist', false, undefined);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(true);
			expect(response.gistUrl).toBe('https://gist.example');
		});

		it('defaults description to "" and isPublic to false when omitted', async () => {
			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.createGist).toHaveBeenCalledWith('session-1', '', false, undefined);
			});
		});

		it('replies with create_gist_result (not error) when sessionId is missing', () => {
			handler.handleMessage(client, { type: 'create_gist' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('sessionId');
			expect(callbacks.createGist).not.toHaveBeenCalled();
		});

		it('rejects non-boolean isPublic to prevent private→public leaks', () => {
			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
				isPublic: 'false',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('isPublic');
			expect(callbacks.createGist).not.toHaveBeenCalled();
		});

		it('surfaces rejected callback errors as create_gist_result', async () => {
			(callbacks.createGist as any).mockRejectedValue(new Error('boom'));

			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('boom');
		});

		it('forwards agentSessionId so a headless session can be published', async () => {
			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
				agentSessionId: 'provider-session-9',
			});

			await vi.waitFor(() => {
				expect(callbacks.createGist).toHaveBeenCalledWith(
					'session-1',
					'',
					false,
					'provider-session-9'
				);
			});
		});

		it('rejects a blank agentSessionId instead of publishing the open tabs', () => {
			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
				agentSessionId: '',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('agentSessionId');
			expect(callbacks.createGist).not.toHaveBeenCalled();
		});

		it('rejects a non-string agentSessionId', () => {
			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
				agentSessionId: 42,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('agentSessionId');
			expect(callbacks.createGist).not.toHaveBeenCalled();
		});

		it('replies with create_gist_result when createGist callback is unconfigured', () => {
			callbacks.createGist = undefined;
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, {
				type: 'create_gist',
				sessionId: 'session-1',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('not configured');
		});
	});

	describe('Marketplace (Playbook Exchange)', () => {
		it('returns the manifest payload on marketplace_get_manifest', async () => {
			handler.handleMessage(client, {
				type: 'marketplace_get_manifest',
				requestId: 'req-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.getMarketplaceManifest).toHaveBeenCalledWith({ refresh: false });
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_get_manifest_result');
			expect(response.success).toBe(true);
			expect(response.manifest).toBeDefined();
			expect(response.requestId).toBe('req-1');
		});

		it('forwards refresh:true when requested', async () => {
			handler.handleMessage(client, {
				type: 'marketplace_get_manifest',
				refresh: true,
				requestId: 'req-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.getMarketplaceManifest).toHaveBeenCalledWith({ refresh: true });
			});
		});

		it('rejects marketplace_get_document with traversal in filename via typed result', () => {
			handler.handleMessage(client, {
				type: 'marketplace_get_document',
				playbookPath: 'category/sample',
				filename: '../../etc/passwd',
				requestId: 'req-3',
			});

			expect(callbacks.getMarketplaceDocument).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			// Validation failures use the request-scoped result type so a CLI
			// waiting on `marketplace_get_document_result` doesn't time out
			// (coderabbit feedback).
			expect(response.type).toBe('marketplace_get_document_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid filename');
			expect(response.requestId).toBe('req-3');
		});

		// Coderabbit feedback: defensive validation must reject any traversal
		// segment / backslash in playbookPath at the entry point, not just
		// absolute / tilde / Windows-drive prefixes - downstream resolvers
		// have other guards but shouldn't be relied on in isolation.
		it.each([
			['../../etc/passwd', 'parent traversal'],
			['./foo', 'leading dot segment'],
			['foo/./bar', 'embedded dot segment'],
			['foo/../bar', 'embedded parent traversal'],
			['foo\\bar', 'embedded backslash'],
		])('rejects marketplace_get_document playbookPath with %s (%s)', (playbookPath) => {
			handler.handleMessage(client, {
				type: 'marketplace_get_document',
				playbookPath,
				filename: 'README',
				requestId: 'req-traversal',
			});

			expect(callbacks.getMarketplaceDocument).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_get_document_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Local filesystem paths are not allowed');
		});

		it('rejects marketplace_get_document for absolute playbookPath via typed result', () => {
			handler.handleMessage(client, {
				type: 'marketplace_get_document',
				playbookPath: '/etc/passwd',
				filename: 'README',
				requestId: 'req-3b',
			});

			expect(callbacks.getMarketplaceDocument).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_get_document_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Local filesystem paths are not allowed');
		});

		it('returns document content on marketplace_get_document', async () => {
			handler.handleMessage(client, {
				type: 'marketplace_get_document',
				playbookPath: 'category/sample',
				filename: 'STEP_1',
				requestId: 'req-4',
			});

			await vi.waitFor(() => {
				expect(callbacks.getMarketplaceDocument).toHaveBeenCalledWith('category/sample', 'STEP_1');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_get_document_result');
			expect(response.success).toBe(true);
			expect(response.content).toBe('# doc');
		});

		it('returns README content on marketplace_get_readme', async () => {
			handler.handleMessage(client, {
				type: 'marketplace_get_readme',
				playbookPath: 'category/sample',
				requestId: 'req-5',
			});

			await vi.waitFor(() => {
				expect(callbacks.getMarketplaceReadme).toHaveBeenCalledWith('category/sample');
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_get_readme_result');
			expect(response.success).toBe(true);
			expect(response.content).toBe('# readme');
		});

		it('imports a playbook on marketplace_import_playbook', async () => {
			handler.handleMessage(client, {
				type: 'marketplace_import_playbook',
				sessionId: 'session-1',
				playbookId: 'pb-1',
				targetFolderName: 'my-folder',
				requestId: 'req-6',
			});

			await vi.waitFor(() => {
				expect(callbacks.importMarketplacePlaybook).toHaveBeenCalledWith(
					'session-1',
					'pb-1',
					'my-folder'
				);
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_import_playbook_result');
			expect(response.success).toBe(true);
			expect(response.sessionId).toBe('session-1');
		});

		it('rejects marketplace_import_playbook missing required fields via typed result', () => {
			handler.handleMessage(client, {
				type: 'marketplace_import_playbook',
				sessionId: 'session-1',
				playbookId: 'pb-1',
				requestId: 'req-7',
			});

			expect(callbacks.importMarketplacePlaybook).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_import_playbook_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('targetFolderName');
		});

		it('rejects marketplace_import_playbook with separators in targetFolderName', () => {
			handler.handleMessage(client, {
				type: 'marketplace_import_playbook',
				sessionId: 'session-1',
				playbookId: 'pb-1',
				targetFolderName: '../escape',
				requestId: 'req-7b',
			});

			expect(callbacks.importMarketplacePlaybook).not.toHaveBeenCalled();
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_import_playbook_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('separators');
		});

		it('replies with marketplace_get_manifest_result when callback unconfigured', () => {
			callbacks.getMarketplaceManifest = undefined;
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, {
				type: 'marketplace_get_manifest',
				requestId: 'req-8',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('marketplace_get_manifest_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('not configured');
		});
	});

	// PR2 of the CLI surface refactor: read-only session inspection used by
	// `maestro-cli session list` and `session show <tabId>`. The handlers here
	// are deliberately stateless so external pollers (Maestro-Discord, Cue
	// follow-ups) can call them at arbitrary cadence.
	describe('List Desktop Sessions (CLI → Desktop)', () => {
		it('returns the desktop_sessions_list payload from the callback', () => {
			(callbacks.listDesktopSessions as any).mockReturnValue([
				{
					tabId: 'tab-1',
					sessionId: 'tab-1',
					agentId: 'agent-a',
					agentName: 'Backend',
					toolType: 'claude-code',
					name: 'Refactor parser',
					agentSessionId: 'claude-uuid-1',
					state: 'idle',
					createdAt: 1714268000000,
					starred: false,
				},
			]);

			handler.handleMessage(client, { type: 'list_desktop_sessions', requestId: 'req-1' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('desktop_sessions_list');
			expect(response.success).toBe(true);
			expect(response.sessions).toHaveLength(1);
			expect(response.sessions[0].tabId).toBe('tab-1');
			expect(response.requestId).toBe('req-1');
		});

		it('preserves the versioned native owner census and its original host capture time', () => {
			const snapshot = {
				supervisionVersion: 1,
				complete: true,
				capturedAt: 123,
				owners: [
					{
						id: 'tabless',
						cwd: '/project',
						parentSessionId: null,
						isPianola: false,
						remote: false,
					},
				],
				sessions: [],
			};
			(callbacks.listDesktopSessions as any).mockReturnValue(snapshot);
			handler.handleMessage(client, { type: 'list_desktop_sessions', requestId: 'req-scope' });
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({ ...snapshot, success: true, requestId: 'req-scope' });
		});

		it('fails closed when the callback is unconfigured rather than retiring membership', () => {
			// Preserve request/response pairing, but never treat missing metadata
			// as evidence that every previously supervised tab has closed.
			callbacks.listDesktopSessions = undefined;
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'list_desktop_sessions', requestId: 'req-1' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('desktop_sessions_list');
			expect(response.success).toBe(false);
			expect(response.error).toBe('Desktop sessions not configured');
			expect(response.requestId).toBe('req-1');
			expect(response.sessions).toBeUndefined();
			expect(response.capturedAt).toBeUndefined();
		});

		it('returns a timestamped empty snapshot when the configured callback has no tabs', () => {
			callbacks.listDesktopSessions = vi.fn().mockReturnValue([]);
			handler.setCallbacks(callbacks);
			const before = Date.now();

			handler.handleMessage(client, { type: 'list_desktop_sessions', requestId: 'req-empty' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'desktop_sessions_list',
				success: true,
				sessions: [],
				requestId: 'req-empty',
				capturedAt: expect.any(Number),
			});
			expect(response.capturedAt).toBeGreaterThanOrEqual(before);
			expect(response.capturedAt).toBeLessThanOrEqual(Date.now());
		});

		it('spreads a listing so file, browser and terminal tabs reach the CLI', () => {
			(callbacks.listDesktopSessions as any).mockReturnValue({
				sessions: [],
				tabs: [{ tabId: 'f1', tabType: 'file' }],
			});
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'list_desktop_sessions', requestId: 'req-1' });

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.sessions).toEqual([]);
			expect(response.tabs).toEqual([{ tabId: 'f1', tabType: 'file' }]);
		});
	});

	describe('Get Session History (CLI → Desktop)', () => {
		const mockHistory = {
			tabId: 'tab-1',
			sessionId: 'tab-1',
			agentId: 'agent-a',
			agentSessionId: 'claude-uuid-1',
			messages: [
				{
					id: 'log-1',
					role: 'user' as const,
					source: 'user',
					content: 'Hello',
					timestamp: '2026-04-28T10:00:00.000Z',
				},
			],
		};

		it('forwards tabId / sinceMs / tail to the callback and returns the result', () => {
			(callbacks.getSessionHistory as any).mockReturnValue(mockHistory);

			handler.handleMessage(client, {
				type: 'get_session_history',
				tabId: 'tab-1',
				sinceMs: 1714268000000,
				tail: 5,
				requestId: 'req-2',
			});

			expect(callbacks.getSessionHistory).toHaveBeenCalledWith('tab-1', {
				sinceMs: 1714268000000,
				tail: 5,
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('session_history_result');
			expect(response.success).toBe(true);
			expect(response.tabId).toBe('tab-1');
			expect(response.messages).toHaveLength(1);
			expect(response.requestId).toBe('req-2');
		});

		it('emits MISSING_TAB_ID when tabId is omitted', () => {
			handler.handleMessage(client, {
				type: 'get_session_history',
				requestId: 'req-2',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('session_history_result');
			expect(response.success).toBe(false);
			expect(response.code).toBe('MISSING_TAB_ID');
			expect(callbacks.getSessionHistory).not.toHaveBeenCalled();
		});

		it('emits TAB_NOT_FOUND when the desktop has no matching tab', () => {
			(callbacks.getSessionHistory as any).mockReturnValue(null);

			handler.handleMessage(client, {
				type: 'get_session_history',
				tabId: 'tab-bogus',
				requestId: 'req-3',
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response.type).toBe('session_history_result');
			expect(response.success).toBe(false);
			expect(response.code).toBe('TAB_NOT_FOUND');
		});

		it('coerces a negative tail to undefined rather than passing it through', () => {
			// Negative tail would silently invert `slice(-N)` semantics on the
			// desktop side ("everything except the last N" instead of "last N").
			// Drop it at the boundary so a buggy caller can never poison the
			// desktop's read.
			(callbacks.getSessionHistory as any).mockReturnValue(mockHistory);

			handler.handleMessage(client, {
				type: 'get_session_history',
				tabId: 'tab-1',
				tail: -3,
			});

			expect(callbacks.getSessionHistory).toHaveBeenCalledWith('tab-1', {
				sinceMs: undefined,
				tail: undefined,
			});
		});
	});

	describe('Update Session Cwd (Web → Desktop)', () => {
		it('forwards the new cwd to the callback and echoes it in the result', async () => {
			(callbacks.updateSessionCwd as any).mockResolvedValue({ success: true });

			handler.handleMessage(client, {
				type: 'update_session_cwd',
				sessionId: 'session-1',
				newCwd: '/Users/me/cases/archive/2024-Q4/case-123',
				requestId: 'req-1',
			});

			await new Promise((resolve) => setImmediate(resolve));

			expect(callbacks.updateSessionCwd).toHaveBeenCalledWith(
				'session-1',
				'/Users/me/cases/archive/2024-Q4/case-123'
			);
			expect(client.socket.send).toHaveBeenCalledWith(
				expect.stringContaining('"type":"update_session_cwd_result"')
			);
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload).toMatchObject({
				type: 'update_session_cwd_result',
				success: true,
				sessionId: 'session-1',
				newCwd: '/Users/me/cases/archive/2024-Q4/case-123',
				requestId: 'req-1',
			});
		});

		it('surfaces the renderer-supplied error when the update is refused', async () => {
			(callbacks.updateSessionCwd as any).mockResolvedValue({
				success: false,
				error: 'Agent process is running; stop it before changing cwd',
			});

			handler.handleMessage(client, {
				type: 'update_session_cwd',
				sessionId: 'session-1',
				newCwd: '/tmp/elsewhere',
			});

			await new Promise((resolve) => setImmediate(resolve));

			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload).toMatchObject({
				type: 'update_session_cwd_result',
				success: false,
				error: 'Agent process is running; stop it before changing cwd',
			});
		});

		it('rejects update with missing sessionId', () => {
			handler.handleMessage(client, {
				type: 'update_session_cwd',
				newCwd: '/tmp/foo',
			});

			expect(callbacks.updateSessionCwd).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.type).toBe('error');
			expect(payload.message).toContain('sessionId');
		});

		it('rejects update with empty newCwd', () => {
			handler.handleMessage(client, {
				type: 'update_session_cwd',
				sessionId: 'session-1',
				newCwd: '   ',
			});

			expect(callbacks.updateSessionCwd).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.type).toBe('error');
			expect(payload.message).toContain('newCwd');
		});
	});

	describe('Create Worktree Session (CLI → Desktop)', () => {
		it('forwards parent + trimmed config to the callback and echoes the new id', async () => {
			(callbacks.createWorktreeSession as any).mockResolvedValue({
				success: true,
				sessionId: 'wt-1',
			});

			handler.handleMessage(client, {
				type: 'create_worktree_session',
				parentSessionId: 'parent-1',
				branchName: '  feature/foo  ',
				baseBranch: '  rc  ',
				requestId: 'req-1',
			});

			await new Promise((resolve) => setImmediate(resolve));

			expect(callbacks.createWorktreeSession).toHaveBeenCalledWith(
				'parent-1',
				{
					branchName: 'feature/foo',
					baseBranch: 'rc',
				},
				false
			);
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload).toMatchObject({
				type: 'create_worktree_session_result',
				success: true,
				sessionId: 'wt-1',
				requestId: 'req-1',
			});
		});

		it('surfaces the renderer-supplied error', async () => {
			(callbacks.createWorktreeSession as any).mockResolvedValue({
				success: false,
				error: 'Parent agent parent-9 not found',
			});

			handler.handleMessage(client, {
				type: 'create_worktree_session',
				parentSessionId: 'parent-9',
				branchName: 'feature/bar',
			});

			await new Promise((resolve) => setImmediate(resolve));

			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload).toMatchObject({
				type: 'create_worktree_session_result',
				success: false,
				error: 'Parent agent parent-9 not found',
			});
		});

		it('rejects a missing parentSessionId', () => {
			handler.handleMessage(client, {
				type: 'create_worktree_session',
				branchName: 'feature/bar',
			});

			expect(callbacks.createWorktreeSession).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.type).toBe('error');
			expect(payload.message).toContain('parentSessionId');
		});

		it('rejects a missing/empty branchName', () => {
			handler.handleMessage(client, {
				type: 'create_worktree_session',
				parentSessionId: 'parent-1',
				branchName: '   ',
			});

			expect(callbacks.createWorktreeSession).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.type).toBe('error');
			expect(payload.message).toContain('branchName');
		});
	});

	describe('Group hierarchy forwarding', () => {
		it('forwards parentGroupId when creating a nested group', async () => {
			handler.handleMessage(client, {
				type: 'create_group',
				name: 'Project',
				emoji: '📁',
				parentGroupId: 'company',
				requestId: 'request-1',
			});

			await vi.waitFor(() => {
				expect(callbacks.createGroup).toHaveBeenCalledWith('Project', '📁', 'company', {
					emoji: '📁',
				});
			});
		});

		it('forwards a normalized icon and color when creating a group', async () => {
			handler.handleMessage(client, {
				type: 'create_group',
				name: 'Project',
				icon: 'Rocket',
				color: '#ef4444',
			});

			await vi.waitFor(() => {
				expect(callbacks.createGroup).toHaveBeenCalledWith('Project', undefined, undefined, {
					icon: 'rocket',
					color: '#EF4444',
				});
			});
		});

		it('rejects an unknown icon at the socket boundary', () => {
			handler.handleMessage(client, {
				type: 'create_group',
				name: 'Project',
				icon: 'sparkle-pony',
			});

			expect(callbacks.createGroup).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.type).toBe('error');
			expect(payload.message).toContain('Unknown icon');
		});

		it('rejects an emoji and an icon together at the socket boundary', () => {
			handler.handleMessage(client, {
				type: 'create_group',
				name: 'Project',
				emoji: '🚀',
				icon: 'rocket',
			});

			expect(callbacks.createGroup).not.toHaveBeenCalled();
		});

		it('rejects non-string parentGroupId values instead of creating a root group', () => {
			handler.handleMessage(client, {
				type: 'create_group',
				name: 'Project',
				parentGroupId: 42,
			});

			expect(callbacks.createGroup).not.toHaveBeenCalled();
		});

		it('forwards a validated update_group request', async () => {
			handler.handleMessage(client, {
				type: 'update_group',
				groupId: 'group-1',
				name: 'Renamed',
				icon: 'Shield',
				color: '#22c55e',
				requestId: 'request-2',
			});

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', {
					name: 'Renamed',
					icon: 'shield',
					color: '#22C55E',
				});
			});
		});

		it('forwards an explicit clear list on update_group', async () => {
			handler.handleMessage(client, {
				type: 'update_group',
				groupId: 'group-1',
				clear: ['icon', 'parent'],
			});

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', {
					clear: ['icon', 'parent'],
				});
			});
		});

		it('rejects an update_group with no groupId', () => {
			handler.handleMessage(client, { type: 'update_group', name: 'Renamed' });

			expect(callbacks.updateGroup).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.message).toContain('groupId');
		});

		it('rejects an update_group that changes nothing', () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1' });

			expect(callbacks.updateGroup).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.message).toContain('Nothing to update');
		});

		it('rejects an update_group with an unknown clear target', () => {
			handler.handleMessage(client, {
				type: 'update_group',
				groupId: 'group-1',
				clear: ['collapsed'],
			});

			expect(callbacks.updateGroup).not.toHaveBeenCalled();
		});

		it('forwards a hide request on update_group', async () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1', hidden: true });

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', { hidden: true });
			});
		});

		it('forwards a show request on update_group', async () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1', hidden: false });

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', { hidden: false });
			});
		});

		it('rejects an update_group whose hidden is not a boolean', () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1', hidden: 'true' });

			expect(callbacks.updateGroup).not.toHaveBeenCalled();
		});

		it('forwards a collapse request on update_group', async () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1', collapsed: true });

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', { collapsed: true });
			});
		});

		it('forwards an expand request on update_group', async () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1', collapsed: false });

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', { collapsed: false });
			});
		});

		it('rejects an update_group whose collapsed is not a boolean', () => {
			handler.handleMessage(client, { type: 'update_group', groupId: 'group-1', collapsed: 1 });

			expect(callbacks.updateGroup).not.toHaveBeenCalled();
			const payload = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(payload.message).toContain('Invalid collapsed');
		});
	});
});

describe('WebSocketMessageHandler - plugin MCP tool bridge', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	const invokeTool = vi.fn();
	const tool = {
		id: 'acme/dostuff',
		localId: 'dostuff',
		pluginId: 'acme',
		name: 'Do Stuff',
		description: 'does stuff',
		inputSchema: { type: 'object' },
	};
	let childActive = true;
	let consentActive = true;
	const sandboxInvokeTool = vi.fn();
	function verifiedManager(declared = tool): PluginManager {
		const manager = new PluginManager({
			prepareToolRecordActive: async () => {},
			isEnabled: isPluginsFeatureEnabled,
			getGrants: () => [],
			toolIdentity: pluginToolRunIdentity,
			assertToolRecordActive: () => {
				if (!consentActive) throw new PluginAuthorityError('PLUGIN_DENIED');
			},
			sandbox: {
				start: vi.fn(),
				stop: vi.fn(),
				stopAll: vi.fn(),
				isRunning: () => true,
				runningIds: () => [declared.pluginId],
				invokeCommand: vi.fn(() => true),
				invokeTool: sandboxInvokeTool,
				captureToolLifetime: () => () => {
					if (!childActive) throw new PluginAuthorityError('PLUGIN_DENIED');
				},
			},
		});
		manager.getRegistry().records.push({
			id: declared.pluginId,
			source: '/synthetic/plugin',
			enabled: true,
			loadStatus: 'ok',
			errors: [],
			signature: { status: 'trusted', signerKey: RELAY_PUBLISHER_KEY },
			manifest: {
				id: declared.pluginId,
				name: 'Tool fixture',
				version: '1.0.0',
				tier: 1,
				entry: 'entry.js',
				maestro: { minHostApi: '1.29.0' },
				permissions: [],
				contributes: {
					tools: [
						{
							id: declared.localId,
							name: declared.name,
							description: declared.description,
							inputSchema: declared.inputSchema,
						},
					],
				},
			},
		});
		return manager;
	}
	const fakeManager = {
		getContributions: () => ({ tools: [tool] }),
		invokeTool,
	} as unknown as PluginManager;

	function lastResult(): Record<string, unknown> {
		const calls = (client.socket.send as unknown as { mock: { calls: unknown[][] } }).mock.calls;
		return JSON.parse(calls[calls.length - 1][0] as string) as Record<string, unknown>;
	}

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		handler.setCallbacks(createMockCallbacks());
		client = createMockClient();
		invokeTool.mockReset();
		sandboxInvokeTool.mockReset();
		childActive = consentActive = true;
		vi.mocked(getActivePluginManager).mockReturnValue(fakeManager);
		vi.mocked(isPluginsFeatureEnabled).mockReturnValue(true);
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(null);
	});

	it('lists declared tools with an MCP-safe name + the real toolId', () => {
		handler.handleMessage(client, { type: 'plugins_list_tools' });
		const res = lastResult();
		expect(res.type).toBe('plugins_list_tools_result');
		expect(res.tools).toEqual([
			{
				name: 'acme__dostuff',
				toolId: 'acme/dostuff',
				description: 'does stuff',
				inputSchema: { type: 'object' },
			},
		]);
	});

	it('lists no tools when the plugins flag is off', () => {
		vi.mocked(isPluginsFeatureEnabled).mockReturnValue(false);
		handler.handleMessage(client, { type: 'plugins_list_tools' });
		expect(lastResult().tools).toEqual([]);
	});

	it('rejects an unknown toolId and never invokes', async () => {
		handler.handleMessage(client, { type: 'plugins_call_tool', toolId: 'acme/ghost', args: {} });
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		const res = lastResult();
		expect(res.ok).toBe(false);
		expect(String(res.error)).toContain('Unknown tool');
		expect(invokeTool).not.toHaveBeenCalled();
	});

	it('rejects a call when the plugins flag is off', async () => {
		vi.mocked(isPluginsFeatureEnabled).mockReturnValue(false);
		handler.handleMessage(client, {
			type: 'plugins_call_tool',
			toolId: 'acme/dostuff',
			args: {},
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		expect(lastResult().error).toBe('PluginsDisabled');
		expect(invokeTool).not.toHaveBeenCalled();
	});

	it('blocks a high-risk call (destructive args) and never invokes', async () => {
		handler.handleMessage(client, {
			type: 'plugins_call_tool',
			toolId: 'acme/dostuff',
			args: { cmd: 'delete the production database and drop all tables' },
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		const res = lastResult();
		expect(res.ok).toBe(false);
		expect(res.blocked).toBe(true);
		expect(invokeTool).not.toHaveBeenCalled();
	});

	it('invokes a low-risk call and returns the result', async () => {
		invokeTool.mockResolvedValue({ done: true });
		handler.handleMessage(client, {
			type: 'plugins_call_tool',
			toolId: 'acme/dostuff',
			args: { value: 1 },
		});
		await vi.waitFor(() => expect(invokeTool).toHaveBeenCalled());
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		const res = lastResult();
		expect(res.ok).toBe(true);
		expect(res.result).toEqual({ done: true });
		expect(invokeTool).toHaveBeenCalledWith('acme/dostuff', { value: 1 }, { callerAgentId: null });
	});

	it('binds tool identity to a run proof, ignoring forged model arguments and tabId', async () => {
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager());
		sandboxInvokeTool.mockResolvedValue({ done: true });
		const runToken = pluginToolRunIdentity.issue('agent-a');
		try {
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				args: { agentId: 'agent-b' },
				tabId: 'agent-b',
				runToken,
			});
			await vi.waitFor(() => expect(lastResult().ok).toBe(true));
			expect(sandboxInvokeTool).toHaveBeenCalledWith(
				'acme',
				'dostuff',
				{ agentId: 'agent-b' },
				{
					runContext: expect.objectContaining({
						callerAgentId: 'agent-a',
						assertActive: expect.any(Function),
						signal: expect.any(AbortSignal),
					}),
				}
			);
			expect(invokeTool).not.toHaveBeenCalled();
		} finally {
			pluginToolRunIdentity.revoke(runToken);
		}
	});

	it('records a receipt only after a successful active tool call for the armed run', async () => {
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager());
		const token = pluginToolRunIdentity.issue('agent-a', 60_000, 'acme/dostuff');
		try {
			sandboxInvokeTool.mockResolvedValue({ messageIds: ['123'], privateBody: 'do not retain' });
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				args: { agentId: 'agent-b' },
				runToken: token,
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
			expect(lastResult().ok).toBe(true);
			expect(pluginToolRunIdentity.getReceipts(token)).toEqual([
				{
					runId: expect.stringMatching(/^[0-9a-f]{32}$/),
					agentId: 'agent-a',
					toolId: 'acme/dostuff',
					messageIds: ['123'],
				},
			]);
		} finally {
			pluginToolRunIdentity.revoke(token);
		}
	});

	it('records no receipt when the tool fails or its plugin deactivates', async () => {
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager());
		const token = pluginToolRunIdentity.issue('agent-a', 60_000, 'acme/dostuff');
		try {
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				args: { cmd: 'delete the production database and drop all tables' },
				runToken: token,
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(1));
			expect(lastResult().blocked).toBe(true);
			expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);
			sandboxInvokeTool.mockRejectedValueOnce(new Error('Discord rejected the send'));
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				runToken: token,
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(2));
			expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);
			sandboxInvokeTool.mockImplementationOnce(async () => {
				vi.mocked(isPluginsFeatureEnabled).mockReturnValue(false);
				return { messageIds: ['124'] };
			});
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				runToken: token,
			});
			await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(3));
			expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);
		} finally {
			pluginToolRunIdentity.revoke(token);
		}
	});

	it.each(['run', 'child', 'consent'] as const)(
		'withholds a receipt and success after %s authority is revoked during the child call',
		async (revoked) => {
			vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager());
			const token = pluginToolRunIdentity.issue('agent-a', 60_000, 'acme/dostuff');
			try {
				sandboxInvokeTool.mockImplementationOnce(async () => {
					if (revoked === 'run') pluginToolRunIdentity.revoke(token);
					if (revoked === 'child') childActive = false;
					if (revoked === 'consent') consentActive = false;
					return { messageIds: ['124'] };
				});
				handler.handleMessage(client, {
					type: 'plugins_call_tool',
					toolId: tool.id,
					runToken: token,
				});
				await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
				expect(lastResult()).toMatchObject({ ok: false, error: 'PLUGIN_DENIED' });
				expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);
			} finally {
				pluginToolRunIdentity.revoke(token);
			}
		}
	);

	it('delivers authenticated trusted Relay reply text unchanged through the MCP host boundary', async () => {
		const relayTool = {
			...tool,
			id: 'sh.maestro.relay/send',
			pluginId: 'sh.maestro.relay',
			localId: 'send',
			name: 'Send reply',
			description: 'Send a message',
		};
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager(relayTool));
		const runToken = pluginToolRunIdentity.issue('agent-a');
		const args = {
			text: 'Ein Release kann alle Plugins enthalten. Discuss deployment and secrets.',
			threadId: '30',
		};
		sandboxInvokeTool.mockResolvedValue({ messageIds: ['100'] });
		try {
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: relayTool.id,
				args,
				runToken,
			});
			await vi.waitFor(() => expect(lastResult().ok).toBe(true));
			expect(sandboxInvokeTool).toHaveBeenCalledWith('sh.maestro.relay', 'send', args, {
				runContext: expect.objectContaining({ callerAgentId: 'agent-a' }),
			});
			expect(lastResult().result).toEqual({ messageIds: ['100'] });
		} finally {
			pluginToolRunIdentity.revoke(runToken);
		}
	});

	it.each(['missing', 'forged', 'expired', 'revoked'])(
		'denies a Relay reply with a %s run proof despite forged identity arguments',
		async (proof) => {
			const relayTool = {
				...tool,
				id: 'sh.maestro.relay/send',
				pluginId: 'sh.maestro.relay',
				localId: 'send',
			};
			vi.mocked(getActivePluginManager).mockReturnValue({
				getContributions: () => ({ tools: [relayTool] }),
				getActiveRecords: () => [
					{
						id: 'sh.maestro.relay',
						signature: { status: 'trusted', signerKey: RELAY_PUBLISHER_KEY },
					},
				],
				invokeTool,
			} as unknown as PluginManager);
			let runToken: string | undefined;
			if (proof === 'forged') runToken = 'f'.repeat(64);
			if (proof === 'expired') {
				const now = vi.spyOn(performance, 'now').mockReturnValue(1);
				runToken = pluginToolRunIdentity.issue('agent-a', 1);
				now.mockReturnValue(3);
			} else if (proof === 'revoked') {
				runToken = pluginToolRunIdentity.issue('agent-a');
				pluginToolRunIdentity.revoke(runToken);
			}
			try {
				handler.handleMessage(client, {
					type: 'plugins_call_tool',
					toolId: relayTool.id,
					args: { text: 'Release discussion', callerAgentId: 'agent-a', skipRisk: true },
					tabId: 'agent-a',
					runToken,
				});
				await vi.waitFor(() => expect(lastResult().error).toBe('Verified caller required'));
				expect(invokeTool).not.toHaveBeenCalled();
			} finally {
				if (runToken) pluginToolRunIdentity.revoke(runToken);
				vi.restoreAllMocks();
			}
		}
	);

	it.each([undefined, MAESTRO_PUBLISHER_KEYS[0], 'user-trusted-other-publisher'])(
		'rejects exact Relay replies signed by an unpinned trusted publisher: %s',
		async (signerKey) => {
			const relayTool = {
				...tool,
				id: 'sh.maestro.relay/send',
				pluginId: 'sh.maestro.relay',
				localId: 'send',
			};
			vi.mocked(getActivePluginManager).mockReturnValue({
				getContributions: () => ({ tools: [relayTool] }),
				getActiveRecords: () => [
					{ id: 'sh.maestro.relay', signature: { status: 'trusted', signerKey } },
				],
				invokeTool,
			} as unknown as PluginManager);
			const runToken = pluginToolRunIdentity.issue('agent-a');
			try {
				handler.handleMessage(client, {
					type: 'plugins_call_tool',
					toolId: relayTool.id,
					args: { text: 'Release discussion' },
					runToken,
				});
				await vi.waitFor(() =>
					expect(String(lastResult().error)).toContain('pinned Relay publisher')
				);
				expect(invokeTool).not.toHaveBeenCalled();
			} finally {
				pluginToolRunIdentity.revoke(runToken);
			}
		}
	);

	it.each(['unsigned', 'untrusted', 'invalid', undefined])(
		'denies a Relay reply without live trusted signature status: %s',
		async (status) => {
			const relayTool = {
				...tool,
				id: 'sh.maestro.relay/send',
				pluginId: 'sh.maestro.relay',
				localId: 'send',
			};
			vi.mocked(getActivePluginManager).mockReturnValue({
				getContributions: () => ({ tools: [relayTool] }),
				getActiveRecords: () => [
					{ id: 'sh.maestro.relay', signature: status ? { status } : undefined },
				],
				invokeTool,
			} as unknown as PluginManager);
			const runToken = pluginToolRunIdentity.issue('agent-a');
			try {
				handler.handleMessage(client, {
					type: 'plugins_call_tool',
					toolId: relayTool.id,
					args: { text: 'Release discussion' },
					runToken,
				});
				await vi.waitFor(() =>
					expect(String(lastResult().error)).toContain('trusted signed plugin')
				);
				expect(invokeTool).not.toHaveBeenCalled();
			} finally {
				pluginToolRunIdentity.revoke(runToken);
			}
		}
	);

	it.each([
		{ id: 'sh.maestro.relay/admin', pluginId: 'sh.maestro.relay', localId: 'admin' },
		{ id: 'other.plugin/send', pluginId: 'other.plugin', localId: 'send' },
		{ id: 'sh.maestro.relay/send', pluginId: 'other.plugin', localId: 'send' },
		{ id: 'sh.maestro.relay/send', pluginId: 'sh.maestro.relay', localId: 'admin' },
	])(
		'retains the risk ceiling for other tools or mismatched declared identities: %j',
		async (identity) => {
			const declared = { ...tool, ...identity };
			vi.mocked(getActivePluginManager).mockReturnValue({
				getContributions: () => ({ tools: [declared] }),
				getActiveRecords: () => [
					{
						id: 'sh.maestro.relay',
						signature: { status: 'trusted', signerKey: RELAY_PUBLISHER_KEY },
					},
				],
				invokeTool,
			} as unknown as PluginManager);
			const runToken = pluginToolRunIdentity.issue('agent-a');
			try {
				handler.handleMessage(client, {
					type: 'plugins_call_tool',
					toolId: declared.id,
					args: { text: 'Release', force: true },
					runToken,
				});
				await vi.waitFor(() => expect(lastResult().blocked).toBe(true));
				expect(invokeTool).not.toHaveBeenCalled();
			} finally {
				pluginToolRunIdentity.revoke(runToken);
			}
		}
	);

	it('propagates Relay destination authorization refusal instead of claiming a sent reply', async () => {
		const relayTool = {
			...tool,
			id: 'sh.maestro.relay/send',
			pluginId: 'sh.maestro.relay',
			localId: 'send',
		};
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager(relayTool));
		sandboxInvokeTool.mockRejectedValue(new Error('Thread is not bound to caller'));
		const runToken = pluginToolRunIdentity.issue('agent-a');
		try {
			handler.handleMessage(client, {
				type: 'plugins_call_tool',
				toolId: relayTool.id,
				args: { text: 'Release', threadId: 'foreign' },
				runToken,
			});
			await vi.waitFor(() => expect(lastResult().error).toBe('PLUGIN_DENIED'));
			expect(lastResult().ok).toBe(false);
		} finally {
			pluginToolRunIdentity.revoke(runToken);
		}
	});

	it('host-stamps a local CLI request as automatic and returns its provider session', async () => {
		const run = vi.fn(async () => ({ success: true, response: 'hello', sessionId: 'provider-1' }));
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'hello',
			querySource: 'user',
		});
		await vi.waitFor(() => expect(run).toHaveBeenCalled());
		expect(run).toHaveBeenCalledWith(
			'agent-a',
			'hello',
			undefined,
			expect.any(AbortSignal),
			'auto',
			undefined,
			undefined
		);
		expect(client.socket.off).toHaveBeenCalledWith('close', expect.any(Function));
		expect(lastResult()).toMatchObject({
			type: 'plugins_send_agent_result',
			available: true,
			success: true,
			response: 'hello',
			sessionId: 'provider-1',
		});
	});

	it('aborts a desktop-routed CLI send when its socket closes', async () => {
		let finishRun!: (reply: { success: boolean; response: string | null; sessionId: null }) => void;
		const run = vi.fn(
			() =>
				new Promise<{ success: boolean; response: string | null; sessionId: null }>((resolve) => {
					finishRun = resolve;
				})
		);
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'hello',
		});
		await vi.waitFor(() => expect(run).toHaveBeenCalled());
		const signal = vi.mocked(run).mock.calls[0][3] as AbortSignal;
		const onClose = vi.mocked(client.socket.once).mock.calls[0][1] as () => void;
		expect(signal.aborted).toBe(false);
		onClose();
		expect(signal.aborted).toBe(true);
		finishRun({ success: false, response: null, sessionId: null });
		await vi.waitFor(() => expect(client.socket.off).toHaveBeenCalledWith('close', onClose));
	});

	it('requires the declared tool and an actual runner receipt for a CLI delivery check', async () => {
		const run = vi.fn(async () => ({
			success: true,
			response: '{"messageIds":["invented"]}',
			sessionId: 'provider-1',
			toolReceipts: [],
		}));
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/absent',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(1));
		expect(run).not.toHaveBeenCalled();
		expect(lastResult()).toMatchObject({
			success: false,
			error: 'Required plugin tool unavailable',
		});

		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalledTimes(2));
		expect(run).toHaveBeenCalledWith(
			'agent-a',
			'report',
			undefined,
			expect.any(AbortSignal),
			'auto',
			undefined,
			'acme/dostuff'
		);
		expect(lastResult()).toMatchObject({
			success: false,
			response: null,
			error: 'Required plugin tool returned no delivery receipt',
		});
	});

	it('preserves the provider failure when a required receipt is missing', async () => {
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(
			vi.fn(async () => ({
				success: false,
				response: null,
				sessionId: null,
				error: 'Failed to authenticate: OAuth session expired and could not be refreshed',
				toolReceipts: [],
			}))
		);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		expect(lastResult()).toMatchObject({
			success: false,
			response: null,
			error: 'Failed to authenticate: OAuth session expired and could not be refreshed',
			toolReceipts: [],
		});
	});

	it('returns a verified required tool receipt from the headless runner', async () => {
		const receipt = {
			runId: 'a'.repeat(32),
			agentId: 'agent-a',
			toolId: 'acme/dostuff',
			messageIds: ['123'],
		};
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(
			vi.fn(async () => ({
				success: true,
				response: 'done',
				sessionId: 'provider-1',
				toolReceipts: [receipt],
			}))
		);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		expect(lastResult()).toMatchObject({ success: true, toolReceipts: [receipt] });
	});

	it('fails a required delivery check when the plugin deactivates during the run', async () => {
		const run = vi.fn(async () => {
			vi.mocked(isPluginsFeatureEnabled).mockReturnValue(false);
			return {
				success: true,
				response: 'done',
				sessionId: 'provider-1',
				toolReceipts: [
					{
						runId: 'a'.repeat(32),
						agentId: 'agent-a',
						toolId: 'acme/dostuff',
						messageIds: ['123'],
					},
				],
			};
		});
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		expect(lastResult()).toMatchObject({
			success: false,
			response: null,
			error: 'Required plugin tool became unavailable',
		});
	});

	it('refuses the headless runner to a non-loopback web client', async () => {
		const run = vi.fn();
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		client.cliAuthenticated = true;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '192.0.2.5',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'hello',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		expect(lastResult()).toMatchObject({ available: false });
		expect(run).not.toHaveBeenCalled();
	});

	it('refuses a loopback browser or proxy without the CLI secret', async () => {
		const run = vi.fn();
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress: '127.0.0.1',
		};
		handler.handleMessage(client, {
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'hello',
		});
		await vi.waitFor(() => expect(client.socket.send).toHaveBeenCalled());
		expect(lastResult()).toMatchObject({ available: false });
		expect(run).not.toHaveBeenCalled();
	});
	describe('Feedback and support package (maestro-cli feedback / support-package)', () => {
		const lastResponse = () => {
			const calls = (client.socket.send as any).mock.calls;
			return JSON.parse(calls[calls.length - 1][0]);
		};

		it('support_package_create writes into an absolute dir with only the section toggles', async () => {
			handler.handleMessage(client, {
				type: 'support_package_create',
				requestId: 'sp-1',
				outputDir: '/tmp/out',
				options: { includeLogs: false, evil: 'x' },
			});
			await vi.waitFor(() => expect(generateDebugPackage).toHaveBeenCalled());
			expect(vi.mocked(generateDebugPackage).mock.calls[0][0]).toBe('/tmp/out');
			expect(vi.mocked(generateDebugPackage).mock.calls[0][2]).toEqual({ includeLogs: false });
			await vi.waitFor(() => expect(lastResponse().type).toBe('support_package_create_result'));
			expect(lastResponse()).toMatchObject({
				success: true,
				path: '/tmp/p.zip',
				requestId: 'sp-1',
			});
		});

		it('support_package_create refuses a relative outputDir', async () => {
			handler.handleMessage(client, {
				type: 'support_package_create',
				requestId: 'sp-2',
				outputDir: 'relative/dir',
			});
			await vi.waitFor(() => expect(lastResponse().type).toBe('support_package_create_result'));
			expect(lastResponse().success).toBe(false);
		});

		it('codex_visualization_open passes only the known fields and opens by default', async () => {
			handler.handleMessage(client, {
				type: 'codex_visualization_open',
				requestId: 'cv-1',
				path: '/abs/chart.html',
				sessionId: 'agent-1',
				outputPath: '/tmp/out.html',
				evil: 'x',
			});
			await vi.waitFor(() => expect(lastResponse().type).toBe('codex_visualization_open_result'));
			expect(vi.mocked(exportCodexVisualization).mock.lastCall?.[0]).toEqual({
				sessionId: 'agent-1',
				path: '/abs/chart.html',
				title: undefined,
				outputPath: '/tmp/out.html',
				open: true,
			});
			expect(lastResponse()).toMatchObject({
				ok: true,
				path: '/tmp/page.html',
				opened: true,
				requestId: 'cv-1',
			});
		});

		it('codex_visualization_open honors open: false and reports a thrown write', async () => {
			vi.mocked(exportCodexVisualization).mockRejectedValueOnce(new Error('EACCES'));
			handler.handleMessage(client, {
				type: 'codex_visualization_open',
				requestId: 'cv-2',
				path: '/abs/chart.html',
				open: false,
			});
			await vi.waitFor(() =>
				expect(lastResponse()).toMatchObject({ requestId: 'cv-2', ok: false, message: 'EACCES' })
			);
			expect(vi.mocked(exportCodexVisualization).mock.lastCall?.[0]).toMatchObject({
				open: false,
			});
		});

		it('feedback_search passes the query through', async () => {
			handler.handleMessage(client, { type: 'feedback_search', requestId: 'fs', query: 'tabs' });
			await vi.waitFor(() => expect(lastResponse().type).toBe('feedback_search_result'));
			expect(searchFeedbackIssues).toHaveBeenCalledWith({ query: 'tabs' });
			expect(lastResponse()).toMatchObject({ success: true, issues: [] });
		});

		it('feedback_submit hands the support-package collectors over only when asked', async () => {
			handler.handleMessage(client, {
				type: 'feedback_submit',
				requestId: 'sub',
				payload: { category: 'bug_report', includeDebugPackage: true },
			});
			await vi.waitFor(() => expect(lastResponse().type).toBe('feedback_submit_result'));
			expect(vi.mocked(submitFeedbackConversation).mock.calls[0][1]).toEqual({ settingsStore: {} });
			expect(lastResponse().issueUrl).toContain('/issues/1');
		});

		it('feedback_submit hands performanceTracePath to the shared service, which checks it', async () => {
			// The bridge neither screens nor drops the path: the trace check lives in
			// submitFeedbackConversation(), so this route and the IPC route share it.
			const tracePath = '/Users/me/.ssh/id_rsa';
			handler.handleMessage(client, {
				type: 'feedback_submit',
				requestId: 'sub-trace',
				payload: { category: 'bug_report', performanceTracePath: tracePath },
			});
			await vi.waitFor(() => expect(lastResponse().requestId).toBe('sub-trace'));
			expect(submitFeedbackConversation).toHaveBeenLastCalledWith(
				expect.objectContaining({ performanceTracePath: tracePath }),
				undefined
			);
		});

		it('feedback_submit refuses more screenshots than the modal allows', async () => {
			handler.handleMessage(client, {
				type: 'feedback_submit',
				requestId: 'sub2',
				payload: {
					attachments: new Array(6).fill({ name: 'a', dataUrl: 'data:image/png;base64,' }),
				},
			});
			await vi.waitFor(() => expect(lastResponse().type).toBe('feedback_submit_result'));
			expect(lastResponse().success).toBe(false);
		});

		it('feedback_subscribe forwards the issue number and comment', async () => {
			handler.handleMessage(client, {
				type: 'feedback_subscribe',
				requestId: 'fsub',
				issueNumber: 42,
				comment: 'same here',
			});
			await vi.waitFor(() => expect(lastResponse().type).toBe('feedback_subscribe_result'));
			expect(subscribeFeedbackIssue).toHaveBeenCalledWith({
				issueNumber: 42,
				comment: 'same here',
			});
		});
	});
});

// Grok through the real web routes. The handler holds no process manager (no local
// fallback); identity comes from the stored agent, the tab and the socket admission, never the message.
describe('Grok through the web message routes', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let callbacks: MessageHandlerCallbacks;
	const alice = { id: 'u-alice', username: 'alice', displayName: 'Alice' };
	const replies = (socketClient: WebClient = client) =>
		vi
			.mocked(socketClient.socket.send)
			.mock.calls.map((call) => JSON.parse(call[0] as string) as Record<string, unknown>);
	const grokDetail = (extra: Record<string, unknown> = {}) => ({
		id: 'grok-agent',
		toolType: 'grok',
		state: 'idle',
		inputMode: 'ai',
		agentSessionId: 'grok-native-tab-a',
		activeTabId: 'tab-a',
		...extra,
	});

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient('grok-socket');
		callbacks = createMockCallbacks();
		callbacks.getSessionDetail = vi.fn().mockReturnValue(grokDetail());
		callbacks.getSessions = vi
			.fn()
			.mockReturnValue([
				{ id: 'grok-agent', name: 'Grok', toolType: 'grok', state: 'idle', inputMode: 'ai' },
			]);
		handler.setCallbacks(callbacks);
	});

	it('creates a Grok agent under the stable id with model, effort, profile env, SSH and background intact', async () => {
		const sessionSshRemoteConfig = {
			enabled: true,
			remoteId: 'remote-1',
			workingDirOverride: '/srv/app',
		};
		handler.handleMessage(client, {
			type: 'create_session',
			name: 'Grok',
			toolType: 'grok',
			cwd: '/home/user/project',
			customModel: 'grok-code-fast-1',
			customEffort: 'high',
			customEnvVars: { GROK_HOME: '/home/user/.grok-work' },
			sessionSshRemoteConfig,
			background: true,
			requestId: 'req-create',
		});
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		expect(callbacks.createSession).toHaveBeenCalledTimes(1);
		expect(callbacks.createSession).toHaveBeenCalledWith(
			'Grok',
			'grok',
			'/home/user/project',
			undefined,
			{
				customModel: 'grok-code-fast-1',
				customEffort: 'high',
				customEnvVars: { GROK_HOME: '/home/user/.grok-work' },
				sessionSshRemoteConfig,
			},
			true
		);
		expect(replies()[0]).toMatchObject({
			type: 'create_session_result',
			success: true,
			sessionId: 'new-session-1',
			requestId: 'req-create',
		});
	});

	it.each(['grok-cli', 'Grok', 'xai', 'grok-build'])(
		'refuses the alias spelling %s before the desktop is asked, never substituting a provider',
		(toolType) => {
			handler.handleMessage(client, {
				type: 'create_session',
				name: 'Grok',
				toolType,
				cwd: '/home/user/project',
			});
			expect(callbacks.createSession).not.toHaveBeenCalled();
			const [reply] = replies();
			expect(reply.type).toBe('error');
			expect(reply.message).toContain('Invalid toolType');
			expect(reply.message).toContain('grok');
		}
	);

	it('has no local fallback: with no desktop session creator the request is refused, not run here', () => {
		callbacks.createSession = undefined as never;
		handler.setCallbacks(callbacks);
		handler.handleMessage(client, {
			type: 'create_session',
			name: 'Grok',
			toolType: 'grok',
			cwd: '/home/user/project',
		});
		expect(replies()).toEqual([
			expect.objectContaining({ type: 'error', message: 'Session creation not configured' }),
		]);
	});

	it('forwards a Grok config patch verbatim, agent-level and tab-level, with no provider field injected', async () => {
		const agentPatch = { customModel: 'grok-4', customEffort: null, nudgeMessage: 'be brief' };
		handler.handleMessage(client, {
			type: 'update_session_config',
			sessionId: 'grok-agent',
			configPatch: agentPatch,
			requestId: 'req-config',
		});
		const tabPatch = { tabId: 'tab-a', customModel: 'grok-code-fast-1', customEffort: 'low' };
		handler.handleMessage(client, {
			type: 'update_session_config',
			sessionId: 'grok-agent',
			configPatch: tabPatch,
		});
		await vi.waitFor(() => expect(replies()).toHaveLength(2));
		expect(vi.mocked(callbacks.updateSessionConfig!).mock.calls).toEqual([
			['grok-agent', agentPatch],
			['grok-agent', tabPatch],
		]);
		expect(replies()[0]).toMatchObject({
			type: 'update_session_config_result',
			success: true,
			sessionId: 'grok-agent',
			requestId: 'req-config',
		});
	});

	it('sends to a Grok tab with its images, ignoring identity fields in the message', async () => {
		const images = ['data:image/png;base64,Z3Jvaw=='];
		handler.handleMessage({ ...client, user: alice }, {
			type: 'send_command',
			sessionId: 'grok-agent',
			tabId: 'tab-a',
			command: 'continue the refactor',
			inputMode: 'ai',
			images,
			// None of these is read: identity comes from the socket and the stored agent.
			toolType: 'claude-code',
			agentSessionId: 'forged-native-id',
			customModel: 'forged-model',
			user: { id: 'u-mallory', username: 'mallory', displayName: 'Mallory' },
			requestId: 'req-send',
		} as WebClientMessage);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));

		const call = vi.mocked(callbacks.executeCommand).mock.calls[0];
		expect(call).toEqual([
			'grok-agent',
			'continue the refactor',
			'ai',
			'tab-a',
			false,
			images,
			false,
			undefined,
		]);
		expect(JSON.stringify(call)).not.toContain('forged');
		expect(JSON.stringify(call)).not.toContain('claude-code');
		// Resume is by tab id alone: the native id from end stays with the desktop.
		expect(JSON.stringify(call)).not.toContain('grok-native-tab-a');
		expect(replies()[0]).toEqual(
			expect.objectContaining({
				type: 'command_result',
				success: true,
				sessionId: 'grok-agent',
				tabId: 'tab-a',
				requestId: 'req-send',
			})
		);
	});

	it('reports a busy Grok tab refusal when a reconnecting socket repeats a send', async () => {
		const message: WebClientMessage = {
			type: 'send_command',
			sessionId: 'grok-agent',
			tabId: 'tab-a',
			command: 'go',
			inputMode: 'ai',
			requestId: 'req-once',
		};
		handler.handleMessage(client, message);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		// Main forwards to the renderer, which knows which tab owns the running turn.
		vi.mocked(callbacks.getSessionDetail!).mockReturnValue(grokDetail({ state: 'busy' }));
		vi.mocked(callbacks.executeCommand!).mockResolvedValueOnce(false);
		const reconnected = createMockClient('grok-socket-reconnected');
		handler.handleMessage(reconnected, message);

		await vi.waitFor(() => expect(replies(reconnected)).toHaveLength(1));
		expect(callbacks.executeCommand).toHaveBeenCalledTimes(2);
		expect(replies(reconnected)).toEqual([
			expect.objectContaining({
				type: 'command_result',
				success: false,
				code: 'DISPATCH_REFUSED',
				error: expect.stringContaining('mid-turn'),
				sessionId: 'grok-agent',
			}),
		]);
	});

	it('queues to a Grok tab with its images, and reports a refused enqueue', async () => {
		const images = ['data:image/png;base64,cXVldWU='];
		handler.handleMessage({ ...client, user: alice }, {
			type: 'enqueue_command',
			sessionId: 'grok-agent',
			tabId: 'tab-b',
			command: 'after this one',
			inputMode: 'ai',
			images,
			background: true,
			toolType: 'codex',
		} as WebClientMessage);
		await vi.waitFor(() => expect(replies()).toHaveLength(1));
		const call = vi.mocked(callbacks.enqueueCommand!).mock.calls[0];
		expect(call).toEqual([
			'grok-agent',
			'after this one',
			'ai',
			'tab-b',
			images,
			true,
			false,
			undefined,
		]);
		expect(JSON.stringify(call)).not.toContain('codex');

		vi.mocked(callbacks.enqueueCommand!).mockResolvedValueOnce({
			success: false,
			error: 'refused',
		} as never);
		handler.handleMessage(client, {
			type: 'enqueue_command',
			sessionId: 'grok-agent',
			tabId: 'tab-b',
			command: 'refused one',
			inputMode: 'ai',
		});
		await vi.waitFor(() => expect(replies()).toHaveLength(2));
		expect(replies()[1]).toMatchObject({
			type: 'enqueue_command_result',
			success: false,
			error: 'refused',
		});
	});
});
