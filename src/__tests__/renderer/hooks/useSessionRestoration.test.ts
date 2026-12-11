/**
 * Tests for useSessionRestoration hook (Phase 2E)
 *
 * Tests session restoration, migration logic, corruption recovery,
 * git info background fetching, and the session/group loading effect.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';

const runtime = vi.hoisted(() => ({ web: false }));
vi.mock('../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: () => runtime.web,
	isElectronDesktop: () => !runtime.web,
}));
const mockLoadAllSettings = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/stores/settingsStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/settingsStore')>()),
	loadAllSettings: mockLoadAllSettings,
}));

vi.mock('../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));

// Mock gitService before any imports that use it
vi.mock('../../../renderer/services/git', () => ({
	gitService: {
		isRepo: vi.fn().mockResolvedValue(true),
		getBranches: vi.fn().mockResolvedValue(['main', 'feature-1']),
		getTags: vi.fn().mockResolvedValue(['v1.0', 'v2.0']),
	},
}));

// Mock generateId to produce deterministic IDs
let idCounter = 0;
vi.mock('../../../renderer/utils/ids', () => ({
	generateId: vi.fn(() => `mock-id-${++idCounter}`),
}));

import {
	prepareSessionForPersistence,
	useDebouncedPersistence,
} from '../../../renderer/hooks/utils/useDebouncedPersistence';
import { BridgeTransportError, WEB_BRIDGE_STATE_EVENT } from '../../../shared/bridgeError';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import { findDocumentChatTab, readDocumentChatView } from '../../../renderer/services/documentChat';
import { useSessionRestoration } from '../../../renderer/hooks/session/useSessionRestoration';
import { buildUnifiedTabs } from '../../../renderer/utils/tabHelpers';
import {
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../../../renderer/stores/sessionStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { gitService } from '../../../renderer/services/git';
import * as processService from '../../../renderer/services/process';
import { captureException } from '../../../renderer/utils/sentry';
import type { Session } from '../../../renderer/types';
import { createMockAITab } from '../../helpers/mockTab';
import type { BrowserTab } from '../../../shared/browserPage';
import { createMockSession as baseCreateMockSession } from '../../helpers/mockSession';
import { WEB_BRIDGE_RECONCILE_EVENT } from '../../../shared/webClientConfig';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import { MAX_CLOSED_TAB_HISTORY } from '../../../shared/closedTabHistory';
import { addAiTabToUnifiedHistory, closeTab } from '../../../renderer/utils/tabHelpers';
import { reopenClosedTabWithTiling } from '../../../renderer/utils/panelLayout';

// Cast to access mock methods
const mockGitService = gitService as {
	isRepo: ReturnType<typeof vi.fn>;
	getBranches: ReturnType<typeof vi.fn>;
	getTags: ReturnType<typeof vi.fn>;
};

// ============================================================================
// Test Helpers
// ============================================================================

// Thin wrapper: restoration tests need a heavily pre-populated session
// (tab, shellLogs, live URL, auto run folder, agent error state, etc.) so
// migration logic has something to migrate. Delegates to the shared factory
// for baseline required fields.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return baseCreateMockSession({
		id: 'session-1',
		name: 'Test Agent',
		cwd: '/projects/myapp',
		fullPath: '/projects/myapp',
		projectRoot: '/projects/myapp',
		groupId: 'group-1',
		aiTabs: [
			{
				id: 'tab-1',
				agentSessionId: null,
				name: null,
				state: 'busy',
				logs: [],
				starred: false,
				inputValue: '',
				stagedImages: [],
				createdAt: Date.now(),
			},
		] as any,
		activeTabId: 'tab-1',
		shellLogs: [
			{ id: 'log-1', timestamp: Date.now(), source: 'system' as const, text: 'hello' },
		] as any,
		aiPid: 123,
		terminalPid: 456,
		port: 3000,
		isLive: true,
		liveUrl: 'http://localhost:3000',
		isGitRepo: true,
		autoRunFolderPath: '/projects/myapp/.maestro-autorun',
		fileTreeAutoRefreshInterval: 180,
		activeTimeMs: 5000,
		unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		busySource: 'user' as any,
		thinkingStartTime: Date.now(),
		currentCycleTokens: 100,
		currentCycleBytes: 2000,
		statusMessage: 'Thinking...',
		agentError: { message: 'stale error' } as any,
		agentErrorPaused: true,
		...overrides,
	});
}

// Mock IPC
const mockGetAll = vi.fn();
const mockGetBootstrap = vi.fn();
const mockGetDeferredContent = vi.fn();
const mockGroupsGetAll = vi.fn();
const mockGroupChatList = vi.fn();
const mockAgentsGet = vi.fn();

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	mockLoadAllSettings.mockResolvedValue(undefined);
	idCounter = 0;
	runtime.web = false;

	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
		sessionsLoaded: false,
		initialLoadComplete: false,
		groupsLoaded: false,
		sessionsReadOk: false,
	} as any);

	useGroupChatStore.setState({
		groupChats: [],
	} as any);

	// Setup IPC mocks
	if (!(window as any).maestro) {
		(window as any).maestro = {};
	}
	(window as any).maestro.sessions = {
		getAll: mockGetAll,
		getBootstrap: mockGetBootstrap,
		getDeferredContent: mockGetDeferredContent,
		getActiveSessionId: vi.fn().mockResolvedValue(''),
		setActiveSessionId: vi.fn(),
	};
	(window as any).maestro.groups = { getAll: mockGroupsGetAll };
	(window as any).maestro.groupChat = { list: mockGroupChatList };
	(window as any).maestro.web = { getAutoRunStates: vi.fn().mockResolvedValue({}) };
	useBatchStore.setState({ batchRunStates: {} });
	(window as any).maestro.agents = {
		get: mockAgentsGet.mockResolvedValue({ id: 'claude-code', name: 'Claude Code' }),
	};

	mockGetAll.mockResolvedValue([]);
	mockGetBootstrap.mockResolvedValue([]);
	mockGroupsGetAll.mockResolvedValue([]);
	mockGroupChatList.mockResolvedValue([]);
});

afterEach(() => {
	cleanup();
});

// ============================================================================
// restoreSession - Migration logic
// ============================================================================

describe('restoreSession - Migration logic', () => {
	it('restores an Ensemble slot without moving its pending native owner', async () => {
		const tab = createMockAITab({
			id: 'mixed',
			state: 'busy',
			tabProvider: 'codex',
			agentSessionId: 'old-codex',
			customModel: 'auto',
			customEffort: 'high',
			runOn: { type: 'provider' },
			pendingTranslation: 'claude-code',
			providerSessions: {
				'claude-code': {
					agentSessionId: 'source',
					customModel: 'opus',
					runOn: { type: 'provider' },
				},
			},
		});
		const session = createMockSession({
			aiTabs: [tab],
			activeTabId: tab.id,
			unifiedTabOrder: [{ type: 'ai', id: tab.id }],
		});
		const { result } = renderHook(() => useSessionRestoration());
		let restored!: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});
		expect(restored.aiTabs[0]).toMatchObject({ ...tab, state: 'idle', isGeneratingName: false });
		expect(restored.toolType).toBe(session.toolType);
	});
	it.each([
		[false, 'running'],
		[false, 'queued'],
		[true, 'running'],
		[true, 'queued'],
	] as const)(
		'restores Relay runtime for web=%s and persisted %s without inventing native liveness',
		async (web, status) => {
			runtime.web = web;
			const session = createMockSession();
			const relay = {
				conversationId: 'thread',
				messageId: 'message',
				status,
				lastActivityAt: 1000,
			};
			session.aiTabs[0].relayConversation = relay;
			session.aiTabs[0].thinkingStartTime = 999;
			const { result } = renderHook(() => useSessionRestoration());
			let restored: Session;
			await act(async () => {
				restored = await result.current.restoreSession(session);
			});
			expect(restored!.aiTabs[0].state).toBe(web ? 'busy' : 'idle');
			expect(restored!.aiTabs[0].thinkingStartTime).toBe(
				web && status === 'running' ? 1000 : undefined
			);
			expect(restored!.aiTabs[0].relayConversation).toEqual(relay);
		}
	);

	it('sets projectRoot to cwd when missing', async () => {
		const session = createMockSession({ projectRoot: undefined, cwd: '/my/path' });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.projectRoot).toBe('/my/path');
	});

	it('sets autoRunFolderPath when missing', async () => {
		const session = createMockSession({
			autoRunFolderPath: undefined,
			projectRoot: '/projects/myapp',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.autoRunFolderPath).toBe('/projects/myapp/.maestro/playbooks');
	});

	it('sets fileTreeAutoRefreshInterval to 180 when missing', async () => {
		const session = createMockSession({ fileTreeAutoRefreshInterval: undefined as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.fileTreeAutoRefreshInterval).toBe(180);
	});

	it('drops persisted file-tree scan state so the Files panel reloads', async () => {
		// Regression: older builds persisted fileTreeLoadedCap beside the stripped
		// (empty) tree. The auto-loader read the cap as "already loaded" and the
		// Files panel showed "No files found" until a manual refresh.
		const session = createMockSession({
			fileTree: [],
			fileTreeLoadedCap: 250_000,
			fileTreeTruncated: true,
			fileTreeStats: { fileCount: 10, folderCount: 2, totalSize: 100 },
			fileTreeLoading: true,
			fileTreeError: 'stale',
			fileTreeRetryAt: Date.now() + 20_000,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.fileTree).toEqual([]);
		expect(restored!.fileTreeLoadedCap).toBeUndefined();
		expect(restored!.fileTreeTruncated).toBeUndefined();
		expect(restored!.fileTreeStats).toBeUndefined();
		expect(restored!.fileTreeLoading).toBe(false);
		expect(restored!.fileTreeError).toBeUndefined();
		expect(restored!.fileTreeRetryAt).toBeUndefined();
	});

	it('backfills createdAt from the earliest tab/log/workLog timestamp when missing', async () => {
		const oldestTab = 1_700_000_000_000;
		const oldestLog = 1_690_000_000_000; // older than the tab
		const session = createMockSession({
			createdAt: undefined as any,
			aiTabs: [
				{
					id: 'tab-1',
					agentSessionId: null,
					name: null,
					state: 'idle',
					logs: [
						{ id: 'l1', timestamp: oldestLog, source: 'system' as const, text: 'first' },
						{ id: 'l2', timestamp: oldestLog + 1000, source: 'system' as const, text: 'later' },
					],
					starred: false,
					inputValue: '',
					stagedImages: [],
					createdAt: oldestTab,
				},
			] as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.createdAt).toBe(oldestLog);
	});

	it('backfills createdAt to Date.now() when no historical timestamps exist', async () => {
		const before = Date.now();
		const session = createMockSession({
			createdAt: undefined as any,
			aiTabs: [
				{
					id: 'tab-1',
					agentSessionId: null,
					name: null,
					state: 'idle',
					logs: [],
					starred: false,
					inputValue: '',
					stagedImages: [],
					createdAt: 0,
				},
			] as any,
			workLog: [],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.createdAt).toBeGreaterThanOrEqual(before);
		expect(restored!.createdAt).toBeLessThanOrEqual(Date.now());
	});

	it('leaves an existing createdAt untouched', async () => {
		const original = 1_650_000_000_000;
		const session = createMockSession({ createdAt: original });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.createdAt).toBe(original);
	});

	it('rehydrates browser tabs with a safe URL, title, and partition', async () => {
		const session = createMockSession({
			browserTabs: [
				{
					id: 'browser-1',
					url: '',
					title: '',
					createdAt: 1,
					canGoBack: true,
					canGoForward: true,
					isLoading: true,
				},
			] as any,
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'browser' as const, id: 'browser-1' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.browserTabs[0].url).toBe('about:blank');
		expect(restored!.browserTabs[0].title).toBe('New Tab');
		expect(restored!.browserTabs[0].partition).toContain('persist:maestro-browser-session-');
		expect(restored!.browserTabs[0].isLoading).toBe(false);
	});

	it('preserves a safe persisted browser partition and active browser selection', async () => {
		const session = createMockSession({
			browserTabs: [
				{
					id: 'browser-1',
					url: 'https://example.com/docs',
					title: 'Example Docs',
					createdAt: 1,
					partition: 'persist:maestro-browser-session-session-1',
					canGoBack: true,
					canGoForward: true,
					isLoading: true,
					webContentsId: 101,
				},
			] as any,
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'browser' as const, id: 'browser-1' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.browserTabs[0].partition).toBe('persist:maestro-browser-session-session-1');
		expect(restored!.browserTabs[0].webContentsId).toBeUndefined();
		expect(restored!.activeBrowserTabId).toBe('browser-1');
		expect(restored!.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-1' },
		]);
	});

	it('restores active browser selection for legacy sessions with no unified tab order', async () => {
		const session = createMockSession({
			browserTabs: [
				{
					id: 'browser-1',
					url: 'localhost:5173',
					title: '',
					createdAt: 1,
					canGoBack: true,
					canGoForward: false,
					isLoading: true,
					partition: undefined,
				},
			] as any,
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: undefined as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeBrowserTabId).toBe('browser-1');
		expect(restored!.browserTabs[0]).toMatchObject({
			url: 'http://localhost:5173/',
			title: 'localhost:5173',
			partition: 'persist:maestro-browser-session-session-1',
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		});
		expect(restored!.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-1' },
		]);
	});

	it('clears stale active browser references when the restored browser tab is missing', async () => {
		const session = createMockSession({
			activeBrowserTabId: 'browser-missing',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'browser' as const, id: 'browser-missing' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeBrowserTabId).toBeNull();
		expect(restored!.unifiedTabOrder).toEqual([{ type: 'ai', id: 'tab-1' }]);
	});

	it('drops ephemeral (incognito) tabs during restoration and cleans their refs', async () => {
		// An ephemeral tab should never reach disk, but a crash mid-write (or a
		// hand-edited payload) can leave one behind. Restoration must drop it:
		// its in-memory partition is gone, so reviving it yields a dead tab.
		const keeper: BrowserTab = {
			id: 'browser-keep',
			url: 'https://example.com/docs',
			title: 'Example Docs',
			createdAt: 1,
			partition: 'persist:maestro-browser-session-session-1',
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		};
		const flagged: BrowserTab = { ...keeper, id: 'browser-flagged', ephemeral: true };
		const prefixOnly: BrowserTab = {
			...keeper,
			id: 'browser-prefix',
			partition: 'maestro-ephemeral-session-1-a1b2c3d4',
		};
		const session = createMockSession({
			browserTabs: [keeper, flagged, prefixOnly],
			activeBrowserTabId: 'browser-flagged',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'browser' as const, id: 'browser-keep' },
				{ type: 'browser' as const, id: 'browser-flagged' },
				{ type: 'browser' as const, id: 'browser-prefix' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.browserTabs.map((tab) => tab.id)).toEqual(['browser-keep']);
		expect(restored!.activeBrowserTabId).toBeNull();
		expect(restored!.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-keep' },
		]);
	});

	it('repairs unified tab order for restored browser tabs without changing active AI focus', async () => {
		const session = createMockSession({
			browserTabs: [
				{
					id: 'browser-1',
					url: 'https://example.com',
					title: 'Example',
					createdAt: 1,
					canGoBack: false,
					canGoForward: false,
					isLoading: false,
				},
			] as any,
			unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeTabId).toBe('tab-1');
		expect(restored!.activeBrowserTabId).toBeNull();
		expect(restored!.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-1' },
		]);
	});

	it('keeps a terminal tab tiled into a group across restart (no startup command)', async () => {
		// A grouped terminal is part of a layout the user built, so it must survive a
		// restart even without a startup command; the group then stays intact.
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'term-1',
					name: null,
					shellType: 'zsh',
					pid: 999,
					cwd: '/x',
					createdAt: 1,
					state: 'running',
				},
			] as any,
			tabGroups: [
				{
					id: 'g1',
					name: 'G',
					createdAt: 0,
					focusedPaneId: 'l1',
					layout: {
						kind: 'split',
						id: 's1',
						direction: 'row',
						sizes: [0.5, 0.5],
						children: [
							{ kind: 'leaf', id: 'l1', tab: { type: 'ai', id: 'tab-1' } },
							{ kind: 'leaf', id: 'l2', tab: { type: 'terminal', id: 'term-1' } },
						],
					},
				},
			] as any,
			activeGroupId: 'g1',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'terminal', id: 'term-1' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Terminal tab retained (and PTY runtime reset), so the group survives with it.
		const kept = restored!.terminalTabs.find((t) => t.id === 'term-1');
		expect(kept).toBeDefined();
		expect(kept!.pid).toBe(0);
		expect(restored!.tabGroups).toHaveLength(1);
	});

	it('keeps an ungrouped terminal tab that has no startup command', async () => {
		// Every terminal tab survives a restart so its saved scrollback has a tab to
		// be restored into (#1481); only its PTY runtime state is reset.
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'term-x',
					name: null,
					shellType: 'zsh',
					pid: 1,
					cwd: '/x',
					createdAt: 1,
					state: 'running',
				},
			] as any,
			tabGroups: [],
			activeGroupId: null,
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'terminal', id: 'term-x' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const term = restored!.terminalTabs.find((t) => t.id === 'term-x');
		expect(term).toBeDefined();
		expect(term!.pid).toBe(0);
		expect(term!.state).toBe('idle');
	});

	it('migrates toolType terminal to claude-code', async () => {
		const session = createMockSession({ toolType: 'terminal' as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.toolType).toBe('claude-code');
	});

	it('adds warning log when migrating from terminal toolType', async () => {
		const session = createMockSession({ toolType: 'terminal' as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const activeTab = restored!.aiTabs.find((t) => t.id === restored!.activeTabId);
		const warningLog = activeTab?.logs.find((l) =>
			l.text.includes('Session migrated to use Claude Code agent')
		);
		expect(warningLog).toBeDefined();
		expect(warningLog?.source).toBe('system');
	});
});

// ============================================================================
// restoreSession - Corruption recovery
// ============================================================================

describe('restoreSession - Corruption recovery', () => {
	it('creates default tab when aiTabs is empty', async () => {
		const session = createMockSession({ aiTabs: [], activeTabId: null });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiTabs).toHaveLength(1);
		expect(restored!.aiTabs[0].id).toBe('mock-id-1');
		expect(restored!.activeTabId).toBe('mock-id-1');
		expect(restored!.state).toBe('error');
	});

	it('includes corruption warning log in recovered tab', async () => {
		const session = createMockSession({ aiTabs: [], activeTabId: null });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const log = restored!.aiTabs[0].logs[0];
		expect(log.text).toContain('corrupted');
		expect(log.source).toBe('system');
	});

	// MAESTRO-16B: a tabGroups persisted as an object (not an array) slipped past
	// every `?? []` / `|| []` default, threw inside restoreSession, and the error
	// fallback put the raw session in the store, where the tab strip's
	// `(session.tabGroups || []).map` threw on every render.
	it('coerces a non-array tabGroups to an empty array instead of failing the restore', async () => {
		const session = createMockSession({ tabGroups: { 0: 'not-a-group' } as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.tabGroups).toEqual([]);
		expect(restored!.state).not.toBe('error');
		expect(restored!.aiTabs.map((t) => t.id)).toEqual(['tab-1']);
		expect(() => buildUnifiedTabs(restored!)).not.toThrow();
		expect(buildUnifiedTabs(restored!).map((t) => t.id)).toEqual(['tab-1']);
	});

	it('coerces non-array tab collections on the error fallback too', async () => {
		const session = createMockSession({
			tabGroups: {} as any,
			unifiedTabOrder: { ai: 'tab-1' } as any,
			// A null tab with no createdAt makes the createdAt backfill throw, which
			// sends restoreSession down its error fallback.
			createdAt: undefined,
			aiTabs: [null] as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.state).toBe('error');
		expect(restored!.tabGroups).toEqual([]);
		expect(restored!.unifiedTabOrder).toEqual([]);
	});

	it('creates default tab when aiTabs is undefined', async () => {
		const session = createMockSession({ aiTabs: undefined as any, activeTabId: null });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiTabs).toHaveLength(1);
		expect(restored!.state).toBe('error');
	});

	// Every terminal tab survives a restart (its scrollback is restored), so a
	// plain terminal is enough to keep a zero-AI-tab agent out of recovery.
	it('leaves zero AI tabs alone when a plain terminal persists', async () => {
		const session = createMockSession({
			aiTabs: [],
			activeTabId: null,
			terminalTabs: [{ id: 'term-1', name: 'Terminal', pid: 0, state: 'idle' }] as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiTabs).toHaveLength(0);
		expect(restored!.terminalTabs).toHaveLength(1);
		expect(restored!.state).not.toBe('error');
	});

	it('leaves zero AI tabs alone when a terminal with a startup command persists', async () => {
		const session = createMockSession({
			aiTabs: [],
			activeTabId: null,
			terminalTabs: [
				{ id: 'term-1', name: 'Terminal', pid: 0, state: 'idle', startupCommand: 'npm run dev' },
			] as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiTabs).toHaveLength(0);
		expect(restored!.terminalTabs).toHaveLength(1);
		expect(restored!.state).not.toBe('error');
	});

	// An older build let closing the last file/terminal/browser tab strand an
	// agent holding only a hidden consult tab: no chip, and the consult rendered.
	it('heals an agent left with only a hidden consult tab', async () => {
		const session = createMockSession({
			aiTabs: [
				{
					id: 'consult-1',
					agentSessionId: null,
					name: null,
					starred: false,
					logs: [],
					inputValue: '',
					stagedImages: [],
					createdAt: 0,
					state: 'idle',
					hidden: true,
				},
			],
			activeTabId: '',
			unifiedTabOrder: [{ type: 'ai', id: 'consult-1' }],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiTabs).toHaveLength(2);
		const fresh = restored!.aiTabs.find((t) => t.id !== 'consult-1')!;
		expect(fresh.hidden).toBeFalsy();
		expect(restored!.activeTabId).toBe(fresh.id);
		expect(restored!.state).not.toBe('error');
	});

	it('sets up unifiedTabOrder for recovered session', async () => {
		const session = createMockSession({ aiTabs: [], activeTabId: null });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.unifiedTabOrder).toEqual([{ type: 'ai', id: 'mock-id-1' }]);
		expect(restored!.filePreviewTabs).toEqual([]);
		expect(restored!.activeFileTabId).toBeNull();
	});

	it('clears orphaned activeFileTabId when inputMode is terminal', async () => {
		const session = createMockSession({
			inputMode: 'terminal',
			activeFileTabId: 'orphaned-file-tab',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeFileTabId).toBeNull();
	});

	it('preserves activeFileTabId when inputMode is ai', async () => {
		const session = createMockSession({
			inputMode: 'ai',
			// The tab has to actually exist: restoration validates the active ID
			// against the surviving tabs, so an orphan is cleared like any other.
			filePreviewTabs: [
				{
					id: 'valid-file-tab',
					path: '/projects/myapp/README.md',
					name: 'README.md',
					content: '# docs',
					scrollTop: 0,
					searchQuery: '',
					editMode: false,
					createdAt: 1,
					lastModified: 1,
					isLoading: false,
				},
			] as any,
			activeFileTabId: 'valid-file-tab',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeFileTabId).toBe('valid-file-tab');
	});

	it('clears an activeFileTabId whose tab no longer exists', async () => {
		const session = createMockSession({
			inputMode: 'ai',
			filePreviewTabs: [],
			activeFileTabId: 'gone',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeFileTabId).toBeNull();
	});

	it('drops media tabs left behind by an older build', async () => {
		// Media now opens in the floating player, never a tab. A stale one would
		// come back as a permanent "Binary File" card the user has to close.
		const session = createMockSession({
			inputMode: 'ai',
			filePreviewTabs: [
				{
					id: 'media-tab',
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: 'maestro-media://stream/tok3n/2f66696c65732f612e6d7033',
					scrollTop: 0,
					searchQuery: '',
					editMode: false,
					createdAt: 1,
					lastModified: 1,
					isLoading: false,
				},
			] as any,
			activeFileTabId: 'media-tab',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.filePreviewTabs).toEqual([]);
		expect(restored!.activeFileTabId).toBeNull();
	});

	it('gives active file selection precedence over stale browser selection in ai mode', async () => {
		const session = createMockSession({
			inputMode: 'ai',
			filePreviewTabs: [
				{
					id: 'file-1',
					path: '/projects/myapp/README.md',
					name: 'README.md',
					content: '# docs',
					scrollTop: 0,
					searchQuery: '',
					editMode: false,
					createdAt: 1,
					lastModified: 1,
					isLoading: false,
				},
			] as any,
			activeFileTabId: 'file-1',
			browserTabs: [
				{
					id: 'browser-1',
					url: 'https://example.com',
					title: 'Example',
					createdAt: 1,
					canGoBack: false,
					canGoForward: false,
					isLoading: false,
				},
			] as any,
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'file' as const, id: 'file-1' },
				{ type: 'browser' as const, id: 'browser-1' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeFileTabId).toBe('file-1');
		expect(restored!.activeBrowserTabId).toBeNull();
	});
});

// ============================================================================
// restoreSession - Runtime state reset
// ============================================================================

describe('restoreSession - Runtime state reset', () => {
	it('restores the same hidden document conversation and full history after a disk round trip', async () => {
		const session = createMockSession();
		const tab = {
			...session.aiTabs[0],
			id: 'document-chat',
			hidden: true,
			documentOrigin: { path: '/docs/plan.md' },
			agentSessionId: 'provider-conversation',
			logs: Array.from({ length: 200 }, (_, i) => ({
				id: `message-${i}`,
				timestamp: i,
				source: i % 2 === 0 ? ('user' as const) : ('ai' as const),
				text: `Message ${i}`,
			})),
		};
		const persisted = JSON.parse(
			JSON.stringify(prepareSessionForPersistence({ ...session, aiTabs: [...session.aiTabs, tab] }))
		);
		const { result } = renderHook(() => useSessionRestoration());
		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(persisted);
		});
		expect(findDocumentChatTab(restored!, '/docs/plan.md')).toMatchObject({
			id: tab.id,
			hidden: true,
			agentSessionId: 'provider-conversation',
			logs: tab.logs,
		});
		const view = readDocumentChatView(restored!, '/docs/plan.md');
		expect(view.messages).toHaveLength(200);
		expect(view.messages[0].text).toBe('Message 0');
		expect(view.messages[199].text).toBe('Message 199');
	});

	it('resets aiPid to 0 (lazy spawn)', async () => {
		const session = createMockSession({ aiPid: 999 });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiPid).toBe(0);
	});

	it('resets terminalPid to 0', async () => {
		const session = createMockSession({ terminalPid: 456 });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.terminalPid).toBe(0);
	});

	it('sets state to idle', async () => {
		const session = createMockSession({ state: 'busy' as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.state).toBe('idle');
	});

	it('clears runtime-only busy state fields', async () => {
		const session = createMockSession({
			busySource: 'user',
			thinkingStartTime: 12345,
			currentCycleTokens: 100,
			currentCycleBytes: 2000,
			statusMessage: 'Working...',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.busySource).toBeUndefined();
		expect(restored!.thinkingStartTime).toBeUndefined();
		expect(restored!.currentCycleTokens).toBeUndefined();
		expect(restored!.currentCycleBytes).toBeUndefined();
		expect(restored!.statusMessage).toBeUndefined();
	});

	it('clears agent error state', async () => {
		const session = createMockSession({
			agentError: { message: 'old error' } as any,
			agentErrorPaused: true,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.agentError).toBeUndefined();
		expect(restored!.agentErrorPaused).toBe(false);
	});

	it('preserves a limit pause so auto-resume re-attaches after restart', async () => {
		// Auto-Resume On Limit: a persisted limit pause must come back live (state
		// 'error', paused, error intact) so the Phase 3 coordinator's startup tick
		// re-finds it. The give-up/backoff fields (limitPausedAt, resumeAttemptCount,
		// limitResetAt) must survive the round-trip too.
		const limitError = {
			type: 'rate_limited',
			message: 'Rate limited',
			recoverable: true,
			agentId: 'claude-code',
			timestamp: 1000,
			resumeAttemptCount: 2,
			limitResetAt: 5000,
			limitPausedAt: 1000,
		};
		const session = createMockSession({
			state: 'error' as any,
			agentError: limitError as any,
			agentErrorPaused: true,
			agentErrorTabId: 'tab-1',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.state).toBe('error');
		expect(restored!.agentErrorPaused).toBe(true);
		expect(restored!.agentError).toEqual(limitError);
		expect(restored!.agentErrorTabId).toBe('tab-1');
	});

	it('resets isLive and liveUrl', async () => {
		const session = createMockSession({ isLive: true, liveUrl: 'http://localhost:3000' });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.isLive).toBe(false);
		expect(restored!.liveUrl).toBeUndefined();
	});

	it('resets all tab states to idle', async () => {
		const session = createMockSession({
			aiTabs: [
				{
					id: 'tab-1',
					agentSessionId: null,
					name: null,
					state: 'busy' as const,
					thinkingStartTime: 999,
					isGeneratingName: true,
					logs: [],
					starred: false,
					inputValue: '',
					stagedImages: [],
					createdAt: Date.now(),
				},
				{
					id: 'tab-2',
					agentSessionId: null,
					name: null,
					state: 'error' as const,
					thinkingStartTime: 888,
					isGeneratingName: true,
					logs: [],
					starred: false,
					inputValue: '',
					stagedImages: [],
					createdAt: Date.now(),
				},
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiTabs[0].state).toBe('idle');
		expect(restored!.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(restored!.aiTabs[1].state).toBe('idle');
		expect(restored!.aiTabs[1].thinkingStartTime).toBeUndefined();
		// A naming call interrupted by reload must not leave the flag stranded -
		// otherwise the namingNotInFlight guard blocks auto-naming retries forever.
		expect(restored!.aiTabs[0].isGeneratingName).toBe(false);
		expect(restored!.aiTabs[1].isGeneratingName).toBe(false);
	});

	it('preserves shellLogs', async () => {
		const shellLogs = [
			{ id: 'log-1', timestamp: Date.now(), source: 'system' as const, text: 'cmd output' },
		];
		const session = createMockSession({ shellLogs });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.shellLogs).toEqual(shellLogs);
	});

	it('clears deprecated aiLogs', async () => {
		const session = createMockSession({
			aiLogs: [{ id: 'x', timestamp: 1, source: 'system' as const, text: 'old' }] as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.aiLogs).toEqual([]);
	});

	it('preserves activeTimeMs with fallback to 0', async () => {
		const session = createMockSession({ activeTimeMs: undefined as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeTimeMs).toBe(0);
	});

	it('preserves executionQueue with fallback to []', async () => {
		const session = createMockSession({ executionQueue: undefined as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.executionQueue).toEqual([]);
	});

	it('preserves filePreviewTabs with fallback to []', async () => {
		const session = createMockSession({ filePreviewTabs: undefined as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.filePreviewTabs).toEqual([]);
	});

	it('builds unifiedTabOrder from aiTabs only when terminalTabs is missing', async () => {
		const session = createMockSession({ unifiedTabOrder: undefined as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// When unifiedTabOrder is undefined and terminalTabs is missing,
		// restoration builds order from AI tabs only - no default terminal tab is created.
		expect(restored!.unifiedTabOrder).toEqual([{ type: 'ai', id: 'tab-1' }]);
		expect(restored!.terminalTabs).toHaveLength(0);
	});

	it('resets closedTabHistory to empty', async () => {
		const session = createMockSession({ closedTabHistory: [{ type: 'ai', id: 'old' }] as any });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.closedTabHistory).toEqual([]);
	});

	it('restores the stored closed-tab stack in stored form, dropping malformed entries', async () => {
		const session = createMockSession({
			unifiedClosedTabHistory: [
				{
					type: 'ai',
					tab: { id: 'closed-1', agentSessionId: 'provider-1', logs: [{ id: 'l1' }] },
					unifiedIndex: -1,
					closedAt: 5,
				},
				{ type: 'mystery', tab: { id: 'x' } },
				null,
			] as any,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.unifiedClosedTabHistory).toHaveLength(1);
		const [entry] = restored!.unifiedClosedTabHistory;
		expect(entry.tab.id).toBe('closed-1');
		// A Claude tab with a provider session id is stored without its logs.
		expect((entry.tab as { logs: unknown[] }).logs).toEqual([]);
		expect(entry.unifiedIndex).toBe(Number.MAX_SAFE_INTEGER);
	});

	it('starts with an empty closed-tab stack for a store written before it persisted', async () => {
		const session = createMockSession();
		delete (session as Partial<Session>).unifiedClosedTabHistory;
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.unifiedClosedTabHistory).toEqual([]);
	});

	it('round-trips closed tabs through the store: capped, stripped, and reopenable', async () => {
		const closing = Array.from({ length: MAX_CLOSED_TAB_HISTORY + 3 }, (_, i) => ({
			id: `closed-${i}`,
			agentSessionId: `provider-${i}`,
			name: null,
			state: 'idle',
			logs: [{ id: `log-${i}`, text: `turn ${i}`, source: 'user', timestamp: i }],
			starred: false,
			inputValue: '',
			stagedImages: [],
			createdAt: i,
		}));
		let session = createMockSession({
			aiTabs: [{ ...closing[0], id: 'keep', agentSessionId: 'provider-keep' }, ...closing] as any,
			unifiedTabOrder: [
				{ type: 'ai', id: 'keep' },
				...closing.map((t) => ({ type: 'ai' as const, id: t.id })),
			],
			activeTabId: 'keep',
			unifiedClosedTabHistory: [],
		});
		// The close path the tab handlers take: closeTab, then the unified stack.
		for (const tab of closing) {
			const unifiedIndex = session.unifiedTabOrder.findIndex((ref) => ref.id === tab.id);
			const closed = closeTab(session, tab.id, false)!;
			session = addAiTabToUnifiedHistory(closed.session, closed.closedTab.tab, unifiedIndex);
		}
		// In memory the stack holds whole tabs, transcripts included.
		expect(session.unifiedClosedTabHistory[0].tab.id).toBe(`closed-${closing.length - 1}`);
		expect((session.unifiedClosedTabHistory[0].tab as { logs: unknown[] }).logs).toHaveLength(1);

		const onDisk = JSON.parse(JSON.stringify(prepareSessionForPersistence(session))) as Session;
		expect(onDisk.unifiedClosedTabHistory).toHaveLength(MAX_CLOSED_TAB_HISTORY);
		expect(
			onDisk.unifiedClosedTabHistory.every((e) => (e.tab as { logs: unknown[] }).logs.length === 0)
		).toBe(true);
		expect(onDisk).not.toHaveProperty('closedTabHistory');

		const { result } = renderHook(() => useSessionRestoration());
		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(onDisk);
		});
		expect(restored!.unifiedClosedTabHistory).toEqual(onDisk.unifiedClosedTabHistory);

		const reopened = reopenClosedTabWithTiling(restored!)!;
		expect(reopened.tabType).toBe('ai');
		const tab = reopened.session.aiTabs.find((t) => t.id === reopened.tabId)!;
		// The pointer survives; the transcript comes back through loadResumableSession().
		expect(tab.agentSessionId).toBe(`provider-${closing.length - 1}`);
		expect(reopened.session.unifiedClosedTabHistory).toHaveLength(MAX_CLOSED_TAB_HISTORY - 1);
	});
});

// ============================================================================
// restoreSession - Git info for local sessions
// ============================================================================

describe('restoreSession - Git info (local sessions)', () => {
	it('uses host git metadata in the web client without starting a git scan per agent', async () => {
		runtime.web = true;
		const session = createMockSession({
			isGitRepo: true,
			gitBranches: ['main', 'host-branch'],
			gitTags: ['v1.0'],
			gitRefsCacheTime: 1234,
		});
		const { result } = renderHook(() => useSessionRestoration());
		let restored!: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});
		expect(mockGitService.isRepo).not.toHaveBeenCalled();
		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();
		expect(restored.isGitRepo).toBe(true);
		expect(restored.gitBranches).toEqual(['main', 'host-branch']);
		expect(restored.gitTags).toEqual(['v1.0']);
		expect(restored.gitRefsCacheTime).toBe(1234);
	});

	it('defers git info fetch to background for local sessions instead of blocking restore', async () => {
		const session = createMockSession({
			sshRemoteId: undefined,
			sessionSshRemoteConfig: undefined,
			isGitRepo: true,
			gitBranches: ['persisted-main'],
			gitTags: ['v0.1'],
			gitRefsCacheTime: 1000,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// restoreSession must not spawn blocking git subprocesses during cold startup.
		expect(mockGitService.isRepo).not.toHaveBeenCalled();
		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();
		expect(restored!.isGitRepo).toBe(true);
		expect(restored!.gitBranches).toEqual(['persisted-main']);
		expect(restored!.gitTags).toEqual(['v0.1']);

		// Background refresh updates git state asynchronously after startup.
		useSessionStore.setState({ sessions: [restored!] });
		await act(async () => {
			await result.current.fetchGitInfoInBackground(session.id, '/projects/myapp', undefined);
		});
		expect(mockGitService.isRepo).toHaveBeenCalledWith('/projects/myapp', undefined);
		expect(mockGitService.getBranches).toHaveBeenCalledWith('/projects/myapp', undefined);
		expect(mockGitService.getTags).toHaveBeenCalledWith('/projects/myapp', undefined);
		const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
		expect(updated.isGitRepo).toBe(true);
		expect(updated.gitBranches).toEqual(['main', 'feature-1']);
		expect(updated.gitTags).toEqual(['v1.0', 'v2.0']);
		expect(updated.gitRefsCacheTime).toBeGreaterThan(1000);
	});

	it('does not fetch branches/tags in background when not a git repo', async () => {
		mockGitService.isRepo.mockResolvedValueOnce(false);
		const session = createMockSession({
			sshRemoteId: undefined,
			sessionSshRemoteConfig: undefined,
			isGitRepo: true,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});
		useSessionStore.setState({ sessions: [restored!] });

		await act(async () => {
			await result.current.fetchGitInfoInBackground(session.id, '/projects/myapp', undefined);
		});

		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();
		const updated = useSessionStore.getState().sessions.find((s) => s.id === session.id)!;
		expect(updated.isGitRepo).toBe(false);
	});

	it('uses persisted git info for remote SSH sessions (no sync fetch)', async () => {
		const session = createMockSession({
			sshRemoteId: 'remote-1',
			isGitRepo: true,
			gitBranches: ['main'],
			gitTags: ['v1.0'],
			gitRefsCacheTime: 12345,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Should NOT call gitService for remote sessions during restore
		expect(mockGitService.isRepo).not.toHaveBeenCalled();
		expect(restored!.isGitRepo).toBe(true);
		expect(restored!.gitBranches).toEqual(['main']);
	});

	it('uses sessionSshRemoteConfig.remoteId as fallback SSH ID', async () => {
		const session = createMockSession({
			sshRemoteId: undefined,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-2' } as any,
			isGitRepo: false,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Remote session - should NOT call gitService sync
		expect(mockGitService.isRepo).not.toHaveBeenCalled();
		expect(restored!.isGitRepo).toBe(false);
	});
});

// ============================================================================
// restoreSession - Error handling
// ============================================================================

describe('restoreSession - Error handling', () => {
	it('returns idle session even when agent is unavailable (validated in background)', async () => {
		const session = createMockSession();
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Agent validation is deferred to background - restoreSession always
		// returns idle so it never blocks the splash screen.
		expect(restored!.state).toBe('idle');
		expect(restored!.aiPid).toBe(0);
		expect(restored!.isLive).toBe(false);
	});

	it('falls back to persisted git info when git operations time out', async () => {
		vi.useFakeTimers();
		// Make git operations hang for this call only (never resolve within timeout)
		mockGitService.isRepo.mockImplementationOnce(
			() => new Promise(() => {}) // never resolves
		);
		const session = createMockSession({
			isGitRepo: true,
			gitBranches: ['persisted-branch'],
			gitTags: ['v-persisted'],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		const restorePromise = act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Advance past the 5s git timeout
		await vi.advanceTimersByTimeAsync(6000);
		await restorePromise;

		// Should use persisted values since git timed out
		expect(restored!.isGitRepo).toBe(true);
		expect(restored!.gitBranches).toEqual(['persisted-branch']);
		expect(restored!.gitTags).toEqual(['v-persisted']);
		expect(restored!.state).toBe('idle');
		vi.useRealTimers();
	});

	it('falls back to persisted git info when git operations throw', async () => {
		mockGitService.isRepo.mockRejectedValueOnce(new Error('ENOENT'));
		const session = createMockSession({
			isGitRepo: true,
			gitBranches: ['saved-branch'],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.isGitRepo).toBe(true);
		expect(restored!.gitBranches).toEqual(['saved-branch']);
		expect(restored!.state).toBe('idle');
	});
});

// ============================================================================
// validateAgentInBackground
// ============================================================================

describe('validateAgentInBackground', () => {
	it('marks session as error when agent is not found', async () => {
		mockAgentsGet.mockResolvedValueOnce(null);
		const session = createMockSession({ id: 'validate-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		// Wait for mount effect + background validation
		await act(async () => {
			await new Promise((r) => setTimeout(r, 100));
		});

		const updated = useSessionStore.getState().sessions.find((s) => s.id === 'validate-1');
		expect(updated?.state).toBe('error');
		expect(updated?.aiPid).toBe(-1);
	});

	it('passes sshRemoteId to agents.get for SSH sessions', async () => {
		const session = createMockSession({
			id: 'ssh-validate-1',
			sshRemoteId: 'my-remote',
		});
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 100));
		});

		expect(mockAgentsGet).toHaveBeenCalledWith('claude-code', 'my-remote');
	});

	it('passes undefined sshRemoteId for local sessions', async () => {
		const session = createMockSession({ id: 'local-validate-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 100));
		});

		expect(mockAgentsGet).toHaveBeenCalledWith('claude-code', undefined);
	});

	it('does not mark session as error when agent is found', async () => {
		mockAgentsGet.mockResolvedValue({ id: 'claude-code', name: 'Claude Code' });
		const session = createMockSession({ id: 'valid-agent-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 100));
		});

		const updated = useSessionStore.getState().sessions.find((s) => s.id === 'valid-agent-1');
		expect(updated?.state).toBe('idle');
	});

	it('handles agents.get rejection gracefully', async () => {
		mockAgentsGet.mockRejectedValueOnce(new Error('IPC failure'));
		const session = createMockSession({ id: 'ipc-fail-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 100));
		});

		// Should not crash - session stays idle (validation failure is logged, not fatal)
		const updated = useSessionStore.getState().sessions.find((s) => s.id === 'ipc-fail-1');
		expect(updated?.state).toBe('idle');
	});
});

// ============================================================================
// fetchGitInfoInBackground
// ============================================================================

describe('fetchGitInfoInBackground', () => {
	it('fetches git info and updates session in store', async () => {
		const { result } = renderHook(() => useSessionRestoration());

		// Wait for mount effect to finish, then set up sessions
		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});
		useSessionStore.setState({
			sessions: [createMockSession({ id: 's1', isGitRepo: false })],
		} as any);
		mockGitService.isRepo.mockClear();
		mockGitService.getBranches.mockClear();
		mockGitService.getTags.mockClear();

		await act(async () => {
			await result.current.fetchGitInfoInBackground('s1', '/remote/path', 'ssh-1');
		});

		expect(mockGitService.isRepo).toHaveBeenCalledWith('/remote/path', 'ssh-1');
		expect(mockGitService.getBranches).toHaveBeenCalledWith('/remote/path', 'ssh-1');
		expect(mockGitService.getTags).toHaveBeenCalledWith('/remote/path', 'ssh-1');

		const updated = useSessionStore.getState().sessions.find((s) => s.id === 's1');
		expect(updated?.isGitRepo).toBe(true);
		expect(updated?.gitBranches).toEqual(['main', 'feature-1']);
		expect(updated?.gitTags).toEqual(['v1.0', 'v2.0']);
		expect(updated?.sshConnectionFailed).toBe(false);
	});

	it('marks sshConnectionFailed on error', async () => {
		const { result } = renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});
		useSessionStore.setState({
			sessions: [createMockSession({ id: 's1' })],
		} as any);
		mockGitService.isRepo.mockRejectedValueOnce(new Error('SSH timeout'));

		await act(async () => {
			await result.current.fetchGitInfoInBackground('s1', '/remote/path', 'ssh-1');
		});

		const updated = useSessionStore.getState().sessions.find((s) => s.id === 's1');
		expect(updated?.sshConnectionFailed).toBe(true);
	});

	it('skips branches/tags when not a git repo', async () => {
		const { result } = renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});
		useSessionStore.setState({
			sessions: [createMockSession({ id: 's1' })],
		} as any);
		mockGitService.isRepo.mockResolvedValueOnce(false);
		mockGitService.getBranches.mockClear();
		mockGitService.getTags.mockClear();

		await act(async () => {
			await result.current.fetchGitInfoInBackground('s1', '/remote/path', 'ssh-1');
		});

		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();

		const updated = useSessionStore.getState().sessions.find((s) => s.id === 's1');
		expect(updated?.isGitRepo).toBe(false);
	});
});

// ============================================================================
// initialLoadComplete proxy
// ============================================================================

describe('initialLoadComplete proxy', () => {
	it('returns a ref-like object with .current', () => {
		const { result } = renderHook(() => useSessionRestoration());
		expect(result.current.initialLoadComplete).toBeDefined();
		expect(typeof result.current.initialLoadComplete.current).toBe('boolean');
	});

	it('syncs .current setter to store', () => {
		const { result } = renderHook(() => useSessionRestoration());

		act(() => {
			result.current.initialLoadComplete.current = true;
		});

		expect(useSessionStore.getState().initialLoadComplete).toBe(true);
	});

	it('reads from store on .current getter', () => {
		const { result } = renderHook(() => useSessionRestoration());

		// Set via store directly
		useSessionStore.setState({ initialLoadComplete: true } as any);

		expect(result.current.initialLoadComplete.current).toBe(true);
	});
});

// ============================================================================
// Session & Group loading effect
// ============================================================================

describe('Session & Group loading effect', () => {
	it('loads browser metadata first, then merges a live log into the selected transcript', async () => {
		runtime.web = true;
		const thin = createMockSession({
			id: 'web-agent',
			shellLogs: [],
			deferredContent: { tabIds: ['tab-1'], commands: true },
		});
		mockGetBootstrap.mockResolvedValueOnce([thin]);
		let resolveContent!: (content: {
			logs: Session['aiTabs'][number]['logs'];
			shellLogs: Session['shellLogs'];
			agentCommands: NonNullable<Session['agentCommands']>;
			aiCommandHistory: string[];
		}) => void;
		mockGetDeferredContent.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveContent = resolve;
			})
		);
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(mockGetBootstrap).toHaveBeenCalled());
		await vi.waitFor(() =>
			expect(mockGetDeferredContent).toHaveBeenCalledWith('web-agent', 'tab-1', true)
		);
		expect(mockGetAll).not.toHaveBeenCalled();
		act(() => {
			updateAiTab('web-agent', 'tab-1', (tab) => ({
				...tab,
				logs: [{ id: 'live', timestamp: 2, source: 'stdout', text: 'new' }],
			}));
			updateSessionWith('web-agent', (session) => ({
				...session,
				shellLogs: [{ id: 'live-shell', timestamp: 2, source: 'stdout', text: 'new shell' }],
				agentCommandsScope: 'new-provider',
				agentCommands: [{ command: '/current', description: 'Current provider' }],
			}));
		});
		await act(async () => {
			resolveContent({
				logs: [{ id: 'old', timestamp: 1, source: 'stdout', text: 'saved' }],
				shellLogs: [{ id: 'old-shell', timestamp: 1, source: 'stdout', text: 'shell' }],
				agentCommands: [{ command: '/old', description: 'Old' }],
				aiCommandHistory: ['old prompt'],
			});
		});
		await vi.waitFor(() => {
			const session = useSessionStore.getState().sessions[0];
			expect(session.aiTabs[0].logs.map((log) => log.id)).toEqual(['old', 'live']);
			expect(session.shellLogs.map((log) => log.id)).toEqual(['old-shell', 'live-shell']);
			expect(session.agentCommands?.map((command) => command.command)).toEqual(['/current']);
			expect(session.deferredContent).toBeUndefined();
			expect(session.aiCommandHistory).toEqual(['old prompt']);
		});
	});

	it.each([false, true])(
		'restores private host errors without overwriting a newer live turn (%s)',
		async (newerTurn) => {
			runtime.web = true;
			mockGetBootstrap.mockResolvedValueOnce([
				createMockSession({
					id: 'web-agent',
					deferredContent: { tabIds: ['tab-1'], commands: true },
				}),
			]);
			let resolveContent!: (
				content: Awaited<ReturnType<typeof window.maestro.sessions.getDeferredContent>>
			) => void;
			mockGetDeferredContent.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveContent = resolve;
				})
			);
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() =>
				expect(mockGetDeferredContent).toHaveBeenCalledWith('web-agent', 'tab-1', true)
			);
			if (newerTurn)
				act(() => {
					updateAiTab('web-agent', 'tab-1', (tab) => ({
						...tab,
						state: 'busy',
						thinkingStartTime: 123,
						statusMessage: 'new turn',
					}));
					updateSessionWith('web-agent', (session) => ({
						...session,
						state: 'busy',
						thinkingStartTime: 123,
						statusMessage: 'new turn',
					}));
				});
			const error = { message: 'provider exited', type: 'unknown' };
			await act(async () =>
				resolveContent({
					logs: [],
					shellLogs: [],
					agentCommands: [],
					aiCommandHistory: [],
					transcriptSnapshots: ['tab-1', undefined].map((tabId) => ({
						sessionId: 'web-agent',
						tabId,
						field: tabId ? 'logs' : 'shellLogs',
						upserts: [],
						removedIds: [],
						orderIds: [],
						snapshot: true,
						runtime: { state: 'idle', agentError: error, agentErrorPaused: true },
						clearRuntimeFields: ['thinkingStartTime', 'statusMessage'],
					})),
				})
			);
			const session = useSessionStore.getState().sessions[0];
			for (const row of [session, session.aiTabs[0]]) {
				expect(row.state).toBe(newerTurn ? 'busy' : 'idle');
				expect(row.agentError).toEqual(newerTurn ? undefined : error);
				expect(row.thinkingStartTime).toBe(newerTurn ? 123 : undefined);
				expect(row.statusMessage).toBe(newerTurn ? 'new turn' : undefined);
			}
		}
	);
	it.each(['browserTabs', 'terminalTabs'] as const)(
		'preserves newer %s inventory when a private session snapshot arrives',
		async (field) => {
			runtime.web = true;
			const oldRows =
				field === 'browserTabs'
					? [
							{
								id: 'closed-tab',
								url: 'https://example.invalid',
								title: 'Old page',
								createdAt: 1,
								canGoBack: false,
								canGoForward: false,
								isLoading: false,
							},
						]
					: [
							{
								id: 'closed-tab',
								name: 'Old terminal',
								shellType: 'bash',
								pid: 0,
								cwd: '/project',
								createdAt: 1,
								state: 'idle' as const,
							},
						];
			const localRows = oldRows.map((tab) => ({ ...tab, id: 'new-local-tab' }));
			mockGetBootstrap.mockResolvedValueOnce([
				createMockSession({
					id: 'web-agent',
					[field]: oldRows,
					shellLogs: [],
					deferredContent: { tabIds: ['tab-1'], commands: true },
				}),
			]);
			let resolveContent!: (
				content: Awaited<ReturnType<typeof window.maestro.sessions.getDeferredContent>>
			) => void;
			mockGetDeferredContent.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveContent = resolve;
				})
			);
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() =>
				expect(mockGetDeferredContent).toHaveBeenCalledWith('web-agent', 'tab-1', true)
			);
			act(() => updateSessionWith('web-agent', (session) => ({ ...session, [field]: localRows })));
			await act(async () =>
				resolveContent({
					logs: [],
					shellLogs: [{ id: 'saved-shell', timestamp: 1, source: 'stdout', text: 'saved output' }],
					agentCommands: [],
					aiCommandHistory: [],
					transcriptSnapshots: [{ sessionId: 'web-agent', runtime: { [field]: oldRows } }],
				})
			);
			const session = useSessionStore.getState().sessions[0];
			expect(session.deferredContent).toBeUndefined();
			expect(session.shellLogs.map((row) => row.id)).toEqual(['saved-shell']);
			expect(session[field]).toEqual(localRows);
		}
	);

	it('retries a failed deferred read only after the bridge reconnects', async () => {
		runtime.web = true;
		mockGetBootstrap.mockResolvedValueOnce([
			createMockSession({
				id: 'web-agent',
				deferredContent: { tabIds: ['tab-1'], commands: true },
			}),
		]);
		mockGetDeferredContent
			.mockRejectedValueOnce(new Error('bridge disconnected'))
			.mockResolvedValueOnce({ logs: [], shellLogs: [], agentCommands: [], aiCommandHistory: [] });
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(mockGetDeferredContent).toHaveBeenCalledTimes(1));
		await act(async () => {
			updateSessionWith('web-agent', (session) => ({ ...session, name: 'Renamed' }));
		});
		expect(mockGetDeferredContent).toHaveBeenCalledTimes(1);
		act(() => window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT)));
		await vi.waitFor(() => expect(mockGetDeferredContent).toHaveBeenCalledTimes(2));
	});

	it.each([false, true])(
		'loads visible deferred AI panes when the focused pane fails: %s',
		async (failFocusedPane) => {
			runtime.web = true;
			const base = createMockSession({ id: 'web-agent' });
			mockGetBootstrap.mockResolvedValueOnce([
				createMockSession({
					id: 'web-agent',
					aiTabs: [base.aiTabs[0], { ...base.aiTabs[0], id: 'tab-2' }],
					unifiedTabOrder: [
						{ type: 'ai', id: 'tab-1' },
						{ type: 'ai', id: 'tab-2' },
					],
					activeGroupId: 'g1',
					tabGroups: [
						{
							id: 'g1',
							name: 'G',
							createdAt: 0,
							focusedPaneId: 'l1',
							layout: {
								kind: 'split',
								id: 's1',
								direction: 'row',
								sizes: [0.5, 0.5],
								children: [
									{ kind: 'leaf', id: 'l1', tab: { type: 'ai', id: 'tab-1' } },
									{ kind: 'leaf', id: 'l2', tab: { type: 'ai', id: 'tab-2' } },
								],
							},
						},
					],
					deferredContent: { tabIds: ['tab-1', 'tab-2'], commands: true },
				}),
			]);
			mockGetDeferredContent.mockImplementation(async (_sessionId, tabId: string) => {
				if (failFocusedPane && tabId === 'tab-1') throw new Error('tab unavailable');
				return {
					logs: [{ id: `saved-${tabId}`, timestamp: 1, source: 'stdout', text: 'saved' }],
					shellLogs: [],
					agentCommands: [],
					aiCommandHistory: [],
				};
			});
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() => {
				const session = useSessionStore.getState().sessions[0];
				expect(session?.aiTabs.map((tab) => tab.logs.map((log) => log.id))).toEqual([
					failFocusedPane ? [] : ['saved-tab-1'],
					['saved-tab-2'],
				]);
				expect(session.deferredContent?.tabIds).toEqual(failFocusedPane ? ['tab-1'] : undefined);
			});
		}
	);
	it('replaces stale and host-removed AI and shell rows during authoritative recovery', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'agent' });
		mockGetBootstrap.mockResolvedValueOnce([original]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const partial = { id: 'answer', timestamp: 1, source: 'stdout' as const, text: 'partial' };
		const removed = { ...partial, id: 'removed', text: 'cleared on host' };
		act(() =>
			updateSessionWith('agent', (session) => ({
				...session,
				shellLogs: [partial, removed],
				aiTabs: session.aiTabs.map((tab) => ({ ...tab, logs: [partial, removed] })),
			}))
		);
		const canonical = [{ ...partial, text: 'completed host answer' }];
		mockGetBootstrap.mockResolvedValueOnce([
			{
				...original,
				shellLogs: [],
				aiTabs: original.aiTabs.map((tab) => ({ ...tab, logs: [] })),
				deferredContent: { tabIds: ['tab-1'], commands: true },
			},
		]);
		mockGetDeferredContent.mockResolvedValue({
			logs: canonical,
			shellLogs: canonical,
			agentCommands: [],
			aiCommandHistory: [],
		});
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			await Promise.all(work);
		});
		const current = useSessionStore.getState().sessions[0];
		expect(current.aiTabs[0].logs).toEqual(canonical);
		expect(current.shellLogs).toEqual(canonical);
	});

	it('coalesces repeated process-probe recovery requests while the host read is stalled', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'stalled-host-agent' });
		mockGetBootstrap.mockResolvedValue([original]);
		const getActiveProcesses = vi.fn().mockResolvedValue([]);
		(window.maestro as any).process = { getActiveProcesses };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		expect(getActiveProcesses).toHaveBeenCalledTimes(1);
		getActiveProcesses.mockClear();
		mockGetBootstrap.mockClear();
		let resolveProcesses!: (processes: []) => void;
		const stalled = new Promise<[]>((resolve) => {
			resolveProcesses = resolve;
		});
		getActiveProcesses
			.mockReturnValueOnce(stalled)
			.mockResolvedValueOnce([
				{ sessionId: 'stalled-host-agent-ai-tab-1', pid: 456, isTerminal: false, startTime: 20 },
			]);
		try {
			await act(async () => {
				// A failed submit probe raises this same event. Repeated sends must
				// not multiply whole-host reads while an earlier one is still waiting.
				for (let request = 0; request < 12; request++)
					window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT));
			});
			expect(getActiveProcesses).toHaveBeenCalledTimes(1);
			expect(mockGetBootstrap).not.toHaveBeenCalled();
		} finally {
			await act(async () => resolveProcesses([]));
		}
		// A burst requests one follow-up after the first pass, including its
		// runtime refresh, rather than losing the newest host process state.
		expect(getActiveProcesses).toHaveBeenCalledTimes(2);
		expect(mockGetBootstrap).toHaveBeenCalledTimes(2);
		expect(useSessionStore.getState().sessions[0]).toMatchObject({ state: 'busy', aiPid: 456 });
	});

	it('recovers a request arriving between loop completion and promise cleanup', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'microtask-agent' });
		mockGetBootstrap.mockResolvedValue([original]);
		const getActiveProcesses = vi.fn().mockResolvedValue([]);
		(window.maestro as any).process = { getActiveProcesses };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		getActiveProcesses.mockClear();
		mockGetBootstrap.mockClear();
		let resolveRuntime!: (sessions: Session[]) => void;
		mockGetBootstrap.mockReturnValueOnce(
			new Promise<Session[]>((resolve) => {
				resolveRuntime = resolve;
			})
		);
		getActiveProcesses
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([
				{ sessionId: 'microtask-agent-ai-tab-1', pid: 789, isTerminal: false, startTime: 30 },
			]);
		await act(async () => window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT)));
		expect(mockGetBootstrap).toHaveBeenCalledTimes(1);
		await act(async () => {
			resolveRuntime([original]);
			// The first tick completes refreshWebRuntime; the second follows the
			// reconciliation loop's completion, before chained catch/finally run.
			await Promise.resolve();
			await Promise.resolve();
			window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT));
		});
		expect(getActiveProcesses).toHaveBeenCalledTimes(2);
		expect(useSessionStore.getState().sessions[0]).toMatchObject({ state: 'busy', aiPid: 789 });
	});

	it('does not apply a stalled process reconciliation after the hook unmounts', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'unmounted-agent' });
		mockGetBootstrap.mockResolvedValue([original]);
		const getActiveProcesses = vi.fn().mockResolvedValue([]);
		(window.maestro as any).process = { getActiveProcesses };
		const { unmount } = renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		let resolveProcesses!: (processes: unknown[]) => void;
		getActiveProcesses.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveProcesses = resolve;
				})
		);
		mockGetBootstrap.mockClear();
		await act(async () => window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT)));
		unmount();
		await act(async () =>
			resolveProcesses([
				{ sessionId: 'unmounted-agent-ai-tab-1', pid: 123, isTerminal: false, startTime: 10 },
			])
		);
		expect(useSessionStore.getState().sessions[0].state).toBe('idle');
		expect(mockGetBootstrap).not.toHaveBeenCalled();
	});

	it('does not overwrite authoritative recovery with an older stalled process reconciliation', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'recovered-agent' });
		mockGetBootstrap.mockResolvedValue([original]);
		const getActiveProcesses = vi.fn().mockResolvedValue([]);
		(window.maestro as any).process = { getActiveProcesses };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		let resolveProcesses!: (processes: unknown[]) => void;
		getActiveProcesses.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveProcesses = resolve;
				})
		);
		await act(async () => window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT)));
		const host = { ...original, name: 'New host state', state: 'idle' as const };
		mockGetBootstrap.mockResolvedValue([host]);
		const work: Promise<void>[] = [];
		try {
			await act(async () => {
				window.dispatchEvent(
					new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
						detail: {
							authoritative: true,
							signal: new AbortController().signal,
							waitUntil: (promise: Promise<void>) => work.push(promise),
						},
					})
				);
				await Promise.all(work);
			});
			expect(useSessionStore.getState().sessions[0].name).toBe('New host state');
			mockGetBootstrap.mockClear();
			await act(async () =>
				resolveProcesses([
					{ sessionId: 'recovered-agent-ai-tab-1', pid: 123, isTerminal: false, startTime: 10 },
				])
			);
			expect(useSessionStore.getState().sessions[0].state).toBe('idle');
			expect(mockGetBootstrap).not.toHaveBeenCalled();
		} finally {
			resolveProcesses([]);
		}
	});

	it('reconciles completed background conversations and agents without visiting them', async () => {
		runtime.web = true;
		const idle = { state: 'idle' as const, busySource: undefined, thinkingStartTime: undefined };
		const selected = createMockSession({ id: 'selected', ...idle });
		selected.aiTabs = [
			{ ...selected.aiTabs[0], id: 'visible', ...idle },
			{ ...selected.aiTabs[0], id: 'inactive', ...idle },
		];
		selected.activeTabId = 'visible';
		const other = createMockSession({ id: 'other', ...idle });
		other.aiTabs = other.aiTabs.map((tab) => ({ ...tab, ...idle }));
		mockGetBootstrap.mockResolvedValueOnce([selected, other]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		act(() =>
			useSessionStore.setState((state) => ({
				activeSessionId: 'selected',
				sessions: state.sessions.map((session) => ({
					...session,
					...(session.id === 'other' && {
						state: 'busy' as const,
						busySource: 'ai' as const,
						thinkingStartTime: 1,
					}),
					aiTabs: session.aiTabs.map((tab) =>
						tab.id === 'visible'
							? tab
							: {
									...tab,
									state: 'busy' as const,
									thinkingStartTime: 1,
									inputValue: 'unsent background draft',
								}
					),
				})),
			}))
		);
		mockGetBootstrap.mockResolvedValueOnce([selected, other]);
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			await Promise.all(work);
		});
		const state = useSessionStore.getState();
		expect(state.activeSessionId).toBe('selected');
		expect(state.sessions[0].activeTabId).toBe('visible');
		for (const session of state.sessions) {
			expect(session.state).toBe('idle');
			expect(session.busySource).toBeUndefined();
			expect(session.thinkingStartTime).toBeUndefined();
			for (const tab of session.aiTabs.filter((tab) => tab.id !== 'visible')) {
				expect(tab.state).toBe('idle');
				expect(tab.thinkingStartTime).toBeUndefined();
				expect(tab.inputValue).toBe('unsent background draft');
			}
		}
	});

	it.each(['live turns', 'runtime'] as const)(
		'loads a conversation selected during the final %s recovery read when connected',
		async (pausedRead) => {
			runtime.web = true;
			const original = createMockSession({ id: 'selected-during-recovery' });
			original.aiTabs = [original.aiTabs[0], { ...original.aiTabs[0], id: 'tab-2' }];
			original.unifiedTabOrder = original.aiTabs.map(({ id }) => ({ type: 'ai' as const, id }));
			mockGetBootstrap.mockResolvedValue([original]);
			const getActiveProcesses = vi.fn().mockResolvedValue([]);
			(window.maestro as any).process = { getActiveProcesses };
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
			expect(getActiveProcesses).toHaveBeenCalledTimes(1);
			const host = { ...original, deferredContent: { tabIds: ['tab-2'] } };
			let finishRead!: () => void;
			let readStarted = false;
			const paused = new Promise<void>((resolve) => {
				finishRead = resolve;
			});
			mockGetBootstrap.mockResolvedValue([host]);
			if (pausedRead === 'live turns') {
				getActiveProcesses.mockImplementationOnce(async () => {
					readStarted = true;
					await paused;
					return [];
				});
			} else {
				mockGetBootstrap.mockResolvedValueOnce([host]).mockImplementationOnce(async () => {
					readStarted = true;
					await paused;
					return [host];
				});
			}
			const logs = [{ id: 'host-answer', timestamp: 1, source: 'stdout', text: 'fresh answer' }];
			mockGetDeferredContent.mockResolvedValue({ logs });
			const work: Promise<void>[] = [];
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'restoring';
			try {
				act(() => {
					window.dispatchEvent(
						new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
							detail: {
								authoritative: true,
								signal: new AbortController().signal,
								waitUntil: (promise: Promise<void>) => work.push(promise),
							},
						})
					);
				});
				await vi.waitFor(() => expect(readStarted).toBe(true));
				act(() =>
					updateSessionWith(original.id, (session) => ({ ...session, activeTabId: 'tab-2' }))
				);
				expect(mockGetDeferredContent).not.toHaveBeenCalled();
				await act(async () => {
					finishRead();
					await Promise.all(work);
				});
				expect(mockGetDeferredContent).not.toHaveBeenCalled();
				await act(async () => {
					(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
					window.dispatchEvent(new Event(WEB_BRIDGE_STATE_EVENT));
				});
				expect(mockGetDeferredContent).toHaveBeenCalledWith(original.id, 'tab-2', false);
				const selected = useSessionStore.getState().sessions[0];
				expect(selected.activeTabId).toBe('tab-2');
				expect(selected.aiTabs[1].logs).toEqual(logs);
				expect(selected.deferredContent).toBeUndefined();
			} finally {
				finishRead();
				delete (window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__;
			}
		}
	);

	it('recovers sessions while group-chat inventory is unavailable and retains its current list', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'agent', name: 'Before reconnect' });
		mockGetBootstrap.mockResolvedValue([original]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const chats = [{ id: 'retained-chat', name: 'Existing discussion' }] as any;
		useGroupChatStore.setState({ groupChats: chats });
		mockGetBootstrap.mockResolvedValue([{ ...original, name: 'Recovered host' }]);
		let rejectChat!: (error: Error) => void;
		mockGroupChatList.mockImplementationOnce(
			() =>
				new Promise((_resolve, reject) => {
					rejectChat = reject;
				})
		);
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			const outcome = await Promise.race([
				Promise.all(work).then(() => 'recovered'),
				new Promise<string>((resolve) =>
					setTimeout(() => resolve('blocked by groupChat:list'), 50)
				),
			]);
			rejectChat(new Error('Bridge request timed out: groupChat:list'));
			await Promise.allSettled(work);
			expect(outcome).toBe('recovered');
		});
		expect(useSessionStore.getState().sessions[0].name).toBe('Recovered host');
		expect(useGroupChatStore.getState().groupChats).toBe(chats);
	});

	it.each([
		['refreshGroupChats', false],
		['refreshGroupChats', true],
		['refreshWebRuntime', false],
		['refreshWebRuntime', true],
		['reconcileHostRuntime', false],
		['reconcileHostRuntime', true],
	] as const)(
		'reports unexpected %s failures while keeping transport errors quiet (%s)',
		async (operation, expected) => {
			runtime.web = true;
			mockGetBootstrap.mockResolvedValue([createMockSession({ id: 'reporting-agent' })]);
			(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
			vi.mocked(captureException).mockClear();
			const error = expected
				? new BridgeTransportError('Read timed out', 'BRIDGE_TIMEOUT', 'read-only')
				: new Error('Unexpected host response');
			const liveTurnSpy =
				operation === 'reconcileHostRuntime'
					? vi.spyOn(processService, 'fetchLiveAiTurns').mockRejectedValueOnce(error)
					: undefined;
			try {
				await act(async () => {
					if (operation === 'refreshGroupChats') {
						mockGroupChatList.mockRejectedValueOnce(error);
						window.dispatchEvent(new Event(WEB_BRIDGE_STATE_EVENT));
					} else {
						if (operation === 'refreshWebRuntime') mockGetBootstrap.mockRejectedValueOnce(error);
						window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT));
					}
				});
			} finally {
				liveTurnSpy?.mockRestore();
			}
			if (expected) expect(captureException).not.toHaveBeenCalled();
			else expect(captureException).toHaveBeenCalledExactlyOnceWith(error, { tags: { operation } });
		}
	);

	it('refreshes host settings before authoritative recovery completes', async () => {
		runtime.web = true;
		mockGetBootstrap.mockResolvedValue([createMockSession({ id: 'settings-agent' })]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		mockLoadAllSettings.mockClear();
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			await Promise.all(work);
		});
		expect(mockLoadAllSettings).toHaveBeenCalledTimes(1);
	});

	it('reconciles stopped and paused Auto Run mirrors without claiming local runs', async () => {
		runtime.web = true;
		mockGetBootstrap.mockResolvedValue([createMockSession({ state: 'idle' })]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const local = { ...DEFAULT_BATCH_STATE, isRunning: true, completedTasks: 9 };
		useBatchStore.setState({
			batchRunStates: {
				stopped: { ...DEFAULT_BATCH_STATE, isRunning: true, mirrored: true },
				paused: { ...DEFAULT_BATCH_STATE, isRunning: true, mirrored: true, errorPaused: true },
				active: { ...DEFAULT_BATCH_STATE, isRunning: true, mirrored: true, completedTasks: 1 },
				local,
			},
		});
		(window.maestro.web.getAutoRunStates as ReturnType<typeof vi.fn>).mockResolvedValue({
			active: {
				isRunning: true,
				totalTasks: 4,
				completedTasks: 3,
				currentTaskIndex: 3,
				errorPaused: true,
			},
			local: { isRunning: true, totalTasks: 4, completedTasks: 1, currentTaskIndex: 1 },
		});
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			await Promise.all(work);
		});
		const runs = useBatchStore.getState().batchRunStates;
		expect(runs.stopped).toBeUndefined();
		expect(runs.paused).toBeUndefined();
		expect(runs.active).toMatchObject({ mirrored: true, completedTasks: 3, errorPaused: true });
		expect(runs.local).toEqual(local);
	});

	it('reconciles host changes without discarding mounted client workflow state', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'kept' });
		mockGetBootstrap.mockResolvedValueOnce([original, createMockSession({ id: 'removed' })]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const wizard = {
			isActive: true,
			mode: 'new',
			conversationHistory: [{ id: 'draft', text: 'unfinished plan' }],
		} as any;
		const editor = {
			id: 'edit',
			path: '/draft.md',
			name: 'draft.md',
			editMode: true,
			editContent: 'unsaved edits',
		} as any;
		act(() =>
			updateSessionWith('kept', (session) => ({
				...session,
				wizardState: wizard,
				aiTabs: [
					...session.aiTabs.map((tab) => ({ ...tab, inputValue: 'unsent question' })),
					{
						...session.aiTabs[0],
						id: 'local-wizard',
						inputValue: 'wizard draft',
						wizardState: wizard,
					},
				],
				activeTabId: 'local-wizard',
				filePreviewTabs: [editor],
				activeFileTabId: 'edit',
				autoRunContent: 'unfinished document',
			}))
		);
		for (let cycle = 1; cycle <= 2; cycle++) {
			const openedOnDesktop = {
				...editor,
				id: 'host-file',
				editMode: false,
				editContent: undefined,
			};
			mockGetBootstrap.mockResolvedValueOnce([
				{
					...original,
					name: 'Host revision ' + cycle,
					filePreviewTabs: [openedOnDesktop],
					unifiedTabOrder: [{ type: 'file', id: 'host-file' }, ...original.unifiedTabOrder],
				},
				createMockSession({ id: 'added' }),
			]);
			mockGroupsGetAll.mockResolvedValueOnce([
				{ id: 'host-group', name: 'Recovered', emoji: '', collapsed: false },
			]);
			const work: Promise<void>[] = [];
			await act(async () => {
				window.dispatchEvent(
					new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
						detail: {
							authoritative: true,
							signal: new AbortController().signal,
							waitUntil: (promise: Promise<void>) => work.push(promise),
						},
					})
				);
				await Promise.all(work);
			});
			const state = useSessionStore.getState();
			expect(state.sessions.map((session) => session.id)).toEqual(['kept', 'added']);
			expect(state.activeSessionId).toBe('kept');
			const current = state.sessions[0];
			expect(current.name).toBe('Host revision ' + cycle);
			expect(current.wizardState).toBe(wizard);
			expect(current.aiTabs.find((tab) => tab.id === 'local-wizard')).toMatchObject({
				wizardState: wizard,
				inputValue: 'wizard draft',
			});
			expect(current.activeTabId).toBe('local-wizard');
			expect(current.aiTabs[0].inputValue).toBe('unsent question');
			expect(current.filePreviewTabs.find((tab) => tab.id === 'edit')).toBe(editor);
			expect(current.filePreviewTabs.map((tab) => tab.id)).toContain('host-file');
			expect(current.unifiedTabOrder[0]).toEqual({ type: 'file', id: 'host-file' });
			expect(current.activeFileTabId).toBe('edit');
			expect(current.autoRunContent).toBe('unfinished document');
			expect(state.sessionsLoaded).toBe(true);
			expect(state.groups.map((group) => group.id)).toEqual(['host-group']);
		}
	});

	// A preview over the persistence limit is saved with `content: ''`, and
	// nothing reloads it on a web client until the file changes.
	it('keeps the bytes of a preview this client had loaded when the host copy has none', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'kept' });
		mockGetBootstrap.mockResolvedValueOnce([original]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const big = {
			id: 'big',
			path: '/big.log',
			name: 'big',
			content: 'loaded bytes',
			lastModified: 5,
		};
		const moved = {
			id: 'moved',
			path: '/old.md',
			name: 'old',
			content: 'old file',
			lastModified: 5,
		};
		const small = { id: 'small', path: '/a.md', name: 'a', content: 'stale', lastModified: 5 };
		act(() =>
			updateSessionWith('kept', (session) => ({
				...session,
				filePreviewTabs: [big, moved, small] as any,
				activeFileTabId: 'big',
			}))
		);
		mockGetBootstrap.mockResolvedValueOnce([
			{
				...original,
				filePreviewTabs: [
					// Saved without its bytes, with a newer modification time.
					{ ...big, content: '', lastModified: 9 },
					// The same tab now shows another file: the old bytes are not its bytes.
					{ ...moved, path: '/new.md', content: '', lastModified: 9 },
					// Saved with its bytes: the host copy is the newer one.
					{ ...small, content: 'fresh', lastModified: 9 },
				],
			},
		]);
		mockGroupsGetAll.mockResolvedValueOnce([]);
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			await Promise.all(work);
		});

		const tabs = new Map(
			useSessionStore.getState().sessions[0].filePreviewTabs.map((tab) => [tab.id, tab])
		);
		// Its own modification time too, so the newer file still reloads on select.
		expect(tabs.get('big')).toMatchObject({ content: 'loaded bytes', lastModified: 5 });
		expect(tabs.get('moved')).toMatchObject({ path: '/new.md', content: '', lastModified: 9 });
		expect(tabs.get('small')).toMatchObject({ content: 'fresh', lastModified: 9 });
	});

	it('skips a host session removed locally while recovered additions restore', async () => {
		runtime.web = true;
		const kept = createMockSession({ id: 'kept' });
		mockGetBootstrap.mockResolvedValueOnce([kept]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const added = createMockSession({ id: 'added' });
		mockGetBootstrap.mockResolvedValueOnce([kept, added]);
		const work: Promise<void>[] = [];
		act(() =>
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			)
		);
		await act(async () => {
			// The snapshot settles first; remove the current session while the
			// additions' Promise.all is pending, independent of git I/O.
			queueMicrotask(() => queueMicrotask(() => useSessionStore.getState().setSessions([])));
			await Promise.all(work);
		});
		expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['added']);
	});
	it.each([false, true])(
		'keeps the current workflow on unavailable recovery: owner offline %s',
		async (ownerOffline) => {
			runtime.web = true;
			mockGetBootstrap.mockResolvedValueOnce([createMockSession({ id: 'current' })]);
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
			const before = useSessionStore.getState().sessions;
			if (ownerOffline)
				mockGetBootstrap.mockResolvedValueOnce([
					{ ...before[0], deferredContent: { tabIds: [], ownerUnavailable: true } },
				]);
			else mockGetBootstrap.mockRejectedValueOnce(new Error('snapshot unavailable'));
			const work: Promise<void>[] = [];
			await act(async () => {
				window.dispatchEvent(
					new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
						detail: {
							authoritative: true,
							signal: new AbortController().signal,
							waitUntil: (promise: Promise<void>) => work.push(promise),
						},
					})
				);
				await expect(Promise.all(work)).rejects.toThrow(/snapshot unavailable/);
			});
			expect(useSessionStore.getState().sessions).toBe(before);
			expect(useSessionStore.getState().sessionsLoaded).toBe(true);
		}
	);
	it('retains visible conversation rows when recovery content fails, and recovers on the next attempt', async () => {
		runtime.web = true;
		const row = {
			id: 'retained-row',
			timestamp: 1,
			source: 'stdout' as const,
			text: 'current work',
		};
		const original = createMockSession({ id: 'agent' });
		original.aiTabs[0].logs = [row];
		mockGetBootstrap.mockResolvedValueOnce([original]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		const fresh = {
			...original,
			aiTabs: original.aiTabs.map((tab) => ({ ...tab, logs: [] })),
			deferredContent: { tabIds: ['tab-1'] },
		};
		mockGetBootstrap.mockResolvedValue([fresh]);
		mockGetDeferredContent.mockRejectedValueOnce(
			new Error('Owning host renderer did not provide the current transcript')
		);
		const recover = async (failure: boolean) => {
			const work: Promise<void>[] = [];
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			if (failure)
				await expect(Promise.all(work)).rejects.toThrow(
					'Visible host conversation recovery failed'
				);
			else await Promise.all(work);
		};
		await act(async () => recover(true));
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([row]);
		const canonical = [{ ...row, text: 'fresh host answer' }];
		mockGetDeferredContent.mockResolvedValueOnce({ logs: canonical });
		await act(async () => recover(false));
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(canonical);
	});

	it('ignores a conversation reply after the recovery attempt has been aborted', async () => {
		runtime.web = true;
		const row = {
			id: 'visible',
			timestamp: 1,
			source: 'stdout' as const,
			text: 'retained conversation',
		};
		const original = createMockSession({ id: 'agent' });
		original.aiTabs[0].logs = [row];
		mockGetBootstrap.mockResolvedValueOnce([original]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		mockGetBootstrap.mockResolvedValueOnce([
			{
				...original,
				aiTabs: original.aiTabs.map((tab) => ({ ...tab, logs: [] })),
				deferredContent: { tabIds: ['tab-1'] },
			},
		]);
		let completeRead!: (value: unknown) => void;
		mockGetDeferredContent.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					completeRead = resolve;
				})
		);
		const controller = new AbortController();
		const work: Promise<void>[] = [];
		act(() =>
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: controller.signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			)
		);
		await vi.waitFor(() => expect(completeRead).toBeTypeOf('function'));
		await act(async () => {
			controller.abort();
			updateAiTab('agent', 'tab-1', (tab) => ({ ...tab, inputValue: 'new local draft' }));
			completeRead({ logs: [{ ...row, text: 'obsolete late response' }] });
			await expect(Promise.all(work)).rejects.toThrow();
		});
		const tab = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(tab.logs).toEqual([row]);
		expect(tab.inputValue).toBe('new local draft');
	});

	it('ignores a pre-recovery conversation read that arrives after the fresh snapshot', async () => {
		runtime.web = true;
		const host = createMockSession({
			id: 'agent',
			deferredContent: { tabIds: ['tab-1'], commands: true },
		});
		mockGetBootstrap.mockResolvedValueOnce([host]);
		let resolveOld!: (content: unknown) => void;
		mockGetDeferredContent
			.mockReset()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveOld = resolve;
					})
			)
			.mockResolvedValue({
				logs: [{ id: 'fresh', timestamp: 2, source: 'stdout', text: 'fresh host output' }],
				shellLogs: [],
				agentCommands: [],
				aiCommandHistory: [],
			});
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		renderHook(() => useSessionRestoration());
		await vi.waitFor(() => expect(mockGetDeferredContent).toHaveBeenCalledTimes(1));
		mockGetBootstrap.mockResolvedValueOnce([host]);
		const work: Promise<void>[] = [];
		await act(async () => {
			window.dispatchEvent(
				new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
					detail: {
						authoritative: true,
						signal: new AbortController().signal,
						waitUntil: (promise: Promise<void>) => work.push(promise),
					},
				})
			);
			await Promise.all(work);
		});
		await act(async () => {
			resolveOld({
				logs: [{ id: 'stale', timestamp: 1, source: 'stdout', text: 'obsolete response' }],
				shellLogs: [],
				agentCommands: [],
				aiCommandHistory: [],
			});
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs.map((log) => log.id)).toEqual([
			'fresh',
		]);
	});

	it('loads sessions from IPC on mount', async () => {
		const session = createMockSession({ id: 'loaded-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		// Wait for async effect
		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(mockGetAll).toHaveBeenCalled();
		const sessions = useSessionStore.getState().sessions;
		expect(sessions).toHaveLength(1);
		expect(sessions[0].id).toBe('loaded-1');
	});

	it('loads groups from IPC on mount', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([{ id: 'g1', name: 'Group 1' }]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(mockGroupsGetAll).toHaveBeenCalled();
		const groups = useSessionStore.getState().groups;
		expect(groups).toHaveLength(1);
	});

	it('repairs invalid persisted group parent relationships on load', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([
			{ id: 'company', name: 'Company', emoji: '📁', collapsed: false },
			{
				id: 'project',
				name: 'Project',
				emoji: '📁',
				collapsed: false,
				parentGroupId: 'company',
			},
			{
				id: 'orphan',
				name: 'Orphan',
				emoji: '📁',
				collapsed: false,
				parentGroupId: 'missing',
			},
			{
				id: 'grandchild',
				name: 'Grandchild',
				emoji: '📁',
				collapsed: false,
				parentGroupId: 'project',
			},
		]);

		renderHook(() => useSessionRestoration());

		await vi.waitFor(() => {
			const groups = useSessionStore.getState().groups;
			expect(groups.find((group) => group.id === 'project')?.parentGroupId).toBe('company');
			expect(groups.find((group) => group.id === 'orphan')?.parentGroupId).toBeUndefined();
			expect(groups.find((group) => group.id === 'grandchild')?.parentGroupId).toBeUndefined();
		});
	});

	it('loads group chats from IPC on mount', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([]);
		mockGroupChatList.mockResolvedValueOnce([{ id: 'gc1', name: 'Chat 1' }]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(mockGroupChatList).toHaveBeenCalled();
		const groupChats = useGroupChatStore.getState().groupChats;
		expect(groupChats).toHaveLength(1);
	});

	it('sets sessionsLoaded to true after loading', async () => {
		mockGetAll.mockResolvedValueOnce([]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().sessionsLoaded).toBe(true);
	});

	it('sets initialLoadComplete to true after loading', async () => {
		mockGetAll.mockResolvedValueOnce([]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().initialLoadComplete).toBe(true);
	});

	it('sets activeSessionId to first session when current is invalid', async () => {
		useSessionStore.setState({ activeSessionId: 'nonexistent' } as any);
		const session = createMockSession({ id: 'real-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().activeSessionId).toBe('real-1');
	});

	it('restores persisted activeSessionId from disk', async () => {
		useSessionStore.setState({ activeSessionId: '' } as any);
		const session1 = createMockSession({ id: 'sess-1' });
		const session2 = createMockSession({ id: 'sess-2' });
		mockGetAll.mockResolvedValueOnce([session1, session2]);
		// Mock the persisted active session ID to be the second session
		(window as any).maestro.sessions.getActiveSessionId = vi.fn().mockResolvedValue('sess-2');

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().activeSessionId).toBe('sess-2');
		// Reset mock
		(window as any).maestro.sessions.getActiveSessionId = vi.fn().mockResolvedValue('');
	});

	it('keeps activeSessionId when it matches a loaded session', async () => {
		useSessionStore.setState({ activeSessionId: 'loaded-1' } as any);
		const session = createMockSession({ id: 'loaded-1' });
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().activeSessionId).toBe('loaded-1');
	});

	it('handles IPC failure gracefully (sets empty arrays)', async () => {
		mockGetAll.mockRejectedValueOnce(new Error('IPC dead'));

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().sessions).toEqual([]);
		expect(useSessionStore.getState().groups).toEqual([]);
		expect(useSessionStore.getState().sessionsLoaded).toBe(true);
		expect(useSessionStore.getState().initialLoadComplete).toBe(true);
		// The groups read never ran, so the registry is NOT considered loaded and
		// group persistence stays switched off. Without this, the empty registry
		// above is written straight back to disk.
		expect(useSessionStore.getState().groupsLoaded).toBe(false);
		// Same for sessions: the flush must not write the [] above over the file.
		expect(useSessionStore.getState().sessionsReadOk).toBe(false);
	});

	describe('session registry load guard', () => {
		it('marks the registry read when sessions come back', async () => {
			mockGetAll.mockResolvedValueOnce([createMockSession({ id: 'loaded-1' })]);

			renderHook(() => useSessionRestoration());
			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(useSessionStore.getState().sessionsReadOk).toBe(true);
		});

		it('marks the registry read when the user has no agents yet', async () => {
			mockGetAll.mockResolvedValueOnce([]);

			renderHook(() => useSessionRestoration());
			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			// An empty list that was actually READ is a real answer, so a brand
			// new install can still save its first agent.
			expect(useSessionStore.getState().sessionsReadOk).toBe(true);
		});

		it('leaves the registry unread when the sessions read fails', async () => {
			mockGetAll.mockRejectedValueOnce(new Error('sessions store unreadable'));

			renderHook(() => useSessionRestoration());
			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(useSessionStore.getState().sessionsReadOk).toBe(false);
			expect(useSessionStore.getState().initialLoadComplete).toBe(true);
		});

		it('retries a failed read after the bridge reconnects', async () => {
			runtime.web = true;
			mockGetBootstrap
				.mockRejectedValueOnce(new Error('bridge disconnected'))
				.mockResolvedValueOnce([createMockSession({ id: 'recovered' })]);
			renderHook(() => useSessionRestoration());
			await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
			expect(useSessionStore.getState().sessionsReadOk).toBe(false);

			act(() => window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT)));
			await vi.waitFor(() => {
				expect(useSessionStore.getState().sessionsReadOk).toBe(true);
				expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual([
					'recovered',
				]);
			});
			expect(mockGetBootstrap).toHaveBeenCalledTimes(2);
		});
	});

	// ======================================================================
	// Regression: the group registry wipe
	// ======================================================================
	//
	// `groups:getAll` answers `[]` both for "this user has no groups" and for a
	// registry that could not be read, and the store lives under the
	// configurable sync path, so a cloud folder that has not mounted yet
	// produces the second with no exception at all. The persistence effect then
	// wrote that empty registry back as the new truth. `groupsLoaded` is what
	// tells those two apart.

	describe('group registry load guard', () => {
		it('marks the registry loaded when groups come back', async () => {
			mockGetAll.mockResolvedValueOnce([]);
			mockGroupsGetAll.mockResolvedValueOnce([
				{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false },
			]);

			renderHook(() => useSessionRestoration());

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(useSessionStore.getState().groups).toHaveLength(1);
			expect(useSessionStore.getState().groupsLoaded).toBe(true);
		});

		it('marks the registry loaded when the user genuinely has no groups', async () => {
			mockGetAll.mockResolvedValueOnce([]);
			mockGroupsGetAll.mockResolvedValueOnce([]);

			renderHook(() => useSessionRestoration());

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			// An empty result that we actually READ is a real answer, so
			// persistence must stay enabled - otherwise a brand new user could
			// never save their first group.
			expect(useSessionStore.getState().groupsLoaded).toBe(true);
		});

		it('leaves the registry unloaded when the groups read fails', async () => {
			mockGetAll.mockResolvedValueOnce([]);
			mockGroupsGetAll.mockRejectedValueOnce(new Error('groups store unreadable'));

			renderHook(() => useSessionRestoration());

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			expect(useSessionStore.getState().groupsLoaded).toBe(false);
		});

		it('keeps the agent list when the groups read fails', async () => {
			mockGetAll.mockResolvedValueOnce([createMockSession({ id: 'loaded-1' })]);
			mockGroupsGetAll.mockRejectedValueOnce(new Error('groups store unreadable'));

			renderHook(() => useSessionRestoration());

			await act(async () => {
				await new Promise((r) => setTimeout(r, 50));
			});

			// A groups failure used to share a try with the session read, so it
			// landed in the outer catch and zeroed the agents too.
			expect(useSessionStore.getState().sessions).toHaveLength(1);
			expect(useSessionStore.getState().sessionsLoaded).toBe(true);
		});
	});

	it('handles group chat load failure gracefully', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([]);
		mockGroupChatList.mockRejectedValueOnce(new Error('GC fail'));

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useGroupChatStore.getState().groupChats).toEqual([]);
		expect(useSessionStore.getState().sessionsLoaded).toBe(true);
	});

	it('restores session with terminal tabs correctly', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: 'Dev Server',
					shellType: 'zsh',
					pid: 0,
					cwd: '/projects/app',
					createdAt: Date.now(),
					state: 'idle' as const,
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: 'tt-1',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'terminal' as const, id: 'tt-1' },
			],
		});
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		const sessions = useSessionStore.getState().sessions;
		expect(sessions).toHaveLength(1);
		expect(sessions[0].terminalTabs).toHaveLength(1);
		expect(sessions[0].terminalTabs[0].id).toBe('tt-1');
		expect(sessions[0].terminalTabs[0].name).toBe('Dev Server');
		expect(sessions[0].activeTerminalTabId).toBe('tt-1');
	});

	it('fires fetchGitInfoInBackground for SSH sessions after load', async () => {
		const sshSession = createMockSession({
			id: 'ssh-1',
			sshRemoteId: 'remote-1',
			cwd: '/remote/dir',
		});
		mockGetAll.mockResolvedValueOnce([sshSession]);

		// Reset so we can verify the background call
		mockGitService.isRepo.mockResolvedValue(true);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 100));
		});

		// gitService.isRepo called once for background fetch (not during sync restore for remote)
		// The first call is the background fetch
		const isRepoCalls = mockGitService.isRepo.mock.calls;
		const backgroundCall = isRepoCalls.find((c: any[]) => c[1] === 'remote-1');
		expect(backgroundCall).toBeDefined();
	});

	it('runs loading effect only once per hook instance (ref guard)', async () => {
		mockGetAll.mockResolvedValue([]);

		const { rerender } = renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		// Re-render (not unmount+remount) should not re-run the loading effect
		rerender();

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		// getAll should only have been called once
		expect(mockGetAll).toHaveBeenCalledTimes(1);
	});

	it('sets empty sessions array when no saved sessions exist', async () => {
		mockGetAll.mockResolvedValueOnce([]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().sessions).toEqual([]);
	});

	it('sets empty sessions array when getAll returns null', async () => {
		mockGetAll.mockResolvedValueOnce(null);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(useSessionStore.getState().sessions).toEqual([]);
	});

	it('restores multiple sessions via Promise.all', async () => {
		const s1 = createMockSession({ id: 's1', cwd: '/a' });
		const s2 = createMockSession({ id: 's2', cwd: '/b' });
		mockGetAll.mockResolvedValueOnce([s1, s2]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		const sessions = useSessionStore.getState().sessions;
		expect(sessions).toHaveLength(2);
		expect(sessions[0].id).toBe('s1');
		expect(sessions[1].id).toBe('s2');
		// Both should have state reset
		expect(sessions[0].state).toBe('idle');
		expect(sessions[1].state).toBe('idle');
	});

	it('prunes saved terminal scrollback down to open and snoozed terminal tabs', async () => {
		const session = createMockSession({
			id: 'agent-1',
			terminalTabs: [
				{
					id: 'tt-open',
					name: null,
					shellType: 'zsh',
					pid: 0,
					cwd: '/a',
					createdAt: 1,
					state: 'idle' as const,
				},
			],
			snoozedTabs: [
				{
					type: 'terminal' as const,
					tab: {
						id: 'tt-snoozed',
						name: null,
						shellType: 'zsh',
						pid: 0,
						cwd: '/a',
						createdAt: 2,
						state: 'idle' as const,
					},
					unifiedIndex: 1,
					snoozedAt: 3,
					wakeAt: 4,
				},
			] as any,
		});
		mockGetAll.mockResolvedValueOnce([session]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(window.maestro.terminalScrollback.prune).toHaveBeenCalledWith([
			'agent-1-terminal-tt-open',
			'agent-1-terminal-tt-snoozed',
		]);
	});

	it('does not prune terminal scrollback from a web-desktop client (not the lifecycle owner)', async () => {
		// A browser client may read a stale sessions file; pruning from it could
		// delete a snapshot the primary desktop window just wrote.
		runtime.web = true;
		mockGetBootstrap.mockResolvedValueOnce([createMockSession({ id: 'agent-1' })]);

		renderHook(() => useSessionRestoration());

		await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
		expect(mockGetBootstrap).toHaveBeenCalled();
		expect(window.maestro.terminalScrollback.prune).not.toHaveBeenCalled();
	});

	it('does not prune terminal scrollback when no sessions loaded', async () => {
		mockGetAll.mockResolvedValueOnce([]);

		renderHook(() => useSessionRestoration());

		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});

		expect(window.maestro.terminalScrollback.prune).not.toHaveBeenCalled();
	});
});

// ============================================================================
// restoreSession - Terminal tab persistence
// ============================================================================

describe('restoreSession - Terminal tab persistence', () => {
	it('preserves terminal tab metadata (name, shellType, cwd, createdAt) across restart', async () => {
		const createdAt = 1700000000000;
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: 'My Dev Server',
					shellType: 'zsh',
					pid: 12345,
					cwd: '/projects/myapp',
					createdAt,
					state: 'idle' as const,
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: 'tt-1',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'terminal' as const, id: 'tt-1' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const termTab = restored!.terminalTabs.find((t) => t.id === 'tt-1');
		expect(termTab).toBeDefined();
		expect(termTab!.name).toBe('My Dev Server');
		expect(termTab!.shellType).toBe('zsh');
		expect(termTab!.cwd).toBe('/projects/myapp');
		expect(termTab!.createdAt).toBe(createdAt);
	});

	it('resets terminal tab runtime state (pid, state, exitCode) on restore', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: null,
					shellType: 'bash',
					pid: 9999,
					cwd: '/home/user',
					createdAt: Date.now(),
					state: 'busy' as const,
					exitCode: 1,
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: 'tt-1',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const termTab = restored!.terminalTabs[0];
		expect(termTab.pid).toBe(0);
		expect(termTab.state).toBe('idle');
		expect(termTab.exitCode).toBeUndefined();
	});

	it('preserves activeTerminalTabId across restart', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-active',
					name: 'Active Tab',
					shellType: 'zsh',
					pid: 100,
					cwd: '/home/user',
					createdAt: Date.now(),
					state: 'idle' as const,
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: 'tt-active',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeTerminalTabId).toBe('tt-active');
	});

	it('sets activeTerminalTabId to null when undefined', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: null,
					shellType: 'zsh',
					pid: 0,
					cwd: '/home/user',
					createdAt: Date.now(),
					state: 'idle' as const,
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: undefined,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.activeTerminalTabId).toBeNull();
	});

	it('does NOT create a default terminal tab when terminalTabs is empty', async () => {
		const session = createMockSession({
			terminalTabs: [],
			activeTerminalTabId: null,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Terminal tabs are created on demand, not by restoration
		expect(restored!.terminalTabs).toHaveLength(0);
		expect(restored!.activeTerminalTabId).toBeNull();
	});

	it('does NOT create a default terminal tab when terminalTabs is missing (migration)', async () => {
		const session = createMockSession({
			terminalTabs: undefined as any,
			activeTerminalTabId: null,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// Migration only ensures the array exists - it does not add a default tab
		expect(restored!.terminalTabs).toHaveLength(0);
		expect(restored!.activeTerminalTabId).toBeNull();
	});

	it('preserves existing unifiedTabOrder without adding a terminal ref when migrating empty terminalTabs', async () => {
		const session = createMockSession({
			terminalTabs: [],
			activeTerminalTabId: null,
			unifiedTabOrder: [{ type: 'ai' as const, id: 'tab-1' }],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		// No terminal ref should be added since no terminal tab was created
		const termRef = restored!.unifiedTabOrder.find((r) => r.type === 'terminal');
		expect(termRef).toBeUndefined();
		// AI tab should still be present
		const aiRef = restored!.unifiedTabOrder.find((r) => r.type === 'ai');
		expect(aiRef).toBeDefined();
	});

	it('resets exited terminal tab state on restore', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: null,
					shellType: 'zsh',
					pid: 200,
					cwd: '/home/user',
					createdAt: Date.now(),
					state: 'exited' as const,
					exitCode: 1,
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: null,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const termTab = restored!.terminalTabs[0];
		expect(termTab.state).toBe('idle');
		expect(termTab.exitCode).toBeUndefined();
		expect(termTab.pid).toBe(0);
	});

	it('preserves multiple terminal tabs with all metadata intact', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: 'Backend',
					shellType: 'zsh',
					pid: 100,
					cwd: '/projects/backend',
					createdAt: 1000000,
					state: 'idle' as const,
					startupCommand: 'npm run backend',
				},
				{
					id: 'tt-2',
					name: 'Frontend',
					shellType: 'bash',
					pid: 200,
					cwd: '/projects/frontend',
					createdAt: 2000000,
					state: 'exited' as const,
					exitCode: 1,
					startupCommand: 'npm run frontend',
				},
			],
			activeTerminalTabId: 'tt-1',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'terminal' as const, id: 'tt-1' },
				{ type: 'terminal' as const, id: 'tt-2' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(restored!.terminalTabs).toHaveLength(2);

		const tab1 = restored!.terminalTabs.find((t) => t.id === 'tt-1');
		expect(tab1!.name).toBe('Backend');
		expect(tab1!.cwd).toBe('/projects/backend');
		expect(tab1!.pid).toBe(0); // Runtime state reset

		const tab2 = restored!.terminalTabs.find((t) => t.id === 'tt-2');
		expect(tab2!.name).toBe('Frontend');
		expect(tab2!.state).toBe('idle'); // Runtime state reset
		expect(tab2!.exitCode).toBeUndefined(); // Runtime state reset
	});

	it('preserves scrollTop and searchQuery on terminal tabs', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-1',
					name: null,
					shellType: 'zsh',
					pid: 0,
					cwd: '/home/user',
					createdAt: Date.now(),
					state: 'idle' as const,
					scrollTop: 2000,
					searchQuery: 'webpack',
					startupCommand: 'npm run dev',
				},
			],
			activeTerminalTabId: null,
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		const termTab = restored!.terminalTabs[0];
		expect(termTab.scrollTop).toBe(2000);
		expect(termTab.searchQuery).toBe('webpack');
	});

	it('keeps terminal tabs without a startup command on restart', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-plain',
					name: 'Scratch',
					shellType: 'zsh',
					pid: 4242,
					cwd: '/home/user',
					createdAt: Date.now(),
					state: 'exited' as const,
					exitCode: 1,
				},
			],
			activeTerminalTabId: 'tt-plain',
		});
		const { result } = renderHook(() => useSessionRestoration());

		let plainRestored: Session;
		await act(async () => {
			plainRestored = await result.current.restoreSession(session);
		});

		// The tab comes back (XTerminal restores its scrollback) with a fresh PTY.
		expect(plainRestored!.terminalTabs).toHaveLength(1);
		expect(plainRestored!.terminalTabs[0]).toMatchObject({
			id: 'tt-plain',
			pid: 0,
			state: 'idle',
			exitCode: undefined,
		});
		expect(plainRestored!.activeTerminalTabId).toBe('tt-plain');
	});

	it('keeps both startup-command and plain terminals in the unified order', async () => {
		const session = createMockSession({
			terminalTabs: [
				{
					id: 'tt-keep',
					name: 'Dev Server',
					shellType: 'zsh',
					pid: 0,
					cwd: '/projects/app',
					createdAt: 1000,
					state: 'idle' as const,
					startupCommand: 'npm run dev',
				},
				{
					id: 'tt-plain',
					name: 'Scratch',
					shellType: 'zsh',
					pid: 0,
					cwd: '/projects/app',
					createdAt: 2000,
					state: 'idle' as const,
				},
			],
			activeTerminalTabId: 'tt-plain',
			inputMode: 'terminal',
			unifiedTabOrder: [
				{ type: 'ai' as const, id: 'tab-1' },
				{ type: 'terminal' as const, id: 'tt-keep' },
				{ type: 'terminal' as const, id: 'tt-plain' },
			],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let mixedRestored: Session;
		await act(async () => {
			mixedRestored = await result.current.restoreSession(session);
		});

		expect(mixedRestored!.terminalTabs.map((t) => t.id)).toEqual(['tt-keep', 'tt-plain']);
		const termRefs = mixedRestored!.unifiedTabOrder.filter((r) => r.type === 'terminal');
		expect(termRefs).toEqual([
			{ type: 'terminal', id: 'tt-keep' },
			{ type: 'terminal', id: 'tt-plain' },
		]);
		expect(mixedRestored!.activeTerminalTabId).toBe('tt-plain');
		expect(mixedRestored!.inputMode).toBe('terminal');
	});
});

describe('session recovery and persistence together', () => {
	afterEach(() => {
		delete (window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__;
	});

	it.each(['not-sent', 'unknown'] as const)(
		'rebases %s saves, keeps drafts, and automatically persists remaining edits after reconnect',
		async (submission) => {
			runtime.web = true;
			let host = createMockSession({
				id: 'integrated-reconnect',
				name: 'Original',
				cwd: '/original',
			});
			mockGetBootstrap.mockImplementation(async () => [structuredClone(host)]);
			(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
			const save = vi.fn(async (updates: Session[], _removed?: string[], baselines?: Session[]) => {
				const change = updates.find((row) => row.id === host.id);
				if (change)
					host = mergeSessionPersistenceChanges(
						change,
						host,
						baselines?.find((row) => row.id === host.id),
						true
					);
				return true;
			});
			(window.maestro.sessions as any).setMany = save;
			(window.maestro.sessions as any).setAll = vi.fn((updates, baselines) =>
				save(updates, [], baselines)
			);
			const view = renderHook(() => {
				const restoration = useSessionRestoration();
				const persistence = useDebouncedPersistence(restoration.initialLoadComplete);
				return { restoration, persistence };
			});
			try {
				await vi.waitFor(() => expect(useSessionStore.getState().initialLoadComplete).toBe(true));
				await act(async () => {
					await view.result.current.persistence.flushNow(useSessionStore.getState().sessions);
				});
				save.mockClear();
				if (submission === 'unknown') {
					save.mockRejectedValueOnce(
						new BridgeTransportError(
							'Submission uncertainty: response lost',
							'BRIDGE_SUBMISSION_UNCERTAIN',
							'unknown',
							'sessions:setMany'
						)
					);
					await act(async () => {
						updateSessionWith(host.id, (session) => ({
							...session,
							name: 'Uncertain attempted rename',
						}));
						await view.result.current.persistence.flushNow();
					});
				}
				(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
				await act(async () => {
					updateSessionWith(host.id, (session) => ({
						...session,
						name: submission === 'not-sent' ? 'Unsent local rename' : session.name,
						bookmarked: true,
						aiTabs: session.aiTabs.map((tab) => ({
							...tab,
							inputValue: 'unsent draft',
							stagedImages: ['draft-image'],
						})),
					}));
					await view.result.current.persistence.flushNow();
				});
				const writesBeforeReconnect = save.mock.calls.length;
				host = {
					...host,
					name: submission === 'unknown' ? 'Authoritative host rename' : host.name,
					cwd: '/host-progressed',
				};
				const recovery: Promise<void>[] = [];
				await act(async () => {
					window.dispatchEvent(
						new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
							detail: {
								authoritative: true,
								signal: new AbortController().signal,
								waitUntil: (promise: Promise<void>) => recovery.push(promise),
							},
						})
					);
					await Promise.all(recovery);
				});
				expect(recovery).toHaveLength(1);
				const expectedName =
					submission === 'not-sent' ? 'Unsent local rename' : 'Authoritative host rename';
				expect(useSessionStore.getState().sessions[0]).toMatchObject({
					name: expectedName,
					cwd: '/host-progressed',
					bookmarked: true,
				});
				expect(useSessionStore.getState().sessions[0].aiTabs[0]).toMatchObject({
					inputValue: 'unsent draft',
					stagedImages: ['draft-image'],
				});
				expect(save).toHaveBeenCalledTimes(writesBeforeReconnect);
				expect(view.result.current.persistence.isPending).toBe(true);
				await act(async () => {
					(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
					window.dispatchEvent(
						new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
					);
				});
				expect(save).toHaveBeenCalledTimes(writesBeforeReconnect + 1);
				expect(host).toMatchObject({
					name: expectedName,
					cwd: '/host-progressed',
					bookmarked: true,
				});
				expect(view.result.current.persistence.isPending).toBe(false);
				await act(async () => {
					window.dispatchEvent(
						new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
					);
				});
				expect(save).toHaveBeenCalledTimes(writesBeforeReconnect + 1);
			} finally {
				view.unmount();
			}
		}
	);
	it('retains edits, additions and deletions made while recovered additions are restoring', async () => {
		runtime.web = true;
		const kept = createMockSession({ id: 'late-keep', name: 'Before' });
		const removed = createMockSession({ id: 'late-remove' });
		mockGetBootstrap.mockResolvedValue([kept, removed]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		const save = vi.fn().mockResolvedValue(true);
		(window.maestro.sessions as any).setMany = save;
		(window.maestro.sessions as any).setAll = save;
		const view = renderHook(() => {
			const restoration = useSessionRestoration();
			return useDebouncedPersistence(restoration.initialLoadComplete);
		});
		try {
			await vi.waitFor(() => expect(useSessionStore.getState().initialLoadComplete).toBe(true));
			await act(async () => view.result.current.flushNow(useSessionStore.getState().sessions));
			save.mockClear();
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
			mockGetBootstrap.mockResolvedValue([
				kept,
				removed,
				createMockSession({ id: 'late-host-addition' }),
			]);
			const work: Promise<void>[] = [];
			await act(async () => {
				window.dispatchEvent(
					new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
						detail: {
							authoritative: true,
							signal: new AbortController().signal,
							waitUntil: (promise: Promise<void>) => work.push(promise),
						},
					})
				);
				queueMicrotask(() =>
					queueMicrotask(() => {
						useSessionStore
							.getState()
							.setSessions((sessions) => [
								...sessions
									.filter((session) => session.id !== removed.id)
									.map((session) =>
										session.id === kept.id ? { ...session, name: 'Late local rename' } : session
									),
								createMockSession({ id: 'late-client-addition' }),
							]);
					})
				);
				await Promise.all(work);
			});
			const sessions = useSessionStore.getState().sessions;
			expect(sessions.map((session) => session.id)).toEqual([
				'late-keep',
				'late-host-addition',
				'late-client-addition',
			]);
			expect(sessions[0].name).toBe('Late local rename');
			expect(view.result.current.isPending).toBe(true);
			await act(async () => {
				(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'connected';
				window.dispatchEvent(
					new CustomEvent('maestro:bridge-state', { detail: { state: 'connected' } })
				);
			});
			expect(save).toHaveBeenCalledTimes(1);
			expect(save.mock.calls[0][1]).toEqual(['late-remove']);
			expect(save.mock.calls[0][0].find((session: Session) => session.id === kept.id).name).toBe(
				'Late local rename'
			);
		} finally {
			view.unmount();
		}
	});
	it('recognizes partially recovered metadata as host state when the next snapshot reverts it', async () => {
		runtime.web = true;
		const original = createMockSession({ id: 'partial-recovery', name: 'A' });
		mockGetBootstrap.mockResolvedValue([original]);
		(window.maestro as any).process = { getActiveProcesses: vi.fn().mockResolvedValue([]) };
		const save = vi.fn().mockResolvedValue(true);
		(window.maestro.sessions as any).setMany = save;
		(window.maestro.sessions as any).setAll = save;
		const view = renderHook(() => {
			const restoration = useSessionRestoration();
			return useDebouncedPersistence(restoration.initialLoadComplete);
		});
		try {
			await vi.waitFor(() => expect(useSessionStore.getState().initialLoadComplete).toBe(true));
			await act(async () => view.result.current.flushNow(useSessionStore.getState().sessions));
			save.mockClear();
			(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
			const recover = async (fails: boolean) => {
				const work: Promise<void>[] = [];
				window.dispatchEvent(
					new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
						detail: {
							authoritative: true,
							signal: new AbortController().signal,
							waitUntil: (promise: Promise<void>) => work.push(promise),
						},
					})
				);
				if (fails)
					await expect(Promise.all(work)).rejects.toThrow(
						'Visible host conversation recovery failed'
					);
				else await Promise.all(work);
			};
			mockGetBootstrap.mockResolvedValue([
				{ ...original, name: 'B', deferredContent: { tabIds: ['tab-1'] } },
			]);
			mockGetDeferredContent.mockRejectedValueOnce(new Error('Temporary conversation failure'));
			await act(async () => recover(true));
			expect(useSessionStore.getState().sessions[0].name).toBe('B');
			expect(save).not.toHaveBeenCalled();
			// A later host snapshot legitimately reverts B. B was already observed
			// host metadata, never an unsent local rename to replay on top of A.
			mockGetBootstrap.mockResolvedValue([
				{ ...original, name: 'A', cwd: '/host-progressed', deferredContent: { tabIds: ['tab-1'] } },
			]);
			mockGetDeferredContent.mockResolvedValueOnce({ logs: [] });
			await act(async () => recover(false));
			expect(useSessionStore.getState().sessions[0]).toMatchObject({
				name: 'A',
				cwd: '/host-progressed',
			});
			expect(save).not.toHaveBeenCalled();
		} finally {
			view.unmount();
		}
	});
});
