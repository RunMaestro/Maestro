/**
 * Tests for the groupChat IPC handlers
 *
 * These tests verify the Group Chat CRUD operations, chat log operations,
 * moderator management, and participant management.
 */

import { rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { ipcMain, BrowserWindow } from 'electron';
import { createIpcMainHarness } from '../../../helpers/mockElectron';
import { rm } from 'fs/promises';
import {
	registerGroupChatHandlers,
	GroupChatHandlerDependencies,
	groupChatEmitters,
	isExpectedGroomingFailure,
	resolveParticipantSshRemoteConfig,
} from '../../../../main/ipc/handlers/groupChat';
import {
	resetGroupChatQueueForTests,
	waitForQueueSettledForTests,
} from '../../../../main/group-chat/group-chat-queue';

// Import types we need for mocking
import type {
	GroupChat,
	GroupChatParticipant,
} from '../../../../main/group-chat/group-chat-storage';
import { GroomingAgentError } from '../../../../main/utils/context-groomer';
import type { GroupChatMessage } from '../../../../main/group-chat/group-chat-log';
import type { GroupChatHistoryEntry } from '../../../../shared/group-chat-types';
import { MODERATOR_CANNOT_READ_IMAGES_REASON } from '../../../../shared/maestro-lib/groupchat/image-gate';

// The queue writes a real `queue.json`. One fixed path let two checkouts running
// the suite at once read each other's queue, and a failed run left its items
// behind for the next one.
const groupChatsDir = join(tmpdir(), `maestro-test-group-chats-${process.pid}`);
afterAll(() => rmSync(groupChatsDir, { recursive: true, force: true }));

// Mock electron's ipcMain
vi.mock('electron', async () =>
	(await import('../../../helpers/mockElectron')).createMockElectron()
);

// Mock group-chat-storage
vi.mock('../../../../main/group-chat/group-chat-storage', () => ({
	createGroupChat: vi.fn(),
	loadGroupChat: vi.fn(),
	listGroupChats: vi.fn(),
	deleteGroupChat: vi.fn(),
	updateGroupChat: vi.fn(),
	addGroupChatHistoryEntry: vi.fn(),
	getGroupChatHistory: vi.fn(),
	deleteGroupChatHistoryEntry: vi.fn(),
	clearGroupChatHistory: vi.fn(),
	// Added when the execution queue moved into main: the queue resolves
	// `queue.json` through this, and `stopAll` now pauses the queue.
	getGroupChatDir: vi.fn((id: string) => join(groupChatsDir, id)),
	getGroupChatHistoryFilePath: vi.fn(),
	updateParticipant: vi.fn(),
}));

// The participant summary's agent turn. Never spawns in these tests.
vi.mock('../../../../main/utils/context-groomer', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/context-groomer')>()),
	groomContext: vi.fn(),
}));

// The Local Models router answers `use-provider` (the default assignment)
// unless a test says otherwise.
vi.mock('../../../../main/local-models/task-router', () => ({
	runLocalTask: vi.fn(),
}));

vi.mock('../../../../main/prompt-manager', () => ({
	getPrompt: vi.fn((id: string) => `mock prompt for ${id}`),
	waitForPromptsReady: vi.fn(async () => {}),
}));

// Mock group-chat-log
vi.mock('../../../../main/group-chat/group-chat-log', async (importOriginal) => ({
	// The prompt formatter is pure, so the real one runs.
	...(await importOriginal<typeof import('../../../../main/group-chat/group-chat-log')>()),
	appendToLog: vi.fn(),
	clearLogCache: vi.fn(),
	readLog: vi.fn(),
	saveImage: vi.fn(),
}));

// Mock group-chat-moderator
vi.mock('../../../../main/group-chat/group-chat-moderator', () => ({
	spawnModerator: vi.fn(),
	sendToModerator: vi.fn(),
	killModerator: vi.fn(),
	getModeratorSessionId: vi.fn(),
	isModeratorActive: vi.fn().mockReturnValue(true),
}));

// Mock group-chat-agent
vi.mock('../../../../main/group-chat/group-chat-agent', () => ({
	addParticipant: vi.fn(),
	sendToParticipant: vi.fn(),
	removeParticipant: vi.fn(),
	clearAllParticipantSessions: vi.fn(),
}));

// Mock group-chat-router
vi.mock('../../../../main/group-chat/group-chat-router', () => ({
	routeUserMessage: vi.fn(),
	clearPendingParticipants: vi.fn(),
	routeAgentResponse: vi.fn(),
	markParticipantResponded: vi.fn(),
	autoRunCompleted: vi.fn(),
	spawnModeratorSynthesis: vi.fn(),
	steerRunningRound: vi.fn(),
	forgetWorkflow: vi.fn().mockResolvedValue(undefined),
	noteWorkflowParticipantRemoved: vi.fn().mockResolvedValue(undefined),
	resetGroupChatModeratorSessionState: vi.fn(),
	resetGroupChatParticipantWatermark: vi.fn(),
}));

vi.mock('../../../../main/group-chat/group-chat-workflow', () => ({
	runDesktopGroupChatWorkflowAction: vi.fn().mockResolvedValue({ ok: true, run: null }),
}));

// Mock agent-detector
vi.mock('../../../../main/agent-detector', () => ({
	AgentDetector: vi.fn(),
}));

// Mock the web-desktop bridge fan-out so we can assert push events reach web
// clients through safeSend, independently of the Electron renderer's liveness.
vi.mock('../../../../main/web-server/handlers/bridgeHandlers', () => ({
	broadcastBridgeEvent: vi.fn(),
}));

// Mock the main-process stores. Only the sessions store matters here: it is what
// resolveParticipantSshRemoteConfig reads to recover a participant's SSH config.
const mockStoredSessions: Record<string, unknown>[] = [];
const mockSettingsValues = new Map<string, unknown>();
vi.mock('../../../../main/stores', () => ({
	getSessionsStore: () => ({
		get: () => mockStoredSessions,
	}),
	getSettingsStore: () => ({
		get: (key: string) => mockSettingsValues.get(key),
	}),
	getAgentConfigsStore: () => ({
		get: () => ({ codex: { customEnvVars: { CODEX_CONFIG: 'utility' } } }),
	}),
}));

// Import mocked modules for test setup
import * as groupChatStorage from '../../../../main/group-chat/group-chat-storage';
import * as groupChatLog from '../../../../main/group-chat/group-chat-log';
import * as groupChatModerator from '../../../../main/group-chat/group-chat-moderator';
import * as groupChatAgent from '../../../../main/group-chat/group-chat-agent';
import * as groupChatRouter from '../../../../main/group-chat/group-chat-router';
import { runDesktopGroupChatWorkflowAction } from '../../../../main/group-chat/group-chat-workflow';
import { broadcastBridgeEvent } from '../../../../main/web-server/handlers/bridgeHandlers';
import { groomContext } from '../../../../main/utils/context-groomer';
import { runLocalTask } from '../../../../main/local-models/task-router';
import { resetLocalTaskNotices } from '../../../../main/local-models/task-notices';

describe('groupChat IPC handlers', () => {
	const ipc = createIpcMainHarness(ipcMain);
	const handlers = ipc.handlers;
	let mockMainWindow: BrowserWindow;
	let mockProcessManager: {
		spawn: ReturnType<typeof vi.fn>;
		write: ReturnType<typeof vi.fn>;
		kill: ReturnType<typeof vi.fn>;
	};
	let mockAgentDetector: object;
	let mockDeps: GroupChatHandlerDependencies;

	beforeEach(() => {
		vi.clearAllMocks();
		mockSettingsValues.clear();
		ipc.clear();

		// Setup mock main window
		mockMainWindow = {
			webContents: {
				send: vi.fn(),
				isDestroyed: vi.fn().mockReturnValue(false),
			},
			isDestroyed: vi.fn().mockReturnValue(false),
		} as unknown as BrowserWindow;

		// Setup mock process manager
		mockProcessManager = {
			spawn: vi.fn().mockReturnValue({ pid: 12345, success: true }),
			write: vi.fn().mockReturnValue(true),
			kill: vi.fn().mockReturnValue(true),
		};

		// Setup mock agent detector
		mockAgentDetector = {};

		// Setup dependencies
		mockDeps = {
			getMainWindow: () => mockMainWindow,
			getProcessManager: () => mockProcessManager,
			getAgentDetector: () => mockAgentDetector as any,
			getCustomEnvVars: vi.fn(),
			getAgentConfig: vi.fn(),
		};

		// The queue is module state in main, so it has to be cleared between tests
		// or one test's items and armed drains leak into the next.
		resetGroupChatQueueForTests();

		vi.mocked(runLocalTask).mockResolvedValue({ status: 'use-provider' });
		resetLocalTaskNotices();

		// Register handlers
		registerGroupChatHandlers(mockDeps);
	});

	afterEach(() => {
		handlers.clear();
	});

	describe('registration', () => {
		it('should register all groupChat handlers', () => {
			const expectedChannels = [
				// Storage handlers
				'groupChat:create',
				'groupChat:list',
				'groupChat:load',
				'groupChat:delete',
				'groupChat:archive',
				'groupChat:rename',
				'groupChat:update',
				// Chat log handlers
				'groupChat:appendMessage',
				'groupChat:getMessages',
				'groupChat:saveImage',
				// Moderator handlers
				'groupChat:startModerator',
				'groupChat:sendToModerator',
				// Execution queue, now owned by main rather than each client.
				'groupChat:submitMessage',
				'groupChat:getQueue',
				'groupChat:queueAdd',
				'groupChat:queueRemove',
				'groupChat:queueReorder',
				'groupChat:queueResume',
				'groupChat:queueSteer',
				'groupChat:steerNew',
				'groupChat:queueEdit',
				'groupChat:workflowAction',
				'groupChat:stopModerator',
				'groupChat:stopAll',
				'groupChat:reportAutoRunComplete',
				'groupChat:getModeratorSessionId',
				// Participant handlers
				'groupChat:addParticipant',
				'groupChat:sendToParticipant',
				'groupChat:removeParticipant',
				'groupChat:resetParticipantContext',
				// History handlers
				'groupChat:getHistory',
				'groupChat:addHistoryEntry',
				'groupChat:deleteHistoryEntry',
				'groupChat:clearHistory',
				'groupChat:getHistoryFilePath',
				// Image handlers
				'groupChat:getImages',
			];

			for (const channel of expectedChannels) {
				expect(handlers.has(channel), `Expected handler for ${channel}`).toBe(true);
			}
			expect(handlers.size).toBe(expectedChannels.length);
		});
	});

	describe('groupChat:create', () => {
		it('should create a new group chat and initialize moderator', async () => {
			const mockChat: GroupChat = {
				id: 'gc-123',
				name: 'Test Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'group-chat-gc-123-moderator',
				participants: [],
				logPath: '/path/to/log',
				imagesDir: '/path/to/images',
			};

			const mockUpdatedChat: GroupChat = {
				...mockChat,
				moderatorSessionId: 'group-chat-gc-123-moderator-session',
			};

			vi.mocked(groupChatStorage.createGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('session-abc');
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockUpdatedChat);

			const handler = handlers.get('groupChat:create');
			const result = await handler!({} as any, 'Test Chat', 'claude-code');

			expect(groupChatStorage.createGroupChat).toHaveBeenCalledWith(
				'Test Chat',
				'claude-code',
				undefined,
				undefined
			);
			expect(groupChatModerator.spawnModerator).toHaveBeenCalledWith(mockChat, mockProcessManager);
			expect(result).toEqual(mockUpdatedChat);
		});

		it('should create group chat with moderator config', async () => {
			const mockChat: GroupChat = {
				id: 'gc-456',
				name: 'Config Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'group-chat-gc-456-moderator',
				moderatorConfig: {
					customPath: '/custom/path',
					customArgs: '--verbose',
				},
				participants: [],
				logPath: '/path/to/log',
				imagesDir: '/path/to/images',
			};

			vi.mocked(groupChatStorage.createGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('session-xyz');
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			const handler = handlers.get('groupChat:create');
			const moderatorConfig = { customPath: '/custom/path', customArgs: '--verbose' };
			const result = await handler!({} as any, 'Config Chat', 'claude-code', moderatorConfig);

			expect(groupChatStorage.createGroupChat).toHaveBeenCalledWith(
				'Config Chat',
				'claude-code',
				moderatorConfig,
				undefined
			);
		});

		it('should forward the idle-agent requirement to storage', async () => {
			const mockChat: GroupChat = {
				id: 'gc-idle',
				name: 'Idle Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: '',
				participants: [],
				logPath: '/logs/idle',
				imagesDir: '/images/idle',
				requireIdleParticipants: false,
			};
			vi.mocked(groupChatStorage.createGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('session-idle');
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			const handler = handlers.get('groupChat:create');
			await handler!({} as any, 'Idle Chat', 'claude-code', undefined, false);

			expect(groupChatStorage.createGroupChat).toHaveBeenCalledWith(
				'Idle Chat',
				'claude-code',
				undefined,
				false
			);
		});

		it('should return original chat if process manager is not available', async () => {
			const mockChat: GroupChat = {
				id: 'gc-789',
				name: 'No PM Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: '',
				participants: [],
				logPath: '/path/to/log',
				imagesDir: '/path/to/images',
			};

			vi.mocked(groupChatStorage.createGroupChat).mockResolvedValue(mockChat);

			const depsNoProcessManager: GroupChatHandlerDependencies = {
				...mockDeps,
				getProcessManager: () => null,
			};

			handlers.clear();
			registerGroupChatHandlers(depsNoProcessManager);

			const handler = handlers.get('groupChat:create');
			const result = await handler!({} as any, 'No PM Chat', 'claude-code');

			expect(groupChatModerator.spawnModerator).not.toHaveBeenCalled();
			expect(result).toEqual(mockChat);
		});
	});

	describe('groupChat:list', () => {
		it('should return array of group chats', async () => {
			const mockChats: GroupChat[] = [
				{
					id: 'gc-1',
					name: 'Chat 1',
					createdAt: 1000,
					updatedAt: 1000,
					moderatorAgentId: 'claude-code',
					moderatorSessionId: 'session-1',
					participants: [],
					logPath: '/path/1',
					imagesDir: '/images/1',
				},
				{
					id: 'gc-2',
					name: 'Chat 2',
					createdAt: 2000,
					updatedAt: 2000,
					moderatorAgentId: 'claude-code',
					moderatorSessionId: 'session-2',
					participants: [],
					logPath: '/path/2',
					imagesDir: '/images/2',
				},
			];

			vi.mocked(groupChatStorage.listGroupChats).mockResolvedValue(mockChats);

			const handler = handlers.get('groupChat:list');
			const result = await handler!({} as any);

			expect(groupChatStorage.listGroupChats).toHaveBeenCalled();
			expect(result).toEqual(mockChats);
		});

		it('should return empty array when no group chats exist', async () => {
			vi.mocked(groupChatStorage.listGroupChats).mockResolvedValue([]);

			const handler = handlers.get('groupChat:list');
			const result = await handler!({} as any);

			expect(result).toEqual([]);
		});
	});

	describe('groupChat:load', () => {
		it('should load a specific group chat', async () => {
			const mockChat: GroupChat = {
				id: 'gc-load',
				name: 'Load Test',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-load',
				participants: [],
				logPath: '/path/load',
				imagesDir: '/images/load',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			const handler = handlers.get('groupChat:load');
			const result = await handler!({} as any, 'gc-load');

			expect(groupChatStorage.loadGroupChat).toHaveBeenCalledWith('gc-load');
			expect(result).toEqual(mockChat);
		});

		it('should return null for non-existent group chat', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(null);

			const handler = handlers.get('groupChat:load');
			const result = await handler!({} as any, 'non-existent');

			expect(result).toBeNull();
		});
	});

	describe('groupChat:delete', () => {
		it('should delete group chat and clean up resources', async () => {
			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatAgent.clearAllParticipantSessions).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.deleteGroupChat).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:delete');
			const result = await handler!({} as any, 'gc-delete');

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith(
				'gc-delete',
				mockProcessManager
			);
			expect(groupChatAgent.clearAllParticipantSessions).toHaveBeenCalledWith(
				'gc-delete',
				mockProcessManager
			);
			expect(groupChatRouter.clearPendingParticipants).toHaveBeenCalledWith('gc-delete');
			expect(groupChatRouter.forgetWorkflow).toHaveBeenCalledWith('gc-delete');
			expect(groupChatStorage.deleteGroupChat).toHaveBeenCalledWith('gc-delete');
			expect(result).toBe(true);
		});

		it('should handle delete when process manager is null', async () => {
			const depsNoProcessManager: GroupChatHandlerDependencies = {
				...mockDeps,
				getProcessManager: () => null,
			};

			handlers.clear();
			registerGroupChatHandlers(depsNoProcessManager);

			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatAgent.clearAllParticipantSessions).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.deleteGroupChat).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:delete');
			const result = await handler!({} as any, 'gc-delete');

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith('gc-delete', undefined);
			expect(groupChatAgent.clearAllParticipantSessions).toHaveBeenCalledWith(
				'gc-delete',
				undefined
			);
			expect(result).toBe(true);
		});
	});

	describe('groupChat:workflowAction', () => {
		it('runs a known action through the shared desktop workflow function', async () => {
			const result = await handlers.get('groupChat:workflowAction')!({} as any, 'gc-1', 'approve');
			expect(runDesktopGroupChatWorkflowAction).toHaveBeenCalledWith('gc-1', 'approve', undefined);
			expect(result).toEqual({ ok: true, run: null });
		});

		it('passes a stage edit through', async () => {
			const edit = { op: 'remove', stageId: 'a' };
			await handlers.get('groupChat:workflowAction')!({} as any, 'gc-1', 'edit-stage', edit);
			expect(runDesktopGroupChatWorkflowAction).toHaveBeenCalledWith('gc-1', 'edit-stage', edit);
		});

		it('refuses an unknown action', async () => {
			await expect(
				handlers.get('groupChat:workflowAction')!({} as any, 'gc-1', 'delete')
			).rejects.toThrow('Unknown workflow action');
			expect(runDesktopGroupChatWorkflowAction).not.toHaveBeenCalled();
		});
	});

	describe('groupChat:rename', () => {
		it('should rename a group chat', async () => {
			const mockUpdatedChat: GroupChat = {
				id: 'gc-rename',
				name: 'New Name',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-rename',
				participants: [],
				logPath: '/path/rename',
				imagesDir: '/images/rename',
			};

			vi.mocked(groupChatStorage.updateGroupChat).mockResolvedValue(mockUpdatedChat);

			const handler = handlers.get('groupChat:rename');
			const result = await handler!({} as any, 'gc-rename', 'New Name');

			expect(groupChatStorage.updateGroupChat).toHaveBeenCalledWith('gc-rename', {
				name: 'New Name',
			});
			expect(result).toEqual(mockUpdatedChat);
		});
	});

	describe('groupChat:update', () => {
		it('should update a group chat', async () => {
			const mockExistingChat: GroupChat = {
				id: 'gc-update',
				name: 'Old Name',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-update',
				participants: [],
				logPath: '/path/update',
				imagesDir: '/images/update',
			};

			const mockUpdatedChat: GroupChat = {
				...mockExistingChat,
				name: 'Updated Name',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockExistingChat);
			vi.mocked(groupChatStorage.updateGroupChat).mockResolvedValue(mockUpdatedChat);

			const handler = handlers.get('groupChat:update');
			const result = await handler!({} as any, 'gc-update', { name: 'Updated Name' });

			expect(groupChatStorage.updateGroupChat).toHaveBeenCalledWith('gc-update', {
				name: 'Updated Name',
			});
			expect(result).toEqual(mockUpdatedChat);
		});

		it('should throw error for non-existent group chat', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(null);

			const handler = handlers.get('groupChat:update');

			await expect(handler!({} as any, 'non-existent', { name: 'New Name' })).rejects.toThrow(
				'Group chat not found: non-existent'
			);
		});

		it('should restart moderator when agent changes', async () => {
			const mockExistingChat: GroupChat = {
				id: 'gc-agent-change',
				name: 'Agent Change Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'old-session',
				participants: [],
				logPath: '/path/agent',
				imagesDir: '/images/agent',
			};

			const mockUpdatedChat: GroupChat = {
				...mockExistingChat,
				moderatorAgentId: 'opencode',
				moderatorSessionId: 'new-session',
			};

			vi.mocked(groupChatStorage.loadGroupChat)
				.mockResolvedValueOnce(mockExistingChat) // First call to check if chat exists
				.mockResolvedValueOnce(mockUpdatedChat); // Second call after moderator restart

			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.updateGroupChat).mockResolvedValue(mockUpdatedChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('new-session');

			const handler = handlers.get('groupChat:update');
			const result = await handler!({} as any, 'gc-agent-change', { moderatorAgentId: 'opencode' });

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith(
				'gc-agent-change',
				mockProcessManager
			);
			expect(groupChatModerator.spawnModerator).toHaveBeenCalled();
			expect(result).toEqual(mockUpdatedChat);
		});

		it('should stop, reset session state, clear moderatorAgentSessionId, and restart moderator when only moderatorConfig changes', async () => {
			const mockExistingChat: GroupChat = {
				id: 'gc-config-change',
				name: 'Config Change Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'old-session',
				moderatorAgentSessionId: 'old-provider-session',
				moderatorConfig: { customArgs: '--old' },
				participants: [],
				logPath: '/path/config',
				imagesDir: '/images/config',
			};

			const mockUpdatedChat: GroupChat = {
				...mockExistingChat,
				moderatorConfig: { customArgs: '--new' },
				moderatorAgentSessionId: undefined,
			};

			vi.mocked(groupChatStorage.loadGroupChat)
				.mockResolvedValueOnce(mockExistingChat)
				.mockResolvedValueOnce(mockUpdatedChat);
			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.updateGroupChat).mockResolvedValue(mockUpdatedChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('restarted-session');

			const handler = handlers.get('groupChat:update');
			const result = await handler!({} as any, 'gc-config-change', {
				moderatorConfig: { customArgs: '--new' },
			});

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith(
				'gc-config-change',
				mockProcessManager,
				{ keepRegistration: true }
			);
			expect(groupChatRouter.resetGroupChatModeratorSessionState).toHaveBeenCalledWith(
				'gc-config-change'
			);
			expect(groupChatStorage.updateGroupChat).toHaveBeenCalledWith('gc-config-change', {
				moderatorConfig: { customArgs: '--new' },
				moderatorAgentSessionId: undefined,
			});
			expect(groupChatModerator.spawnModerator).toHaveBeenCalled();
			expect(result).toEqual(mockUpdatedChat);
		});

		it('should reset and restart moderator when moderatorConfig is explicitly cleared to undefined', async () => {
			const mockExistingChat: GroupChat = {
				id: 'gc-config-clear',
				name: 'Config Clear Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'old-session',
				moderatorAgentSessionId: 'old-provider-session',
				moderatorConfig: { customArgs: '--old' },
				participants: [],
				logPath: '/path/config-clear',
				imagesDir: '/images/config-clear',
			};
			const mockUpdatedChat: GroupChat = {
				...mockExistingChat,
				moderatorConfig: undefined,
				moderatorAgentSessionId: undefined,
			};

			vi.mocked(groupChatStorage.loadGroupChat)
				.mockResolvedValueOnce(mockExistingChat)
				.mockResolvedValueOnce(mockUpdatedChat);
			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.updateGroupChat).mockResolvedValue(mockUpdatedChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('restarted-session');

			const handler = handlers.get('groupChat:update');
			await handler!({} as any, 'gc-config-clear', { moderatorConfig: null });

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith(
				'gc-config-clear',
				mockProcessManager,
				{ keepRegistration: true }
			);
			expect(groupChatRouter.resetGroupChatModeratorSessionState).toHaveBeenCalledWith(
				'gc-config-clear'
			);
			expect(groupChatStorage.updateGroupChat).toHaveBeenCalledWith('gc-config-clear', {
				moderatorConfig: undefined,
				moderatorAgentSessionId: undefined,
			});
			expect(groupChatModerator.spawnModerator).toHaveBeenCalled();
		});
	});

	describe('groupChat:appendMessage', () => {
		it('should append message to chat log', async () => {
			const mockChat: GroupChat = {
				id: 'gc-msg',
				name: 'Message Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-msg',
				participants: [],
				logPath: '/path/to/chat.log',
				imagesDir: '/images/msg',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatLog.appendToLog).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:appendMessage');
			await handler!({} as any, 'gc-msg', 'user', 'Hello world!');

			expect(groupChatLog.appendToLog).toHaveBeenCalledWith(
				'/path/to/chat.log',
				'user',
				'Hello world!'
			);
		});

		it('should throw error for non-existent chat', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(null);

			const handler = handlers.get('groupChat:appendMessage');

			await expect(handler!({} as any, 'non-existent', 'user', 'Hello')).rejects.toThrow(
				'Group chat not found: non-existent'
			);
		});
	});

	describe('groupChat:getMessages', () => {
		it('should return messages from chat log', async () => {
			const mockChat: GroupChat = {
				id: 'gc-get-msg',
				name: 'Get Messages Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-get-msg',
				participants: [],
				logPath: '/path/to/chat.log',
				imagesDir: '/images/get-msg',
			};

			const mockMessages: GroupChatMessage[] = [
				{ timestamp: '2024-01-01T00:00:00.000Z', from: 'user', content: 'Hello' },
				{ timestamp: '2024-01-01T00:00:01.000Z', from: 'moderator', content: 'Hi there!' },
			];

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatLog.readLog).mockResolvedValue(mockMessages);

			const handler = handlers.get('groupChat:getMessages');
			const result = await handler!({} as any, 'gc-get-msg');

			expect(groupChatLog.readLog).toHaveBeenCalledWith('/path/to/chat.log');
			expect(result).toEqual(mockMessages);
		});

		it('hydrates image filenames into data URLs without mutating cached message objects across rereads', async () => {
			const { mkdir, writeFile } = await import('fs/promises');
			const imagesDir = join(groupChatsDir, 'gc-img-reread', 'images');
			await mkdir(imagesDir, { recursive: true });
			const pngBytes = Buffer.from(
				'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
				'base64'
			);
			await writeFile(join(imagesDir, 'shot.png'), pngBytes);

			const mockChat: GroupChat = {
				id: 'gc-img-reread',
				name: 'Image Reread Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-img-reread',
				participants: [],
				logPath: join(groupChatsDir, 'gc-img-reread', 'chat.log'),
				imagesDir,
			};

			// Return the exact same array/object references twice to verify handler does not mutate them
			const sharedMessages: GroupChatMessage[] = [
				{
					timestamp: '2024-01-01T00:00:00.000Z',
					from: 'user',
					content: 'Look at this',
					images: ['shot.png'],
				},
			];

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatLog.readLog).mockResolvedValue(sharedMessages);

			const handler = handlers.get('groupChat:getMessages');
			const first = await handler!({} as any, 'gc-img-reread');
			const second = await handler!({} as any, 'gc-img-reread');

			expect(first[0].images?.[0]).toMatch(/^data:image\/png;base64,/);
			expect(second[0].images?.[0]).toMatch(/^data:image\/png;base64,/);
			expect(sharedMessages[0].images).toEqual(['shot.png']);
		});
	});

	describe('groupChat:saveImage', () => {
		it('should save image to chat images directory', async () => {
			const mockChat: GroupChat = {
				id: 'gc-img',
				name: 'Image Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-img',
				participants: [],
				logPath: '/path/to/chat.log',
				imagesDir: '/path/to/images',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatLog.saveImage).mockResolvedValue('saved-image.png');

			const handler = handlers.get('groupChat:saveImage');
			const imageData = Buffer.from('fake-image-data').toString('base64');
			const result = await handler!({} as any, 'gc-img', imageData, 'test.png');

			expect(groupChatLog.saveImage).toHaveBeenCalledWith(
				'/path/to/images',
				expect.any(Buffer),
				'test.png'
			);
			expect(result).toBe('saved-image.png');
		});
	});

	describe('groupChat:startModerator', () => {
		it('should start moderator for group chat', async () => {
			const mockChat: GroupChat = {
				id: 'gc-start',
				name: 'Start Moderator Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: '',
				participants: [],
				logPath: '/path/to/chat.log',
				imagesDir: '/images/start',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('new-session-id');

			const handler = handlers.get('groupChat:startModerator');
			const result = await handler!({} as any, 'gc-start');

			expect(groupChatModerator.spawnModerator).toHaveBeenCalledWith(mockChat, mockProcessManager);
			expect(result).toBe('new-session-id');
		});

		it('should throw error when process manager not initialized', async () => {
			const depsNoProcessManager: GroupChatHandlerDependencies = {
				...mockDeps,
				getProcessManager: () => null,
			};

			handlers.clear();
			registerGroupChatHandlers(depsNoProcessManager);

			const mockChat: GroupChat = {
				id: 'gc-no-pm',
				name: 'No PM Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: '',
				participants: [],
				logPath: '/path/to/chat.log',
				imagesDir: '/images/no-pm',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			const handler = handlers.get('groupChat:startModerator');

			await expect(handler!({} as any, 'gc-no-pm')).rejects.toThrow(
				'Process manager not initialized'
			);
		});
	});

	describe('groupChat:sendToModerator', () => {
		it('should route user message to moderator', async () => {
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:sendToModerator');
			await handler!({} as any, 'gc-send', 'Hello moderator', undefined, false);

			expect(groupChatRouter.routeUserMessage).toHaveBeenCalledWith(
				'gc-send',
				'Hello moderator',
				mockProcessManager,
				mockAgentDetector,
				false,
				undefined
			);
		});

		it('should pass read-only flag', async () => {
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:sendToModerator');
			await handler!({} as any, 'gc-send-ro', 'Analyze this', undefined, true);

			expect(groupChatRouter.routeUserMessage).toHaveBeenCalledWith(
				'gc-send-ro',
				'Analyze this',
				mockProcessManager,
				mockAgentDetector,
				true,
				undefined
			);
		});

		const chatWithModerator = (id: string, moderatorAgentId: string): GroupChat => ({
			id,
			name: 'Image gate chat',
			createdAt: Date.now(),
			updatedAt: Date.now(),
			moderatorAgentId,
			moderatorSessionId: '',
			participants: [],
			logPath: `/tmp/${id}.log`,
			imagesDir: `/tmp/${id}-images`,
		});

		it('routes images when the moderator can read them', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator('gc-img-ok', 'claude-code')
			);
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);

			await handlers.get('groupChat:sendToModerator')!(
				{} as any,
				'gc-img-ok',
				'look at this',
				['/images/a.png'],
				false
			);

			expect(groupChatRouter.routeUserMessage).toHaveBeenCalledWith(
				'gc-img-ok',
				'look at this',
				mockProcessManager,
				mockAgentDetector,
				false,
				['/images/a.png']
			);
		});

		it('refuses images from a known text-only moderator before routing them', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator('gc-img-no', 'terminal')
			);

			await expect(
				handlers.get('groupChat:sendToModerator')!(
					{} as any,
					'gc-img-no',
					'look',
					['/images/a.png'],
					false
				)
			).rejects.toThrow(MODERATOR_CANNOT_READ_IMAGES_REASON);
			expect(groupChatRouter.routeUserMessage).not.toHaveBeenCalled();
		});

		it('ignores a custom binary when reading the provider capability', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue({
				...chatWithModerator('gc-img-custom', 'terminal'),
				moderatorConfig: { customPath: '/custom/claude' },
			});

			await expect(
				handlers.get('groupChat:sendToModerator')!(
					{} as any,
					'gc-img-custom',
					'look',
					['/images/a.png'],
					false
				)
			).rejects.toThrow(MODERATOR_CANNOT_READ_IMAGES_REASON);
			expect(groupChatRouter.routeUserMessage).not.toHaveBeenCalled();
		});

		it('never gates a text-only message, even from a text-only moderator', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator('gc-text-only', 'terminal')
			);
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);

			await handlers.get('groupChat:sendToModerator')!(
				{} as any,
				'gc-text-only',
				'just text',
				undefined,
				false
			);

			expect(groupChatRouter.routeUserMessage).toHaveBeenCalledWith(
				'gc-text-only',
				'just text',
				mockProcessManager,
				mockAgentDetector,
				false,
				undefined
			);
		});

		it('allows images when the moderator provider is unknown', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator('gc-img-unknown', 'not-a-provider')
			);
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);

			await handlers.get('groupChat:sendToModerator')!(
				{} as any,
				'gc-img-unknown',
				'look',
				['/images/a.png'],
				false
			);

			expect(groupChatRouter.routeUserMessage).toHaveBeenCalledWith(
				'gc-img-unknown',
				'look',
				mockProcessManager,
				mockAgentDetector,
				false,
				['/images/a.png']
			);
		});

		it('should auto-restart moderator when not active', async () => {
			vi.mocked(groupChatModerator.isModeratorActive).mockReturnValue(false);
			vi.mocked(groupChatModerator.spawnModerator).mockResolvedValue('new-session');
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);
			const mockChat = {
				id: 'gc-restart',
				name: 'Test Chat',
				moderatorAgentId: 'claude-code' as any,
				participants: [],
				logPath: '/path/to/log',
				imagesDir: '/images/restart',
			};
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			const handler = handlers.get('groupChat:sendToModerator');
			await handler!({} as any, 'gc-restart', 'Hello', undefined, false);

			expect(groupChatModerator.spawnModerator).toHaveBeenCalledWith(mockChat, mockProcessManager);
			expect(groupChatRouter.routeUserMessage).toHaveBeenCalled();

			// Reset mock
			vi.mocked(groupChatModerator.isModeratorActive).mockReturnValue(true);
		});
	});

	describe('groupChat:stopModerator', () => {
		it('should stop moderator for group chat', async () => {
			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:stopModerator');
			await handler!({} as any, 'gc-stop');

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith('gc-stop', mockProcessManager);
		});
	});

	describe('groupChat:getModeratorSessionId', () => {
		it('should return moderator session ID', async () => {
			vi.mocked(groupChatModerator.getModeratorSessionId).mockReturnValue('mod-session-123');

			const handler = handlers.get('groupChat:getModeratorSessionId');
			const result = await handler!({} as any, 'gc-mod-id');

			expect(groupChatModerator.getModeratorSessionId).toHaveBeenCalledWith('gc-mod-id');
			expect(result).toBe('mod-session-123');
		});

		it('should return null when no active moderator', async () => {
			vi.mocked(groupChatModerator.getModeratorSessionId).mockReturnValue(undefined);

			const handler = handlers.get('groupChat:getModeratorSessionId');
			const result = await handler!({} as any, 'gc-no-mod');

			expect(result).toBeNull();
		});
	});

	describe('groupChat:addParticipant', () => {
		it('should add participant to group chat', async () => {
			const mockParticipant: GroupChatParticipant = {
				name: 'Worker 1',
				agentId: 'claude-code',
				sessionId: 'participant-session-1',
				addedAt: Date.now(),
			};

			vi.mocked(groupChatAgent.addParticipant).mockResolvedValue(mockParticipant);

			const handler = handlers.get('groupChat:addParticipant');
			const result = await handler!(
				{} as any,
				'gc-add',
				'Worker 1',
				'claude-code',
				'/project/path'
			);

			expect(groupChatAgent.addParticipant).toHaveBeenCalledWith(
				'gc-add',
				'Worker 1',
				'claude-code',
				mockProcessManager,
				'/project/path',
				mockAgentDetector,
				{},
				undefined
			);
			expect(result).toEqual(mockParticipant);
		});

		it('should throw error when process manager not initialized', async () => {
			const depsNoProcessManager: GroupChatHandlerDependencies = {
				...mockDeps,
				getProcessManager: () => null,
			};

			handlers.clear();
			registerGroupChatHandlers(depsNoProcessManager);

			const handler = handlers.get('groupChat:addParticipant');

			await expect(handler!({} as any, 'gc-add', 'Worker', 'claude-code')).rejects.toThrow(
				'Process manager not initialized'
			);
		});

		it('should use HOME or /tmp as default cwd when not provided', async () => {
			const mockParticipant: GroupChatParticipant = {
				name: 'Default CWD Worker',
				agentId: 'claude-code',
				sessionId: 'participant-default',
				addedAt: Date.now(),
			};

			vi.mocked(groupChatAgent.addParticipant).mockResolvedValue(mockParticipant);

			const handler = handlers.get('groupChat:addParticipant');
			await handler!({} as any, 'gc-add-default', 'Default CWD Worker', 'claude-code');

			expect(groupChatAgent.addParticipant).toHaveBeenCalledWith(
				'gc-add-default',
				'Default CWD Worker',
				'claude-code',
				mockProcessManager,
				expect.any(String), // HOME or /tmp
				mockAgentDetector,
				{},
				undefined
			);
		});
	});

	describe('groupChat:sendToParticipant', () => {
		it('should send message to participant', async () => {
			vi.mocked(groupChatAgent.sendToParticipant).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:sendToParticipant');
			await handler!({} as any, 'gc-send-part', 'Worker 1', 'Do this task');

			expect(groupChatAgent.sendToParticipant).toHaveBeenCalledWith(
				'gc-send-part',
				'Worker 1',
				'Do this task',
				mockProcessManager
			);
		});
	});

	describe('groupChat:removeParticipant', () => {
		it('should remove participant from group chat and emit persisted participants', async () => {
			const remainingParticipant: GroupChatParticipant = {
				name: 'Worker 2',
				agentId: 'opencode',
				sessionId: 'session-2',
				addedAt: Date.now(),
			};
			const updatedChat: GroupChat = {
				id: 'gc-remove',
				name: 'Remove Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'moderator-session',
				participants: [remainingParticipant],
				logPath: '/path/to/chat.log',
				imagesDir: '/path/to/images',
			};
			vi.mocked(groupChatAgent.removeParticipant).mockResolvedValue({
				chat: updatedChat,
				removed: true,
			});

			const handler = handlers.get('groupChat:removeParticipant');
			const result = await handler!({} as any, 'gc-remove', 'Worker 1');

			expect(groupChatAgent.removeParticipant).toHaveBeenCalledWith(
				'gc-remove',
				'Worker 1',
				mockProcessManager
			);
			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith(
				'groupChat:participantsChanged',
				'gc-remove',
				[remainingParticipant]
			);
			expect(result).toBe(updatedChat);
		});

		it('should return current chat without emitting when removal is a no-op', async () => {
			const existingParticipant: GroupChatParticipant = {
				name: 'Worker 2',
				agentId: 'opencode',
				sessionId: 'session-2',
				addedAt: Date.now(),
			};
			const currentChat: GroupChat = {
				id: 'gc-remove-noop',
				name: 'Remove NoOp Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'moderator-session',
				participants: [existingParticipant],
				logPath: '/path/to/chat.log',
				imagesDir: '/path/to/images',
			};
			vi.mocked(groupChatAgent.removeParticipant).mockResolvedValue({
				chat: currentChat,
				removed: false,
			});

			const handler = handlers.get('groupChat:removeParticipant');
			const result = await handler!({} as any, 'gc-remove-noop', 'Worker 1');

			expect(result).toBe(currentChat);
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalledWith(
				'groupChat:participantsChanged',
				expect.anything(),
				expect.anything()
			);
		});

		it('should return null without emitting when chat is missing', async () => {
			vi.mocked(groupChatAgent.removeParticipant).mockResolvedValue(null);

			const handler = handlers.get('groupChat:removeParticipant');
			const result = await handler!({} as any, 'missing-chat', 'Worker 1');

			expect(result).toBeNull();
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalledWith(
				'groupChat:participantsChanged',
				expect.anything(),
				expect.anything()
			);
		});
	});

	describe('groupChat:getHistory', () => {
		it('should return history entries for group chat', async () => {
			const mockHistory: GroupChatHistoryEntry[] = [
				{
					id: 'entry-1',
					type: 'participant_complete',
					participantName: 'Worker 1',
					summary: 'Completed task',
					timestamp: Date.now(),
				},
			];

			vi.mocked(groupChatStorage.getGroupChatHistory).mockResolvedValue(mockHistory);

			const handler = handlers.get('groupChat:getHistory');
			const result = await handler!({} as any, 'gc-history');

			expect(groupChatStorage.getGroupChatHistory).toHaveBeenCalledWith('gc-history');
			expect(result).toEqual(mockHistory);
		});
	});

	describe('groupChat:addHistoryEntry', () => {
		it('should add history entry and emit event', async () => {
			const inputEntry: Omit<GroupChatHistoryEntry, 'id'> = {
				type: 'participant_complete',
				participantName: 'Worker 1',
				summary: 'Task completed successfully',
				timestamp: Date.now(),
			};

			const createdEntry: GroupChatHistoryEntry = {
				id: 'entry-new',
				...inputEntry,
			};

			vi.mocked(groupChatStorage.addGroupChatHistoryEntry).mockResolvedValue(createdEntry);

			const handler = handlers.get('groupChat:addHistoryEntry');
			const result = await handler!({} as any, 'gc-add-history', inputEntry);

			expect(groupChatStorage.addGroupChatHistoryEntry).toHaveBeenCalledWith(
				'gc-add-history',
				inputEntry
			);
			expect(result).toEqual(createdEntry);
		});
	});

	describe('groupChat:deleteHistoryEntry', () => {
		it('should delete history entry', async () => {
			vi.mocked(groupChatStorage.deleteGroupChatHistoryEntry).mockResolvedValue(true);

			const handler = handlers.get('groupChat:deleteHistoryEntry');
			const result = await handler!({} as any, 'gc-del-history', 'entry-1');

			expect(groupChatStorage.deleteGroupChatHistoryEntry).toHaveBeenCalledWith(
				'gc-del-history',
				'entry-1'
			);
			expect(result).toBe(true);
		});
	});

	describe('groupChat:clearHistory', () => {
		it('should clear all history for group chat', async () => {
			vi.mocked(groupChatStorage.clearGroupChatHistory).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:clearHistory');
			await handler!({} as any, 'gc-clear-history');

			expect(groupChatStorage.clearGroupChatHistory).toHaveBeenCalledWith('gc-clear-history');
		});
	});

	describe('groupChat:getHistoryFilePath', () => {
		it('should return history file path', async () => {
			vi.mocked(groupChatStorage.getGroupChatHistoryFilePath).mockReturnValue(
				'/path/to/history.json'
			);

			const handler = handlers.get('groupChat:getHistoryFilePath');
			const result = await handler!({} as any, 'gc-history-path');

			expect(groupChatStorage.getGroupChatHistoryFilePath).toHaveBeenCalledWith('gc-history-path');
			expect(result).toBe('/path/to/history.json');
		});

		it('should return null when no history file', async () => {
			vi.mocked(groupChatStorage.getGroupChatHistoryFilePath).mockReturnValue(null);

			const handler = handlers.get('groupChat:getHistoryFilePath');
			const result = await handler!({} as any, 'gc-no-history');

			expect(result).toBeNull();
		});
	});

	describe('groupChat:getImages', () => {
		it('should return images as base64 data URLs', async () => {
			const mockChat: GroupChat = {
				id: 'gc-images',
				name: 'Images Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-images',
				participants: [],
				logPath: '/path/to/chat.log',
				imagesDir: '/path/to/images',
			};

			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			// Mock fs/promises and path for this test
			const mockFs = {
				readdir: vi.fn().mockResolvedValue(['image1.png', 'image2.jpg', 'not-image.txt']),
				readFile: vi
					.fn()
					.mockResolvedValueOnce(Buffer.from('png-data'))
					.mockResolvedValueOnce(Buffer.from('jpg-data')),
			};

			// We need to mock the dynamic import behavior
			vi.doMock('fs/promises', () => mockFs);

			const handler = handlers.get('groupChat:getImages');
			// Note: This test verifies the handler structure but may need actual fs mock for full coverage
		});

		it('should throw error for non-existent chat', async () => {
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(null);

			const handler = handlers.get('groupChat:getImages');

			await expect(handler!({} as any, 'non-existent')).rejects.toThrow(
				'Group chat not found: non-existent'
			);
		});
	});

	describe('groupChat:stopAll', () => {
		it('should kill moderator, clear participant sessions, and emit idle states', async () => {
			const mockChat: GroupChat = {
				id: 'gc-stop-all',
				name: 'Stop All Chat',
				createdAt: Date.now(),
				updatedAt: Date.now(),
				moderatorAgentId: 'claude-code',
				moderatorSessionId: 'session-stop',
				participants: [
					{
						name: 'Worker 1',
						agentId: 'claude-code',
						sessionId: 'p-1',
						addedAt: Date.now(),
					},
					{
						name: 'Worker 2',
						agentId: 'claude-code',
						sessionId: 'p-2',
						addedAt: Date.now(),
					},
				],
				logPath: '/path/stop',
				imagesDir: '/images/stop',
			};

			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatAgent.clearAllParticipantSessions).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(mockChat);

			const handler = handlers.get('groupChat:stopAll');
			await handler!({} as any, 'gc-stop-all');

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith(
				'gc-stop-all',
				mockProcessManager
			);
			expect(groupChatAgent.clearAllParticipantSessions).toHaveBeenCalledWith(
				'gc-stop-all',
				mockProcessManager
			);
			expect(groupChatRouter.clearPendingParticipants).toHaveBeenCalledWith('gc-stop-all');
		});

		it('should handle null process manager', async () => {
			const depsNoProcessManager: GroupChatHandlerDependencies = {
				...mockDeps,
				getProcessManager: () => null,
			};

			handlers.clear();
			registerGroupChatHandlers(depsNoProcessManager);

			vi.mocked(groupChatModerator.killModerator).mockResolvedValue(undefined);
			vi.mocked(groupChatAgent.clearAllParticipantSessions).mockResolvedValue(undefined);
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(null);

			const handler = handlers.get('groupChat:stopAll');
			await handler!({} as any, 'gc-stop-null');

			expect(groupChatModerator.killModerator).toHaveBeenCalledWith('gc-stop-null', undefined);
			expect(groupChatAgent.clearAllParticipantSessions).toHaveBeenCalledWith(
				'gc-stop-null',
				undefined
			);
		});
	});

	describe('groupChat:reportAutoRunComplete', () => {
		it('delegates completion through the shared engine autoRunCompleted path', async () => {
			vi.mocked(groupChatRouter.autoRunCompleted).mockResolvedValue(undefined);

			const handler = handlers.get('groupChat:reportAutoRunComplete');
			await handler!({} as any, 'gc-autorun', 'Worker 1', 'Task completed successfully');

			expect(groupChatRouter.autoRunCompleted).toHaveBeenCalledWith(
				'gc-autorun',
				'Worker 1',
				'Task completed successfully',
				mockProcessManager,
				mockAgentDetector
			);
		});
	});

	describe('event emitters', () => {
		it('should set up emitMessage emitter', () => {
			expect(groupChatEmitters.emitMessage).toBeDefined();
			expect(typeof groupChatEmitters.emitMessage).toBe('function');
		});

		it('should set up emitStateChange emitter', () => {
			expect(groupChatEmitters.emitStateChange).toBeDefined();
			expect(typeof groupChatEmitters.emitStateChange).toBe('function');
		});

		it('should set up emitParticipantsChanged emitter', () => {
			expect(groupChatEmitters.emitParticipantsChanged).toBeDefined();
			expect(typeof groupChatEmitters.emitParticipantsChanged).toBe('function');
		});

		it('should set up emitModeratorUsage emitter', () => {
			expect(groupChatEmitters.emitModeratorUsage).toBeDefined();
			expect(typeof groupChatEmitters.emitModeratorUsage).toBe('function');
		});

		it('should set up emitHistoryEntry emitter', () => {
			expect(groupChatEmitters.emitHistoryEntry).toBeDefined();
			expect(typeof groupChatEmitters.emitHistoryEntry).toBe('function');
		});

		it('should set up emitParticipantState emitter', () => {
			expect(groupChatEmitters.emitParticipantState).toBeDefined();
			expect(typeof groupChatEmitters.emitParticipantState).toBe('function');
		});

		it('should set up emitModeratorSessionIdChanged emitter', () => {
			expect(groupChatEmitters.emitModeratorSessionIdChanged).toBeDefined();
			expect(typeof groupChatEmitters.emitModeratorSessionIdChanged).toBe('function');
		});

		it('emitMessage should send to main window', () => {
			const mockMessage: GroupChatMessage = {
				timestamp: '2024-01-01T00:00:00.000Z',
				from: 'user',
				content: 'Test message',
			};

			groupChatEmitters.emitMessage!('gc-emit', mockMessage);

			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith(
				'groupChat:message',
				'gc-emit',
				mockMessage
			);
		});

		it('emitMessage should fan out to web-desktop bridge clients', () => {
			const mockMessage: GroupChatMessage = {
				timestamp: '2024-01-01T00:00:00.000Z',
				from: 'user',
				content: 'Test message',
			};

			groupChatEmitters.emitMessage!('gc-emit', mockMessage);

			expect(broadcastBridgeEvent).toHaveBeenCalledWith('groupChat:message', [
				'gc-emit',
				mockMessage,
			]);
		});

		it('emitStateChange should send to main window', () => {
			groupChatEmitters.emitStateChange!('gc-emit', 'moderator-thinking');

			expect(mockMainWindow.webContents.send).toHaveBeenCalledWith(
				'groupChat:stateChange',
				'gc-emit',
				'moderator-thinking'
			);
		});

		it('emitters should not send to a destroyed window but still reach the bridge', () => {
			vi.mocked(mockMainWindow.isDestroyed).mockReturnValue(true);

			groupChatEmitters.emitMessage!('gc-destroyed', {
				timestamp: '2024-01-01T00:00:00.000Z',
				from: 'user',
				content: 'Test',
			});

			// The Electron renderer is gone, so no direct send...
			expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();
			// ...but web-desktop clients still receive the event via the bridge.
			expect(broadcastBridgeEvent).toHaveBeenCalledWith(
				'groupChat:message',
				expect.arrayContaining(['gc-destroyed'])
			);
		});

		it('emitters should handle null main window', () => {
			const depsNoWindow: GroupChatHandlerDependencies = {
				...mockDeps,
				getMainWindow: () => null,
			};

			handlers.clear();
			registerGroupChatHandlers(depsNoWindow);

			// Should not throw
			expect(() => {
				groupChatEmitters.emitMessage!('gc-no-window', {
					timestamp: '2024-01-01T00:00:00.000Z',
					from: 'user',
					content: 'Test',
				});
			}).not.toThrow();
		});
	});
	describe('W1: the execution queue is reachable through IPC and drained by main', () => {
		// The end-to-end shape of the fix. A client submits; MAIN decides whether that
		// is a send or a queue, and MAIN drains it when the moderator frees up. No
		// renderer is involved in either decision, which is what makes a phone's queue
		// visible to the desktop and delivered even if the phone goes away.
		it('queues a submit while the moderator is busy and sends it once on idle', async () => {
			const chatId = 'gc-w1';

			// Busy: the emitter is the single funnel main records state from.
			groupChatEmitters.emitStateChange?.(chatId, 'moderator-thinking');

			const submit = handlers.get('groupChat:submitMessage')!;
			const getQueueHandler = handlers.get('groupChat:getQueue')!;

			await submit({} as never, chatId, {
				id: 'w1-item',
				timestamp: Date.now(),
				text: 'queued while busy',
			});

			// Nothing was handed to the moderator, and every client can see the item.
			const queued = (await getQueueHandler({} as never, chatId)) as {
				items: Array<{ id: string }>;
			};
			expect(queued.items.map((i) => i.id)).toEqual(['w1-item']);

			// The moderator frees up. Main drains on its own, with no client involved.
			groupChatEmitters.emitStateChange?.(chatId, 'idle');
			await waitForQueueSettledForTests();

			const after = (await getQueueHandler({} as never, chatId)) as { items: unknown[] };
			expect(after.items).toHaveLength(0);
		});
	});

	describe('groupChat:resetParticipantContext summary routing', () => {
		const localSource = { type: 'local', modelId: 'qwen3-1.7b' } as const;
		const chat: GroupChat = {
			id: 'gc-1',
			name: 'Release Prep',
			createdAt: 1,
			updatedAt: 1,
			moderatorAgentId: 'claude-code',
			moderatorSessionId: 'group-chat-gc-1-moderator',
			participants: [
				{
					name: 'Backend',
					agentId: 'claude-code',
					agentSessionId: 'provider-session-1',
					addedAt: 1,
				} as GroupChatParticipant,
			],
			logPath: '/path/to/log',
			imagesDir: '/path/to/images',
		};
		const reset = () =>
			handlers.get('groupChat:resetParticipantContext')!({} as any, 'gc-1', 'Backend', '/proj');
		const sentToasts = () =>
			vi
				.mocked(mockMainWindow.webContents.send)
				.mock.calls.filter(([channel]) => channel === 'remote:notifyToast');

		beforeEach(() => {
			mockStoredSessions.length = 0;
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(chat);
			vi.mocked(groupChatStorage.updateParticipant).mockResolvedValue(chat as never);
			vi.mocked(groupChatLog.readLog).mockResolvedValue([
				{ timestamp: '1', from: 'user', content: 'Ship the release notes' },
				{ timestamp: '2', from: 'Backend', content: 'Drafted notes in docs/releases-draft.md' },
			]);
			vi.mocked(groomContext).mockResolvedValue({
				response: 'agent summary',
				durationMs: 10,
			} as never);
		});

		it('keeps the agent turn for use-provider, resuming the provider session', async () => {
			await reset();

			expect(groomContext).toHaveBeenCalledWith(
				expect.objectContaining({ agentSessionId: 'provider-session-1' }),
				mockProcessManager,
				mockAgentDetector
			);
			expect(groupChatStorage.updateParticipant).toHaveBeenCalledWith('gc-1', 'Backend', {
				agentSessionId: undefined,
				contextUsage: 0,
			});
		});

		it.each([
			{ mappedAgentId: undefined, agentType: 'claude-code' },
			{ mappedAgentId: 'codex', agentType: 'codex' },
		])(
			'runs the summary on the Agent model provider with $mappedAgentId',
			async ({ mappedAgentId, agentType }) => {
				mockStoredSessions.push({ id: 'backend', name: 'Backend', cwd: '/proj' });
				// Summaries follow the Agent model by default.
				mockSettingsValues.set('modelMap', {
					agent: { type: 'provider', agentId: mappedAgentId },
					housekeeping: { type: 'provider' },
				});

				await handlers.get('groupChat:resetParticipantContext')!(
					{} as any,
					'gc-1',
					'Backend',
					'/proj'
				);

				expect(groomContext).toHaveBeenCalledWith(
					expect.objectContaining({ agentType }),
					mockProcessManager,
					mockAgentDetector
				);
			}
		);

		it('reads the old Utility provider keys as the Housekeeping model, which a summary follows only when pointed at it', async () => {
			mockSettingsValues.set('utilityAgentId', 'codex');
			mockSettingsValues.set('utilityModelId', 'gpt-model');
			mockSettingsValues.set('localModelAssignments', {
				'tab-summary': { type: 'housekeeping-model' },
			});
			await reset();
			expect(groomContext).toHaveBeenCalledWith(
				expect.objectContaining({ agentType: 'codex', sessionCustomModel: 'gpt-model' }),
				mockProcessManager,
				mockAgentDetector
			);
		});

		it('keeps the participant provider for a summary on its default Agent model when only the old keys exist', async () => {
			mockSettingsValues.set('utilityAgentId', 'codex');
			mockSettingsValues.set('utilityModelId', 'gpt-model');
			await reset();
			expect(groomContext).toHaveBeenCalledWith(
				expect.objectContaining({
					agentType: 'claude-code',
					agentSessionId: 'provider-session-1',
				}),
				mockProcessManager,
				mockAgentDetector
			);
		});

		it('summarizes on the Agent model by default', async () => {
			mockSettingsValues.set('modelMap', {
				agent: { type: 'provider', agentId: 'codex', modelId: 'big-model' },
				housekeeping: { type: 'provider', agentId: 'opencode' },
			});
			await reset();
			expect(groomContext).toHaveBeenCalledWith(
				expect.objectContaining({
					agentType: 'codex',
					agentSessionId: undefined,
					sessionCustomModel: 'big-model',
				}),
				mockProcessManager,
				mockAgentDetector
			);
		});

		it('summarizes on the mapped provider with chat history and no participant native session', async () => {
			mockSettingsValues.set('modelMap', {
				agent: { type: 'provider', agentId: 'codex', modelId: 'gpt-model' },
				housekeeping: { type: 'provider' },
			});
			await reset();
			expect(groomContext).toHaveBeenCalledWith(
				expect.objectContaining({
					agentType: 'codex',
					agentSessionId: undefined,
					sessionCustomModel: 'gpt-model',
					sessionCustomEffort: undefined,
					disableTools: true,
					claudeTokenSource: undefined,
					prompt: expect.stringContaining('[Backend]: Drafted notes in docs/releases-draft.md'),
					agentConfigValues: { customEnvVars: { CODEX_CONFIG: 'utility' } },
				}),
				mockProcessManager,
				mockAgentDetector
			);
		});

		it('asks the router with the chat log and never spawns an agent on ok', async () => {
			vi.mocked(runLocalTask).mockResolvedValue({
				status: 'ok',
				text: 'Backend drafted the release notes.',
				source: localSource,
				durationMs: 50,
			});

			await reset();

			expect(runLocalTask).toHaveBeenCalledWith(
				'tab-summary',
				expect.objectContaining({
					system: 'mock prompt for group-chat-participant-summary-local',
					prompt: expect.stringContaining('[Backend]: Drafted notes in docs/releases-draft.md'),
					signal: expect.any(AbortSignal),
				})
			);
			expect(vi.mocked(runLocalTask).mock.calls[0][1].prompt).toContain('Participant: Backend');
			expect(groomContext).not.toHaveBeenCalled();
			expect(groupChatStorage.updateParticipant).toHaveBeenCalled();
		});

		it('skips the summary when off, and still resets the participant', async () => {
			vi.mocked(runLocalTask).mockResolvedValue({ status: 'off' });

			const result = await reset();

			expect(groomContext).not.toHaveBeenCalled();
			expect(groupChatStorage.updateParticipant).toHaveBeenCalled();
			expect(result).toEqual({ newAgentSessionId: expect.any(String) });
			expect(sentToasts()).toHaveLength(0);
		});

		it('skips the summary when unavailable, without an agent, and toasts once', async () => {
			vi.mocked(runLocalTask).mockResolvedValue({
				status: 'unavailable',
				source: localSource,
				reason: 'Qwen3 1.7B is not downloaded.',
				code: 'model-not-installed',
			});

			await reset();
			await reset();

			expect(groomContext).not.toHaveBeenCalled();
			expect(groupChatStorage.updateParticipant).toHaveBeenCalledTimes(2);
			expect(sentToasts()).toHaveLength(1);
			expect(sentToasts()[0][1]).toEqual(
				expect.objectContaining({ color: 'yellow', message: 'Qwen3 1.7B is not downloaded.' })
			);
		});

		it('skips the summary when the assigned model times out', async () => {
			vi.mocked(runLocalTask).mockResolvedValue({ status: 'cancelled', source: localSource });

			await reset();

			expect(groomContext).not.toHaveBeenCalled();
			expect(groupChatStorage.updateParticipant).toHaveBeenCalled();
		});

		it('still resets the participant when the router throws', async () => {
			vi.mocked(runLocalTask).mockRejectedValue(new Error('engine bug'));

			await reset();

			expect(groomContext).not.toHaveBeenCalled();
			expect(groupChatStorage.updateParticipant).toHaveBeenCalled();
		});
	});

	describe('groupChat:queueSteer', () => {
		// The queue writes under the mocked chat dir on the real disk, so each test
		// gets a chat of its own and removes it, or a rerun reads the last run's items.
		const chatIds: string[] = [];
		const freshChatId = (label: string) => {
			const id = `gc-steer-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			chatIds.push(id);
			return id;
		};

		afterEach(async () => {
			await waitForQueueSettledForTests();
			for (const id of chatIds.splice(0)) {
				await rm(groupChatStorage.getGroupChatDir(id), { recursive: true, force: true });
			}
		});

		async function queueWhileBusy(chatId: string, itemId: string, text: string) {
			groupChatEmitters.emitStateChange?.(chatId, 'moderator-thinking');
			await handlers.get('groupChat:queueAdd')!({} as never, chatId, {
				id: itemId,
				timestamp: Date.now(),
				text,
			});
			await waitForQueueSettledForTests();
		}

		it('steers a queued item through the process manager and removes it once taken', async () => {
			const chatId = freshChatId('taken');
			const pmSteer = vi
				.fn()
				.mockResolvedValue({ type: 'steering', id: 's', verdict: 'delivered' });
			(mockProcessManager as Record<string, unknown>).steer = pmSteer;
			vi.mocked(groupChatRouter.steerRunningRound).mockResolvedValue({
				outcome: 'delivered',
				verdict: 'delivered',
				targets: ['Moderator'],
			});
			await queueWhileBusy(chatId, 'steer-item', 'also check the docs');

			const result = await handlers.get('groupChat:queueSteer')!({} as never, chatId, 'steer-item');

			expect(result).toMatchObject({ outcome: 'delivered', targets: ['Moderator'] });
			expect(groupChatRouter.steerRunningRound).toHaveBeenCalledWith(
				chatId,
				{ text: 'also check the docs', readOnly: undefined },
				expect.objectContaining({ steer: expect.any(Function) })
			);
			// The channel is the process manager's own steer.
			const channel = vi.mocked(groupChatRouter.steerRunningRound).mock.calls[0][2];
			await channel.steer('proc-1', 'typed');
			expect(pmSteer).toHaveBeenCalledWith('proc-1', 'typed');

			const queue = (await handlers.get('groupChat:getQueue')!({} as never, chatId)) as {
				items: unknown[];
			};
			expect(queue.items).toHaveLength(0);
		});

		it('edits a queued item through groupChat:queueEdit', async () => {
			const chatId = freshChatId('edit');
			await queueWhileBusy(chatId, 'edit-item', 'first draft');

			const result = (await handlers.get('groupChat:queueEdit')!({} as never, chatId, 'edit-item', {
				text: 'second draft',
			})) as { outcome: string; state: { items: Array<{ text: string }> } };

			expect(result.outcome).toBe('saved');
			expect(result.state.items[0].text).toBe('second draft');
		});

		it('steers new text through groupChat:steerNew without queueing it', async () => {
			const chatId = freshChatId('new');
			(mockProcessManager as Record<string, unknown>).steer = vi.fn();
			vi.mocked(groupChatRouter.steerRunningRound).mockResolvedValue({
				outcome: 'delivered',
				verdict: 'delivered',
				targets: ['Moderator'],
			});
			groupChatEmitters.emitStateChange?.(chatId, 'moderator-thinking');

			const result = await handlers.get('groupChat:steerNew')!({} as never, chatId, 'typed', true);

			expect(result).toMatchObject({ outcome: 'delivered' });
			expect(groupChatRouter.steerRunningRound).toHaveBeenCalledWith(
				chatId,
				{ text: 'typed', readOnly: true },
				expect.objectContaining({ steer: expect.any(Function) })
			);
			const queue = (await handlers.get('groupChat:getQueue')!({} as never, chatId)) as {
				items: unknown[];
			};
			expect(queue.items).toHaveLength(0);
		});

		it('answers unavailable, and keeps the item, when the process manager cannot steer', async () => {
			const chatId = freshChatId('unavailable');
			await queueWhileBusy(chatId, 'kept-item', 'stay queued');

			const result = await handlers.get('groupChat:queueSteer')!({} as never, chatId, 'kept-item');

			expect(result).toMatchObject({ outcome: 'unavailable' });
			expect(groupChatRouter.steerRunningRound).not.toHaveBeenCalled();
			const queue = (await handlers.get('groupChat:getQueue')!({} as never, chatId)) as {
				items: Array<{ id: string; sending?: boolean }>;
			};
			expect(queue.items).toEqual([expect.objectContaining({ id: 'kept-item' })]);
			expect(queue.items[0].sending).toBeUndefined();
		});
	});

	describe('P10: the image gate runs when a queued message is actually sent', () => {
		const chatIds: string[] = [];
		const freshChatId = (label: string) => {
			const id = `gc-p10-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
			chatIds.push(id);
			return id;
		};

		const chatWithModerator = (id: string, moderatorAgentId: string): GroupChat => ({
			id,
			name: 'P10 chat',
			createdAt: Date.now(),
			updatedAt: Date.now(),
			moderatorAgentId,
			moderatorSessionId: '',
			participants: [],
			logPath: `/tmp/${id}.log`,
			imagesDir: `/tmp/${id}-images`,
		});

		afterEach(async () => {
			await waitForQueueSettledForTests();
			for (const id of chatIds.splice(0)) {
				await rm(groupChatStorage.getGroupChatDir(id), { recursive: true, force: true });
			}
		});

		it('pauses a queued image message after a moderator switch and delivers the same images when the room can read them again', async () => {
			const chatId = freshChatId('switch');
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator(chatId, 'claude-code')
			);
			vi.mocked(groupChatRouter.routeUserMessage).mockResolvedValue(undefined);

			groupChatEmitters.emitStateChange?.(chatId, 'moderator-thinking');
			await handlers.get('groupChat:submitMessage')!({} as never, chatId, {
				id: 'p10-img',
				timestamp: Date.now(),
				text: 'look at this',
				images: ['/images/a.png'],
			});
			expect(groupChatRouter.routeUserMessage).not.toHaveBeenCalled();

			// The moderator changes while the item waits. The drain must ask the room
			// it is about to hand the images to, not the room the item was queued under.
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator(chatId, 'terminal')
			);
			groupChatEmitters.emitStateChange?.(chatId, 'idle');
			await waitForQueueSettledForTests();

			const failed = (await handlers.get('groupChat:getQueue')!({} as never, chatId)) as {
				items: Array<{ failed?: boolean; failureReason?: string }>;
				paused: boolean;
			};
			expect(failed.paused).toBe(true);
			expect(failed.items).toEqual([
				expect.objectContaining({
					failed: true,
					failureReason: MODERATOR_CANNOT_READ_IMAGES_REASON,
				}),
			]);
			expect(groupChatRouter.routeUserMessage).not.toHaveBeenCalled();

			// A refusal is final for this attempt: idling again must not spin.
			groupChatEmitters.emitStateChange?.(chatId, 'idle');
			await waitForQueueSettledForTests();
			expect(groupChatRouter.routeUserMessage).not.toHaveBeenCalled();

			// Switching back makes the failed item deliverable again, images included.
			vi.mocked(groupChatStorage.loadGroupChat).mockResolvedValue(
				chatWithModerator(chatId, 'claude-code')
			);
			await handlers.get('groupChat:queueResume')!({} as never, chatId);
			await waitForQueueSettledForTests();

			expect(groupChatRouter.routeUserMessage).toHaveBeenCalledWith(
				chatId,
				'look at this',
				mockProcessManager,
				mockAgentDetector,
				undefined,
				['/images/a.png']
			);
			const after = (await handlers.get('groupChat:getQueue')!({} as never, chatId)) as {
				items: unknown[];
			};
			expect(after.items).toHaveLength(0);
		});
	});
});

describe('isExpectedGroomingFailure', () => {
	// resetContext grooms a participant for a context summary and always recovers
	// by starting a fresh session. Failures caused by the user's environment are
	// therefore expected and must not reach Sentry.
	it('treats a deleted provider session as expected (MAESTRO-JB)', () => {
		expect(isExpectedGroomingFailure(new Error('Session not found: abc-123'))).toBe(true);
	});

	it('treats an uninstalled agent as expected (MAESTRO-KA)', () => {
		expect(isExpectedGroomingFailure(new Error('Agent claude-code is not available'))).toBe(true);
	});

	it('treats a grooming process that would not launch as expected (MAESTRO-JS)', () => {
		expect(
			isExpectedGroomingFailure(new Error('Failed to spawn grooming process for claude-code'))
		).toBe(true);
	});

	it('treats revoked provider credentials as expected (MAESTRO-K7)', () => {
		expect(
			isExpectedGroomingFailure(
				new Error(
					'Grooming error: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.'
				)
			)
		).toBe(true);
	});

	it('matches regardless of message casing', () => {
		expect(isExpectedGroomingFailure(new Error('session NOT FOUND'))).toBe(true);
		expect(isExpectedGroomingFailure(new Error('Agent codex IS NOT AVAILABLE'))).toBe(true);
	});

	it('handles non-Error throwables', () => {
		expect(isExpectedGroomingFailure('Agent opencode is not available')).toBe(true);
		expect(isExpectedGroomingFailure(undefined)).toBe(false);
	});

	it('treats account and connection errors the parser already classified as expected (MAESTRO-K7)', () => {
		for (const [type, message] of [
			['auth_expired', 'Grooming error: Authentication failed. Sign in again to continue.'],
			['auth_expired', 'Grooming error: Unauthorized access. Please check your API key.'],
			['rate_limited', 'Grooming error: rate_limit'],
			[
				'rate_limited',
				'Grooming error: Individual quota reached. Please upgrade your subscription to increase your limits.',
			],
			['network_error', 'Grooming error: Request timed out. Please try again.'],
			['token_exhaustion', 'Grooming error: Context window exceeded'],
			['session_not_found', 'Grooming error: No conversation found'],
		] as const) {
			expect(isExpectedGroomingFailure(new GroomingAgentError(message, type))).toBe(true);
		}
	});

	it('treats provider wordings of a missing session as expected (MAESTRO-JB)', () => {
		expect(
			isExpectedGroomingFailure(
				new Error(
					'Grooming error: Oh My Pi exited with code 1: Error: Session "01a0b539-b117-7350-959a-c1111a08f140" not found.'
				)
			)
		).toBe(true);
		expect(
			isExpectedGroomingFailure(
				new Error(
					'Grooming error: Previous Codex session could not be found. Starting fresh conversation.'
				)
			)
		).toBe(true);
	});

	it('still reports genuine grooming faults', () => {
		expect(isExpectedGroomingFailure(new Error('Grooming timed out after 60000ms'))).toBe(false);
		expect(isExpectedGroomingFailure(new Error('Grooming timed out with no response'))).toBe(false);
		expect(isExpectedGroomingFailure(new Error('spawn ENOENT'))).toBe(false);
		// A crashed agent or an unclassified failure is exactly what a real bug looks like.
		expect(
			isExpectedGroomingFailure(
				new GroomingAgentError('Grooming error: Agent exited with code 1', 'agent_crashed')
			)
		).toBe(false);
		expect(
			isExpectedGroomingFailure(new GroomingAgentError('Grooming error: something odd', 'unknown'))
		).toBe(false);
		expect(
			isExpectedGroomingFailure(new GroomingAgentError('Grooming error: no category', undefined))
		).toBe(false);
	});
});

describe('resolveParticipantSshRemoteConfig', () => {
	// A participant record stores only the remote's display name, so the reset
	// summary has to recover the full config off the agent it was added from.
	// Reading the wrong field silently groomed a remote participant locally.
	beforeEach(() => {
		mockStoredSessions.length = 0;
	});

	it('reads the persisted sessionSshRemoteConfig field', () => {
		mockStoredSessions.push({
			id: 's1',
			name: 'Backend',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});

		expect(resolveParticipantSshRemoteConfig('Backend')).toEqual({
			enabled: true,
			remoteId: 'remote-1',
		});
	});

	it('uses the same normalized-name matcher the router dispatches turns with', () => {
		mockStoredSessions.push({
			id: 's1',
			name: 'Backend-Agent',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});

		expect(resolveParticipantSshRemoteConfig('Backend Agent')).toEqual({
			enabled: true,
			remoteId: 'remote-1',
		});
	});

	it('returns undefined for a local participant', () => {
		mockStoredSessions.push({ id: 's1', name: 'Backend' });

		expect(resolveParticipantSshRemoteConfig('Backend')).toBeUndefined();
	});

	it('returns undefined when the source agent is gone', () => {
		mockStoredSessions.push({
			id: 's1',
			name: 'Frontend',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});

		expect(resolveParticipantSshRemoteConfig('Backend')).toBeUndefined();
	});
	it('resolves a linked participant by GUID after its agent is renamed', () => {
		mockStoredSessions.push(
			{ id: 'other', name: 'Backend' },
			{
				id: 's1',
				name: 'Backend (renamed)',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
			}
		);

		expect(resolveParticipantSshRemoteConfig({ name: 'Backend', sourceSessionId: 's1' })).toEqual({
			enabled: true,
			remoteId: 'remote-1',
		});
	});
});
