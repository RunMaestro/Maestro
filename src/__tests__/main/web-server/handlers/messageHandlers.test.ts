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

const storedSettings = vi.hoisted(() => ({
	value: undefined as Record<string, unknown> | undefined,
}));
vi.mock('../../../../main/stores/getters', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../../main/stores/getters')>();
	return {
		...actual,
		getSettingsStore: () =>
			storedSettings.value
				? { get: (key: string) => storedSettings.value?.[key] }
				: actual.getSettingsStore(),
	};
});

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
import {
	getAutoRunStateTracker,
	resetAutoRunStateTracker,
} from '../../../../main/autorun/autorun-state-tracker';
import {
	initAutoRunLaunchQueue,
	resetAutoRunLaunchQueue,
} from '../../../../main/autorun/autorun-launch-queue';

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
const mockRecordActivityCounter = vi.fn();
vi.mock('../../../../main/stats/record-activity', () => ({
	recordActivityCounter: (...args: unknown[]) => mockRecordActivityCounter(...args),
}));

vi.mock('../../../../main/codex-visualization', () => ({
	exportCodexVisualization: vi.fn().mockResolvedValue({
		ok: true,
		path: '/tmp/page.html',
		opened: true,
	}),
}));
import { exportCodexVisualization } from '../../../../main/codex-visualization';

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
		executeCommand: vi.fn().mockResolvedValue({ accepted: true }),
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
		starTab: vi.fn().mockResolvedValue({ success: true }),
		reorderTab: vi.fn().mockResolvedValue({ success: true, fromIndex: 2, toIndex: 0 }),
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
		getSessionHistory: vi.fn().mockResolvedValue(null),
		getStoredSessionHistory: vi.fn().mockReturnValue(null),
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

	const lastReply = (target: WebClient = client): Record<string, any> => {
		const calls = vi.mocked(target.socket.send).mock.calls;
		return JSON.parse(String(calls[calls.length - 1][0]));
	};

	const sendSync = (message: Record<string, unknown>, target: WebClient = client) => {
		handler.handleMessage(target, message as WebClientMessage);
		return lastReply(target);
	};

	const sendAndAwaitReply = async (
		message: Record<string, unknown>,
		target: WebClient = client
	) => {
		const before = vi.mocked(target.socket.send).mock.calls.length;
		handler.handleMessage(target, message as WebClientMessage);
		await vi.waitFor(() =>
			expect(vi.mocked(target.socket.send).mock.calls.length).toBeGreaterThan(before)
		);
		return lastReply(target);
	};

	const sendWithBareHandler = (
		message: Record<string, unknown>,
		partial: Partial<MessageHandlerCallbacks> = {}
	) => {
		const bare = new WebSocketMessageHandler();
		bare.setCallbacks(partial);
		bare.handleMessage(client, message as WebClientMessage);
		return lastReply();
	};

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
			const server = {
				registerCallbacks: (partial: Partial<MessageHandlerCallbacks>) => {
					Object.assign(callbacks, partial);
				},
			} as unknown as WebServer;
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

	describe('requestId on error replies (#2465)', () => {
		const replies = () =>
			vi.mocked(client.socket.send).mock.calls.map(([frame]) => JSON.parse(frame as string));

		it('echoes the requestId when a handler refuses the request', () => {
			handler.handleMessage(client, { type: 'refresh_auto_run_docs', requestId: 'req-1' });

			expect(replies()).toEqual([
				expect.objectContaining({
					type: 'error',
					message: 'Missing sessionId',
					requestId: 'req-1',
				}),
			]);
		});

		it('sends no requestId when the message had none', () => {
			handler.handleMessage(client, { type: 'refresh_auto_run_docs' });

			expect(replies()[0].type).toBe('error');
			expect(replies()[0]).not.toHaveProperty('requestId');
		});

		it('keeps overlapping async failures matched to their own requests', async () => {
			let failRefresh!: (error: Error) => void;
			vi.mocked(callbacks.refreshAutoRunDocs).mockReturnValue(
				new Promise((_, reject) => {
					failRefresh = reject;
				})
			);
			vi.mocked(callbacks.resetAutoRunDocTasks).mockRejectedValue(new Error('disk full'));

			handler.handleMessage(client, {
				type: 'refresh_auto_run_docs',
				requestId: 'slow',
				sessionId: 'session-1',
			});
			handler.handleMessage(client, {
				type: 'reset_auto_run_doc_tasks',
				requestId: 'fast',
				sessionId: 'session-1',
				filename: 'step-1',
			});
			await vi.waitFor(() => expect(replies()).toHaveLength(1), { interval: 5 });
			failRefresh(new Error('gone'));
			await vi.waitFor(() => expect(replies()).toHaveLength(2), { interval: 5 });

			expect(replies()).toEqual([
				expect.objectContaining({
					type: 'error',
					message: 'Failed to reset auto-run doc tasks: disk full',
					requestId: 'fast',
				}),
				expect.objectContaining({
					type: 'error',
					message: 'Failed to refresh auto-run docs: gone',
					requestId: 'slow',
				}),
			]);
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
		const img1 = ['data:image/png;base64,abc'];
		const img2 = ['data:image/png;base64,abc', 'data:image/png;base64,def'];

		it.each([
			[
				'should forward AI command to desktop',
				undefined,
				{ command: 'Hello Claude!', inputMode: 'ai' },
				['session-1', 'Hello Claude!', 'ai', undefined, false, undefined, false, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'forwards a dispatch --routing to executeCommand',
				undefined,
				{ command: 'check with @Backend first', inputMode: 'ai', mentionRouting: 'consult-first' },
				[
					'session-1',
					'check with @Backend first',
					'ai',
					undefined,
					false,
					undefined,
					false,
					'consult-first',
				],
				{ type: 'command_result', success: true },
			],
			[
				'should forward terminal command to desktop',
				undefined,
				{ command: 'ls -la', inputMode: 'terminal' },
				['session-1', 'ls -la', 'terminal', undefined, false, undefined, false, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'forwards to the renderer while the agent is busy - the busy guard is per tab',
				{ state: 'busy', inputMode: 'ai' },
				{ command: 'parallel turn', inputMode: 'ai', tabId: 'idle-tab' },
				['session-1', 'parallel turn', 'ai', 'idle-tab', false, undefined, false, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'forwards an explicit tabId to the executeCommand callback and echoes it in command_result',
				undefined,
				{ command: 'Hello', inputMode: 'ai', tabId: 'tab-explicit' },
				['session-1', 'Hello', 'ai', 'tab-explicit', false, undefined, false, undefined],
				{ type: 'command_result', tabId: 'tab-explicit' },
			],
			[
				'accepts image-only sends in AI mode (no command, images present)',
				undefined,
				{ inputMode: 'ai', images: img1 },
				['session-1', '', 'ai', undefined, false, img1, false, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'forwards pasted images so the renderer can attach them to the prompt',
				undefined,
				{ command: 'look at this', inputMode: 'ai', images: img2 },
				['session-1', 'look at this', 'ai', undefined, false, img2, false, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'should bypass busy guard and forward command when force=true',
				{ state: 'busy', inputMode: 'ai' },
				{ command: 'concurrent write', inputMode: 'ai', force: true },
				['session-1', 'concurrent write', 'ai', undefined, true, undefined, false, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'forwards background=true to executeCommand (dispatch backgrounds by default)',
				undefined,
				{ command: 'quietly', inputMode: 'ai', background: true },
				['session-1', 'quietly', 'ai', undefined, false, undefined, true, undefined],
				{ type: 'command_result', success: true },
			],
			[
				'reads a non-boolean background as no preference on send_command',
				undefined,
				{ command: 'hello', inputMode: 'ai', background: 'yes' },
				['session-1', 'hello', 'ai', undefined, false, undefined, false, undefined],
				{ type: 'command_result', success: true },
			],
		] as const)('%s', async (_label, sessionDetail, fields, expectedArgs, expectedReply) => {
			if (sessionDetail) (callbacks.getSessionDetail as any).mockReturnValue(sessionDetail);

			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				...fields,
			});

			expect(callbacks.executeCommand).toHaveBeenCalledWith(...expectedArgs);
			expect(response).toMatchObject(expectedReply);
		});

		it('refuses an unknown routing instead of sending on the wording', () => {
			const response = sendSync({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'hi @Backend',
				inputMode: 'ai',
				mentionRouting: 'sideways',
			});

			expect(callbacks.executeCommand).not.toHaveBeenCalled();
			expect(response).toMatchObject({
				type: 'command_result',
				success: false,
				code: 'INVALID_OPTIONS',
			});
			expect(response.error).toContain('Unknown mention routing');
		});

		it('marks a delivered CLI dispatch in the calling agent transcript', async () => {
			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'Take care of the advisory bug',
				inputMode: 'ai',
				tabId: 'target-tab',
				fromSessionId: 'caller-1',
				fromTabId: 'caller-tab',
			});

			expect(callbacks.noteAgentDelegation).toHaveBeenCalledWith({
				kind: 'dispatch',
				fromSessionId: 'caller-1',
				fromTabId: 'caller-tab',
				targetSessionId: 'session-1',
				targetTabId: 'target-tab',
				prompt: 'Take care of the advisory bug',
			});
			expect(mockRecordActivityCounter).toHaveBeenCalledWith('dispatches');
			expect(response.success).toBe(true);
		});

		it('does not mark a dispatch the renderer rejected, or one with no caller', async () => {
			mockRecordActivityCounter.mockClear();
			(callbacks.executeCommand as any).mockResolvedValueOnce({ accepted: false });
			await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'rejected',
				inputMode: 'ai',
				fromSessionId: 'caller-1',
			});
			await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'typed by a human',
				inputMode: 'ai',
			});

			expect(callbacks.noteAgentDelegation).not.toHaveBeenCalled();
			expect(mockRecordActivityCounter).not.toHaveBeenCalledWith('dispatches');
		});

		it('does not mark an agent dispatching into its own conversation', async () => {
			mockRecordActivityCounter.mockClear();
			await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'loop',
				inputMode: 'ai',
				fromSessionId: 'session-1',
				fromTabId: 'tab-a',
			});
			expect(callbacks.noteAgentDelegation).not.toHaveBeenCalled();
			expect(mockRecordActivityCounter).not.toHaveBeenCalledWith('dispatches');
		});

		it.each([
			['last-message-changed', 'LAST_MESSAGE_CHANGED', 'moved on'],
			['host-cannot-guard', 'UNSUPPORTED', 'is hosted'],
			[
				'host-refused:The host has no such agent.',
				'DISPATCH_REFUSED',
				'Nothing was sent: The host has no such agent.',
			],
			['busy', 'DISPATCH_REFUSED', 'mid-turn'],
		])('answers a guarded send refused as %s with %s', async (reason, code, says) => {
			(callbacks.executeCommand as any).mockResolvedValueOnce({ accepted: false, reason });

			const response = await sendAndAwaitReply({
				type: 'send_command_if_last_message',
				sessionId: 'session-1',
				tabId: 'tab-1',
				command: 'Yes, do it',
				inputMode: 'ai',
				ifLastMessageId: 'log-9',
				requestId: 'req-guard',
			});

			expect(callbacks.executeCommand).toHaveBeenCalledWith(
				'session-1',
				'Yes, do it',
				'ai',
				'tab-1',
				false,
				undefined,
				false,
				undefined,
				undefined,
				undefined,
				'log-9'
			);
			expect(response).toMatchObject({
				type: 'command_result',
				success: false,
				code,
				error: expect.stringContaining(says),
				requestId: 'req-guard',
			});
		});

		it('never delivers a guarded send that names no message', () => {
			const response = sendSync({
				type: 'send_command_if_last_message',
				sessionId: 'session-1',
				tabId: 'tab-1',
				command: 'Yes, do it',
				inputMode: 'ai',
			});

			expect(callbacks.executeCommand).not.toHaveBeenCalled();
			expect(response).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
		});

		it('answers a renderer refusal as a command_result error the caller can match', async () => {
			(callbacks.executeCommand as any).mockResolvedValue({ accepted: false });

			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
				inputMode: 'ai',
				tabId: 'busy-tab',
				requestId: 'req-1',
			});

			expect(response).toMatchObject({
				type: 'command_result',
				success: false,
				code: 'DISPATCH_REFUSED',
				tabId: 'busy-tab',
				requestId: 'req-1',
			});
			expect(response.error).toContain('mid-turn');
		});

		it('answers a command a hosted agent host queued as a queued command_result with its item', async () => {
			(callbacks.executeCommand as any).mockResolvedValue({
				accepted: true,
				queued: { itemId: 'q-7', queuePosition: 2 },
			});

			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
				inputMode: 'ai',
				tabId: 'busy-tab',
				force: true,
				requestId: 'req-1',
			});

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
			(callbacks.getSessionDetail as any).mockReturnValue({
				state: 'idle',
				inputMode: 'ai',
				activeTabId: 'tab-active-77',
			});

			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'Hello',
				inputMode: 'ai',
			});

			expect(response).toMatchObject({ type: 'command_result', success: true });
			expect(response.tabId).toBeUndefined();
		});

		it('should reject command when session not found', () => {
			(callbacks.getSessionDetail as any).mockReturnValue(null);

			const response = sendSync({
				type: 'send_command',
				sessionId: 'nonexistent',
				command: 'test',
				requestId: 'req-2',
			});

			expect(response).toMatchObject({
				type: 'command_result',
				success: false,
				code: 'SESSION_NOT_FOUND',
				requestId: 'req-2',
			});
			expect(response.error).toContain('not found');
		});

		it.each([
			['rejects send with neither command nor images', { sessionId: 'session-1', inputMode: 'ai' }],
			['should reject command with missing sessionId', { command: 'test' }],
			['should reject command with missing command', { sessionId: 'session-1' }],
		] as const)('%s', (_label, fields) => {
			const response = sendSync({ type: 'send_command', ...fields });

			expect(response).toMatchObject({ type: 'command_result', success: false });
			expect(callbacks.executeCommand).not.toHaveBeenCalled();
		});

		it('answers a failed send_command with one frame carrying its requestId', async () => {
			(callbacks.executeCommand as any).mockRejectedValue(new Error('Execution failed'));

			handler.handleMessage(client, {
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
				requestId: 'req-1',
			});

			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			await new Promise((resolve) => setTimeout(resolve, 0));

			// The CLI client matches by requestId first. A second frame with the same id
			// would reject the wrong pending request, so exactly one may carry it.
			const frames = (client.socket.send as any).mock.calls.map((c: any[]) => JSON.parse(c[0]));
			expect(frames.filter((f: any) => f.requestId === 'req-1')).toHaveLength(1);
			expect(frames.find((f: any) => f.requestId === 'req-1')).toMatchObject({
				type: 'command_result',
				success: false,
			});
		});

		it('should handle command execution failure', async () => {
			(callbacks.executeCommand as any).mockRejectedValue(new Error('Execution failed'));

			const lastResponse = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'test',
			});

			expect(lastResponse).toMatchObject({ type: 'command_result', success: false });
			expect(lastResponse.error).toContain('Execution failed');
		});
	});

	describe('Switch Mode (Web → Desktop)', () => {
		it.each([
			['AI', 'ai'],
			['terminal', 'terminal'],
		] as const)('should forward mode switch to %s', async (_label, mode) => {
			const response = await sendAndAwaitReply({
				type: 'switch_mode',
				sessionId: 'session-1',
				mode,
			});

			expect(callbacks.switchMode).toHaveBeenCalledWith('session-1', mode, false);
			expect(response).toMatchObject({ type: 'mode_switch_result', success: true, mode });
		});

		it.each([
			['missing sessionId', { mode: 'ai' }],
			['missing mode', { sessionId: 'session-1' }],
		] as const)('should reject mode switch with %s', (_label, fields) => {
			const response = sendSync({ type: 'switch_mode', ...fields });

			expect(response.type).toBe('error');
			expect(callbacks.switchMode).not.toHaveBeenCalled();
		});
	});

	describe('Interrupt Turn (maestro-cli interrupt)', () => {
		it('stops the whole agent when no tab is named and echoes the requestId', async () => {
			const reply = await sendAndAwaitReply({
				type: 'interrupt_turn',
				sessionId: 'session-1',
				requestId: 'req-1',
			});

			expect(callbacks.interruptSession).toHaveBeenCalledWith('session-1', undefined);
			expect(reply).toMatchObject({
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
			await sendAndAwaitReply({
				type: 'interrupt_turn',
				sessionId: 'session-1',
				tabId: 'tab-2',
				requestId: 'req-2',
			});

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
			const reply = await sendAndAwaitReply({ type: 'interrupt_turn', sessionId: 'session-1' });

			expect(reply).toMatchObject({ success: true, wasBusy: false });
		});

		it('rejects a missing sessionId without calling the desktop', () => {
			const reply = sendSync({ type: 'interrupt_turn', requestId: 'req-3' });

			expect(reply).toMatchObject({
				type: 'interrupt_turn_result',
				success: false,
				error: 'Missing sessionId',
				requestId: 'req-3',
			});
			expect(callbacks.interruptSession).not.toHaveBeenCalled();
		});

		it('answers RENDERER_UNAVAILABLE when no desktop callback is wired', () => {
			const reply = sendWithBareHandler({ type: 'interrupt_turn', sessionId: 'session-1' }, {
				...createMockCallbacks(),
				interruptSession: undefined,
			} as any);

			expect(reply).toMatchObject({
				type: 'interrupt_turn_result',
				success: false,
				code: 'RENDERER_UNAVAILABLE',
			});
		});

		it('reports a thrown callback as an error frame', async () => {
			(callbacks.interruptSession as any).mockRejectedValueOnce(new Error('bridge down'));
			const reply = await sendAndAwaitReply({ type: 'interrupt_turn', sessionId: 'session-1' });

			expect(reply).toMatchObject({
				type: 'error',
				message: expect.stringContaining('bridge down'),
			});
		});
	});

	describe('Select Session (Web → Desktop)', () => {
		it('should forward session selection to desktop', async () => {
			const response = await sendAndAwaitReply({ type: 'select_session', sessionId: 'session-2' });

			expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', undefined, undefined);
			expect(response).toMatchObject({ type: 'select_session_result', success: true });
		});

		it('should forward session selection with tabId', async () => {
			await sendAndAwaitReply({
				type: 'select_session',
				sessionId: 'session-2',
				tabId: 'tab-5',
			});

			expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', 'tab-5', undefined);
		});

		it('should reject session selection with missing sessionId', () => {
			const response = sendSync({ type: 'select_session' });

			expect(response.type).toBe('error');
			expect(callbacks.selectSession).not.toHaveBeenCalled();
		});
	});

	describe('Select Tab (Web → Desktop)', () => {
		it('should forward tab selection to desktop', async () => {
			const response = await sendAndAwaitReply({
				type: 'select_tab',
				sessionId: 'session-1',
				tabId: 'tab-2',
			});

			expect(callbacks.selectTab).toHaveBeenCalledWith('session-1', 'tab-2');
			expect(response).toMatchObject({
				type: 'select_tab_result',
				success: true,
				tabId: 'tab-2',
			});
		});

		it.each([
			['missing sessionId', { tabId: 'tab-2' }],
			['missing tabId', { sessionId: 'session-1' }],
		] as const)('should reject tab selection with %s', (_label, fields) => {
			const response = sendSync({ type: 'select_tab', ...fields });

			expect(response.type).toBe('error');
			expect(callbacks.selectTab).not.toHaveBeenCalled();
		});

		it('should handle tab selection failure', async () => {
			(callbacks.selectTab as any).mockRejectedValue(new Error('Tab not found'));

			const lastResponse = await sendAndAwaitReply({
				type: 'select_tab',
				sessionId: 'session-1',
				tabId: 'nonexistent',
			});

			expect(lastResponse.type).toBe('error');
			expect(lastResponse.message).toContain('Tab not found');
		});
	});

	describe('New Tab (Web → Desktop)', () => {
		it('should create new tab and return tabId', async () => {
			const response = await sendAndAwaitReply({ type: 'new_tab', sessionId: 'session-1' });

			expect(callbacks.newTab).toHaveBeenCalledWith('session-1', false);
			expect(response).toMatchObject({
				type: 'new_tab_result',
				success: true,
				tabId: 'new-tab-123',
				background: false,
			});
		});

		it('creates the tab in the background when asked', async () => {
			await sendAndAwaitReply({ type: 'new_tab', sessionId: 'session-1', background: true });

			expect(callbacks.newTab).toHaveBeenCalledWith('session-1', true);
		});

		it('asks for the tab under the id a Federation client sent, and ignores one that is not an id (R15)', async () => {
			await sendAndAwaitReply({
				type: 'new_tab',
				sessionId: 'session-1',
				background: true,
				tabId: 'drawn-here-1',
			});
			expect(callbacks.newTab).toHaveBeenCalledWith('session-1', true, 'drawn-here-1');
			(callbacks.newTab as any).mockClear();
			await sendAndAwaitReply({
				type: 'new_tab',
				sessionId: 'session-1',
				tabId: '../not an id',
			});
			expect(callbacks.newTab).toHaveBeenCalledWith('session-1', false);
		});

		it('should reject new tab with missing sessionId', () => {
			const response = sendSync({ type: 'new_tab' });

			expect(response.type).toBe('error');
			expect(callbacks.newTab).not.toHaveBeenCalled();
		});

		it('should handle new tab creation failure', async () => {
			(callbacks.newTab as any).mockResolvedValue(null);

			const response = await sendAndAwaitReply({ type: 'new_tab', sessionId: 'session-1' });

			expect(response).toMatchObject({ type: 'new_tab_result', success: false });
			// The caller shows why, not a bare refusal (a hosted agent's client, `maestro-cli tab`).
			expect(response.error).toMatch(/window that holds this agent did not open the tab/);
		});
	});

	describe('Close Tab (Web → Desktop)', () => {
		it('should close tab on desktop', async () => {
			const response = await sendAndAwaitReply({
				type: 'close_tab',
				sessionId: 'session-1',
				tabId: 'tab-to-close',
			});

			expect(callbacks.closeTab).toHaveBeenCalledWith('session-1', 'tab-to-close');
			expect(response).toMatchObject({ type: 'close_tab_result', success: true });
			expect(response.error).toBeUndefined();
		});

		it('says why when the window did not close the tab', async () => {
			(callbacks.closeTab as any).mockResolvedValue(false);

			const response = await sendAndAwaitReply({
				type: 'close_tab',
				sessionId: 'session-1',
				tabId: 'tab-to-close',
			});

			expect(response).toMatchObject({ type: 'close_tab_result', success: false });
			expect(response.error).toMatch(/window that holds this agent did not close the tab/);
		});

		it.each([
			['missing sessionId', { tabId: 'tab-1' }],
			['missing tabId', { sessionId: 'session-1' }],
		] as const)('should reject close tab with %s', (_label, fields) => {
			const response = sendSync({ type: 'close_tab', ...fields });

			expect(response.type).toBe('error');
		});
	});

	describe('Rename Tab (Web → Desktop)', () => {
		it.each([
			['should rename tab on desktop', 'tab-to-rename', 'New Tab Name'],
			['should allow renaming to empty string (clear name)', 'tab-1', ''],
		] as const)('%s', async (_label, tabId, newName) => {
			const response = await sendAndAwaitReply({
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId,
				newName,
			});

			expect(callbacks.renameTab).toHaveBeenCalledWith('session-1', tabId, newName);
			expect(response).toMatchObject({ type: 'rename_tab_result', success: true, newName });
		});

		it('should return explicit failure when desktop rename fails', async () => {
			vi.mocked(callbacks.renameTab).mockResolvedValueOnce({
				success: false,
				error: 'Tab not found: tab-1',
			});

			const response = await sendAndAwaitReply({
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				newName: 'New Name',
			});

			expect(callbacks.renameTab).toHaveBeenCalledWith('session-1', 'tab-1', 'New Name');
			expect(response).toMatchObject({
				type: 'rename_tab_result',
				success: false,
				error: 'Tab not found: tab-1',
			});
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

			const response = await sendAndAwaitReply({
				type: 'rename_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				newName: 'New Name',
			});

			expect(response).toMatchObject({
				type: 'rename_tab_result',
				success: false,
				error: 'Failed to rename tab: disk full',
			});
		});

		it.each([
			['missing sessionId', { tabId: 'tab-1', newName: 'New Name' }],
			['missing tabId', { sessionId: 'session-1', newName: 'New Name' }],
		] as const)('should reject rename tab with %s', (_label, fields) => {
			const response = sendSync({ type: 'rename_tab', ...fields });

			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId or tabId');
		});
	});

	describe('Reorder Tab (Web → Desktop)', () => {
		it('forwards the tab ID and answers with the places the desktop reported', async () => {
			handler.handleMessage(client, {
				type: 'reorder_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				toIndex: 0,
				requestId: 'req-move',
			});

			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			expect(callbacks.reorderTab).toHaveBeenCalledWith('session-1', 'tab-1', 0);
			expect(JSON.parse((client.socket.send as any).mock.calls[0][0])).toMatchObject({
				type: 'reorder_tab_result',
				success: true,
				fromIndex: 2,
				toIndex: 0,
				requestId: 'req-move',
			});
		});
	});

	describe('Star Tab (Web → Desktop)', () => {
		it('reports the star the desktop confirmed', async () => {
			handler.handleMessage(client, {
				type: 'star_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				starred: true,
				requestId: 'req-star',
			});

			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			expect(callbacks.starTab).toHaveBeenCalledWith('session-1', 'tab-1', true);
			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'star_tab_result',
				success: true,
				starred: true,
				requestId: 'req-star',
			});
			expect(response.error).toBeUndefined();
		});

		// Regression: a star the desktop refused (no provider session yet) must
		// reach the CLI as a failure with the desktop's reason.
		it('forwards the desktop refusal and its reason', async () => {
			vi.mocked(callbacks.starTab).mockResolvedValueOnce({
				success: false,
				error: 'Tab tab-1 has no conversation yet, so there is nothing to star.',
			});

			handler.handleMessage(client, {
				type: 'star_tab',
				sessionId: 'session-1',
				tabId: 'tab-1',
				starred: true,
				requestId: 'req-star',
			});

			await vi.waitFor(() => {
				expect(client.socket.send).toHaveBeenCalled();
			});

			const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
			expect(response).toMatchObject({
				type: 'star_tab_result',
				success: false,
				error: 'Tab tab-1 has no conversation yet, so there is nothing to star.',
				requestId: 'req-star',
			});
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

			const response = sendSync({ type: 'get_sessions' });

			expect(response.type).toBe('sessions_list');
			expect(response.sessions).toHaveLength(1);
			expect(response.sessions[0].agentSessionId).toBe('live-claude-456');
			expect(response.sessions[0].isLive).toBe(true);
		});
	});

	describe('Open File Tab (Web → Desktop)', () => {
		const resolvedFile = (filePath: string) =>
			path.resolve(path.resolve('/home/user/project'), filePath);

		it.each([
			[
				'should forward open file tab to desktop with sessionId and filePath',
				'/home/user/project/src/index.ts',
				{},
				{ background: false, switchToAgent: true, mediaMode: 'play' },
			],
			[
				'keeps switchToAgent=false meaning --no-switch, NOT --background',
				'/home/user/project/src/index.ts',
				{ switchToAgent: false },
				{ background: false, switchToAgent: false, mediaMode: 'play' },
			],
			[
				'forwards background:true as the stronger, independent ask',
				'/home/user/project/src/index.ts',
				{ background: true },
				{ background: true, switchToAgent: true, mediaMode: 'play' },
			],
			[
				'carries both flags when both are passed, background being stronger',
				'/home/user/project/src/index.ts',
				{ background: true, switchToAgent: false },
				{ background: true, switchToAgent: false, mediaMode: 'play' },
			],
			[
				"forwards mediaMode 'queue' so audio/video is queued without playing",
				'/home/user/project/ep1.mp3',
				{ mediaMode: 'queue' },
				{ background: false, switchToAgent: true, mediaMode: 'queue' },
			],
			[
				"treats any mediaMode other than 'queue' as play",
				'/home/user/project/ep1.mp3',
				{ mediaMode: 'shuffle' as never },
				{ background: false, switchToAgent: true, mediaMode: 'play' },
			],
			[
				'forwards the heading to land on',
				'/home/user/project/notes.md',
				{ heading: ' Setup ' },
				{ background: false, switchToAgent: true, mediaMode: 'play', heading: 'Setup' },
			],
		] as const)('%s', async (_label, filePath, extras, expectedOptions) => {
			const response = await sendAndAwaitReply({
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath,
				...extras,
			});

			expect(callbacks.openFileTab).toHaveBeenCalledWith(
				'session-1',
				resolvedFile(filePath),
				expectedOptions
			);
			expect(response).toMatchObject({
				type: 'open_file_tab_result',
				success: true,
				sessionId: 'session-1',
				filePath,
			});
		});

		it.each([
			['missing sessionId', { filePath: '/home/user/project/src/index.ts' }],
			['missing filePath', { sessionId: 'session-1' }],
		] as const)('should reject open file tab with %s', (_label, fields) => {
			const response = sendSync({ type: 'open_file_tab', ...fields });

			expect(response).toMatchObject({ type: 'open_file_tab_result', success: false });
			expect(response.error).toContain('Missing sessionId or filePath');
			expect(callbacks.openFileTab).not.toHaveBeenCalled();
		});

		it('should handle open file tab callback failure', async () => {
			(callbacks.openFileTab as any).mockRejectedValue(new Error('File not found'));

			const lastResponse = await sendAndAwaitReply({
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath: '/home/user/project/nonexistent/file.ts',
			});

			expect(lastResponse).toMatchObject({ type: 'open_file_tab_result', success: false });
			expect(lastResponse.error).toContain('File not found');
		});

		it('should forward paths that resolve outside the worktree', async () => {
			const filePath = '/home/user/project/../../etc/passwd';
			const response = await sendAndAwaitReply({
				type: 'open_file_tab',
				sessionId: 'session-1',
				filePath,
			});

			expect(callbacks.openFileTab).toHaveBeenCalledWith('session-1', resolvedFile(filePath), {
				background: false,
				switchToAgent: true,
				mediaMode: 'play',
			});
			expect(response).toMatchObject({ type: 'open_file_tab_result', success: true });
		});
	});

	describe('Open Browser Tab (Web → Desktop)', () => {
		it.each([
			[
				'should forward open browser tab with sessionId and url',
				{ url: 'https://example.com/' },
				'https://example.com/',
				false,
				{
					type: 'open_browser_tab_result',
					success: true,
					sessionId: 'session-1',
					url: 'https://example.com/',
					background: false,
				},
			],
			[
				'should forward the background flag and return the created tab id',
				{ url: 'https://example.com/', background: true },
				'https://example.com/',
				true,
				{ success: true, background: true, tabId: 'browser-tab-1' },
			],
			[
				'treats a non-boolean background as no preference',
				{ url: 'https://example.com/', background: 'yes' },
				'https://example.com/',
				false,
				{ success: true, background: false },
			],
			[
				'should normalize bare host:port as http://',
				{ url: 'localhost:3000' },
				'http://localhost:3000/',
				false,
				{ success: true },
			],
		] as const)('%s', async (_label, fields, expectedUrl, expectedBg, expectedReply) => {
			const response = await sendAndAwaitReply({
				type: 'open_browser_tab',
				sessionId: 'session-1',
				...fields,
			});

			expect(callbacks.openBrowserTab).toHaveBeenCalledWith('session-1', expectedUrl, {
				background: expectedBg,
			});
			expect(response).toMatchObject(expectedReply);
		});

		it.each([
			['missing sessionId or url', { sessionId: 'session-1' }, 'Missing sessionId or url'],
			['invalid URL', { sessionId: 'session-1', url: 'not a url' }, 'Invalid URL'],
			[
				'file: URLs from a web client',
				{ sessionId: 'session-1', url: 'file:///etc/passwd' },
				'Unsupported URL protocol: file:',
			],
			[
				'when session does not exist',
				{ sessionId: 'ghost-session', url: 'https://example.com/' },
				'Session not found',
			],
		] as const)('should reject %s', (_label, fields, expectedError) => {
			const response = sendSync({ type: 'open_browser_tab', ...fields });

			expect(response).toMatchObject({ type: 'open_browser_tab_result', success: false });
			expect(response.error).toContain(expectedError);
			expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
		});

		it('should open file: URLs from the CLI socket, honoring background', async () => {
			const cliClient = { ...createMockClient('cli-client'), cli: true };
			handler.handleMessage(cliClient, {
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'file:///Users/me/report%20v2.html',
				background: true,
			});

			await vi.waitFor(() => {
				expect(callbacks.openBrowserTab).toHaveBeenCalledWith(
					'session-1',
					'file:///Users/me/report%20v2.html',
					{ background: true }
				);
			});
		});

		it.each(['file://evil.example/share/x.html', 'file:////evil.example/share/x.html'])(
			'should reject network file URL %s even from the CLI socket',
			(url) => {
				const cliClient = { ...createMockClient('cli-client'), cli: true };
				handler.handleMessage(cliClient, { type: 'open_browser_tab', sessionId: 'session-1', url });

				const response = lastReply(cliClient);
				expect(response.success).toBe(false);
				expect(response.error).toBe('Network file URLs are not supported');
				expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
			}
		);

		it.each(['javascript:alert(1)', 'mailto:a@example.com', 'data:text/html,<b>x</b>'])(
			'should reject %s even from the CLI socket',
			(url) => {
				const cliClient = { ...createMockClient('cli-client'), cli: true };
				handler.handleMessage(cliClient, { type: 'open_browser_tab', sessionId: 'session-1', url });

				const response = lastReply(cliClient);
				expect(response.success).toBe(false);
				expect(callbacks.openBrowserTab).not.toHaveBeenCalled();
			}
		);

		it('should handle callback failure', async () => {
			(callbacks.openBrowserTab as any).mockRejectedValue(new Error('boom'));
			const lastResponse = await sendAndAwaitReply({
				type: 'open_browser_tab',
				sessionId: 'session-1',
				url: 'https://example.com/',
			});

			expect(lastResponse).toMatchObject({ type: 'open_browser_tab_result', success: false });
			expect(lastResponse.error).toContain('boom');
		});
	});

	describe('Close Browser Tab (Web → Desktop)', () => {
		it('should forward close browser tab with the tab id', async () => {
			const response = await sendAndAwaitReply({
				type: 'close_browser_tab',
				tabId: 'browser-tab-1',
			});

			expect(callbacks.closeBrowserTab).toHaveBeenCalledWith('browser-tab-1');
			expect(response).toMatchObject({
				type: 'close_browser_tab_result',
				success: true,
				tabId: 'browser-tab-1',
			});
		});

		it('should reject a missing tab id', () => {
			const response = sendSync({ type: 'close_browser_tab' });

			expect(response).toMatchObject({ type: 'close_browser_tab_result', success: false });
			expect(response.error).toContain('Missing tabId');
			expect(callbacks.closeBrowserTab).not.toHaveBeenCalled();
		});

		it('should report not-found rather than a false success when no such tab exists', async () => {
			(callbacks.closeBrowserTab as any).mockResolvedValue(false);
			const lastResponse = await sendAndAwaitReply({
				type: 'close_browser_tab',
				tabId: 'ghost-tab',
			});

			expect(lastResponse.success).toBe(false);
			expect(lastResponse.error).toContain('ghost-tab');
		});

		it('should handle callback failure', async () => {
			(callbacks.closeBrowserTab as any).mockRejectedValue(new Error('boom'));
			const lastResponse = await sendAndAwaitReply({
				type: 'close_browser_tab',
				tabId: 'browser-tab-1',
			});

			expect(lastResponse).toMatchObject({ type: 'close_browser_tab_result', success: false });
			expect(lastResponse.error).toContain('boom');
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
		it('forwards a set with the trimmed tab and a normalized preset, and answers with both presets', async () => {
			const response = await sendAndAwaitReply({
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: ' browser:1 ',
				preset: ' Phone ',
				requestId: 'r1',
			});

			expect(callbacks.browserViewport).toHaveBeenCalledWith({
				sessionId: 'session-1',
				tab: 'browser:1',
				preset: 'phone',
			});
			expect(response).toEqual({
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

		it.each([
			['no preset key at all', {}],
			['a null preset', { preset: null }],
		])('forwards a read with %s', async (_label, extra) => {
			handler.handleMessage(client, {
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				...extra,
			} as WebClientMessage);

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
				const response = sendSync({
					type: 'browser_viewport',
					sessionId: 'session-1',
					tab: 'tab-uuid',
					preset,
					requestId: 'r2',
				});

				expect(callbacks.browserViewport).not.toHaveBeenCalled();
				expect(response).toMatchObject({
					type: 'browser_viewport_result',
					success: false,
					requestId: 'r2',
					error: 'Unknown viewport preset. Use one of: fit, desktop, laptop, tablet, phone',
				});
			}
		);

		it.each([
			[{ tab: 'tab-uuid' }],
			[{ sessionId: 'session-1' }],
			[{ sessionId: 'session-1', tab: '   ' }],
		])('refuses a request missing the agent or the tab: %j', (fields) => {
			const response = sendSync({ type: 'browser_viewport', preset: 'phone', ...fields });

			expect(callbacks.browserViewport).not.toHaveBeenCalled();
			expect(response.success).toBe(false);
			expect(response.error).toBe('Missing sessionId or tab');
		});

		it('answers with the failure the callback reports', async () => {
			(callbacks.browserViewport as any).mockResolvedValueOnce({
				success: false,
				error: 'Browser tab not found in your session (it may have been closed).',
				tabId: 'tab-uuid',
			});
			const response = await sendAndAwaitReply({
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				preset: 'phone',
			});

			expect(response).toMatchObject({
				type: 'browser_viewport_result',
				success: false,
				error: 'Browser tab not found in your session (it may have been closed).',
				tabId: 'tab-uuid',
			});
		});

		it('says the viewport is not configured when the callback is absent', () => {
			const response = sendWithBareHandler({
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});

			expect(response).toMatchObject({
				type: 'browser_viewport_result',
				success: false,
				error: 'Browser viewport not configured',
			});
		});

		it('names a set or a read in the failure when the callback rejects', async () => {
			(callbacks.browserViewport as any).mockRejectedValueOnce(new Error('boom'));
			const setReply = await sendAndAwaitReply({
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
				preset: 'phone',
			});
			expect(setReply.error).toBe('Failed to set the viewport: boom');

			(callbacks.browserViewport as any).mockRejectedValueOnce(new Error('boom'));
			const readReply = await sendAndAwaitReply({
				type: 'browser_viewport',
				sessionId: 'session-1',
				tab: 'tab-uuid',
			});
			expect(readReply.error).toBe('Failed to read the viewport: boom');
		});
	});

	describe('Design Mode chips (Web → Desktop)', () => {
		// The chips are renderer state: this hop validates, refuses an unknown
		// agent, and always answers with the request id, because the CLI blocks on it.
		it('forwards a list and answers with what the renderer found', async () => {
			const chip = { id: 'pick-1', kind: 'element', label: 'h1', url: '', note: '', text: 'B' };
			(callbacks.designPickCommand as any).mockResolvedValueOnce({
				success: true,
				aiTabId: 'ai-1',
				picks: [chip],
			});
			const response = await sendAndAwaitReply({
				type: 'design_pick_command',
				action: 'list',
				sessionId: 'session-1',
				requestId: 'r1',
			});

			expect(response).toEqual({
				type: 'design_pick_command_result',
				success: true,
				aiTabId: 'ai-1',
				picks: [chip],
				requestId: 'r1',
				timestamp: expect.any(Number),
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
			const response = sendSync({
				type: 'design_pick_command',
				action: 'remove',
				sessionId: 'session-1',
				requestId: 'r2',
			});
			expect(response).toEqual({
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
			const response = sendSync({
				type: 'design_pick_command',
				action: 'list',
				sessionId: 'ghost',
				requestId: 'r3',
			});
			expect(response).toMatchObject({
				success: false,
				error: 'Session not found: ghost',
				requestId: 'r3',
			});
			expect(callbacks.designPickCommand).not.toHaveBeenCalled();
		});

		it('answers a renderer failure instead of hanging', async () => {
			(callbacks.designPickCommand as any).mockRejectedValueOnce(new Error('boom'));
			const response = await sendAndAwaitReply({
				type: 'design_pick_command',
				action: 'list',
				sessionId: 'session-1',
				requestId: 'r4',
			});
			expect(response).toMatchObject({
				type: 'design_pick_command_result',
				success: false,
				error: 'Design Mode chip list failed: boom',
				requestId: 'r4',
			});
		});
	});

	describe('Open Terminal Tab (Web → Desktop)', () => {
		it('should forward open terminal tab with sessionId', async () => {
			// open_terminal_tab carried no placement field at all before this. It now
			// carries one, and an absent value still means "switch", as it always did.
			const response = await sendAndAwaitReply({
				type: 'open_terminal_tab',
				sessionId: 'session-1',
			});

			expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
				'session-1',
				{ cwd: undefined, shell: undefined, name: undefined, command: undefined },
				{ background: false }
			);
			expect(response).toMatchObject({
				type: 'open_terminal_tab_result',
				success: true,
				sessionId: 'session-1',
				background: false,
				// The id is the handle for send-terminal, so it has to survive the hop.
				tabId: 'terminal-tab-1',
			});
		});

		it.each([
			[
				'forwards an explicit human-input request to the terminal opener',
				{ inputRequired: true },
				expect.objectContaining({ inputRequired: true }),
				{ background: false },
			],
			[
				'creates the terminal in the background when asked',
				{ background: true },
				expect.anything(),
				{ background: true },
			],
			[
				'should forward optional shell and name',
				{ shell: 'bash', name: 'build logs' },
				{ cwd: undefined, shell: 'bash', name: 'build logs', command: undefined },
				{ background: false },
			],
			[
				'should forward a startup command',
				{ name: 'Dev server', command: 'npm run dev' },
				expect.objectContaining({ name: 'Dev server', command: 'npm run dev' }),
				{ background: false },
			],
			[
				'should treat a whitespace-only command as no command',
				{ command: '   ' },
				expect.objectContaining({ command: undefined }),
				{ background: false },
			],
		])('%s', async (_label, extra, expectedOptions, expectedPlacement) => {
			handler.handleMessage(client, {
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				...extra,
			} as WebClientMessage);

			await vi.waitFor(() => {
				expect(callbacks.openTerminalTab).toHaveBeenCalledWith(
					'session-1',
					expectedOptions,
					expectedPlacement
				);
			});
		});

		it('should reject cwd outside the agent working directory', async () => {
			const response = await sendAndAwaitReply({
				type: 'open_terminal_tab',
				sessionId: 'session-1',
				cwd: '/home/user/project/../../etc',
			});

			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Invalid cwd');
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
				const response = await sendAndAwaitReply({
					type: 'open_terminal_tab',
					sessionId: 'session-real',
					cwd: 'link-to-outside',
				});

				expect(response.type).toBe('open_terminal_tab_result');
				expect(response.success).toBe(false);
				expect(response.error).toContain('outside the agent working directory');
				expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
			});
		});

		it.each([
			[
				'a malformed human-input signal',
				{ sessionId: 'session-1', inputRequired: 'yes' },
				'Invalid inputRequired',
			],
			['non-string command', { sessionId: 'session-1', command: 42 }, 'Invalid command'],
			['missing sessionId', {}, 'Missing sessionId'],
			['when session does not exist', { sessionId: 'ghost-session' }, 'Session not found'],
			['non-string cwd', { sessionId: 'session-1', cwd: 42 }, 'Invalid cwd'],
			['non-string shell', { sessionId: 'session-1', shell: true }, 'Invalid shell'],
			['non-string/non-null name', { sessionId: 'session-1', name: 123 }, 'Invalid name'],
		])('should reject %s', (_label, payload, expectedError) => {
			const response = sendSync({ type: 'open_terminal_tab', ...payload });

			expect(response.type).toBe('open_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
			expect(callbacks.openTerminalTab).not.toHaveBeenCalled();
		});
	});

	describe('Write Terminal Tab (Web → Desktop)', () => {
		it('should forward the data and echo back the tab that received it', async () => {
			const response = await sendAndAwaitReply({
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				data: 'npm run dev\n',
			});

			expect(callbacks.writeTerminalTab).toHaveBeenCalledWith('session-1', {
				tabRef: undefined,
				data: 'npm run dev\n',
			});
			expect(response).toMatchObject({
				type: 'write_terminal_tab_result',
				success: true,
				tabId: 'terminal-tab-1',
				tabName: 'Dev server',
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
			const response = await sendAndAwaitReply({
				type: 'write_terminal_tab',
				sessionId: 'session-1',
				data: 'ls\n',
			});

			expect(response.type).toBe('write_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('No terminal tab is open');
		});

		it.each([
			[
				'empty data rather than writing a bare newline',
				{ sessionId: 'session-1', data: '' },
				'Invalid data',
			],
			['non-string tabRef', { sessionId: 'session-1', tabRef: 7, data: 'ls\n' }, 'Invalid tabRef'],
			[
				'when the session does not exist',
				{ sessionId: 'ghost-session', data: 'ls\n' },
				'Session not found',
			],
		])('should reject %s', (_label, payload, expectedError) => {
			const response = sendSync({ type: 'write_terminal_tab', ...payload });

			expect(response.type).toBe('write_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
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
			const response = await sendAndAwaitReply({
				type: 'list_terminal_tabs',
				sessionId: 'session-1',
			});

			expect(response.type).toBe('list_terminal_tabs_result');
			expect(response.success).toBe(true);
			expect(response.tabs).toHaveLength(1);
			expect(response.tabs[0].tabId).toBe('terminal-tab-1');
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
		it('starts a chat with one participant and forwards the moderator and opening message', async () => {
			const response = await sendAndAwaitReply({
				type: 'start_group_chat',
				topic: 'Release rc',
				participantIds: ['session-1'],
				moderatorAgentId: 'claude-code',
				message: '@rc cut the release',
				requestId: 'req-1',
			});

			expect(response).toMatchObject({
				type: 'start_group_chat_result',
				success: true,
				chatId: 'chat-1',
				requestId: 'req-1',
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
			const response = await sendAndAwaitReply({
				type: 'start_group_chat',
				topic: 'Release',
				participantIds: ['session-1'],
				requestId: 'req-2',
			});

			expect(response).toMatchObject({
				type: 'start_group_chat_result',
				success: false,
				chatId: 'chat-2',
				error: 'Chat created, but the opening message failed: boom',
			});
		});

		it('says the app did not answer when the renderer times out', async () => {
			(callbacks.startGroupChat as any).mockResolvedValue(null);
			const response = await sendAndAwaitReply({
				type: 'start_group_chat',
				topic: 'Release',
				participantIds: ['session-1'],
			});

			expect(response).toMatchObject({
				success: false,
				error: 'The desktop app did not answer',
			});
		});

		it('refuses a start with no participants, tagging the error with the requestId', () => {
			const response = sendSync({
				type: 'start_group_chat',
				topic: 'Release',
				participantIds: [],
				requestId: 'req-3',
			});

			expect(response).toMatchObject({
				type: 'error',
				message: 'At least 1 participant is required',
				requestId: 'req-3',
			});
			expect(callbacks.startGroupChat).not.toHaveBeenCalled();
		});

		it('tags a missing chatId error with the requestId so the CLI does not time out', () => {
			const response = sendSync({ type: 'get_group_chat_state', requestId: 'req-4' });

			expect(response).toMatchObject({
				type: 'error',
				message: 'Missing chatId',
				requestId: 'req-4',
			});
		});

		describe('group_chat_workflow', () => {
			it('runs the action in main and answers with the run', async () => {
				const run = { status: 'running' };
				(callbacks.groupChatWorkflow as any).mockResolvedValue({ ok: true, run });
				const response = await sendAndAwaitReply({
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'approve',
					requestId: 'req-w1',
				});

				expect(response).toMatchObject({
					type: 'group_chat_workflow_result',
					success: true,
					chatId: 'chat-1',
					action: 'approve',
					run,
					requestId: 'req-w1',
				});
				expect(callbacks.groupChatWorkflow).toHaveBeenCalledWith('chat-1', 'approve', undefined);
			});

			it('passes a stage edit through', async () => {
				const edit = { op: 'remove', stageId: 'a' };
				await sendAndAwaitReply({
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'edit-stage',
					edit,
					requestId: 'req-w4',
				});
				expect(callbacks.groupChatWorkflow).toHaveBeenCalledWith('chat-1', 'edit-stage', edit);
			});

			it('answers a refusal as a result with its reason', async () => {
				(callbacks.groupChatWorkflow as any).mockResolvedValue({
					ok: false,
					error: 'Nothing to cancel.',
					run: null,
				});
				const response = await sendAndAwaitReply({
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'cancel',
					requestId: 'req-w2',
				});

				expect(response).toMatchObject({
					type: 'group_chat_workflow_result',
					success: false,
					error: 'Nothing to cancel.',
					requestId: 'req-w2',
				});
			});

			it('refuses an unknown action without calling main', () => {
				const response = sendSync({
					type: 'group_chat_workflow',
					chatId: 'chat-1',
					action: 'delete',
					requestId: 'req-w3',
				});

				expect(response).toMatchObject({ type: 'error', requestId: 'req-w3' });
				expect(callbacks.groupChatWorkflow).not.toHaveBeenCalled();
			});
		});

		describe('edit_group_chat_queued_item', () => {
			it('edits the queued message and answers with the outcome', async () => {
				const edit = callbacks.editGroupChatQueuedItem as any;
				const response = await sendAndAwaitReply({
					type: 'edit_group_chat_queued_item',
					chatId: 'chat-1',
					itemId: 'item-1',
					message: 'new text',
					requestId: 'req-e1',
				});

				expect(response).toMatchObject({
					type: 'edit_group_chat_queued_item_result',
					success: true,
					chatId: 'chat-1',
					itemId: 'item-1',
					outcome: 'saved',
					requestId: 'req-e1',
				});
				expect(edit).toHaveBeenCalledWith('chat-1', 'item-1', 'new text');
			});

			it('answers a refusal as a result, not an error', async () => {
				(callbacks.editGroupChatQueuedItem as any).mockResolvedValue({ outcome: 'sending' });
				const response = await sendAndAwaitReply({
					type: 'edit_group_chat_queued_item',
					chatId: 'chat-1',
					itemId: 'item-1',
					message: 'x',
					requestId: 'req-e2',
				});

				expect(response).toMatchObject({
					type: 'edit_group_chat_queued_item_result',
					success: false,
					outcome: 'sending',
				});
			});

			it('refuses a request with no item id', () => {
				const response = sendSync({
					type: 'edit_group_chat_queued_item',
					chatId: 'chat-1',
					message: 'x',
					requestId: 'req-e3',
				});

				expect(response).toMatchObject({ type: 'error', requestId: 'req-e3' });
				expect(callbacks.editGroupChatQueuedItem).not.toHaveBeenCalled();
			});
		});

		describe('steer_group_chat', () => {
			it('steers new text and answers with the result', async () => {
				const response = await sendAndAwaitReply({
					type: 'steer_group_chat',
					chatId: 'chat-1',
					message: 'also check the docs',
					readOnly: true,
					requestId: 'req-s1',
				});

				expect(response).toMatchObject({
					type: 'steer_group_chat_result',
					success: true,
					chatId: 'chat-1',
					result: { outcome: 'delivered', verdict: 'delivered', targets: ['Moderator'] },
					requestId: 'req-s1',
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
				const response = await sendAndAwaitReply({
					type: 'steer_group_chat',
					chatId: 'chat-1',
					itemId: 'item-1',
					requestId: 'req-s2',
				});

				expect(response).toMatchObject({
					type: 'steer_group_chat_result',
					success: true,
					requestId: 'req-s2',
				});
				expect(callbacks.steerGroupChat).toHaveBeenCalledWith('chat-1', { itemId: 'item-1' });
			});

			it('answers a refusal as a result, not an error', async () => {
				(callbacks.steerGroupChat as any).mockResolvedValue({
					outcome: 'not-steerable',
					blockedReason: 'room-idle',
					detail: 'Nothing is running in this room, so there is nothing to steer.',
				});
				const response = await sendAndAwaitReply({
					type: 'steer_group_chat',
					chatId: 'chat-1',
					message: 'hello',
					requestId: 'req-s3',
				});

				expect(response).toMatchObject({
					type: 'steer_group_chat_result',
					success: false,
					result: { outcome: 'not-steerable', blockedReason: 'room-idle' },
					requestId: 'req-s3',
				});
			});

			it.each([
				['a missing chatId', { message: 'hello', requestId: 'req-s4' }, 'Missing chatId'],
				[
					'neither a message nor an item id',
					{ chatId: 'chat-1', requestId: 'req-s5' },
					'Pass a queued item id or a message, not both',
				],
				[
					'only blank text',
					{ chatId: 'chat-1', message: '   ', requestId: 'req-s5' },
					'Pass a queued item id or a message, not both',
				],
				[
					'both a message and an item id',
					{ chatId: 'chat-1', message: 'hello', itemId: 'item-1', requestId: 'req-s5' },
					'Pass a queued item id or a message, not both',
				],
				[
					'readOnly together with a queued item id',
					{ chatId: 'chat-1', itemId: 'item-1', readOnly: true, requestId: 'req-s7' },
					'readOnly applies to new text; a queued item keeps its own',
				],
			])('rejects %s', (_label, fields, expectedMessage) => {
				const response = sendSync({ type: 'steer_group_chat', ...fields });

				expect(response).toMatchObject({
					type: 'error',
					message: expectedMessage,
					requestId: fields.requestId,
				});
				expect(callbacks.steerGroupChat).not.toHaveBeenCalled();
			});

			it('reports a callback that throws, tagged with the requestId', async () => {
				(callbacks.steerGroupChat as any).mockRejectedValue(new Error('queue gone'));
				const response = await sendAndAwaitReply({
					type: 'steer_group_chat',
					chatId: 'chat-1',
					message: 'hello',
					requestId: 'req-s6',
				});

				expect(response).toMatchObject({
					type: 'error',
					message: 'Failed to steer group chat: queue gone',
					requestId: 'req-s6',
				});
			});
		});

		it.each([
			[
				'archives a chat, and only a literal archived: false restores it',
				'archive_group_chat',
				'archiveGroupChat',
				'archived',
				'req-5',
				'req-6',
			],
			[
				'marks a chat unread, and only a literal unread: false marks it read',
				'set_group_chat_unread',
				'setGroupChatUnread',
				'unread',
				'req-u1',
				'req-u2',
			],
		] as const)('%s', async (_label, type, callbackKey, flag, reqTrue, reqFalse) => {
			const first = await sendAndAwaitReply({ type, chatId: 'chat-1', requestId: reqTrue });
			expect(first).toMatchObject({
				type: `${type}_result`,
				success: true,
				chatId: 'chat-1',
				[flag]: true,
				requestId: reqTrue,
			});
			expect(callbacks[callbackKey]).toHaveBeenLastCalledWith('chat-1', true);

			const second = await sendAndAwaitReply({
				type,
				chatId: 'chat-1',
				[flag]: false,
				requestId: reqFalse,
			});
			expect(second).toMatchObject({ [flag]: false, requestId: reqFalse });
			expect(callbacks[callbackKey]).toHaveBeenLastCalledWith('chat-1', false);
		});

		it('tags a missing chatId on set_group_chat_unread with the requestId', () => {
			const response = sendSync({ type: 'set_group_chat_unread', requestId: 'req-u3' });

			expect(response).toMatchObject({
				type: 'error',
				message: 'Missing chatId',
				requestId: 'req-u3',
			});
			expect(callbacks.setGroupChatUnread).not.toHaveBeenCalled();
		});

		it('adds a participant by agent ID and answers with the result', async () => {
			const response = await sendAndAwaitReply({
				type: 'add_group_chat_participant',
				chatId: 'chat-1',
				agentId: '8dac9050-cc32-4bfa-a0e3-33bd62d8a503',
				requestId: 'req-7',
			});
			expect(response).toMatchObject({
				type: 'add_group_chat_participant_result',
				success: true,
				participantName: 'Isabelle',
				alreadyMember: false,
				chatId: 'chat-1',
				requestId: 'req-7',
			});
			expect(callbacks.addGroupChatParticipant).toHaveBeenCalledWith(
				'chat-1',
				'8dac9050-cc32-4bfa-a0e3-33bd62d8a503'
			);
		});

		it('refuses an add with no agentId, tagged with the requestId', () => {
			const response = sendSync({
				type: 'add_group_chat_participant',
				chatId: 'chat-1',
				requestId: 'req-8',
			});

			expect(response).toMatchObject({
				type: 'error',
				message: 'Missing agentId',
				requestId: 'req-8',
			});
		});
	});

	describe('Read Terminal Tab (Web → Desktop)', () => {
		it('should return the scrollback along with the tab it came from', async () => {
			const response = await sendAndAwaitReply({
				type: 'read_terminal_tab',
				sessionId: 'session-1',
				tail: 50,
			});

			expect(callbacks.readTerminalTab).toHaveBeenCalledWith('session-1', {
				tabRef: undefined,
				tail: 50,
			});
			expect(response).toMatchObject({
				type: 'read_terminal_tab_result',
				success: true,
				content: 'line one\nline two',
				tabName: 'Dev server',
				// `state` is what lets a caller tell a finished command from a
				// running one, so it has to survive the hop.
				state: 'busy',
				totalLines: 2,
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

		it.each([
			['a missing sessionId', {}, 'Missing sessionId'],
			['a non-positive tail', { sessionId: 'session-1', tail: 0 }, 'Invalid tail'],
		])('should reject %s', (_label, payload, expectedError) => {
			const response = sendSync({ type: 'read_terminal_tab', ...payload });

			expect(response.type).toBe('read_terminal_tab_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
			expect(callbacks.readTerminalTab).not.toHaveBeenCalled();
		});

		it('should surface a failed read rather than reporting empty output', async () => {
			(callbacks.readTerminalTab as any).mockResolvedValue({
				success: false,
				error: 'Terminal "Dev server" has no live buffer yet.',
			});
			const response = await sendAndAwaitReply({
				type: 'read_terminal_tab',
				sessionId: 'session-1',
			});

			expect(response.success).toBe(false);
			expect(response.error).toContain('no live buffer');
			expect(response.content).toBeUndefined();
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

		it('should forward sessionId and prompt to callback', async () => {
			const response = await sendAndAwaitReply({
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Summarize the repo',
			});

			// The MESSAGE default is foreground. `dispatch --new-tab` sends
			// background:true explicitly; `tab new --prompt` sends false.
			expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
				'session-1',
				'Summarize the repo',
				false,
				false,
				undefined,
				undefined,
				undefined,
				undefined
			);
			expect(response).toMatchObject({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				sessionId: 'session-1',
				// PR1: surface the freshly-created tabId so `dispatch --new-tab`
				// can return an addressable id without owning a persistent channel.
				tabId: 'tab-mock-123',
			});
		});

		it.each([
			[
				'forwards a dispatch --new-tab --routing to newAITabWithPrompt',
				{ prompt: '@Backend look', mentionRouting: 'only' },
				['@Backend look', false, false, 'only'],
			],
			[
				'forwards background=true to newAITabWithPrompt (dispatch --new-tab backgrounds by default)',
				{ prompt: 'Summarize the repo', background: true },
				['Summarize the repo', true, false, undefined],
			],
			[
				'forwards hidden=true for a background dispatch (dispatch --new-tab hides by default)',
				{ prompt: 'Summarize the repo', background: true, hidden: true },
				['Summarize the repo', true, true, undefined],
			],
			[
				// A focused tab the strip does not draw would strand the user on it.
				'never hides a foreground tab, even when asked',
				{ prompt: 'Summarize the repo', hidden: true },
				['Summarize the repo', false, false, undefined],
			],
		] as const)('%s', async (_label, extra, expectedArgs) => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				...extra,
			} as WebClientMessage);

			await vi.waitFor(() => {
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					...expectedArgs,
					undefined,
					undefined,
					undefined
				);
			});
		});

		it('passes the dispatching agent on, so the new tab can be named after it', async () => {
			handler.handleMessage(client, {
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'Summarize the repo',
				background: true,
				fromSessionId: 'caller-1',
				fromTabId: 'caller-tab',
			});

			await vi.waitFor(() => {
				expect(callbacks.newAITabWithPrompt).toHaveBeenCalledWith(
					'session-1',
					'Summarize the repo',
					true,
					false,
					undefined,
					undefined,
					undefined,
					'caller-1'
				);
			});
		});

		it.each([
			[
				'an unknown routing before creating the tab',
				{ sessionId: 'session-1', prompt: '@Backend look', mentionRouting: 'all' },
				'Unknown mention routing',
			],
			['missing sessionId', { prompt: 'hello' }, 'Missing sessionId or prompt'],
			['missing prompt', { sessionId: 'session-1' }, 'Missing sessionId or prompt'],
			[
				'non-string prompt without throwing',
				{ sessionId: 'session-1', prompt: 42 },
				'Missing sessionId or prompt',
			],
			[
				'when session does not exist',
				{ sessionId: 'ghost-session', prompt: 'hello' },
				'Session not found',
			],
		])('should reject %s', (_label, payload, expectedError) => {
			const response = sendSync({ type: 'new_ai_tab_with_prompt', ...payload });

			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('should handle callback failure', async () => {
			(callbacks.newAITabWithPrompt as any).mockRejectedValue(new Error('boom'));
			const response = await sendAndAwaitReply({
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'hello',
			});

			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('boom');
		});
	});

	describe('Dispatch Callbacks (dispatch --notify-on-complete)', () => {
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
			const response = await sendAndAwaitReply({
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
				notifyOnComplete: 'caller-1',
			});

			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(true);
			expect(response.callbackId).toBeTruthy();
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-mock-123')).toBe(true);
		});

		it('ties a queued dispatch to its own queue item', async () => {
			vi.mocked(callbacks.enqueueCommand).mockResolvedValueOnce({
				success: true,
				tabId: 'tab-1',
				queued: true,
				queuePosition: 2,
				queueLength: 2,
				itemId: 'item-ours',
			});
			const response = await sendAndAwaitReply({
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'go',
				tabId: 'tab-1',
				notifyOnComplete: 'caller-1',
			});

			expect(response.callbackId).toBeTruthy();
			const registry = getDispatchCallbackRegistry()!;
			registry.noteSpawn('session-1-ai-tab-1', 'item-ahead');
			expect(registry.list()[0]).toMatchObject({ queueItemId: 'item-ours', state: 'pending' });
			registry.noteSpawn('session-1-ai-tab-1', 'item-ours');
			expect(registry.list()[0].state).toBe('armed');
		});

		it('arms a callback on send_command for an explicit tab', async () => {
			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});

			expect(response.type).toBe('command_result');
			expect(response.callbackId).toBeTruthy();
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-7')).toBe(true);
		});

		it('rejects send_command without an explicit target tab', () => {
			const response = sendSync({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				notifyOnComplete: 'caller-1',
			});

			expect(response).toMatchObject({ type: 'command_result', success: false });
			expect(String(response.error)).toContain('requires an explicit target tab');
			expect(callbacks.executeCommand).not.toHaveBeenCalled();
		});

		it('cancels the armed callback when the dispatch is rejected', async () => {
			vi.mocked(callbacks.executeCommand!).mockResolvedValue({ accepted: false });
			const response = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});

			expect(response.type).toBe('command_result');
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-7')).toBe(false);
			// A rejected dispatch must not read as success, and must not hand back
			// a callbackId the caller would then wait on forever. This path was
			// dead until `executeCommand` started reporting real delivery.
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
				const server = {
					registerCallbacks: (partial: Partial<MessageHandlerCallbacks>) => {
						Object.assign(callbacks, partial);
					},
				} as unknown as WebServer;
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
				expect(lastReply()).toMatchObject({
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
				expect(lastReply().callbackId).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		});

		it('refuses a second callback on the same tab', async () => {
			const first = await sendAndAwaitReply({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});
			expect(first.type).toBe('command_result');

			const second = sendSync({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'again',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'caller-1',
			});
			expect(String(second.error)).toContain('CALLBACK_ALREADY_ARMED');
		});

		it('refuses a callback that would wake the dispatch target itself', () => {
			const response = sendSync({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'session-1',
			});
			expect(String(response.error)).toContain('cannot be the dispatch target itself');
		});

		it('refuses an unknown callback agent', () => {
			vi.mocked(callbacks.getSessionDetail!).mockImplementation((id: string) =>
				id === 'session-1' ? ({ state: 'idle', inputMode: 'ai' } as never) : null
			);
			const response = sendSync({
				type: 'send_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-7',
				notifyOnComplete: 'ghost',
			});
			expect(String(response.error)).toContain('Callback agent not found');
		});

		it('arms a callback on enqueue_command for an explicit tab', async () => {
			const response = await sendAndAwaitReply({
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'go',
				inputMode: 'ai',
				tabId: 'tab-9',
				notifyOnComplete: 'caller-1',
			});

			expect(response.type).toBe('enqueue_command_result');
			expect(response.callbackId).toBeTruthy();
			expect(getDispatchCallbackRegistry()!.hasArmedFor('session-1', 'tab-9')).toBe(true);
		});

		it('rejects an unknown callback agent BEFORE creating the new tab', () => {
			vi.mocked(callbacks.getSessionDetail!).mockImplementation((id: string) =>
				id === 'session-1' ? ({ state: 'idle', inputMode: 'ai' } as never) : null
			);
			const response = sendSync({
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
				notifyOnComplete: 'ghost',
			});

			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.success).toBe(false);
			expect(String(response.error)).toContain('Callback agent not found');
			// The whole point: no orphaned tab running a prompt nobody is waiting on.
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('rejects a self-targeting new-tab callback before creating the tab', () => {
			const response = sendSync({
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
				notifyOnComplete: 'session-1',
			});

			expect(String(response.error)).toContain('cannot be the dispatch target itself');
			expect(callbacks.newAITabWithPrompt).not.toHaveBeenCalled();
		});

		it('leaves plain dispatches untouched', async () => {
			const response = await sendAndAwaitReply({
				type: 'new_ai_tab_with_prompt',
				sessionId: 'session-1',
				prompt: 'go',
			});
			expect(response.type).toBe('new_ai_tab_with_prompt_result');
			expect(response.callbackId).toBeUndefined();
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

		it('forwards the computer a message was sent from, and drops one that is not a hostname', async () => {
			const send = (command: string, originHost: unknown) =>
				handler.handleMessage(client, {
					type: 'enqueue_command',
					sessionId: 'session-1',
					command,
					inputMode: 'ai',
					tabId: 'tab-1',
					background: true,
					originHost,
				});
			send('Mine', ' laptop.local ');
			send('Other', 'bad\u0007host');

			await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalledTimes(2));
			const [named, unnamed] = vi.mocked(callbacks.enqueueCommand).mock.calls;
			expect(named[13]).toBe('laptop.local');
			expect(unnamed[13]).toBeUndefined();
		});

		it('says a message from another computer was dispatched, and leaves a typed one unmarked', async () => {
			for (const automated of [true, undefined, 'yes']) {
				handler.handleMessage(client, {
					type: 'enqueue_command',
					sessionId: 'session-1',
					command: 'hello',
					inputMode: 'ai',
					tabId: 'tab-1',
					originHost: 'laptop.local',
					automated,
				});
			}
			await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalledTimes(3));
			const calls = vi.mocked(callbacks.enqueueCommand).mock.calls;
			expect(calls.map((call) => call[14])).toEqual([true, undefined, undefined]);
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
					expect(lastReply()).toMatchObject({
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
				expect(lastReply()).not.toHaveProperty('answered');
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
					await vi.waitFor(() => expect(lastReply()).toMatchObject({ answered: true }));
					expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
				} else {
					await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
					expect(lastReply()).not.toHaveProperty('answered');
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
								expect(lastReply()).toMatchObject({ answered: true, retrying: true, queued: false })
							);
							expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
						} else {
							await vi.waitFor(() => expect(callbacks.enqueueCommand).toHaveBeenCalled());
							expect(lastReply()).not.toHaveProperty('retrying');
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
					expect(lastReply()).not.toHaveProperty('retrying');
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
				expect(lastReply()).not.toHaveProperty('answered');
			});

			it('answers "already ran" when the entry\'s turn was stopped by the person', async () => {
				bridgeRead.invokeAsBridge.mockResolvedValue({
					logs: [
						QUESTION,
						{ id: 's1', timestamp: 2, source: 'system', text: 'Canceled by user', turnEnded: true },
					],
				});
				resend();
				await vi.waitFor(() => expect(lastReply()).toMatchObject({ answered: true }));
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
				expect(lastReply()).not.toHaveProperty('answered');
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
				const response = await sendAndAwaitReply({
					type: 'enqueue_command',
					sessionId: 'session-1',
					command: 'Mine',
					inputMode: 'ai',
					tabId: 'tab-1',
					...fields,
				});
				expect(response).toMatchObject({
					type: 'enqueue_command_result',
					success: false,
					error,
				});
				expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
			}
		);

		it('names what it does beyond the base protocol, as the headless host does (M16)', async () => {
			const response = await sendAndAwaitReply({ type: 'host_capabilities', requestId: 'r1' });
			expect(response).toMatchObject({
				type: 'host_capabilities_result',
				requestId: 'r1',
				success: true,
				capabilities: [
					'turn-agent-text',
					'import-held',
					'import-durable',
					'scoped-tab-reopen',
					'agent-run',
					'agent-run-images',
					'shell-command',
					'message-pins',
					'agent-run-settings',
					'goal-verify',
				],
			});
		});

		it('forwards sessionId/command/tab/background to the callback and replies with queue info', async () => {
			const response = await sendAndAwaitReply({
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'Do it',
				inputMode: 'ai',
				tabId: 'tab-1',
				background: true,
			});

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
			expect(response).toMatchObject({
				type: 'enqueue_command_result',
				success: true,
				queued: true,
				queuePosition: 1,
				itemId: 'item-1',
				tabId: 'tab-mock-123',
			});
		});

		it('replies ran when the renderer ran one of its own commands, so no turn is awaited', async () => {
			vi.mocked(callbacks.enqueueCommand).mockResolvedValueOnce({
				success: true,
				tabId: 'tab-1',
				queued: false,
				ran: true,
			});
			const response = await sendAndAwaitReply({
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: '/history',
				inputMode: 'ai',
				tabId: 'tab-1',
			});

			expect(response).toMatchObject({
				type: 'enqueue_command_result',
				success: true,
				queued: false,
				ran: true,
				tabId: 'tab-1',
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

		it.each([
			[
				'an unknown routing without queuing anything',
				{
					sessionId: 'session-1',
					command: 'then tell @Backend',
					inputMode: 'ai',
					mentionRouting: 42,
				},
				'Unknown mention routing',
				false,
			],
			[
				'an enqueue with neither command nor images without calling the callback',
				{ sessionId: 'session-1', inputMode: 'ai' },
				'Missing sessionId or command',
				false,
			],
			[
				'when the session does not exist',
				{ sessionId: 'ghost', command: 'hi' },
				'Session not found',
				true,
			],
		])('rejects %s', (_label, payload, expectedError, nullSession) => {
			if (nullSession) vi.mocked(callbacks.getSessionDetail).mockReturnValue(null);
			const response = sendSync({ type: 'enqueue_command', ...payload });

			expect(response.type).toBe('enqueue_command_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
			expect(callbacks.enqueueCommand).not.toHaveBeenCalled();
		});

		it('replies with an error result when the callback rejects', async () => {
			vi.mocked(callbacks.enqueueCommand).mockRejectedValue(new Error('boom'));
			const response = await sendAndAwaitReply({
				type: 'enqueue_command',
				sessionId: 'session-1',
				command: 'hi',
			});

			expect(response.type).toBe('enqueue_command_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('boom');
		});
	});

	describe('List Queue (queue list)', () => {
		it('forwards an optional sessionId to the callback and replies with the queues', async () => {
			const response = await sendAndAwaitReply({ type: 'list_queue', sessionId: 'session-1' });

			expect(callbacks.listQueue).toHaveBeenCalledWith('session-1');
			expect(response.type).toBe('list_queue_result');
			expect(response.success).toBe(true);
			expect(Array.isArray(response.queues)).toBe(true);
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
			const response = await sendAndAwaitReply({ type: 'list_queue' });
			expect(response.type).toBe('list_queue_result');
			expect(response.queues).toMatchObject([
				{ sessionId: 'session-1', queueSeq: 4 },
				{ sessionId: 'session-2', queueSeq: 0 },
			]);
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
			const response = await sendAndAwaitReply({ type: 'list_queue', sessionId: 'session-1' });
			expect(response.type).toBe('list_queue_result');
			expect(response.queues).toMatchObject([{ sessionId: 'session-1', queueSeq: 4 }]);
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
			const response = await sendAndAwaitReply({ type: 'list_queue' });

			expect(response.type).toBe('list_queue_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('boom');
		});
	});

	describe('Remove Queue Item (queue remove)', () => {
		it('forwards sessionId + itemId to the callback and replies removed:true', async () => {
			const response = await sendAndAwaitReply({
				type: 'remove_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			expect(callbacks.removeQueueItem).toHaveBeenCalledWith('session-1', 'item-9');
			expect(response).toMatchObject({
				type: 'remove_queue_item_result',
				success: true,
				removed: true,
			});
		});

		it('rejects missing sessionId or itemId without calling the callback', () => {
			const response = sendSync({ type: 'remove_queue_item', sessionId: 'session-1' });

			expect(response.type).toBe('remove_queue_item_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or itemId');
			expect(callbacks.removeQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Set Queue Item Paused (queue hold / resume)', () => {
		it('forwards sessionId, itemId, and paused to the callback', async () => {
			const response = await sendAndAwaitReply({
				type: 'set_queue_item_paused',
				sessionId: 'session-1',
				itemId: 'item-9',
				paused: true,
			});

			expect(callbacks.setQueueItemPaused).toHaveBeenCalledWith('session-1', 'item-9', true);
			expect(response).toMatchObject({
				type: 'set_queue_item_paused_result',
				success: true,
				found: true,
				paused: true,
			});
		});

		it('rejects a missing paused flag without calling the callback', () => {
			const response = sendSync({
				type: 'set_queue_item_paused',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			expect(response).toMatchObject({ type: 'set_queue_item_paused_result', success: false });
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
		it('forwards sessionId and itemId and returns the item it merged into', async () => {
			const response = await sendAndAwaitReply({
				type: 'merge_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			expect(callbacks.mergeQueueItem).toHaveBeenCalledWith('session-1', 'item-9');
			expect(response).toMatchObject({
				type: 'merge_queue_item_result',
				success: true,
				merged: true,
				mergedIntoId: 'item-8',
			});
		});

		it('rejects a missing itemId without calling the callback', () => {
			const response = sendSync({ type: 'merge_queue_item', sessionId: 'session-1' });

			expect(response).toMatchObject({ type: 'merge_queue_item_result', success: false });
			expect(callbacks.mergeQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Edit Queue Item (queue edit, a hosted queued card)', () => {
		it('forwards the checked edit and answers whether the item was there', async () => {
			const response = await sendAndAwaitReply({
				type: 'edit_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
				text: 'rewritten',
				turnSettings: { model: 'm' },
			});

			expect(callbacks.editQueueItem).toHaveBeenCalledWith('session-1', 'item-9', {
				text: 'rewritten',
				turnSettings: { model: 'm' },
			});
			expect(response).toMatchObject({
				type: 'edit_queue_item_result',
				success: true,
				found: true,
			});
		});

		it('rejects a missing itemId or an empty text without calling the callback', () => {
			expect(
				sendSync({ type: 'edit_queue_item', sessionId: 'session-1', text: 'x' })
			).toMatchObject({ type: 'edit_queue_item_result', success: false });
			expect(
				sendSync({ type: 'edit_queue_item', sessionId: 'session-1', itemId: 'item-9', text: ' ' })
			).toMatchObject({ success: false, error: 'Missing text' });
			expect(callbacks.editQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Move Queue Item (queue move, a hosted queued card)', () => {
		it('forwards the move and answers whether it took', async () => {
			const response = await sendAndAwaitReply({
				type: 'move_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
				toIndex: 0,
				tabId: 'tab-1',
			});
			expect(callbacks.moveQueueItem).toHaveBeenCalledWith('session-1', 'item-9', 0, 'tab-1');
			expect(response).toMatchObject({
				type: 'move_queue_item_result',
				success: true,
				moved: true,
			});
		});

		it('rejects a missing itemId or a bad place without calling the callback', () => {
			expect(
				sendSync({ type: 'move_queue_item', sessionId: 'session-1', toIndex: 0 })
			).toMatchObject({ type: 'move_queue_item_result', success: false });
			expect(
				sendSync({ type: 'move_queue_item', sessionId: 'session-1', itemId: 'item-9', toIndex: -1 })
			).toMatchObject({
				success: false,
				error: 'toIndex must be a whole number, 0 or more',
			});
			expect(callbacks.moveQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Send Queue Item Now (queue send-now, a hosted queued card)', () => {
		it('forwards the send and answers whether it started', async () => {
			const response = await sendAndAwaitReply({
				type: 'send_queue_item_now',
				sessionId: 'session-1',
				itemId: 'item-9',
			});
			expect(callbacks.sendQueueItemNow).toHaveBeenCalledWith('session-1', 'item-9');
			expect(response).toMatchObject({
				type: 'send_queue_item_now_result',
				success: true,
				sent: true,
			});
		});

		it('rejects a missing itemId without calling the callback', () => {
			expect(sendSync({ type: 'send_queue_item_now', sessionId: 'session-1' })).toMatchObject({
				type: 'send_queue_item_now_result',
				success: false,
			});
			expect(callbacks.sendQueueItemNow).not.toHaveBeenCalled();
		});
	});

	describe('Steer Queue Item (queue steer)', () => {
		it('forwards sessionId + itemId to the callback and relays its result', async () => {
			const response = await sendAndAwaitReply({
				type: 'steer_queue_item',
				sessionId: 'session-1',
				itemId: 'item-9',
			});

			expect(callbacks.steerQueueItem).toHaveBeenCalledWith('session-1', 'item-9');
			expect(response).toMatchObject({
				type: 'steer_queue_item_result',
				success: true,
				result: { outcome: 'delivered', verdict: 'delivered' },
			});
		});

		it('rejects missing sessionId or itemId without calling the callback', () => {
			const response = sendSync({ type: 'steer_queue_item', sessionId: 'session-1' });

			expect(response.type).toBe('steer_queue_item_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Missing sessionId or itemId');
			expect(callbacks.steerQueueItem).not.toHaveBeenCalled();
		});
	});

	describe('Get Auto Run State (auto-run-status)', () => {
		it('answers with the live broadcast state, not the session detail', () => {
			// Regression: the handler read `autoRunState` off the session detail, which
			// never carries it, so a running Auto Run always read as not running.
			const live = { isRunning: true, totalTasks: 16, completedTasks: 3 };
			callbacks.getAutoRunState = vi.fn().mockReturnValue(live);
			handler.setCallbacks(callbacks);

			const response = sendSync({ type: 'get_auto_run_state', sessionId: 'session-1' });

			expect(callbacks.getAutoRunState).toHaveBeenCalledWith('session-1');
			expect(response).toMatchObject({
				type: 'auto_run_state',
				sessionId: 'session-1',
				state: live,
			});
		});

		it('answers null when nothing is running', () => {
			callbacks.getAutoRunState = vi.fn().mockReturnValue(undefined);
			handler.setCallbacks(callbacks);

			expect(sendSync({ type: 'get_auto_run_state', sessionId: 'session-1' })).toMatchObject({
				type: 'auto_run_state',
				state: null,
			});
		});
	});

	describe('Refresh File Tree (Web → Desktop)', () => {
		it('should forward refresh file tree to desktop', async () => {
			const response = await sendAndAwaitReply({
				type: 'refresh_file_tree',
				sessionId: 'session-1',
			});

			expect(callbacks.refreshFileTree).toHaveBeenCalledWith('session-1');
			expect(response).toMatchObject({
				type: 'refresh_file_tree_result',
				success: true,
				sessionId: 'session-1',
			});
		});

		it('should reject refresh file tree with missing sessionId', () => {
			const response = sendSync({ type: 'refresh_file_tree' });

			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
			expect(callbacks.refreshFileTree).not.toHaveBeenCalled();
		});

		it('should handle refresh file tree callback failure', async () => {
			(callbacks.refreshFileTree as any).mockRejectedValue(new Error('Tree refresh failed'));
			const response = await sendAndAwaitReply({
				type: 'refresh_file_tree',
				sessionId: 'session-1',
			});

			expect(response.type).toBe('error');
			expect(response.message).toContain('Tree refresh failed');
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
			const response = await sendAndAwaitReply({
				type: 'refresh_auto_run_docs',
				sessionId: 'session-1',
			});

			expect(callbacks.refreshAutoRunDocs).toHaveBeenCalledWith('session-1', false);
			expect(response).toMatchObject({
				type: 'refresh_auto_run_docs_result',
				success: true,
				sessionId: 'session-1',
			});
		});

		it('should reject refresh auto run docs with missing sessionId', () => {
			const response = sendSync({ type: 'refresh_auto_run_docs' });

			expect(response.type).toBe('error');
			expect(response.message).toContain('Missing sessionId');
			expect(callbacks.refreshAutoRunDocs).not.toHaveBeenCalled();
		});

		it('should handle refresh auto run docs callback failure', async () => {
			(callbacks.refreshAutoRunDocs as any).mockRejectedValue(new Error('Auto-run refresh failed'));
			const response = await sendAndAwaitReply({
				type: 'refresh_auto_run_docs',
				sessionId: 'session-1',
			});

			expect(response.type).toBe('error');
			expect(response.message).toContain('Auto-run refresh failed');
		});
	});

	describe('Configure Auto Run (Web → Desktop)', () => {
		it('should forward configure auto run with valid config', async () => {
			const response = await sendAndAwaitReply({
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }, { filename: 'doc2.md', resetOnCompletion: true }],
				prompt: 'Custom prompt',
				loopEnabled: true,
				maxLoops: 3,
				launch: true,
			});

			expect(callbacks.configureAutoRun).toHaveBeenCalledWith('session-1', {
				documents: [{ filename: 'doc1.md' }, { filename: 'doc2.md', resetOnCompletion: true }],
				prompt: 'Custom prompt',
				loopEnabled: true,
				maxLoops: 3,
				saveAsPlaybook: undefined,
				launch: true,
				worktree: undefined,
			});
			expect(response).toMatchObject({
				type: 'configure_auto_run_result',
				success: true,
				sessionId: 'session-1',
			});
		});

		it('should forward configure auto run with saveAsPlaybook', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({
				success: true,
				playbookId: 'pb-123',
			});

			const response = await sendAndAwaitReply({
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				saveAsPlaybook: 'My Playbook',
			});

			expect(callbacks.configureAutoRun).toHaveBeenCalledWith('session-1', {
				documents: [{ filename: 'doc1.md' }],
				prompt: undefined,
				loopEnabled: undefined,
				maxLoops: undefined,
				saveAsPlaybook: 'My Playbook',
				launch: undefined,
				worktree: undefined,
			});
			expect(response).toMatchObject({
				type: 'configure_auto_run_result',
				success: true,
				playbookId: 'pb-123',
			});
		});

		it('should handle configure auto run callback failure', async () => {
			(callbacks.configureAutoRun as any).mockRejectedValue(
				new Error('Auto-run configuration failed')
			);
			const response = await sendAndAwaitReply({
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
			});

			expect(response.type).toBe('error');
			expect(response.message).toContain('Auto-run configuration failed');
		});

		it('should forward configure auto run with worktree config', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				background: true,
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
					background: true,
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

		it('should refuse a direct launch while the agent already runs an Auto Run', async () => {
			resetAutoRunStateTracker();
			getAutoRunStateTracker().update('session-1', { isRunning: true });
			try {
				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					launch: true,
				});

				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.type).toBe('configure_auto_run_result');
				expect(response.success).toBe(false);
				expect(response.error).toContain('--queue');
				expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
			} finally {
				resetAutoRunStateTracker();
			}
		});

		it('should still launch a worktree run while the agent runs an Auto Run', async () => {
			resetAutoRunStateTracker();
			getAutoRunStateTracker().update('session-1', { isRunning: true });
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });
			try {
				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					launch: true,
					worktree: { enabled: true, path: '/tmp/wt', branchName: 'feat/x' },
				});

				await vi.waitFor(() => expect(callbacks.configureAutoRun).toHaveBeenCalled());
			} finally {
				resetAutoRunStateTracker();
			}
		});

		describe('queue', () => {
			const launch = vi.fn();

			beforeEach(() => {
				resetAutoRunStateTracker();
				launch.mockReset();
				launch.mockResolvedValue({ success: true });
				initAutoRunLaunchQueue({ tracker: getAutoRunStateTracker(), launch });
			});

			afterEach(() => {
				resetAutoRunLaunchQueue();
				resetAutoRunStateTracker();
			});

			it('should queue behind a running Auto Run and report the position', async () => {
				getAutoRunStateTracker().update('session-1', { isRunning: true });

				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: '/repo/doc1.md' }],
					launch: true,
					queue: true,
				});

				await vi.waitFor(() => expect((client.socket.send as any).mock.calls).toHaveLength(1));
				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response).toMatchObject({
					type: 'configure_auto_run_result',
					success: true,
					queued: true,
					position: 1,
					sessionId: 'session-1',
				});
				expect(typeof response.queueId).toBe('string');
				expect(launch).not.toHaveBeenCalled();
				expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
			});

			it('should launch through the queue at once on an idle agent', async () => {
				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: '/repo/doc1.md' }],
					launch: true,
					queue: true,
				});

				await vi.waitFor(() => expect((client.socket.send as any).mock.calls).toHaveLength(1));
				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.success).toBe(true);
				expect(response.queued).toBeUndefined();
				expect(launch).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({ documents: [{ filename: '/repo/doc1.md' }], launch: true })
				);
			});

			it('should reject queue without launch', () => {
				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					queue: true,
				});

				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.type).toBe('error');
				expect(response.message).toContain('queue requires launch');
			});

			it('should reject a non-boolean queue', () => {
				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					launch: true,
					queue: 'yes',
				});

				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.type).toBe('error');
				expect(response.message).toContain('queue must be a boolean');
			});

			it('should reject queue combined with a worktree', () => {
				handler.handleMessage(client, {
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					launch: true,
					queue: true,
					worktree: { enabled: true, path: '/tmp/wt', branchName: 'feat/x' },
				});

				const response = JSON.parse((client.socket.send as any).mock.calls[0][0]);
				expect(response.type).toBe('error');
				expect(response.message).toContain('worktree');
				expect(launch).not.toHaveBeenCalled();
			});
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

		it('should forward the task selection mode and auto-resume fields when set', async () => {
			(callbacks.configureAutoRun as any).mockResolvedValue({ success: true });
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename: 'doc1.md' }],
				launch: true,
				taskSelectionMode: 'document',
				autoResumeOnError: false,
				autoResumeAfterMin: 5,
				maxAutoResumes: 2,
			});

			await vi.waitFor(() => {
				expect(callbacks.configureAutoRun).toHaveBeenCalledWith(
					'session-1',
					expect.objectContaining({
						taskSelectionMode: 'document',
						autoResumeOnError: false,
						autoResumeAfterMin: 5,
						maxAutoResumes: 2,
					})
				);
			});
		});

		it.each([
			['missing sessionId', { documents: [{ filename: 'doc1.md' }] }, 'Missing sessionId'],
			['missing documents', { sessionId: 'session-1' }, 'documents'],
			['empty documents array', { sessionId: 'session-1', documents: [] }, 'documents'],
			[
				'worktree missing required fields',
				{
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					launch: true,
					worktree: { enabled: true, path: '/tmp/wt', branchName: '' },
				},
				'worktree.branchName',
			],
			[
				'non-object worktree',
				{
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
					launch: true,
					worktree: 'not-an-object',
				},
				'worktree must be an object',
			],
			[
				'a non-boolean ignoreModelHints',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], ignoreModelHints: 'yes' },
				'ignoreModelHints must be a boolean',
			],
			[
				'an unknown taskSelectionMode',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], taskSelectionMode: 'all' },
				'taskSelectionMode must be "task" or "document"',
			],
			[
				'a non-boolean autoResumeOnError',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], autoResumeOnError: 'no' },
				'autoResumeOnError must be a boolean',
			],
			[
				'a zero autoResumeAfterMin',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], autoResumeAfterMin: 0 },
				'autoResumeAfterMin must be a whole number of 1 or more',
			],
			[
				'a fractional maxAutoResumes',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], maxAutoResumes: 1.5 },
				'maxAutoResumes must be a whole number of 1 or more',
			],
			[
				'non-string model',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], model: 42 },
				'model must be a non-empty string',
			],
			[
				'empty/whitespace model',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], model: '   ' },
				'model must be a non-empty string',
			],
			[
				'non-string effort',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], effort: { level: 'high' } },
				'effort must be a non-empty string',
			],
			[
				'empty effort',
				{ sessionId: 'session-1', documents: [{ filename: 'doc1.md' }], effort: '' },
				'effort must be a non-empty string',
			],
		])('should reject %s', (_label, payload, expectedMessage) => {
			const response = sendSync({ type: 'configure_auto_run', ...payload });

			expect(response.type).toBe('error');
			expect(response.message).toContain(expectedMessage);
			expect(callbacks.configureAutoRun).not.toHaveBeenCalled();
		});

		it('should handle missing configureAutoRun callback', () => {
			const response = sendWithBareHandler(
				{
					type: 'configure_auto_run',
					sessionId: 'session-1',
					documents: [{ filename: 'doc1.md' }],
				},
				{ getSessionDetail: vi.fn() }
			);

			expect(response.type).toBe('error');
			expect(response.message).toContain('not configured');
		});
	});

	describe('Auto Run queue (auto_run_queue)', () => {
		const launch = vi.fn();

		const lastResponse = () => {
			const calls = (client.socket.send as any).mock.calls;
			return JSON.parse(calls[calls.length - 1][0]);
		};

		const queueRun = async (filename: string) => {
			handler.handleMessage(client, {
				type: 'configure_auto_run',
				sessionId: 'session-1',
				documents: [{ filename }],
				launch: true,
				queue: true,
			});
			await vi.waitFor(() => expect(lastResponse().type).toBe('configure_auto_run_result'));
			return lastResponse().queueId as string;
		};

		beforeEach(() => {
			resetAutoRunStateTracker();
			launch.mockReset();
			launch.mockResolvedValue({ success: true });
			initAutoRunLaunchQueue({ tracker: getAutoRunStateTracker(), launch });
			getAutoRunStateTracker().update('session-1', { isRunning: true });
		});

		afterEach(() => {
			resetAutoRunLaunchQueue();
			resetAutoRunStateTracker();
		});

		it('should list one agent queue', async () => {
			const queueId = await queueRun('/repo/doc1.md');

			handler.handleMessage(client, { type: 'auto_run_queue', sessionId: 'session-1' });

			expect(lastResponse()).toMatchObject({
				type: 'auto_run_queue_result',
				success: true,
				sessionId: 'session-1',
				queue: { agentId: 'session-1', running: true, held: false },
			});
			expect(lastResponse().queue.items.map((item: { id: string }) => item.id)).toEqual([queueId]);
		});

		it('should list every agent with a queue when no sessionId is given', async () => {
			await queueRun('/repo/doc1.md');

			handler.handleMessage(client, { type: 'auto_run_queue', action: 'list' });

			expect(lastResponse().success).toBe(true);
			expect(lastResponse().queues.map((q: { agentId: string }) => q.agentId)).toEqual([
				'session-1',
			]);
		});

		it('should remove one queued run and report a miss', async () => {
			const queueId = await queueRun('/repo/doc1.md');
			await queueRun('/repo/doc2.md');

			handler.handleMessage(client, {
				type: 'auto_run_queue',
				action: 'remove',
				sessionId: 'session-1',
				queueId,
			});
			expect(lastResponse()).toMatchObject({ success: true, removed: queueId });
			expect(lastResponse().queue.items).toHaveLength(1);

			handler.handleMessage(client, {
				type: 'auto_run_queue',
				action: 'remove',
				sessionId: 'session-1',
				queueId: 'missing',
			});
			expect(lastResponse().success).toBe(false);
			expect(lastResponse().error).toContain('missing');
		});

		it('should clear a queue', async () => {
			await queueRun('/repo/doc1.md');
			await queueRun('/repo/doc2.md');

			handler.handleMessage(client, {
				type: 'auto_run_queue',
				action: 'clear',
				sessionId: 'session-1',
			});

			expect(lastResponse()).toMatchObject({ success: true, cleared: 2 });
			expect(lastResponse().queue.items).toEqual([]);
		});

		it('should resume a held queue and start the next run on an idle agent', async () => {
			await queueRun('/repo/doc1.md');
			// A Stop holds the queue instead of starting the next run.
			getAutoRunStateTracker().update('session-1', { isRunning: true, isStopping: true });
			getAutoRunStateTracker().update('session-1', null);

			handler.handleMessage(client, {
				type: 'auto_run_queue',
				action: 'resume',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => expect(lastResponse().started).toBe(true));
			expect(lastResponse().success).toBe(true);
			expect(launch).toHaveBeenCalledTimes(1);
		});

		it('should report resume with nothing queued as a failure', async () => {
			handler.handleMessage(client, {
				type: 'auto_run_queue',
				action: 'resume',
				sessionId: 'session-1',
			});

			await vi.waitFor(() => expect(lastResponse().type).toBe('auto_run_queue_result'));
			expect(lastResponse().success).toBe(false);
			expect(lastResponse().error).toContain('No queued Auto Runs');
		});

		it('should reject an unknown action and a write without sessionId', () => {
			handler.handleMessage(client, { type: 'auto_run_queue', action: 'shuffle' });
			expect(lastResponse()).toMatchObject({ success: false });
			expect(lastResponse().error).toContain('shuffle');

			handler.handleMessage(client, { type: 'auto_run_queue', action: 'clear' });
			expect(lastResponse()).toMatchObject({ success: false, error: 'Missing sessionId' });
		});

		it('should fail cleanly before the queue is wired', () => {
			resetAutoRunLaunchQueue();

			handler.handleMessage(client, { type: 'auto_run_queue', sessionId: 'session-1' });

			expect(lastResponse()).toMatchObject({
				success: false,
				error: 'Auto Run queue not available',
			});
		});
	});
	describe('Run-in-Worktree git APIs (Web → Desktop)', () => {
		it.each(['get_git_branches', 'list_worktrees'] as const)(
			'should reject %s without sessionId',
			(type) => {
				const response = sendSync({ type });
				expect(response.type).toBe('error');
				expect(response.message).toContain('Missing sessionId');
			}
		);

		it('should forward get_git_branches and emit branches list', async () => {
			const response = await sendAndAwaitReply({
				type: 'get_git_branches',
				sessionId: 'session-1',
				requestId: 'req-1',
			});

			expect(callbacks.getGitBranchesForSession).toHaveBeenCalledWith('session-1');
			expect(response).toMatchObject({
				type: 'git_branches',
				branches: ['main', 'feature/x'],
				currentBranch: 'main',
				requestId: 'req-1',
			});
		});

		it('should forward list_worktrees and emit worktrees list', async () => {
			(callbacks.listWorktreesForSession as any).mockResolvedValueOnce({
				worktrees: [{ path: '/repo/wt-1', branch: 'feat/x', isBare: false }],
			});
			const response = await sendAndAwaitReply({
				type: 'list_worktrees',
				sessionId: 'session-1',
				requestId: 'req-2',
			});

			expect(callbacks.listWorktreesForSession).toHaveBeenCalledWith('session-1');
			expect(response).toMatchObject({
				type: 'worktrees_list',
				worktrees: [{ path: '/repo/wt-1', branch: 'feat/x', isBare: false }],
				requestId: 'req-2',
			});
		});

		it.each(['get_git_branches', 'list_worktrees'] as const)(
			'should error when %s callback is not configured',
			(type) => {
				const response = sendWithBareHandler({ type, sessionId: 'session-1' });
				expect(response.type).toBe('error');
				expect(response.message).toContain('not configured');
			}
		);
	});

	describe('Select Session with Focus (Web → Desktop)', () => {
		it.each([
			['with focus flag', { focus: true }, [undefined, true], true],
			['with focus and tabId', { tabId: 'tab-3', focus: true }, ['tab-3', true], false],
			['without focus flag', {}, [undefined, undefined], false],
		] as const)(
			'should forward session selection %s',
			async (_label, extra, expectedArgs, checkReply) => {
				const response = await sendAndAwaitReply({
					type: 'select_session',
					sessionId: 'session-2',
					...extra,
				});

				expect(callbacks.selectSession).toHaveBeenCalledWith('session-2', ...expectedArgs);
				if (checkReply) {
					expect(response).toMatchObject({ type: 'select_session_result', success: true });
				}
			}
		);
	});

	describe('Movement ID validation', () => {
		it.each(['begin', 'add', 'update', 'move', 'remove', 'progress'] as const)(
			'rejects surrounding whitespace for movement %s',
			(op) => {
				callbacks.movementView = vi.fn().mockResolvedValue(true);
				const response = sendSync({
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
				expect(response).toMatchObject({
					type: 'movement_result',
					success: false,
					error: 'Movement item id must not contain surrounding whitespace',
				});
			}
		);

		it.each([
			[
				'designer inspection',
				'getMovementDesignerInspection',
				{ type: 'get_movement_designer_inspection', id: ' item-1 ' },
				'movement_designer_inspection_result',
			],
			[
				'designer interaction',
				'interactMovementDesigner',
				{
					type: 'interact_movement_designer',
					id: ' item-1 ',
					action: { kind: 'click', selector: '#save' },
				},
				'movement_designer_interaction_result',
			],
		] as const)('rejects surrounding whitespace before %s', (_label, cbKey, msg, resultType) => {
			(callbacks as any)[cbKey] = vi.fn();
			const response = sendSync(msg);

			expect((callbacks as any)[cbKey]).not.toHaveBeenCalled();
			expect(response).toMatchObject({
				type: resultType,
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
			const response = sendSync({
				type: 'movement',
				op: 'progress',
				id: 'checkout',
				...progress,
			});

			expect(callbacks.movementView).not.toHaveBeenCalled();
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
			const response = sendSync({ type: 'movement', op: 'begin', id: 'mockup' });

			expect(callbacks.movementView).not.toHaveBeenCalled();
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
				const response = sendSync({ type: 'movement', op, id: 'mockup', viewType: 'html' });

				expect(callbacks.movementView).not.toHaveBeenCalled();
				expect(response).toMatchObject({
					type: 'movement_result',
					success: false,
					error: `Movement ${op} requires HTML content when viewType is 'html'`,
				});
			}
		);
	});

	describe('Cue Pipeline Mutations (Web/CLI → Desktop)', () => {
		const samplePipeline = {
			id: 'pipeline-Foo',
			name: 'Foo',
			color: '#06b6d4',
			nodes: [],
			edges: [],
		};

		it('cue_pipeline_list returns the daemon-supplied list verbatim', async () => {
			(callbacks.listCuePipelines as ReturnType<typeof vi.fn>).mockResolvedValue({
				pipelines: [samplePipeline],
			});
			const response = await sendAndAwaitReply({ type: 'cue_pipeline_list', requestId: 'req-1' });

			expect(callbacks.listCuePipelines).toHaveBeenCalledTimes(1);
			expect(response).toMatchObject({
				type: 'cue_pipeline_list_result',
				pipelines: [samplePipeline],
				requestId: 'req-1',
			});
		});

		it('cue_pipeline_get returns the daemon-supplied pipeline (or null)', async () => {
			(callbacks.getCuePipeline as ReturnType<typeof vi.fn>).mockResolvedValue(samplePipeline);
			const response = await sendAndAwaitReply({ type: 'cue_pipeline_get', identifier: 'Foo' });

			expect(callbacks.getCuePipeline).toHaveBeenCalledWith('Foo');
			expect(response).toMatchObject({
				type: 'cue_pipeline_get_result',
				pipeline: samplePipeline,
			});
		});

		it('cue_pipeline_set forwards identifier, payload, and policy', async () => {
			const response = await sendAndAwaitReply({
				type: 'cue_pipeline_set',
				identifier: 'Foo',
				pipeline: samplePipeline,
				policy: 'add',
			});

			expect(callbacks.setCuePipeline).toHaveBeenCalledWith('Foo', samplePipeline, 'add');
			expect(response).toMatchObject({ type: 'cue_pipeline_set_result', result: { ok: true } });
		});

		it.each([
			[
				'cue_pipeline_get rejects empty identifier',
				{ type: 'cue_pipeline_get' },
				'Missing identifier',
			],
			[
				'cue_pipeline_set rejects invalid policy',
				{ type: 'cue_pipeline_set', identifier: 'Foo', pipeline: {}, policy: 'destroy' },
				'Invalid policy',
			],
			[
				'cue_pipeline_set rejects missing payload',
				{ type: 'cue_pipeline_set', identifier: 'Foo', policy: 'add' },
				'Missing pipeline payload',
			],
			[
				'cue_bundle_import rejects a message with no request',
				{ type: 'cue_bundle_import' },
				'Missing bundle request',
			],
		])('%s', (_label, msg, expectedMessage) => {
			const response = sendSync(msg);
			expect(response.type).toBe('error');
			expect(response.message).toContain(expectedMessage);
		});

		it('cue_pipeline_set surfaces structured failure results unchanged', async () => {
			(callbacks.setCuePipeline as ReturnType<typeof vi.fn>).mockResolvedValue({
				ok: false,
				code: 'already_exists',
				message: 'pipeline "Foo" already exists',
			});
			const response = await sendAndAwaitReply({
				type: 'cue_pipeline_set',
				identifier: 'Foo',
				pipeline: samplePipeline,
				policy: 'add',
			});

			expect(callbacks.setCuePipeline).toHaveBeenCalled();
			expect(response.type).toBe('cue_pipeline_set_result');
			expect(response.result.ok).toBe(false);
			expect(response.result.code).toBe('already_exists');
		});

		it('cue_pipeline_remove forwards identifier and surfaces result', async () => {
			const response = await sendAndAwaitReply({ type: 'cue_pipeline_remove', identifier: 'Foo' });

			expect(callbacks.removeCuePipeline).toHaveBeenCalledWith('Foo');
			expect(response).toMatchObject({ type: 'cue_pipeline_remove_result', result: { ok: true } });
		});

		it('cue_bundle_export runs the export and returns its outcome', async () => {
			const request = { agentId: 'a1', outputPath: '/tmp/b.zip' };
			const response = await sendAndAwaitReply({
				type: 'cue_bundle_export',
				request,
				requestId: 'r1',
			});

			expect(callbacks.exportCueBundle).toHaveBeenCalledWith(request);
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
			const response = await sendAndAwaitReply({ type: 'cue_bundle_import', request });

			expect(callbacks.importCueBundle).toHaveBeenCalledWith(request);
			expect(response.type).toBe('cue_bundle_import_result');
			expect(response.outcome).toMatchObject({ ok: false, code: 'CONFLICTS' });
			expect(response.outcome.details.conflicts).toHaveLength(1);
		});

		it('cue_bundle_export reports a failure to run as an error', async () => {
			(callbacks.exportCueBundle as ReturnType<typeof vi.fn>).mockRejectedValue(
				new Error('Cue bundles are not ready yet')
			);
			const response = await sendAndAwaitReply({
				type: 'cue_bundle_export',
				request: { agentId: 'a' },
			});
			expect(response.type).toBe('error');
			expect(response.message).toContain('not ready yet');
		});
	});

	describe('get_cue_fleet (maestro-cli cue fleet)', () => {
		const summary = { generatedAtMs: 1, pipelineCount: 2, agentCount: 2 };
		const hourRuns = [{ sessionId: 'alpha', subscriptionName: 'Nightly Digest', runs: 3 }];

		it('replies cue_fleet with the summary and hour runs, forwarding the request', async () => {
			callbacks.getCueFleet = vi.fn().mockResolvedValue({ summary, hourRuns });
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, {
				type: 'get_cue_fleet',
				hourStartMs: 1_700_000_000_000,
				includeHeartbeats: true,
				requestId: 'req-fleet',
			});

			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			expect(callbacks.getCueFleet).toHaveBeenCalledWith({
				hourStartMs: 1_700_000_000_000,
				includeHeartbeats: true,
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response).toMatchObject({
				type: 'cue_fleet',
				summary,
				hourRuns,
				requestId: 'req-fleet',
			});
		});

		it('treats a missing hour as the summary only and heartbeats as off', async () => {
			callbacks.getCueFleet = vi.fn().mockResolvedValue({ summary });
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'get_cue_fleet', includeHeartbeats: 'yes' });

			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			expect(callbacks.getCueFleet).toHaveBeenCalledWith({
				hourStartMs: undefined,
				includeHeartbeats: false,
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('cue_fleet');
			expect(response.summary).toEqual(summary);
			expect(response.hourRuns).toBeUndefined();
		});

		it.each([['10'], [Number.NaN], [Number.POSITIVE_INFINITY], [null]])(
			'rejects hourStartMs %s without calling the engine',
			(hourStartMs) => {
				callbacks.getCueFleet = vi.fn().mockResolvedValue({ summary });
				handler.setCallbacks(callbacks);

				handler.handleMessage(client, {
					type: 'get_cue_fleet',
					hourStartMs,
					requestId: 'req-bad',
				});

				expect(callbacks.getCueFleet).not.toHaveBeenCalled();
				const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
				expect(response.type).toBe('error');
				expect(response.message).toContain('Invalid hourStartMs');
				expect(response.requestId).toBe('req-bad');
			}
		);

		it('errors when the engine is not running (callback returns null)', async () => {
			callbacks.getCueFleet = vi.fn().mockResolvedValue(null);
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'get_cue_fleet', requestId: 'req-null' });

			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Cue engine is not running');
			expect(response.requestId).toBe('req-null');
		});

		it('errors when the callback rejects', async () => {
			callbacks.getCueFleet = vi.fn().mockRejectedValue(new Error('db closed'));
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'get_cue_fleet' });

			await vi.waitFor(() => {
				expect((client.socket.send as any).mock.calls.length).toBeGreaterThan(0);
			});
			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Failed to get Cue fleet summary: db closed');
		});

		it('errors when no fleet callback is registered', () => {
			callbacks.getCueFleet = undefined;
			handler.setCallbacks(callbacks);

			handler.handleMessage(client, { type: 'get_cue_fleet' });

			const response = JSON.parse((client.socket.send as any).mock.calls.at(-1)[0]);
			expect(response.type).toBe('error');
			expect(response.message).toContain('Cue fleet summary not available');
		});
	});

	describe('Unknown Message Types', () => {
		it('should echo unknown message types for debugging', () => {
			const response = sendSync({ type: 'unknown_type', someData: 'test' });
			expect(response.type).toBe('echo');
			expect(response.originalType).toBe('unknown_type');
		});
	});

	describe('Callback Not Configured', () => {
		it.each([
			[
				'executeCommand',
				{ type: 'send_command', sessionId: 'session-1', command: 'test' },
				{ getSessionDetail: vi.fn().mockReturnValue({ state: 'idle', inputMode: 'ai' }) },
				'command_result',
				'error',
			],
			[
				'switchMode',
				{ type: 'switch_mode', sessionId: 'session-1', mode: 'terminal' },
				{},
				'error',
				'message',
			],
			['selectSession', { type: 'select_session', sessionId: 'session-1' }, {}, 'error', 'message'],
			[
				'selectTab',
				{ type: 'select_tab', sessionId: 'session-1', tabId: 'tab-1' },
				{},
				'error',
				'message',
			],
		] as const)('should handle missing %s callback', (_name, msg, partial, type, errField) => {
			const response = sendWithBareHandler(msg, partial);
			expect(response.type).toBe(type);
			if (type === 'command_result') expect(response.success).toBe(false);
			expect(response[errField]).toContain('not configured');
		});
	});

	describe('File Tree Path Traversal Protection', () => {
		it.each([
			[
				'when session has no cwd',
				null,
				{ sessionId: 'session-1', path: '/etc/passwd' },
				'Cannot resolve session working directory',
			],
			[
				'when sessionId is empty',
				null,
				{ sessionId: '', path: '/' },
				'Cannot resolve session working directory',
			],
			[
				'for path outside session cwd',
				{ state: 'idle', inputMode: 'ai', cwd: '/home/user/project' },
				{ sessionId: 'session-1', path: '/etc' },
				'outside the session working directory',
			],
		])('should reject get_file_tree %s', (_label, detail, payload, expectedMessage) => {
			callbacks.getSessionDetail = vi.fn().mockReturnValue(detail);
			handler.setCallbacks(callbacks);

			const response = sendSync({ type: 'get_file_tree', ...payload });
			expect(response.type).toBe('error');
			expect(response.message).toContain(expectedMessage);
		});
	});

	describe('Terminal Session Ownership', () => {
		it.each([
			['terminal_write', { sessionId: 'session-1', data: 'ls\r' }],
			['terminal_resize', { sessionId: 'session-1', cols: 80, rows: 24 }],
		] as const)('should reject %s when client is not subscribed to session', (type, payload) => {
			client.subscribedSessionId = 'other-session';
			const response = sendSync({ type, ...payload });

			expect(response.type).toBe(`${type}_result`);
			expect(response.success).toBe(false);
			expect(response.error).toContain('Not subscribed');
		});

		it.each([
			[
				'terminal_write',
				{ sessionId: 'session-1', data: 'ls\r' },
				'writeToTerminal',
				['session-1', 'ls\r'],
			],
			[
				'terminal_resize',
				{ sessionId: 'session-1', cols: 120, rows: 40 },
				'resizeTerminal',
				['session-1', 120, 40],
			],
		] as const)(
			'should allow %s when client is subscribed to the session',
			(type, payload, cbKey, expectedArgs) => {
				client.subscribedSessionId = 'session-1';
				const response = sendSync({ type, ...payload });

				expect(callbacks[cbKey]).toHaveBeenCalledWith(...expectedArgs);
				expect(response).toMatchObject({ type: `${type}_result`, success: true });
			}
		);
	});

	describe('Trigger Cue Subscription (sourceAgentId)', () => {
		it.each([
			[
				'should pass sourceAgentId through to triggerCueSubscription callback',
				{ sourceAgentId: 'agent-xyz-123' },
				[undefined, 'agent-xyz-123'],
			],
			[
				'should pass prompt and sourceAgentId together',
				{ prompt: 'custom prompt', sourceAgentId: 'agent-abc' },
				['custom prompt', 'agent-abc'],
			],
			['should pass undefined sourceAgentId when not provided', {}, [undefined, undefined]],
		] as const)('%s', async (_label, extra, expectedArgs) => {
			handler.handleMessage(client, {
				type: 'trigger_cue_subscription',
				subscriptionName: 'my-sub',
				...extra,
			} as WebClientMessage);

			await vi.waitFor(() => {
				expect(callbacks.triggerCueSubscription).toHaveBeenCalledWith('my-sub', ...expectedArgs);
			});
		});

		it('should return trigger_cue_subscription_result on success', async () => {
			const response = await sendAndAwaitReply({
				type: 'trigger_cue_subscription',
				subscriptionName: 'my-sub',
				sourceAgentId: 'agent-xyz',
			});

			expect(response).toMatchObject({
				type: 'trigger_cue_subscription_result',
				success: true,
				subscriptionName: 'my-sub',
			});
		});

		it('should reject missing subscriptionName', () => {
			const response = sendSync({
				type: 'trigger_cue_subscription',
				sourceAgentId: 'agent-xyz',
			});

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

		it.each([
			['POSIX-absolute filenames', '/etc/passwd', /Invalid filename/],
			['Windows drive-letter absolute filenames', 'C:/tmp/doc.md', undefined],
			['traversal sequences', '../secrets.md', undefined],
		] as const)('rejects %s', (_label, filename, pattern) => {
			const response = sendSync({
				type: 'reset_auto_run_doc_tasks',
				sessionId: 'session-1',
				filename,
			});

			expect(response.type).toBe('error');
			if (pattern) expect(response.message).toMatch(pattern);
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

		it.each([
			['absolute POSIX filenames', [{ filename: '/etc/passwd' }], /Invalid playbook documents/],
			['Windows drive-letter absolute filenames', [{ filename: 'C:\\tmp\\doc.md' }], undefined],
			['backslash separators', [{ filename: 'loop\\step-1' }], undefined],
			['`..` traversal segments', [{ filename: '../secrets' }], undefined],
			// Review feedback - a truthy non-boolean value was being silently
			// flipped to true. The validator now refuses anything that isn't
			// strictly a boolean.
			[
				'non-boolean resetOnCompletion rather than coercing it',
				[{ filename: 'a', resetOnCompletion: 'yes' as unknown as boolean }],
				undefined,
			],
		] as const)('rejects %s', (_label, documents, pattern) => {
			const response = sendSync(validPayload({ documents }));
			expect(response.type).toBe('error');
			if (pattern) expect(response.message).toMatch(pattern);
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
			const response = await sendAndAwaitReply({
				type: 'create_gist',
				sessionId: 'session-1',
				description: 'My gist',
				isPublic: false,
			});

			expect(callbacks.createGist).toHaveBeenCalledWith('session-1', 'My gist', false, undefined);
			expect(response).toMatchObject({
				type: 'create_gist_result',
				success: true,
				gistUrl: 'https://gist.example',
			});
		});

		it('defaults description to "" and isPublic to false when omitted', async () => {
			handler.handleMessage(client, { type: 'create_gist', sessionId: 'session-1' });

			await vi.waitFor(() => {
				expect(callbacks.createGist).toHaveBeenCalledWith('session-1', '', false, undefined);
			});
		});

		it('surfaces rejected callback errors as create_gist_result', async () => {
			(callbacks.createGist as any).mockRejectedValue(new Error('boom'));
			const response = await sendAndAwaitReply({ type: 'create_gist', sessionId: 'session-1' });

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

		it.each([
			['sessionId is missing', {}, 'sessionId'],
			[
				'non-boolean isPublic to prevent private→public leaks',
				{ sessionId: 'session-1', isPublic: 'false' },
				'isPublic',
			],
			[
				'a blank agentSessionId instead of publishing the open tabs',
				{ sessionId: 'session-1', agentSessionId: '' },
				'agentSessionId',
			],
			[
				'a non-string agentSessionId',
				{ sessionId: 'session-1', agentSessionId: 42 },
				'agentSessionId',
			],
		])('rejects %s via create_gist_result', (_label, payload, expectedError) => {
			const response = sendSync({ type: 'create_gist', ...payload });

			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
			expect(callbacks.createGist).not.toHaveBeenCalled();
		});

		it('replies with create_gist_result when createGist callback is unconfigured', () => {
			callbacks.createGist = undefined;
			handler.setCallbacks(callbacks);

			const response = sendSync({ type: 'create_gist', sessionId: 'session-1' });
			expect(response.type).toBe('create_gist_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('not configured');
		});
	});

	describe('Marketplace (Playbook Exchange)', () => {
		it('returns the manifest payload on marketplace_get_manifest', async () => {
			const response = await sendAndAwaitReply({
				type: 'marketplace_get_manifest',
				requestId: 'req-1',
			});

			expect(callbacks.getMarketplaceManifest).toHaveBeenCalledWith({ refresh: false });
			expect(response).toMatchObject({
				type: 'marketplace_get_manifest_result',
				success: true,
				requestId: 'req-1',
			});
			expect(response.manifest).toBeDefined();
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
			const response = sendSync({
				type: 'marketplace_get_document',
				playbookPath: 'category/sample',
				filename: '../../etc/passwd',
				requestId: 'req-3',
			});

			expect(callbacks.getMarketplaceDocument).not.toHaveBeenCalled();
			// Validation failures use the request-scoped result type so a CLI
			// waiting on `marketplace_get_document_result` doesn't time out
			// (coderabbit feedback).
			expect(response).toMatchObject({
				type: 'marketplace_get_document_result',
				success: false,
				requestId: 'req-3',
			});
			expect(response.error).toContain('Invalid filename');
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
			['/etc/passwd', 'absolute path'],
		])('rejects marketplace_get_document playbookPath with %s (%s)', (playbookPath) => {
			const response = sendSync({
				type: 'marketplace_get_document',
				playbookPath,
				filename: 'README',
				requestId: 'req-traversal',
			});

			expect(callbacks.getMarketplaceDocument).not.toHaveBeenCalled();
			expect(response.type).toBe('marketplace_get_document_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain('Local filesystem paths are not allowed');
		});

		it('returns document content on marketplace_get_document', async () => {
			const response = await sendAndAwaitReply({
				type: 'marketplace_get_document',
				playbookPath: 'category/sample',
				filename: 'STEP_1',
				requestId: 'req-4',
			});

			expect(callbacks.getMarketplaceDocument).toHaveBeenCalledWith('category/sample', 'STEP_1');
			expect(response).toMatchObject({
				type: 'marketplace_get_document_result',
				success: true,
				content: '# doc',
			});
		});

		it('returns README content on marketplace_get_readme', async () => {
			const response = await sendAndAwaitReply({
				type: 'marketplace_get_readme',
				playbookPath: 'category/sample',
				requestId: 'req-5',
			});

			expect(callbacks.getMarketplaceReadme).toHaveBeenCalledWith('category/sample');
			expect(response).toMatchObject({
				type: 'marketplace_get_readme_result',
				success: true,
				content: '# readme',
			});
		});

		it('imports a playbook on marketplace_import_playbook', async () => {
			const response = await sendAndAwaitReply({
				type: 'marketplace_import_playbook',
				sessionId: 'session-1',
				playbookId: 'pb-1',
				targetFolderName: 'my-folder',
				requestId: 'req-6',
			});

			expect(callbacks.importMarketplacePlaybook).toHaveBeenCalledWith(
				'session-1',
				'pb-1',
				'my-folder'
			);
			expect(response).toMatchObject({
				type: 'marketplace_import_playbook_result',
				success: true,
				sessionId: 'session-1',
			});
		});

		it.each([
			[
				'missing required fields via typed result',
				{ sessionId: 'session-1', playbookId: 'pb-1', requestId: 'req-7' },
				'targetFolderName',
			],
			[
				'separators in targetFolderName',
				{
					sessionId: 'session-1',
					playbookId: 'pb-1',
					targetFolderName: '../escape',
					requestId: 'req-7b',
				},
				'separators',
			],
		])('rejects marketplace_import_playbook with %s', (_label, payload, expectedError) => {
			const response = sendSync({ type: 'marketplace_import_playbook', ...payload });

			expect(callbacks.importMarketplacePlaybook).not.toHaveBeenCalled();
			expect(response.type).toBe('marketplace_import_playbook_result');
			expect(response.success).toBe(false);
			expect(response.error).toContain(expectedError);
		});

		it('replies with marketplace_get_manifest_result when callback unconfigured', () => {
			callbacks.getMarketplaceManifest = undefined;
			handler.setCallbacks(callbacks);

			const response = sendSync({ type: 'marketplace_get_manifest', requestId: 'req-8' });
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

			const response = sendSync({ type: 'list_desktop_sessions', requestId: 'req-1' });
			expect(response).toMatchObject({
				type: 'desktop_sessions_list',
				success: true,
				requestId: 'req-1',
			});
			expect(response.sessions).toHaveLength(1);
			expect(response.sessions[0].tabId).toBe('tab-1');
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
			const response = sendSync({ type: 'list_desktop_sessions', requestId: 'req-scope' });
			expect(response).toMatchObject({ ...snapshot, success: true, requestId: 'req-scope' });
		});

		it('fails closed when the callback is unconfigured rather than retiring membership', () => {
			// Preserve request/response pairing, but never treat missing metadata
			// as evidence that every previously supervised tab has closed.
			callbacks.listDesktopSessions = undefined;
			handler.setCallbacks(callbacks);

			const response = sendSync({ type: 'list_desktop_sessions', requestId: 'req-1' });
			expect(response).toMatchObject({
				type: 'desktop_sessions_list',
				success: false,
				error: 'Desktop sessions not configured',
				requestId: 'req-1',
			});
			expect(response.sessions).toBeUndefined();
			expect(response.capturedAt).toBeUndefined();
		});

		it('returns a timestamped empty snapshot when the configured callback has no tabs', () => {
			callbacks.listDesktopSessions = vi.fn().mockReturnValue([]);
			handler.setCallbacks(callbacks);
			const before = Date.now();

			const response = sendSync({ type: 'list_desktop_sessions', requestId: 'req-empty' });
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

			const response = sendSync({ type: 'list_desktop_sessions', requestId: 'req-1' });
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

		it('forwards tabId / sinceMs / tail to the callback and returns the result', async () => {
			(callbacks.getSessionHistory as any).mockResolvedValue(mockHistory);
			const response = await sendAndAwaitReply({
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
			expect(response).toMatchObject({
				type: 'session_history_result',
				success: true,
				tabId: 'tab-1',
				requestId: 'req-2',
			});
			expect(response.messages).toHaveLength(1);
		});

		it('emits MISSING_TAB_ID when tabId is omitted', () => {
			const response = sendSync({ type: 'get_session_history', requestId: 'req-2' });

			expect(response).toMatchObject({
				type: 'session_history_result',
				success: false,
				code: 'MISSING_TAB_ID',
			});
			expect(callbacks.getSessionHistory).not.toHaveBeenCalled();
		});

		it('emits TAB_NOT_FOUND when the desktop has no matching tab', async () => {
			(callbacks.getSessionHistory as any).mockResolvedValue(null);
			const response = await sendAndAwaitReply({
				type: 'get_session_history',
				tabId: 'tab-bogus',
				requestId: 'req-3',
			});

			expect(response).toMatchObject({
				type: 'session_history_result',
				success: false,
				code: 'TAB_NOT_FOUND',
			});
		});

		it("answers a hosted tab from its host's transcript, never the local record", async () => {
			const getHostedSessionHistory = vi.fn().mockResolvedValue(mockHistory);
			handler.setCallbacks({ ...callbacks, getHostedSessionHistory });
			const response = await sendAndAwaitReply({
				type: 'get_session_history',
				tabId: 'tab-1',
				tail: 5,
				requestId: 'req-h',
			});

			expect(getHostedSessionHistory).toHaveBeenCalledWith('tab-1', {
				sinceMs: undefined,
				tail: 5,
			});
			expect(callbacks.getSessionHistory).not.toHaveBeenCalled();
			expect(response).toMatchObject({ success: true, tabId: 'tab-1', requestId: 'req-h' });
		});

		it('emits HOST_UNREACHABLE with the reason when the host cannot be read', async () => {
			const getHostedSessionHistory = vi
				.fn()
				.mockRejectedValue(new Error('Peer "pedtome" is not connected.'));
			handler.setCallbacks({ ...callbacks, getHostedSessionHistory });
			const response = await sendAndAwaitReply({
				type: 'get_session_history',
				tabId: 'tab-1',
				requestId: 'req-u',
			});

			expect(response).toMatchObject({
				type: 'session_history_result',
				success: false,
				code: 'HOST_UNREACHABLE',
				error: 'Peer "pedtome" is not connected.',
				requestId: 'req-u',
			});
		});

		it('coerces a negative tail to undefined rather than passing it through', () => {
			// Negative tail would silently invert `slice(-N)` semantics on the
			// desktop side ("everything except the last N" instead of "last N").
			// Drop it at the boundary so a buggy caller can never poison the
			// desktop's read.
			(callbacks.getSessionHistory as any).mockResolvedValue(mockHistory);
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
			const payload = await sendAndAwaitReply({
				type: 'update_session_cwd',
				sessionId: 'session-1',
				newCwd: '/Users/me/cases/archive/2024-Q4/case-123',
				requestId: 'req-1',
			});

			expect(callbacks.updateSessionCwd).toHaveBeenCalledWith(
				'session-1',
				'/Users/me/cases/archive/2024-Q4/case-123'
			);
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
			const payload = await sendAndAwaitReply({
				type: 'update_session_cwd',
				sessionId: 'session-1',
				newCwd: '/tmp/elsewhere',
			});

			expect(payload).toMatchObject({
				type: 'update_session_cwd_result',
				success: false,
				error: 'Agent process is running; stop it before changing cwd',
			});
		});

		it.each([
			['missing sessionId', { newCwd: '/tmp/foo' }, 'sessionId'],
			['empty newCwd', { sessionId: 'session-1', newCwd: '   ' }, 'newCwd'],
		])('rejects update with %s', (_label, fields, expectedMessage) => {
			const payload = sendSync({ type: 'update_session_cwd', ...fields });

			expect(callbacks.updateSessionCwd).not.toHaveBeenCalled();
			expect(payload.type).toBe('error');
			expect(payload.message).toContain(expectedMessage);
		});
	});

	describe('Create Worktree Session (CLI → Desktop)', () => {
		it('forwards parent + trimmed config to the callback and echoes the new id', async () => {
			(callbacks.createWorktreeSession as any).mockResolvedValue({
				success: true,
				sessionId: 'wt-1',
			});
			const payload = await sendAndAwaitReply({
				type: 'create_worktree_session',
				parentSessionId: 'parent-1',
				branchName: '  feature/foo  ',
				baseBranch: '  rc  ',
				requestId: 'req-1',
			});

			expect(callbacks.createWorktreeSession).toHaveBeenCalledWith(
				'parent-1',
				{ branchName: 'feature/foo', baseBranch: 'rc' },
				false
			);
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
			const payload = await sendAndAwaitReply({
				type: 'create_worktree_session',
				parentSessionId: 'parent-9',
				branchName: 'feature/bar',
			});

			expect(payload).toMatchObject({
				type: 'create_worktree_session_result',
				success: false,
				error: 'Parent agent parent-9 not found',
			});
		});

		it.each([
			['a missing parentSessionId', { branchName: 'feature/bar' }, 'parentSessionId'],
			[
				'a missing/empty branchName',
				{ parentSessionId: 'parent-1', branchName: '   ' },
				'branchName',
			],
		])('rejects %s', (_label, fields, expectedMessage) => {
			const payload = sendSync({ type: 'create_worktree_session', ...fields });

			expect(callbacks.createWorktreeSession).not.toHaveBeenCalled();
			expect(payload.type).toBe('error');
			expect(payload.message).toContain(expectedMessage);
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

		it.each([
			['an unknown icon at the socket boundary', { icon: 'sparkle-pony' }, 'Unknown icon'],
			[
				'an emoji and an icon together at the socket boundary',
				{ emoji: '🚀', icon: 'rocket' },
				null,
			],
			[
				'non-string parentGroupId values instead of creating a root group',
				{ parentGroupId: 42 },
				null,
			],
		] as const)('rejects %s', (_label, extra, expectedMessage) => {
			const payload = sendSync({ type: 'create_group', name: 'Project', ...extra });

			expect(callbacks.createGroup).not.toHaveBeenCalled();
			if (expectedMessage) {
				expect(payload.type).toBe('error');
				expect(payload.message).toContain(expectedMessage);
			}
		});

		it.each([
			[
				'a validated update_group request',
				{ name: 'Renamed', icon: 'Shield', color: '#22c55e', requestId: 'request-2' },
				{ name: 'Renamed', icon: 'shield', color: '#22C55E' },
			],
			[
				'an explicit clear list on update_group',
				{ clear: ['icon', 'parent'] },
				{ clear: ['icon', 'parent'] },
			],
			['a hide request on update_group', { hidden: true }, { hidden: true }],
			['a show request on update_group', { hidden: false }, { hidden: false }],
			['a collapse request on update_group', { collapsed: true }, { collapsed: true }],
			['an expand request on update_group', { collapsed: false }, { collapsed: false }],
		])('forwards %s', async (_label, fields, expectedPatch) => {
			handler.handleMessage(client, {
				type: 'update_group',
				groupId: 'group-1',
				...fields,
			} as WebClientMessage);

			await vi.waitFor(() => {
				expect(callbacks.updateGroup).toHaveBeenCalledWith('group-1', expectedPatch);
			});
		});

		it.each([
			['no groupId', { name: 'Renamed' }, 'groupId'],
			['that changes nothing', { groupId: 'group-1' }, 'Nothing to update'],
			['an unknown clear target', { groupId: 'group-1', clear: ['collapsed'] }, null],
			['whose hidden is not a boolean', { groupId: 'group-1', hidden: 'true' }, null],
			[
				'whose collapsed is not a boolean',
				{ groupId: 'group-1', collapsed: 1 },
				'Invalid collapsed',
			],
		] as const)('rejects an update_group with %s', (_label, fields, expectedMessage) => {
			const payload = sendSync({ type: 'update_group', ...fields });

			expect(callbacks.updateGroup).not.toHaveBeenCalled();
			if (expectedMessage) expect(payload.message).toContain(expectedMessage);
		});
	});

	describe('launch_goal_run verify command', () => {
		const launch = (extra: Record<string, unknown>) =>
			handler.handleMessage(client, {
				type: 'launch_goal_run',
				sessionId: 'session-1',
				goal: 'ship it',
				...extra,
			});
		const replies = () =>
			vi.mocked(client.socket.send).mock.calls.map((call) => JSON.parse(String(call[0])));
		let launchGoalRun: ReturnType<typeof vi.fn>;

		beforeEach(() => {
			launchGoalRun = vi.fn().mockResolvedValue({ success: true, tabId: 't' });
			handler.setCallbacks({ ...callbacks, launchGoalRun });
		});

		it('passes it on trimmed and echoes it, so the caller knows it is enforced', async () => {
			launch({ verifyCommand: ' npm test ' });
			expect(launchGoalRun).toHaveBeenCalledWith(
				'session-1',
				expect.objectContaining({ verifyCommand: 'npm test' })
			);
			await vi.waitFor(() =>
				expect(replies()).toContainEqual(
					expect.objectContaining({ type: 'launch_goal_run_result', verifyCommand: 'npm test' })
				)
			);
		});

		it('adds nothing to a launch without one', () => {
			launch({});
			expect(launchGoalRun.mock.calls[0][1]).not.toHaveProperty('verifyCommand');
		});

		it.each([42, 'a\nb'])('refuses %j', (verifyCommand) => {
			launch({ verifyCommand });
			expect(launchGoalRun).not.toHaveBeenCalled();
			expect(replies()[0].type).toBe('error');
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
	const relayTool = {
		...tool,
		id: 'sh.maestro.relay/send',
		pluginId: 'sh.maestro.relay',
		localId: 'send',
		name: 'Send reply',
		description: 'Send a message',
	};
	const fakeManager = {
		getContributions: () => ({ tools: [tool] }),
		invokeTool,
	} as unknown as PluginManager;

	function lastResult(): Record<string, unknown> {
		const calls = (client.socket.send as unknown as { mock: { calls: unknown[][] } }).mock.calls;
		return JSON.parse(calls[calls.length - 1][0] as string) as Record<string, unknown>;
	}

	async function sendAndAwait(message: Record<string, unknown>) {
		const before = vi.mocked(client.socket.send).mock.calls.length;
		handler.handleMessage(client, message as WebClientMessage);
		await vi.waitFor(() =>
			expect(vi.mocked(client.socket.send).mock.calls.length).toBeGreaterThan(before)
		);
		return lastResult();
	}

	function setRelayManager(
		tools: (typeof tool)[],
		records: Array<{ id: string; signature?: { status: string; signerKey?: string } }>
	) {
		vi.mocked(getActivePluginManager).mockReturnValue({
			getContributions: () => ({ tools }),
			getActiveRecords: () => records,
			invokeTool,
		} as unknown as PluginManager);
	}

	function setCliClient(remoteAddress = '127.0.0.1', authenticated = true) {
		client.cliAuthenticated = authenticated;
		(client.socket as unknown as { _socket: { remoteAddress: string } })._socket = {
			remoteAddress,
		};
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
		const res = await sendAndAwait({ type: 'plugins_call_tool', toolId: 'acme/ghost', args: {} });
		expect(res.ok).toBe(false);
		expect(String(res.error)).toContain('Unknown tool');
		expect(invokeTool).not.toHaveBeenCalled();
	});

	it('rejects a call when the plugins flag is off', async () => {
		vi.mocked(isPluginsFeatureEnabled).mockReturnValue(false);
		const res = await sendAndAwait({ type: 'plugins_call_tool', toolId: 'acme/dostuff', args: {} });
		expect(res.error).toBe('PluginsDisabled');
		expect(invokeTool).not.toHaveBeenCalled();
	});

	it('blocks a high-risk call (destructive args) and never invokes', async () => {
		const res = await sendAndAwait({
			type: 'plugins_call_tool',
			toolId: 'acme/dostuff',
			args: { cmd: 'delete the production database and drop all tables' },
		});
		expect(res.ok).toBe(false);
		expect(res.blocked).toBe(true);
		expect(invokeTool).not.toHaveBeenCalled();
	});

	it('invokes a low-risk call and returns the result', async () => {
		invokeTool.mockResolvedValue({ done: true });
		const res = await sendAndAwait({
			type: 'plugins_call_tool',
			toolId: 'acme/dostuff',
			args: { value: 1 },
		});
		expect(res.ok).toBe(true);
		expect(res.result).toEqual({ done: true });
		expect(invokeTool).toHaveBeenCalledWith('acme/dostuff', { value: 1 }, { callerAgentId: null });
	});

	it('binds tool identity to a run proof, ignoring forged model arguments and tabId', async () => {
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager());
		sandboxInvokeTool.mockResolvedValue({ done: true });
		const runToken = pluginToolRunIdentity.issue('agent-a');
		try {
			const res = await sendAndAwait({
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				args: { agentId: 'agent-b' },
				tabId: 'agent-b',
				runToken,
			});
			expect(res.ok).toBe(true);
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
			const res = await sendAndAwait({
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				args: { agentId: 'agent-b' },
				runToken: token,
			});
			expect(res.ok).toBe(true);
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
			const blocked = await sendAndAwait({
				type: 'plugins_call_tool',
				toolId: 'acme/dostuff',
				args: { cmd: 'delete the production database and drop all tables' },
				runToken: token,
			});
			expect(blocked.blocked).toBe(true);
			expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);

			sandboxInvokeTool.mockRejectedValueOnce(new Error('Discord rejected the send'));
			await sendAndAwait({ type: 'plugins_call_tool', toolId: 'acme/dostuff', runToken: token });
			expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);

			sandboxInvokeTool.mockImplementationOnce(async () => {
				vi.mocked(isPluginsFeatureEnabled).mockReturnValue(false);
				return { messageIds: ['124'] };
			});
			await sendAndAwait({ type: 'plugins_call_tool', toolId: 'acme/dostuff', runToken: token });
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
				const res = await sendAndAwait({
					type: 'plugins_call_tool',
					toolId: tool.id,
					runToken: token,
				});
				expect(res).toMatchObject({ ok: false, error: 'PLUGIN_DENIED' });
				expect(pluginToolRunIdentity.getReceipts(token)).toEqual([]);
			} finally {
				pluginToolRunIdentity.revoke(token);
			}
		}
	);

	it('delivers authenticated trusted Relay reply text unchanged through the MCP host boundary', async () => {
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager(relayTool));
		const runToken = pluginToolRunIdentity.issue('agent-a');
		const args = {
			text: 'Ein Release kann alle Plugins enthalten. Discuss deployment and secrets.',
			threadId: '30',
		};
		sandboxInvokeTool.mockResolvedValue({ messageIds: ['100'] });
		try {
			const res = await sendAndAwait({
				type: 'plugins_call_tool',
				toolId: relayTool.id,
				args,
				runToken,
			});
			expect(res.ok).toBe(true);
			expect(sandboxInvokeTool).toHaveBeenCalledWith('sh.maestro.relay', 'send', args, {
				runContext: expect.objectContaining({ callerAgentId: 'agent-a' }),
			});
			expect(res.result).toEqual({ messageIds: ['100'] });
		} finally {
			pluginToolRunIdentity.revoke(runToken);
		}
	});

	it.each(['missing', 'forged', 'expired', 'revoked'])(
		'denies a Relay reply with a %s run proof despite forged identity arguments',
		async (proof) => {
			setRelayManager(
				[relayTool],
				[
					{
						id: 'sh.maestro.relay',
						signature: { status: 'trusted', signerKey: RELAY_PUBLISHER_KEY },
					},
				]
			);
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
				const res = await sendAndAwait({
					type: 'plugins_call_tool',
					toolId: relayTool.id,
					args: { text: 'Release discussion', callerAgentId: 'agent-a', skipRisk: true },
					tabId: 'agent-a',
					runToken,
				});
				expect(res.error).toBe('Verified caller required');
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
			setRelayManager(
				[relayTool],
				[{ id: 'sh.maestro.relay', signature: { status: 'trusted', signerKey } }]
			);
			const runToken = pluginToolRunIdentity.issue('agent-a');
			try {
				const res = await sendAndAwait({
					type: 'plugins_call_tool',
					toolId: relayTool.id,
					args: { text: 'Release discussion' },
					runToken,
				});
				expect(String(res.error)).toContain('pinned Relay publisher');
				expect(invokeTool).not.toHaveBeenCalled();
			} finally {
				pluginToolRunIdentity.revoke(runToken);
			}
		}
	);

	it.each(['unsigned', 'untrusted', 'invalid', undefined])(
		'denies a Relay reply without live trusted signature status: %s',
		async (status) => {
			setRelayManager(
				[relayTool],
				[{ id: 'sh.maestro.relay', signature: status ? { status } : undefined }]
			);
			const runToken = pluginToolRunIdentity.issue('agent-a');
			try {
				const res = await sendAndAwait({
					type: 'plugins_call_tool',
					toolId: relayTool.id,
					args: { text: 'Release discussion' },
					runToken,
				});
				expect(String(res.error)).toContain('trusted signed plugin');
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
			setRelayManager(
				[declared],
				[
					{
						id: 'sh.maestro.relay',
						signature: { status: 'trusted', signerKey: RELAY_PUBLISHER_KEY },
					},
				]
			);
			const runToken = pluginToolRunIdentity.issue('agent-a');
			try {
				const res = await sendAndAwait({
					type: 'plugins_call_tool',
					toolId: declared.id,
					args: { text: 'Release', force: true },
					runToken,
				});
				expect(res.blocked).toBe(true);
				expect(invokeTool).not.toHaveBeenCalled();
			} finally {
				pluginToolRunIdentity.revoke(runToken);
			}
		}
	);

	it('propagates Relay destination authorization refusal instead of claiming a sent reply', async () => {
		vi.mocked(getActivePluginManager).mockReturnValue(verifiedManager(relayTool));
		sandboxInvokeTool.mockRejectedValue(new Error('Thread is not bound to caller'));
		const runToken = pluginToolRunIdentity.issue('agent-a');
		try {
			const res = await sendAndAwait({
				type: 'plugins_call_tool',
				toolId: relayTool.id,
				args: { text: 'Release', threadId: 'foreign' },
				runToken,
			});
			expect(res).toMatchObject({ ok: false, error: 'PLUGIN_DENIED' });
		} finally {
			pluginToolRunIdentity.revoke(runToken);
		}
	});

	it('host-stamps a local CLI request as automatic and returns its provider session', async () => {
		const run = vi.fn(async () => ({ success: true, response: 'hello', sessionId: 'provider-1' }));
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		setCliClient();
		const res = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'hello',
			querySource: 'user',
		});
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
		expect(res).toMatchObject({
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
		setCliClient();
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
		setCliClient();
		const first = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/absent',
		});
		expect(run).not.toHaveBeenCalled();
		expect(first).toMatchObject({ success: false, error: 'Required plugin tool unavailable' });

		const second = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		expect(run).toHaveBeenCalledWith(
			'agent-a',
			'report',
			undefined,
			expect.any(AbortSignal),
			'auto',
			undefined,
			'acme/dostuff'
		);
		expect(second).toMatchObject({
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
		setCliClient();
		const res = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		expect(res).toMatchObject({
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
		setCliClient();
		const res = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		expect(res).toMatchObject({ success: true, toolReceipts: [receipt] });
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
		setCliClient();
		const res = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'report',
			requiredToolId: 'acme/dostuff',
		});
		expect(res).toMatchObject({
			success: false,
			response: null,
			error: 'Required plugin tool became unavailable',
		});
	});

	it.each([
		['a non-loopback web client', '192.0.2.5', true],
		['a loopback browser or proxy without the CLI secret', '127.0.0.1', false],
	])('refuses the headless runner to %s', async (_label, remoteAddress, authenticated) => {
		const run = vi.fn();
		vi.mocked(getHeadlessAgentRunner).mockReturnValue(run);
		setCliClient(remoteAddress, authenticated);
		const res = await sendAndAwait({
			type: 'plugins_send_agent',
			agentId: 'agent-a',
			prompt: 'hello',
		});
		expect(res).toMatchObject({ available: false });
		expect(run).not.toHaveBeenCalled();
	});

	describe('Feedback and support package (maestro-cli feedback / support-package)', () => {
		it('support_package_create writes into an absolute dir with only the section toggles', async () => {
			const res = await sendAndAwait({
				type: 'support_package_create',
				requestId: 'sp-1',
				outputDir: '/tmp/out',
				options: { includeLogs: false, evil: 'x' },
			});
			expect(vi.mocked(generateDebugPackage).mock.calls[0][0]).toBe('/tmp/out');
			expect(vi.mocked(generateDebugPackage).mock.calls[0][2]).toEqual({ includeLogs: false });
			expect(res).toMatchObject({
				type: 'support_package_create_result',
				success: true,
				path: '/tmp/p.zip',
				requestId: 'sp-1',
			});
		});

		it('support_package_create refuses a relative outputDir', async () => {
			const res = await sendAndAwait({
				type: 'support_package_create',
				requestId: 'sp-2',
				outputDir: 'relative/dir',
			});
			expect(res).toMatchObject({ type: 'support_package_create_result', success: false });
		});

		it('codex_visualization_open passes only the known fields and opens by default', async () => {
			const res = await sendAndAwait({
				type: 'codex_visualization_open',
				requestId: 'cv-1',
				path: '/abs/chart.html',
				sessionId: 'agent-1',
				outputPath: '/tmp/out.html',
				evil: 'x',
			});
			expect(vi.mocked(exportCodexVisualization).mock.lastCall?.[0]).toEqual({
				sessionId: 'agent-1',
				path: '/abs/chart.html',
				title: undefined,
				outputPath: '/tmp/out.html',
				open: true,
			});
			expect(res).toMatchObject({
				type: 'codex_visualization_open_result',
				ok: true,
				path: '/tmp/page.html',
				opened: true,
				requestId: 'cv-1',
			});
		});

		it('codex_visualization_open honors open: false and reports a thrown write', async () => {
			vi.mocked(exportCodexVisualization).mockRejectedValueOnce(new Error('EACCES'));
			const res = await sendAndAwait({
				type: 'codex_visualization_open',
				requestId: 'cv-2',
				path: '/abs/chart.html',
				open: false,
			});
			expect(res).toMatchObject({ requestId: 'cv-2', ok: false, message: 'EACCES' });
			expect(vi.mocked(exportCodexVisualization).mock.lastCall?.[0]).toMatchObject({ open: false });
		});

		it('feedback_search passes the query through', async () => {
			const res = await sendAndAwait({ type: 'feedback_search', requestId: 'fs', query: 'tabs' });
			expect(searchFeedbackIssues).toHaveBeenCalledWith({ query: 'tabs' });
			expect(res).toMatchObject({ type: 'feedback_search_result', success: true, issues: [] });
		});

		it('feedback_submit hands the support-package collectors over only when asked', async () => {
			const res = await sendAndAwait({
				type: 'feedback_submit',
				requestId: 'sub',
				payload: { category: 'bug_report', includeDebugPackage: true },
			});
			expect(vi.mocked(submitFeedbackConversation).mock.calls[0][1]).toEqual({ settingsStore: {} });
			expect(res.type).toBe('feedback_submit_result');
			expect(String(res.issueUrl)).toContain('/issues/1');
		});

		it('feedback_submit hands performanceTracePath to the shared service, which checks it', async () => {
			// The bridge neither screens nor drops the path: the trace check lives in
			// submitFeedbackConversation(), so this route and the IPC route share it.
			const tracePath = '/Users/me/.ssh/id_rsa';
			const res = await sendAndAwait({
				type: 'feedback_submit',
				requestId: 'sub-trace',
				payload: { category: 'bug_report', performanceTracePath: tracePath },
			});
			expect(res.requestId).toBe('sub-trace');
			expect(submitFeedbackConversation).toHaveBeenLastCalledWith(
				expect.objectContaining({ performanceTracePath: tracePath }),
				undefined
			);
		});

		it('feedback_submit refuses more screenshots than the modal allows', async () => {
			const res = await sendAndAwait({
				type: 'feedback_submit',
				requestId: 'sub2',
				payload: {
					attachments: new Array(6).fill({ name: 'a', dataUrl: 'data:image/png;base64,' }),
				},
			});
			expect(res).toMatchObject({ type: 'feedback_submit_result', success: false });
		});

		it('feedback_subscribe forwards the issue number and comment', async () => {
			const res = await sendAndAwait({
				type: 'feedback_subscribe',
				requestId: 'fsub',
				issueNumber: 42,
				comment: 'same here',
			});
			expect(res.type).toBe('feedback_subscribe_result');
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
		storedSettings.value = {};
	});

	afterEach(() => {
		storedSettings.value = undefined;
	});

	it('refuses an ACP agent by feature name until its Encore Feature is on', async () => {
		const create = {
			type: 'create_session',
			name: 'My ACP',
			toolType: 'acp',
			cwd: '/home/user/project',
		};
		handler.handleMessage(client, create);
		expect(callbacks.createSession).not.toHaveBeenCalled();
		expect(replies()[0]).toMatchObject({
			type: 'error',
			message: expect.stringContaining('ACP Agents is turned off'),
		});

		storedSettings.value = { encoreFeatures: { acpAgents: true } };
		handler.handleMessage(client, create);
		await vi.waitFor(() => expect(callbacks.createSession).toHaveBeenCalledTimes(1), {
			interval: 5,
		});
	});

	it('passes a known ACP preset on, and refuses an unknown one before anything is created', async () => {
		storedSettings.value = { encoreFeatures: { acpAgents: true } };
		const create = {
			type: 'create_session',
			name: 'My ACP',
			toolType: 'acp',
			cwd: '/home/user/project',
		};
		handler.handleMessage(client, { ...create, acpPresetId: 'nope' });
		expect(callbacks.createSession).not.toHaveBeenCalled();
		expect(replies()[0]).toMatchObject({
			type: 'error',
			message: expect.stringContaining("Unknown ACP preset 'nope'"),
		});

		handler.handleMessage(client, { ...create, acpPresetId: 'goose' });
		await vi.waitFor(() => expect(callbacks.createSession).toHaveBeenCalledTimes(1), {
			interval: 5,
		});
		expect(vi.mocked(callbacks.createSession!).mock.calls[0][4]).toEqual({ acpPresetId: 'goose' });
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
		vi.mocked(callbacks.executeCommand!).mockResolvedValueOnce({ accepted: false });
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

	it('returns version and unchanged: true on desktop get_sessions when ifNoneMatchVersion matches', () => {
		const getSessions = vi.fn(() => [
			{ id: 's1', name: 'Agent 1', toolType: 'claude-code', state: 'idle', cwd: '/tmp' },
		]);
		handler.setCallbacks({
			...callbacks,
			getSessions: getSessions as any,
			getLiveSessionInfo: vi.fn(() => undefined),
			isSessionLive: vi.fn(() => false),
		});

		handler.handleMessage(client, { type: 'get_sessions', requestId: 'gs-1' });
		const first = replies().at(-1)!;
		expect(first.type).toBe('sessions_list');
		expect(first.requestId).toBe('gs-1');
		expect(typeof first.version).toBe('string');
		expect(Array.isArray(first.sessions)).toBe(true);

		handler.handleMessage(client, {
			type: 'get_sessions',
			requestId: 'gs-2',
			ifNoneMatchVersion: first.version,
		});
		const second = replies().at(-1)!;
		expect(second).toMatchObject({
			type: 'sessions_list',
			unchanged: true,
			version: first.version,
			requestId: 'gs-2',
		});
		expect(second.sessions).toBeUndefined();
	});
});
