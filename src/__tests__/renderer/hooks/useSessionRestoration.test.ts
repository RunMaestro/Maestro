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
import {
	buildUnifiedTabs,
	addAiTabToUnifiedHistory,
	closeTab,
} from '../../../renderer/utils/tabHelpers';
import {
	updateAiTab,
	updateSessionWith,
	useSessionStore,
} from '../../../renderer/stores/sessionStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { gitService } from '../../../renderer/services/git';
import * as processService from '../../../renderer/services/process';
import { captureException } from '../../../renderer/utils/sentry';
import type { Session, TerminalTab } from '../../../renderer/types';
import type { BrowserTab } from '../../../shared/browserPage';
import { createMockSessionWithTab } from '../../helpers/mockSession';
import {
	createMockAITab,
	createMockBrowserTab,
	createMockFileTab,
	createMockTerminalTab,
} from '../../helpers/mockTab';
import { WEB_BRIDGE_RECONCILE_EVENT } from '../../../shared/webClientConfig';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import { MAX_CLOSED_TAB_HISTORY } from '../../../shared/closedTabHistory';
import { reopenClosedTabWithTiling } from '../../../renderer/utils/panelLayout';
import { planLiftedSettingsSync } from '../../../shared/maestro-lib/agents/lift-settings-sync';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import { startLiftedAgentSettingsSync } from '../../../renderer/services/liftedAgentSettingsSync';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import * as notificationStore from '../../../renderer/stores/notificationStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import {
	WEB_ACTIVE_SESSION_STORAGE_KEY,
	WEB_REQUESTED_TAB_STORAGE_KEY,
} from '../../../renderer/utils/activeSessionPersistence';
import { installLocalStorageMock, installSessionStorageMock } from '../../helpers/mockLocalStorage';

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
// migration logic has something to migrate.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return createMockSessionWithTab(
		{
			id: 'session-1',
			name: 'Test Agent',
			cwd: '/projects/myapp',
			fullPath: '/projects/myapp',
			projectRoot: '/projects/myapp',
			groupId: 'group-1',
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
			busySource: 'user' as any,
			thinkingStartTime: Date.now(),
			currentCycleTokens: 100,
			currentCycleBytes: 2000,
			statusMessage: 'Thinking...',
			agentError: { message: 'stale error' } as any,
			agentErrorPaused: true,
			...overrides,
		},
		{ state: 'busy', createdAt: Date.now() }
	);
}

const makeBrowser = (overrides: Partial<BrowserTab> = {}): BrowserTab =>
	createMockBrowserTab({ id: 'browser-1', createdAt: 1, ...overrides });

const makeTerminal = (overrides: Partial<TerminalTab> = {}): TerminalTab =>
	createMockTerminalTab({ id: 'tt-1', cwd: '/home/user', ...overrides });

const makeFile = (overrides: Record<string, unknown> = {}) =>
	createMockFileTab({
		id: 'file-1',
		path: '/projects/myapp/README.md',
		name: 'README.md',
		content: '# docs',
		createdAt: 1,
		lastModified: 1,
		isLoading: false,
		...overrides,
	} as any);

async function runRestore(sessionOrOverrides: Session | Partial<Session> = {}): Promise<Session> {
	const session =
		'aiTabs' in sessionOrOverrides && 'id' in sessionOrOverrides && 'cwd' in sessionOrOverrides
			? (sessionOrOverrides as Session)
			: createMockSession(sessionOrOverrides);
	const { result } = renderHook(() => useSessionRestoration());
	let restored!: Session;
	await act(async () => {
		restored = await result.current.restoreSession(session);
	});
	return restored;
}

async function mountAndWait(ms = 50) {
	const hook = renderHook(() => useSessionRestoration());
	await act(async () => {
		await new Promise((r) => setTimeout(r, ms));
	});
	return hook;
}

async function bootWebClient(
	sessions: Session[],
	options: { mockProcess?: boolean; persistBootstrap?: boolean } = {}
) {
	runtime.web = true;
	if (options.persistBootstrap) {
		mockGetBootstrap.mockResolvedValue(sessions);
	} else {
		mockGetBootstrap.mockResolvedValueOnce(sessions);
	}
	const getActiveProcesses = vi.fn().mockResolvedValue([]);
	if (options.mockProcess !== false) {
		(window.maestro as any).process = { getActiveProcesses };
	}
	const hook = renderHook(() => useSessionRestoration());
	await vi.waitFor(() => expect(useSessionStore.getState().sessionsLoaded).toBe(true));
	return { hook, getActiveProcesses };
}

function dispatchAuthoritativeReconcile(signal = new AbortController().signal): Promise<void>[] {
	const work: Promise<void>[] = [];
	window.dispatchEvent(
		new CustomEvent(WEB_BRIDGE_RECONCILE_EVENT, {
			detail: {
				authoritative: true,
				signal,
				waitUntil: (promise: Promise<void>) => work.push(promise),
			},
		})
	);
	return work;
}

async function runAuthoritativeReconcile() {
	let work: Promise<void>[] = [];
	await act(async () => {
		work = dispatchAuthoritativeReconcile();
		await Promise.all(work);
	});
	return work;
}

function setBridgeState(state: string, emitEvent = false) {
	(window as unknown as Record<string, unknown>).__MAESTRO_BRIDGE_STATE__ = state;
	if (emitEvent) {
		window.dispatchEvent(new CustomEvent('maestro:bridge-state', { detail: { state } }));
	}
}

// Targeted mocks on global window.maestro
const mockGetAll = vi.mocked(window.maestro.sessions.getAll);
const mockGetBootstrap = vi.mocked(window.maestro.sessions.getBootstrap);
const mockGetDeferredContent = vi.mocked(window.maestro.sessions.getDeferredContent);
const mockGroupsGetAll = vi.mocked(window.maestro.groups.getAll);
const mockGroupChatList = vi.mocked(window.maestro.groupChat.list);
const mockAgentsGet = vi.mocked(window.maestro.agents.get);

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	mockLoadAllSettings.mockResolvedValue(undefined);
	idCounter = 0;
	runtime.web = false;

	useSettingsStore.setState({ settingsLoaded: true, defaultSaveToHistory: true });
	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
		sessionsLoaded: false,
		initialLoadComplete: false,
		groupsLoaded: false,
		sessionsReadOk: false,
	} as any);

	useGroupChatStore.setState({ groupChats: [] } as any);
	useBatchStore.setState({ batchRunStates: {} });

	mockGetAll.mockReset().mockResolvedValue([] as never);
	mockGetBootstrap.mockReset().mockResolvedValue([] as never);
	mockGetDeferredContent.mockReset().mockResolvedValue(null as never);
	vi.mocked(window.maestro.sessions.getActiveSessionId)
		.mockReset()
		.mockResolvedValue('' as never);
	vi.mocked(window.maestro.sessions.setActiveSessionId).mockReset();
	mockGroupsGetAll.mockReset().mockResolvedValue([] as never);
	mockGroupChatList.mockReset().mockResolvedValue([] as never);
	vi.mocked(window.maestro.web.getAutoRunStates)
		.mockReset()
		.mockResolvedValue({} as never);
	mockAgentsGet.mockReset().mockResolvedValue({ id: 'claude-code', name: 'Claude Code' } as never);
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
			const restored = await runRestore(session);
			expect(restored.aiTabs[0].state).toBe(web ? 'busy' : 'idle');
			expect(restored.aiTabs[0].thinkingStartTime).toBe(
				web && status === 'running' ? 1000 : undefined
			);
			expect(restored.aiTabs[0].relayConversation).toEqual(relay);
		}
	);

	it.each<[string, Partial<Session>, keyof Session, unknown]>([
		[
			'sets projectRoot to cwd when missing',
			{ projectRoot: undefined, cwd: '/my/path' },
			'projectRoot',
			'/my/path',
		],
		[
			'sets autoRunFolderPath when missing',
			{ autoRunFolderPath: undefined, projectRoot: '/projects/myapp' },
			'autoRunFolderPath',
			'/projects/myapp/.maestro/playbooks',
		],
		[
			'sets the default Auto Run folder for a legacy SSH agent',
			{
				autoRunFolderPath: undefined,
				projectRoot: '/projects/myapp',
				sessionSshRemoteConfig: { enabled: true, remoteId: 'r-box' },
			},
			'autoRunFolderPath',
			'/projects/myapp/.maestro/playbooks',
		],
		[
			'preserves a hosted agent existing Auto Run folder',
			{
				autoRunFolderPath: '/shared/playbooks',
				liftedTo: { peer: 'box', agentId: 'host-1', at: 1 },
			},
			'autoRunFolderPath',
			'/shared/playbooks',
		],
		[
			'fills the default Auto Run folder for a malformed hosted pointer',
			{
				autoRunFolderPath: undefined,
				liftedTo: { peer: 'box', agentId: '', at: 1 },
			},
			'autoRunFolderPath',
			'/projects/myapp/.maestro/playbooks',
		],
		[
			'sets fileTreeAutoRefreshInterval to 180 when missing',
			{ fileTreeAutoRefreshInterval: undefined as any },
			'fileTreeAutoRefreshInterval',
			180,
		],
		[
			'leaves an existing createdAt untouched',
			{ createdAt: 1_650_000_000_000 },
			'createdAt',
			1_650_000_000_000,
		],
		[
			'migrates toolType terminal to claude-code',
			{ toolType: 'terminal' as any },
			'toolType',
			'claude-code',
		],
	])('%s', async (_label, overrides, field, expected) => {
		const restored = await runRestore(overrides);
		expect(restored[field]).toBe(expected);
	});

	it.each([
		['legacy', undefined, false],
		['legacy', '', true],
		['station', undefined, true],
		['station', '', false],
	] as const)(
		'preserves an unset hosted Auto Run folder (%s, folder=%s, hosting=%s)',
		async (kind, folder, hosting) => {
			const previousHosting = useSettingsStore.getState().federationHostedAgents;
			useSettingsStore.setState({ federationHostedAgents: hosting });
			try {
				const restored = await runRestore({
					autoRunFolderPath: folder,
					liftedTo: {
						peer: 'box',
						agentId: 'host-1',
						at: 1,
						...(kind === 'station' ? { stationRemoteId: 'r-box' } : {}),
					},
				});
				expect(restored.autoRunFolderPath).toBe(folder);
			} finally {
				useSettingsStore.setState({ federationHostedAgents: previousHosting });
			}
		}
	);

	it('does not turn a hosted agent restore into an Auto Run folder edit', async () => {
		const session = createMockSession({
			cwd: '/home/me/worktrees/build/x',
			projectRoot: '/home/me/worktrees/build/x',
			autoRunFolderPath: undefined,
			liftedTo: { peer: 'box', agentId: 'host-1', at: 1 },
		});
		const host = {
			...session,
			id: 'host-1',
			liftedTo: undefined,
			autoRunFolderPath: '/home/me/maestro/.maestro/playbooks',
		} as unknown as AgentRecord;
		const baseline = planLiftedSettingsSync({
			local: session as unknown as AgentRecord,
			host,
			now: 0,
		}).baseline;
		const restored = await runRestore(session);
		const peer = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r-box', name: 'box' }),
			[host],
			[],
			1
		).peer;
		const storageKey = 'maestro:federation:lifted-settings-baseline:v1';
		const previousBaseline = localStorage.getItem(storageKey);
		const previousHosting = useSettingsStore.getState().federationHostedAgents;
		const previousFederation = window.maestro.federation;
		const notify = vi.spyOn(notificationStore, 'notifyToast').mockReturnValue('toast-1');
		const hostAction = vi.fn().mockResolvedValue({
			ok: false,
			code: 'invalid',
			error:
				'Peer "box": Error: ENOENT: no such file or directory, stat \'/home/me/worktrees/build/x/.maestro/playbooks\'',
		});
		let stop: (() => void) | undefined;
		try {
			vi.useFakeTimers();
			localStorage.setItem(storageKey, JSON.stringify({ [session.id]: baseline }));
			useSettingsStore.setState({ federationHostedAgents: true });
			usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
			useSessionStore.setState({ sessionsReadOk: true, sessions: [restored] });
			window.maestro.federation = { act: hostAction } as typeof window.maestro.federation;
			stop = startLiftedAgentSettingsSync();
			await act(async () => vi.advanceTimersByTimeAsync(300));

			expect.soft(notify).not.toHaveBeenCalled();
			expect(hostAction).not.toHaveBeenCalled();
		} finally {
			stop?.();
			vi.useRealTimers();
			notify.mockRestore();
			window.maestro.federation = previousFederation;
			useSettingsStore.setState({ federationHostedAgents: previousHosting });
			usePeerMirrorStore.getState().hydrate([]);
			if (previousBaseline === null) localStorage.removeItem(storageKey);
			else localStorage.setItem(storageKey, previousBaseline);
		}
	});

	it('drops persisted file-tree scan state so the Files panel reloads', async () => {
		const restored = await runRestore({
			fileTree: [],
			fileTreeLoadedCap: 250_000,
			fileTreeTruncated: true,
			fileTreeStats: { fileCount: 10, folderCount: 2, totalSize: 100 },
			fileTreeLoading: true,
			fileTreeError: 'stale',
			fileTreeRetryAt: Date.now() + 20_000,
		});

		expect(restored.fileTree).toEqual([]);
		expect(restored.fileTreeLoadedCap).toBeUndefined();
		expect(restored.fileTreeTruncated).toBeUndefined();
		expect(restored.fileTreeStats).toBeUndefined();
		expect(restored.fileTreeLoading).toBe(false);
		expect(restored.fileTreeError).toBeUndefined();
		expect(restored.fileTreeRetryAt).toBeUndefined();
	});

	it('backfills createdAt from the earliest tab/log/workLog timestamp when missing', async () => {
		const oldestTab = 1_700_000_000_000;
		const oldestLog = 1_690_000_000_000;
		const restored = await runRestore({
			createdAt: undefined as any,
			aiTabs: [
				createMockAITab({
					createdAt: oldestTab,
					logs: [
						{ id: 'l1', timestamp: oldestLog, source: 'system' as const, text: 'first' },
						{ id: 'l2', timestamp: oldestLog + 1000, source: 'system' as const, text: 'later' },
					],
				}),
			],
		});

		expect(restored.createdAt).toBe(oldestLog);
	});

	it('backfills createdAt to Date.now() when no historical timestamps exist', async () => {
		const before = Date.now();
		const restored = await runRestore({
			createdAt: undefined as any,
			aiTabs: [createMockAITab({ createdAt: 0 })],
			workLog: [],
		});

		expect(restored.createdAt).toBeGreaterThanOrEqual(before);
		expect(restored.createdAt).toBeLessThanOrEqual(Date.now());
	});

	it('rehydrates browser tabs with a safe URL, title, and partition', async () => {
		const restored = await runRestore({
			browserTabs: [
				makeBrowser({ url: '', title: '', canGoBack: true, canGoForward: true, isLoading: true }),
			],
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'browser', id: 'browser-1' },
			],
		});

		expect(restored.browserTabs[0].url).toBe('about:blank');
		expect(restored.browserTabs[0].title).toBe('New Tab');
		expect(restored.browserTabs[0].partition).toContain('persist:maestro-browser-session-');
		expect(restored.browserTabs[0].isLoading).toBe(false);
	});

	it('preserves a safe persisted browser partition and active browser selection', async () => {
		const restored = await runRestore({
			browserTabs: [
				makeBrowser({
					url: 'https://example.com/docs',
					title: 'Example Docs',
					partition: 'persist:maestro-browser-session-session-1',
					canGoBack: true,
					canGoForward: true,
					isLoading: true,
					webContentsId: 101,
				}),
			],
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'browser', id: 'browser-1' },
			],
		});

		expect(restored.browserTabs[0].partition).toBe('persist:maestro-browser-session-session-1');
		expect(restored.browserTabs[0].webContentsId).toBeUndefined();
		expect(restored.activeBrowserTabId).toBe('browser-1');
		expect(restored.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-1' },
		]);
	});

	it('restores active browser selection for legacy sessions with no unified tab order', async () => {
		const restored = await runRestore({
			browserTabs: [
				makeBrowser({
					url: 'localhost:5173',
					title: '',
					canGoBack: true,
					isLoading: true,
					partition: undefined,
				}),
			],
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: undefined as any,
		});

		expect(restored.activeBrowserTabId).toBe('browser-1');
		expect(restored.browserTabs[0]).toMatchObject({
			url: 'http://localhost:5173/',
			title: 'localhost:5173',
			partition: 'persist:maestro-browser-session-session-1',
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		});
		expect(restored.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-1' },
		]);
	});

	it('clears stale active browser references when the restored browser tab is missing', async () => {
		const restored = await runRestore({
			activeBrowserTabId: 'browser-missing',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'browser', id: 'browser-missing' },
			],
		});

		expect(restored.activeBrowserTabId).toBeNull();
		expect(restored.unifiedTabOrder).toEqual([{ type: 'ai', id: 'tab-1' }]);
	});

	it('drops ephemeral (incognito) tabs during restoration and cleans their refs', async () => {
		const keeper = makeBrowser({
			id: 'browser-keep',
			url: 'https://example.com/docs',
			title: 'Example Docs',
			partition: 'persist:maestro-browser-session-session-1',
		});
		const flagged: BrowserTab = { ...keeper, id: 'browser-flagged', ephemeral: true };
		const prefixOnly: BrowserTab = {
			...keeper,
			id: 'browser-prefix',
			partition: 'maestro-ephemeral-session-1-a1b2c3d4',
		};
		const restored = await runRestore({
			browserTabs: [keeper, flagged, prefixOnly],
			activeBrowserTabId: 'browser-flagged',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'browser', id: 'browser-keep' },
				{ type: 'browser', id: 'browser-flagged' },
				{ type: 'browser', id: 'browser-prefix' },
			],
		});

		expect(restored.browserTabs.map((tab) => tab.id)).toEqual(['browser-keep']);
		expect(restored.activeBrowserTabId).toBeNull();
		expect(restored.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-keep' },
		]);
	});

	it('repairs unified tab order for restored browser tabs without changing active AI focus', async () => {
		const restored = await runRestore({
			browserTabs: [makeBrowser({ url: 'https://example.com', title: 'Example' })],
			unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		});

		expect(restored.activeTabId).toBe('tab-1');
		expect(restored.activeBrowserTabId).toBeNull();
		expect(restored.unifiedTabOrder).toEqual([
			{ type: 'ai', id: 'tab-1' },
			{ type: 'browser', id: 'browser-1' },
		]);
	});

	it('keeps a terminal tab tiled into a group across restart (no startup command)', async () => {
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({ id: 'term-1', pid: 999, cwd: '/x', createdAt: 1, state: 'running' as any }),
			],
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

		const kept = restored.terminalTabs.find((t) => t.id === 'term-1');
		expect(kept).toBeDefined();
		expect(kept!.pid).toBe(0);
		expect(restored.tabGroups).toHaveLength(1);
	});

	it('keeps an ungrouped terminal tab that has no startup command', async () => {
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({ id: 'term-x', pid: 1, cwd: '/x', createdAt: 1, state: 'running' as any }),
			],
			tabGroups: [],
			activeGroupId: null,
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'terminal', id: 'term-x' },
			],
		});

		const term = restored.terminalTabs.find((t) => t.id === 'term-x');
		expect(term).toBeDefined();
		expect(term!.pid).toBe(0);
		expect(term!.state).toBe('idle');
	});

	it('adds warning log when migrating from terminal toolType', async () => {
		const restored = await runRestore({ toolType: 'terminal' as any });
		const activeTab = restored.aiTabs.find((t) => t.id === restored.activeTabId);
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
		const restored = await runRestore({ aiTabs: [], activeTabId: null as any });

		expect(restored.aiTabs).toHaveLength(1);
		expect(restored.aiTabs[0].id).toBe('mock-id-1');
		expect(restored.activeTabId).toBe('mock-id-1');
		expect(restored.state).toBe('error');
	});

	it.each([true, false])(
		'gives the recovered tab the History default (%s)',
		async (defaultSaveToHistory) => {
			useSettingsStore.setState({ defaultSaveToHistory });
			const session = createMockSession({ aiTabs: [], activeTabId: null });
			const { result } = renderHook(() => useSessionRestoration());

			let restored: Session;
			await act(async () => {
				restored = await result.current.restoreSession(session);
			});

			expect(restored!.aiTabs[0].saveToHistory).toBe(defaultSaveToHistory);
		}
	);

	// Sessions and settings load in parallel at startup. A tab minted before the
	// settings land would take the store's initial value, not the user's.
	it('waits for settings to load before it reads the History default', async () => {
		useSettingsStore.setState({ settingsLoaded: false });
		const session = createMockSession({ aiTabs: [], activeTabId: null });
		const { result } = renderHook(() => useSessionRestoration());

		let restored: Session;
		await act(async () => {
			const pending = result.current.restoreSession(session);
			useSettingsStore.setState({ settingsLoaded: true, defaultSaveToHistory: false });
			restored = await pending;
		});

		expect(restored!.aiTabs[0].saveToHistory).toBe(false);
	});

	it('includes corruption warning log in recovered tab', async () => {
		const restored = await runRestore({ aiTabs: [], activeTabId: null as any });

		const log = restored.aiTabs[0].logs[0];
		expect(log.text).toContain('corrupted');
		expect(log.source).toBe('system');
	});

	it('coerces a non-array tabGroups to an empty array instead of failing the restore', async () => {
		const restored = await runRestore({ tabGroups: { 0: 'not-a-group' } as any });

		expect(restored.tabGroups).toEqual([]);
		expect(restored.state).not.toBe('error');
		expect(restored.aiTabs.map((t) => t.id)).toEqual(['tab-1']);
		expect(() => buildUnifiedTabs(restored)).not.toThrow();
		expect(buildUnifiedTabs(restored).map((t) => t.id)).toEqual(['tab-1']);
	});

	it('coerces non-array tab collections on the error fallback too', async () => {
		const restored = await runRestore({
			tabGroups: {} as any,
			unifiedTabOrder: { ai: 'tab-1' } as any,
			createdAt: undefined as any,
			aiTabs: [null] as any,
		});

		expect(restored.state).toBe('error');
		expect(restored.tabGroups).toEqual([]);
		expect(restored.unifiedTabOrder).toEqual([]);
	});

	it.each([
		['no parked tabs', undefined],
		['a parked tab and an invalid one', [null, createMockAITab({ id: 'parked', state: 'busy' })]],
	])('creates default tab when aiTabs is undefined, with %s', async (_label, parked) => {
		const restored = await runRestore({
			aiTabs: undefined as any,
			activeTabId: null as any,
			orphanedThinkingTabs: parked as any,
		});

		expect(restored.orphanedThinkingTabs).toBeUndefined();
		expect(restored.aiTabs).toHaveLength(1);
		expect(restored.state).toBe('error');
	});

	it.each([
		['a plain terminal persists', { id: 'term-1', name: 'Terminal', pid: 0, state: 'idle' }],
		[
			'a terminal with a startup command persists',
			{ id: 'term-1', name: 'Terminal', pid: 0, state: 'idle', startupCommand: 'npm run dev' },
		],
	])('leaves zero AI tabs alone when %s', async (_label, termTab) => {
		const restored = await runRestore({
			aiTabs: [],
			activeTabId: null as any,
			terminalTabs: [termTab] as any,
		});

		expect(restored.aiTabs).toHaveLength(0);
		expect(restored.terminalTabs).toHaveLength(1);
		expect(restored.state).not.toBe('error');
	});

	it('heals an agent left with only a hidden consult tab', async () => {
		const restored = await runRestore({
			aiTabs: [createMockAITab({ id: 'consult-1', createdAt: 0, hidden: true })],
			activeTabId: '',
			unifiedTabOrder: [{ type: 'ai', id: 'consult-1' }],
		});

		expect(restored.aiTabs).toHaveLength(2);
		const fresh = restored.aiTabs.find((t) => t.id !== 'consult-1')!;
		expect(fresh.hidden).toBeFalsy();
		expect(fresh.saveToHistory).toBe(true);
		expect(restored.activeTabId).toBe(fresh.id);
		expect(restored.state).not.toBe('error');
	});

	it('keeps the rows only the parked copy of an open tab received', async () => {
		const row = (id: string) => ({ id, timestamp: 1, source: 'stdout' as const, text: id });
		const restored = await runRestore({
			aiTabs: [createMockAITab({ id: 'open', logs: [row('asked')] })],
			activeTabId: 'open',
			orphanedThinkingTabs: [
				createMockAITab({ id: 'open', state: 'busy', logs: [row('asked'), row('reply')] }),
			],
		});

		expect(restored.orphanedThinkingTabs).toBeUndefined();
		expect(restored.aiTabs[0].state).toBe('idle');
		expect(restored.aiTabs[0].logs.map((log) => log.id)).toEqual(['asked', 'reply']);
	});

	it('clears a parked list that is no list', async () => {
		const restored = await runRestore({
			aiTabs: [createMockAITab({ id: 'open' })],
			activeTabId: 'open',
			orphanedThinkingTabs: {} as any,
		});

		expect(restored.orphanedThinkingTabs).toBeUndefined();
		expect(restored.aiTabs.map((tab) => tab.id)).toEqual(['open']);
	});

	it('restores no closed tab as running, and none that is open too', async () => {
		const parked = (id: string) =>
			createMockAITab({ id, state: 'busy', thinkingStartTime: 1_798_529_059_000 });
		const restored = await runRestore({
			aiTabs: [createMockAITab({ id: 'open' })],
			activeTabId: 'open',
			orphanedThinkingTabs: [parked('open'), parked('finished'), parked('queued')],
			executionQueue: [
				{ id: 'item', timestamp: 1, tabId: 'queued', type: 'message', text: 'next' },
			] as Session['executionQueue'],
		});

		expect(restored.aiTabs.map((tab) => [tab.id, tab.state])).toEqual([['open', 'idle']]);
		expect(restored.orphanedThinkingTabs?.map((tab) => [tab.id, tab.state])).toEqual([
			['queued', 'idle'],
		]);
		expect(restored.orphanedThinkingTabs?.[0].thinkingStartTime).toBeUndefined();
	});

	it('sets up unifiedTabOrder for recovered session', async () => {
		const restored = await runRestore({ aiTabs: [], activeTabId: null as any });

		expect(restored.unifiedTabOrder).toEqual([{ type: 'ai', id: 'mock-id-1' }]);
		expect(restored.filePreviewTabs).toEqual([]);
		expect(restored.activeFileTabId).toBeNull();
	});

	it.each<[string, Partial<Session>, string | null]>([
		[
			'clears orphaned activeFileTabId when inputMode is terminal',
			{ inputMode: 'terminal', activeFileTabId: 'orphaned-file-tab' },
			null,
		],
		[
			'preserves activeFileTabId when inputMode is ai',
			{
				inputMode: 'ai',
				filePreviewTabs: [makeFile({ id: 'valid-file-tab' })],
				activeFileTabId: 'valid-file-tab',
			},
			'valid-file-tab',
		],
		[
			'clears an activeFileTabId whose tab no longer exists',
			{ inputMode: 'ai', filePreviewTabs: [], activeFileTabId: 'gone' },
			null,
		],
	])('%s', async (_label, overrides, expectedActiveFileTabId) => {
		const restored = await runRestore(overrides);
		expect(restored.activeFileTabId).toBe(expectedActiveFileTabId);
	});

	it('drops media tabs left behind by an older build', async () => {
		const restored = await runRestore({
			inputMode: 'ai',
			filePreviewTabs: [
				makeFile({
					id: 'media-tab',
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: 'maestro-media://stream/tok3n/2f66696c65732f612e6d7033',
				}),
			],
			activeFileTabId: 'media-tab',
		});

		expect(restored.filePreviewTabs).toEqual([]);
		expect(restored.activeFileTabId).toBeNull();
	});

	it('keeps local raster image tabs with stale maestro-media:// URLs and refreshes them', async () => {
		const readFileMock = vi
			.fn()
			.mockResolvedValueOnce('maestro-media://stream/newtok/2f66696c65732f73686f742e706e67');
		(window as any).maestro = {
			...(window as any).maestro,
			fs: { ...((window as any).maestro?.fs ?? {}), readFile: readFileMock },
		};

		const restored = await runRestore({
			inputMode: 'ai',
			filePreviewTabs: [
				makeFile({
					id: 'img-tab',
					path: '/files/shot.png',
					name: 'shot',
					extension: '.png',
					content: 'maestro-media://stream/oldtok/2f66696c65732f73686f742e706e67',
				}),
			],
			activeFileTabId: 'img-tab',
		});

		expect(restored.filePreviewTabs).toHaveLength(1);
		expect(restored.filePreviewTabs[0].content).toBe(
			'maestro-media://stream/newtok/2f66696c65732f73686f742e706e67'
		);
		expect(restored.activeFileTabId).toBe('img-tab');
		expect(readFileMock).toHaveBeenCalledWith('/files/shot.png', undefined);
	});

	it('rehydrates desktop maestro-media:// image tabs (including .avif) on Web Desktop via fs.readFile and clears unusable URLs on failure', async () => {
		runtime.web = true;
		const readFileMock = vi
			.fn()
			.mockResolvedValueOnce('data:image/avif;base64,AAAA')
			.mockRejectedValueOnce(new Error('bridge read failed'));
		(window as any).maestro = {
			...(window as any).maestro,
			fs: { ...((window as any).maestro?.fs ?? {}), readFile: readFileMock },
		};
		try {
			const restored = await runRestore({
				inputMode: 'ai',
				filePreviewTabs: [
					makeFile({
						id: 'avif-tab',
						path: '/files/shot.avif',
						name: 'shot',
						extension: '.avif',
						content: 'maestro-media://stream/desktok/2f66696c65732f73686f742e61766966?v=1-10',
					}),
					makeFile({
						id: 'fail-tab',
						path: '/files/missing.png',
						name: 'missing',
						extension: '.png',
						content: 'maestro-media://stream/desktok/2f66696c65732f6d697373696e672e706e67',
					}),
				],
				activeFileTabId: 'avif-tab',
			});

			expect(restored.filePreviewTabs).toHaveLength(2);
			expect(restored.filePreviewTabs[0].content).toBe('data:image/avif;base64,AAAA');
			expect(restored.filePreviewTabs[1].content).toBe('');
			expect(restored.filePreviewTabs[1].lastModified).toBe(0);
		} finally {
			runtime.web = false;
		}
	});

	it('gives active file selection precedence over stale browser selection in ai mode', async () => {
		const restored = await runRestore({
			inputMode: 'ai',
			filePreviewTabs: [makeFile({ id: 'file-1' })],
			activeFileTabId: 'file-1',
			browserTabs: [makeBrowser({ url: 'https://example.com', title: 'Example' })],
			activeBrowserTabId: 'browser-1',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'file', id: 'file-1' },
				{ type: 'browser', id: 'browser-1' },
			],
		});

		expect(restored.activeFileTabId).toBe('file-1');
		expect(restored.activeBrowserTabId).toBeNull();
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

	it.each<[string, Partial<Session>, Array<[keyof Session, unknown]>]>([
		['resets aiPid to 0 (lazy spawn)', { aiPid: 999 }, [['aiPid', 0]]],
		['resets terminalPid to 0', { terminalPid: 456 }, [['terminalPid', 0]]],
		['sets state to idle', { state: 'busy' as any }, [['state', 'idle']]],
		[
			'clears runtime-only busy state fields',
			{
				busySource: 'user',
				thinkingStartTime: 12345,
				currentCycleTokens: 100,
				currentCycleBytes: 2000,
				statusMessage: 'Working...',
			},
			[
				['busySource', undefined],
				['thinkingStartTime', undefined],
				['currentCycleTokens', undefined],
				['currentCycleBytes', undefined],
				['statusMessage', undefined],
			],
		],
		[
			'clears agent error state',
			{ agentError: { message: 'old error' } as any, agentErrorPaused: true },
			[
				['agentError', undefined],
				['agentErrorPaused', false],
			],
		],
		[
			'resets isLive and liveUrl',
			{ isLive: true, liveUrl: 'http://localhost:3000' },
			[
				['isLive', false],
				['liveUrl', undefined],
			],
		],
		[
			'clears deprecated aiLogs',
			{ aiLogs: [{ id: 'x', timestamp: 1, source: 'system' as const, text: 'old' }] as any },
			[['aiLogs', []]],
		],
		[
			'preserves activeTimeMs with fallback to 0',
			{ activeTimeMs: undefined as any },
			[['activeTimeMs', 0]],
		],
		[
			'preserves executionQueue with fallback to []',
			{ executionQueue: undefined as any },
			[['executionQueue', []]],
		],
		[
			'preserves filePreviewTabs with fallback to []',
			{ filePreviewTabs: undefined as any },
			[['filePreviewTabs', []]],
		],
		[
			'resets closedTabHistory to empty',
			{ closedTabHistory: [{ type: 'ai', id: 'old' }] as any },
			[['closedTabHistory', []]],
		],
	])('%s', async (_label, overrides, assertions) => {
		const restored = await runRestore(overrides);
		for (const [field, expected] of assertions) {
			expect(restored[field]).toEqual(expected);
		}
	});

	it('releases a message an older build held for a translation review', async () => {
		const queued = {
			id: 'q1',
			timestamp: 1,
			tabId: 'tab-1',
			type: 'message' as const,
			text: 'Continue',
			paused: true,
			translationHold: { provider: 'codex' as const, reason: 'unreadable '.repeat(80_000) },
		};
		const restored = await runRestore({ executionQueue: [queued] });
		const { translationHold: _hold, ...message } = queued;
		expect(restored.executionQueue).toEqual([{ ...message, paused: false }]);
	});

	it('preserves a limit pause so auto-resume re-attaches after restart', async () => {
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
		const restored = await runRestore({
			state: 'error' as any,
			agentError: limitError as any,
			agentErrorPaused: true,
			agentErrorTabId: 'tab-1',
		});

		expect(restored.state).toBe('error');
		expect(restored.agentErrorPaused).toBe(true);
		expect(restored.agentError).toEqual(limitError);
		expect(restored.agentErrorTabId).toBe('tab-1');
	});

	it('resets all tab states to idle', async () => {
		const restored = await runRestore({
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					state: 'busy',
					thinkingStartTime: 999,
					isGeneratingName: true,
				}),
				createMockAITab({
					id: 'tab-2',
					state: 'error',
					thinkingStartTime: 888,
					isGeneratingName: true,
				}),
			],
		});

		for (const tab of restored.aiTabs) {
			expect(tab.state).toBe('idle');
			expect(tab.thinkingStartTime).toBeUndefined();
			expect(tab.isGeneratingName).toBe(false);
		}
	});

	it('preserves shellLogs', async () => {
		const shellLogs = [
			{ id: 'log-1', timestamp: Date.now(), source: 'system' as const, text: 'cmd output' },
		];
		const restored = await runRestore({ shellLogs });
		expect(restored.shellLogs).toEqual(shellLogs);
	});

	it('builds unifiedTabOrder from aiTabs only when terminalTabs is missing', async () => {
		const restored = await runRestore({ unifiedTabOrder: undefined as any });
		expect(restored.unifiedTabOrder).toEqual([{ type: 'ai', id: 'tab-1' }]);
		expect(restored.terminalTabs).toHaveLength(0);
	});

	it('restores the stored closed-tab stack in stored form, dropping malformed entries', async () => {
		const restored = await runRestore({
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

		expect(restored.unifiedClosedTabHistory).toHaveLength(1);
		const [entry] = restored.unifiedClosedTabHistory;
		expect(entry.tab.id).toBe('closed-1');
		expect((entry.tab as { logs: unknown[] }).logs).toEqual([]);
		expect(entry.unifiedIndex).toBe(Number.MAX_SAFE_INTEGER);
	});

	it('starts with an empty closed-tab stack for a store written before it persisted', async () => {
		const session = createMockSession();
		delete (session as Partial<Session>).unifiedClosedTabHistory;
		const restored = await runRestore(session);
		expect(restored.unifiedClosedTabHistory).toEqual([]);
	});

	it('round-trips closed tabs through the store: capped, stripped, and reopenable', async () => {
		const closing = Array.from({ length: MAX_CLOSED_TAB_HISTORY + 3 }, (_, i) =>
			createMockAITab({
				id: `closed-${i}`,
				agentSessionId: `provider-${i}`,
				logs: [{ id: `log-${i}`, text: `turn ${i}`, source: 'user', timestamp: i }],
				createdAt: i,
			})
		);
		let session = createMockSession({
			aiTabs: [{ ...closing[0], id: 'keep', agentSessionId: 'provider-keep' }, ...closing],
			unifiedTabOrder: [
				{ type: 'ai', id: 'keep' },
				...closing.map((t) => ({ type: 'ai' as const, id: t.id })),
			],
			activeTabId: 'keep',
			unifiedClosedTabHistory: [],
		});
		for (const tab of closing) {
			const unifiedIndex = session.unifiedTabOrder.findIndex((ref) => ref.id === tab.id);
			const closed = closeTab(session, tab.id, false)!;
			session = addAiTabToUnifiedHistory(closed.session, closed.closedTab.tab, unifiedIndex);
		}
		expect(session.unifiedClosedTabHistory[0].tab.id).toBe(`closed-${closing.length - 1}`);
		expect((session.unifiedClosedTabHistory[0].tab as { logs: unknown[] }).logs).toHaveLength(1);

		const onDisk = JSON.parse(JSON.stringify(prepareSessionForPersistence(session))) as Session;
		expect(onDisk.unifiedClosedTabHistory).toHaveLength(MAX_CLOSED_TAB_HISTORY);
		expect(
			onDisk.unifiedClosedTabHistory.every((e) => (e.tab as { logs: unknown[] }).logs.length === 0)
		).toBe(true);
		expect(onDisk).not.toHaveProperty('closedTabHistory');

		const restored = await runRestore(onDisk);
		expect(restored.unifiedClosedTabHistory).toEqual(onDisk.unifiedClosedTabHistory);

		const reopened = reopenClosedTabWithTiling(restored)!;
		expect(reopened.tabType).toBe('ai');
		const tab = reopened.session.aiTabs.find((t) => t.id === reopened.tabId)!;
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
		const restored = await runRestore({
			isGitRepo: true,
			gitBranches: ['main', 'host-branch'],
			gitTags: ['v1.0'],
			gitRefsCacheTime: 1234,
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
		let restored!: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});

		expect(mockGitService.isRepo).not.toHaveBeenCalled();
		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();
		expect(restored.isGitRepo).toBe(true);
		expect(restored.gitBranches).toEqual(['persisted-main']);
		expect(restored.gitTags).toEqual(['v0.1']);

		useSessionStore.setState({ sessions: [restored] });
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
		let restored!: Session;
		await act(async () => {
			restored = await result.current.restoreSession(session);
		});
		useSessionStore.setState({ sessions: [restored] });

		await act(async () => {
			await result.current.fetchGitInfoInBackground(session.id, '/projects/myapp', undefined);
		});

		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions.find((s) => s.id === session.id)!.isGitRepo).toBe(
			false
		);
	});

	it.each<[string, Partial<Session>, boolean, string[] | undefined]>([
		[
			'uses persisted git info for remote SSH sessions (no sync fetch)',
			{
				sshRemoteId: 'remote-1',
				isGitRepo: true,
				gitBranches: ['main'],
				gitTags: ['v1.0'],
				gitRefsCacheTime: 12345,
			},
			true,
			['main'],
		],
		[
			'uses sessionSshRemoteConfig.remoteId as fallback SSH ID',
			{
				sshRemoteId: undefined,
				sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-2' } as any,
				isGitRepo: false,
			},
			false,
			undefined,
		],
	])('%s', async (_label, overrides, expectedIsGitRepo, expectedBranches) => {
		const restored = await runRestore(overrides);
		expect(mockGitService.isRepo).not.toHaveBeenCalled();
		expect(restored.isGitRepo).toBe(expectedIsGitRepo);
		if (expectedBranches) expect(restored.gitBranches).toEqual(expectedBranches);
	});
});

// ============================================================================
// restoreSession - Error handling
// ============================================================================

describe('restoreSession - Error handling', () => {
	it('returns idle session even when agent is unavailable (validated in background)', async () => {
		const restored = await runRestore();
		expect(restored.state).toBe('idle');
		expect(restored.aiPid).toBe(0);
		expect(restored.isLive).toBe(false);
	});

	it('falls back to persisted git info when git operations time out', async () => {
		vi.useFakeTimers();
		mockGitService.isRepo.mockImplementationOnce(() => new Promise(() => {}));
		const session = createMockSession({
			isGitRepo: true,
			gitBranches: ['persisted-branch'],
			gitTags: ['v-persisted'],
		});
		const { result } = renderHook(() => useSessionRestoration());

		let restored!: Session;
		const restorePromise = act(async () => {
			restored = await result.current.restoreSession(session);
		});

		await vi.advanceTimersByTimeAsync(6000);
		await restorePromise;

		expect(restored.isGitRepo).toBe(true);
		expect(restored.gitBranches).toEqual(['persisted-branch']);
		expect(restored.gitTags).toEqual(['v-persisted']);
		expect(restored.state).toBe('idle');
		vi.useRealTimers();
	});

	it('falls back to persisted git info when git operations throw', async () => {
		mockGitService.isRepo.mockRejectedValueOnce(new Error('ENOENT'));
		const restored = await runRestore({ isGitRepo: true, gitBranches: ['saved-branch'] });

		expect(restored.isGitRepo).toBe(true);
		expect(restored.gitBranches).toEqual(['saved-branch']);
		expect(restored.state).toBe('idle');
	});
});

// ============================================================================
// validateAgentInBackground
// ============================================================================

describe('validateAgentInBackground', () => {
	it('marks session as error when agent is not found', async () => {
		mockAgentsGet.mockResolvedValueOnce(null);
		mockGetAll.mockResolvedValueOnce([createMockSession({ id: 'validate-1' })]);
		await mountAndWait(100);

		const updated = useSessionStore.getState().sessions.find((s) => s.id === 'validate-1');
		expect(updated?.state).toBe('error');
		expect(updated?.aiPid).toBe(-1);
	});

	it.each([
		[
			'passes sshRemoteId to agents.get for SSH sessions',
			{ id: 'ssh-validate-1', sshRemoteId: 'my-remote' },
			'my-remote',
		],
		['passes undefined sshRemoteId for local sessions', { id: 'local-validate-1' }, undefined],
	])('%s', async (_label, overrides, expectedRemote) => {
		mockGetAll.mockResolvedValueOnce([createMockSession(overrides)]);
		await mountAndWait(100);
		expect(mockAgentsGet).toHaveBeenCalledWith('claude-code', expectedRemote);
	});

	it.each([
		[
			'does not mark session as error when agent is found',
			'valid-agent-1',
			() => mockAgentsGet.mockResolvedValue({ id: 'claude-code', name: 'Claude Code' } as never),
		],
		[
			'handles agents.get rejection gracefully',
			'ipc-fail-1',
			() => mockAgentsGet.mockRejectedValueOnce(new Error('IPC failure')),
		],
	])('%s', async (_label, id, setupMock) => {
		setupMock();
		mockGetAll.mockResolvedValueOnce([createMockSession({ id })]);
		await mountAndWait(100);

		expect(useSessionStore.getState().sessions.find((s) => s.id === id)?.state).toBe('idle');
	});
});

// ============================================================================
// fetchGitInfoInBackground
// ============================================================================

describe('fetchGitInfoInBackground', () => {
	async function mountWithSession(overrides: Partial<Session> = {}) {
		const { result } = await mountAndWait(50);
		useSessionStore.setState({ sessions: [createMockSession({ id: 's1', ...overrides })] } as any);
		mockGitService.isRepo.mockClear();
		mockGitService.getBranches.mockClear();
		mockGitService.getTags.mockClear();
		return result;
	}

	it('fetches git info and updates session in store', async () => {
		const result = await mountWithSession({ isGitRepo: false });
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
		const result = await mountWithSession();
		mockGitService.isRepo.mockRejectedValueOnce(new Error('SSH timeout'));
		await act(async () => {
			await result.current.fetchGitInfoInBackground('s1', '/remote/path', 'ssh-1');
		});

		expect(
			useSessionStore.getState().sessions.find((s) => s.id === 's1')?.sshConnectionFailed
		).toBe(true);
	});

	it('skips branches/tags when not a git repo', async () => {
		const result = await mountWithSession();
		mockGitService.isRepo.mockResolvedValueOnce(false);
		await act(async () => {
			await result.current.fetchGitInfoInBackground('s1', '/remote/path', 'ssh-1');
		});

		expect(mockGitService.getBranches).not.toHaveBeenCalled();
		expect(mockGitService.getTags).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions.find((s) => s.id === 's1')?.isGitRepo).toBe(false);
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
					? [makeBrowser({ id: 'closed-tab', url: 'https://example.invalid', title: 'Old page' })]
					: [
							makeTerminal({
								id: 'closed-tab',
								name: 'Old terminal',
								shellType: 'bash',
								cwd: '/project',
								createdAt: 1,
							}),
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

	it.each([
		['the tab a deep link names', 'tab-1', 'tab-1'],
		['the stored tab when the agent does not have the named one', 'other-tab', 'tab-2'],
	])('opens a browser client on %s (issue #2506)', async (_label, requested, expected) => {
		runtime.web = true;
		installLocalStorageMock();
		installSessionStorageMock();
		localStorage.setItem(WEB_ACTIVE_SESSION_STORAGE_KEY, 'web-agent');
		localStorage.setItem(WEB_REQUESTED_TAB_STORAGE_KEY, requested);
		const tab = createMockSession().aiTabs[0];
		mockGetBootstrap.mockResolvedValueOnce([
			createMockSession({ id: 'first-agent' }),
			createMockSession({
				id: 'web-agent',
				aiTabs: [tab, { ...tab, id: 'tab-2' }],
				activeTabId: 'tab-2',
				// The desktop shows a browser tab: the link has to win over that view too.
				browserTabs: [{ id: 'browser-1', url: 'https://example.com' } as BrowserTab],
				activeBrowserTabId: requested === 'tab-1' ? 'browser-1' : null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'tab-2' },
					{ type: 'browser', id: 'browser-1' },
				],
				deferredContent: { tabIds: ['tab-1', 'tab-2'], commands: true },
			}),
		]);
		mockGetDeferredContent.mockResolvedValue({
			logs: [],
			shellLogs: [],
			agentCommands: [],
			aiCommandHistory: [],
		});

		renderHook(() => useSessionRestoration());

		await vi.waitFor(() => expect(mockGetDeferredContent).toHaveBeenCalled(), { interval: 5 });
		const { activeSessionId, sessions } = useSessionStore.getState();
		const agent = sessions.find((s) => s.id === 'web-agent')!;
		expect(activeSessionId).toBe('web-agent');
		expect(agent.activeTabId).toBe(expected);
		expect(agent.activeBrowserTabId ?? null).toBeNull();
		// The conversation fetched first is the one on screen.
		expect(mockGetDeferredContent.mock.calls[0].slice(0, 2)).toEqual(['web-agent', expected]);
		// Used up: a reload must not pull the user back to the link's tab.
		expect(localStorage.getItem(WEB_REQUESTED_TAB_STORAGE_KEY)).toBeNull();
	});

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
		const original = createMockSession({ id: 'agent' });
		await bootWebClient([original]);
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
		await runAuthoritativeReconcile();
		const current = useSessionStore.getState().sessions[0];
		expect(current.aiTabs[0].logs).toEqual(canonical);
		expect(current.shellLogs).toEqual(canonical);
	});

	it('coalesces repeated process-probe recovery requests while the host read is stalled', async () => {
		const original = createMockSession({ id: 'stalled-host-agent' });
		const { getActiveProcesses } = await bootWebClient([original], { persistBootstrap: true });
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
				for (let request = 0; request < 12; request++)
					window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT));
			});
			expect(getActiveProcesses).toHaveBeenCalledTimes(1);
			expect(mockGetBootstrap).not.toHaveBeenCalled();
		} finally {
			await act(async () => resolveProcesses([]));
		}
		expect(getActiveProcesses).toHaveBeenCalledTimes(2);
		expect(mockGetBootstrap).toHaveBeenCalledTimes(2);
		expect(useSessionStore.getState().sessions[0]).toMatchObject({ state: 'busy', aiPid: 456 });
	});

	it('recovers a request arriving between loop completion and promise cleanup', async () => {
		const original = createMockSession({ id: 'microtask-agent' });
		const { getActiveProcesses } = await bootWebClient([original], { persistBootstrap: true });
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
			await Promise.resolve();
			await Promise.resolve();
			window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT));
		});
		expect(getActiveProcesses).toHaveBeenCalledTimes(2);
		expect(useSessionStore.getState().sessions[0]).toMatchObject({ state: 'busy', aiPid: 789 });
	});

	it('does not apply a stalled process reconciliation after the hook unmounts', async () => {
		const original = createMockSession({ id: 'unmounted-agent' });
		const { hook, getActiveProcesses } = await bootWebClient([original], {
			persistBootstrap: true,
		});
		let resolveProcesses!: (processes: unknown[]) => void;
		getActiveProcesses.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveProcesses = resolve;
				})
		);
		mockGetBootstrap.mockClear();
		await act(async () => window.dispatchEvent(new Event(WEB_BRIDGE_RECONCILE_EVENT)));
		hook.unmount();
		await act(async () =>
			resolveProcesses([
				{ sessionId: 'unmounted-agent-ai-tab-1', pid: 123, isTerminal: false, startTime: 10 },
			])
		);
		expect(useSessionStore.getState().sessions[0].state).toBe('idle');
		expect(mockGetBootstrap).not.toHaveBeenCalled();
	});

	it('does not overwrite authoritative recovery with an older stalled process reconciliation', async () => {
		const original = createMockSession({ id: 'recovered-agent' });
		const { getActiveProcesses } = await bootWebClient([original], { persistBootstrap: true });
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
		try {
			await runAuthoritativeReconcile();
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
		const idle = { state: 'idle' as const, busySource: undefined, thinkingStartTime: undefined };
		const selected = createMockSession({ id: 'selected', ...idle });
		selected.aiTabs = [
			{ ...selected.aiTabs[0], id: 'visible', ...idle },
			{ ...selected.aiTabs[0], id: 'inactive', ...idle },
		];
		selected.activeTabId = 'visible';
		const other = createMockSession({ id: 'other', ...idle });
		other.aiTabs = other.aiTabs.map((tab) => ({ ...tab, ...idle }));
		await bootWebClient([selected, other]);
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
		await runAuthoritativeReconcile();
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
			const original = createMockSession({ id: 'selected-during-recovery' });
			original.aiTabs = [original.aiTabs[0], { ...original.aiTabs[0], id: 'tab-2' }];
			original.unifiedTabOrder = original.aiTabs.map(({ id }) => ({ type: 'ai' as const, id }));
			const { getActiveProcesses } = await bootWebClient([original], { persistBootstrap: true });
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
			let work: Promise<void>[] = [];
			setBridgeState('restoring');
			try {
				act(() => {
					work = dispatchAuthoritativeReconcile();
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
					setBridgeState('connected');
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
		const original = createMockSession({ id: 'agent', name: 'Before reconnect' });
		await bootWebClient([original], { persistBootstrap: true });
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
		await act(async () => {
			const work = dispatchAuthoritativeReconcile();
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
			await bootWebClient([createMockSession({ id: 'reporting-agent' })], {
				persistBootstrap: true,
			});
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
		await bootWebClient([createMockSession({ id: 'settings-agent' })], { persistBootstrap: true });
		mockLoadAllSettings.mockClear();
		await runAuthoritativeReconcile();
		expect(mockLoadAllSettings).toHaveBeenCalledTimes(1);
	});

	it('reconciles stopped and paused Auto Run mirrors without claiming local runs', async () => {
		await bootWebClient([createMockSession({ state: 'idle' })], { persistBootstrap: true });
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
		await runAuthoritativeReconcile();
		const runs = useBatchStore.getState().batchRunStates;
		expect(runs.stopped).toBeUndefined();
		expect(runs.paused).toBeUndefined();
		expect(runs.active).toMatchObject({ mirrored: true, completedTasks: 3, errorPaused: true });
		expect(runs.local).toEqual(local);
	});

	it('reconciles host changes without discarding mounted client workflow state', async () => {
		const original = createMockSession({ id: 'kept' });
		await bootWebClient([original, createMockSession({ id: 'removed' })]);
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
			await runAuthoritativeReconcile();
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

	it('keeps the bytes of a preview this client had loaded when the host copy has none', async () => {
		const original = createMockSession({ id: 'kept' });
		await bootWebClient([original]);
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
					{ ...big, content: '', lastModified: 9 },
					{ ...moved, path: '/new.md', content: '', lastModified: 9 },
					{ ...small, content: 'fresh', lastModified: 9 },
				],
			},
		]);
		mockGroupsGetAll.mockResolvedValueOnce([]);
		await runAuthoritativeReconcile();

		const tabs = new Map(
			useSessionStore.getState().sessions[0].filePreviewTabs.map((tab) => [tab.id, tab])
		);
		expect(tabs.get('big')).toMatchObject({ content: 'loaded bytes', lastModified: 5 });
		expect(tabs.get('moved')).toMatchObject({ path: '/new.md', content: '', lastModified: 9 });
		expect(tabs.get('small')).toMatchObject({ content: 'fresh', lastModified: 9 });
	});

	it('skips a host session removed locally while recovered additions restore', async () => {
		const kept = createMockSession({ id: 'kept' });
		await bootWebClient([kept]);
		const added = createMockSession({ id: 'added' });
		mockGetBootstrap.mockResolvedValueOnce([kept, added]);
		let work: Promise<void>[] = [];
		act(() => {
			work = dispatchAuthoritativeReconcile();
		});
		await act(async () => {
			queueMicrotask(() => queueMicrotask(() => useSessionStore.getState().setSessions([])));
			await Promise.all(work);
		});
		expect(useSessionStore.getState().sessions.map((session) => session.id)).toEqual(['added']);
	});

	it.each([false, true])(
		'keeps the current workflow on unavailable recovery: owner offline %s',
		async (ownerOffline) => {
			await bootWebClient([createMockSession({ id: 'current' })], { mockProcess: false });
			const before = useSessionStore.getState().sessions;
			if (ownerOffline)
				mockGetBootstrap.mockResolvedValueOnce([
					{ ...before[0], deferredContent: { tabIds: [], ownerUnavailable: true } },
				]);
			else mockGetBootstrap.mockRejectedValueOnce(new Error('snapshot unavailable'));
			await act(async () => {
				const work = dispatchAuthoritativeReconcile();
				await expect(Promise.all(work)).rejects.toThrow(/snapshot unavailable/);
			});
			expect(useSessionStore.getState().sessions).toBe(before);
			expect(useSessionStore.getState().sessionsLoaded).toBe(true);
		}
	);

	it('retains visible conversation rows when recovery content fails, and recovers on the next attempt', async () => {
		const row = {
			id: 'retained-row',
			timestamp: 1,
			source: 'stdout' as const,
			text: 'current work',
		};
		const original = createMockSession({ id: 'agent' });
		original.aiTabs[0].logs = [row];
		await bootWebClient([original]);
		const fresh = {
			...original,
			aiTabs: original.aiTabs.map((tab) => ({ ...tab, logs: [] })),
			deferredContent: { tabIds: ['tab-1'] },
		};
		mockGetBootstrap.mockResolvedValue([fresh]);
		mockGetDeferredContent.mockRejectedValueOnce(
			new Error('Owning host renderer did not provide the current transcript')
		);
		await act(async () => {
			const work = dispatchAuthoritativeReconcile();
			await expect(Promise.all(work)).rejects.toThrow('Visible host conversation recovery failed');
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([row]);
		const canonical = [{ ...row, text: 'fresh host answer' }];
		mockGetDeferredContent.mockResolvedValueOnce({ logs: canonical });
		await runAuthoritativeReconcile();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(canonical);
	});

	it('ignores a conversation reply after the recovery attempt has been aborted', async () => {
		const row = {
			id: 'visible',
			timestamp: 1,
			source: 'stdout' as const,
			text: 'retained conversation',
		};
		const original = createMockSession({ id: 'agent' });
		original.aiTabs[0].logs = [row];
		await bootWebClient([original]);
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
		let work: Promise<void>[] = [];
		act(() => {
			work = dispatchAuthoritativeReconcile(controller.signal);
		});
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
		await runAuthoritativeReconcile();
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
		mockGetAll.mockResolvedValueOnce([createMockSession({ id: 'loaded-1' })]);
		await mountAndWait();

		expect(mockGetAll).toHaveBeenCalled();
		const sessions = useSessionStore.getState().sessions;
		expect(sessions).toHaveLength(1);
		expect(sessions[0].id).toBe('loaded-1');
	});

	it('loads groups from IPC on mount', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([{ id: 'g1', name: 'Group 1' }]);
		await mountAndWait();

		expect(mockGroupsGetAll).toHaveBeenCalled();
		expect(useSessionStore.getState().groups).toHaveLength(1);
	});

	it('repairs invalid persisted group parent relationships on load', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([
			{ id: 'company', name: 'Company', emoji: '📁', collapsed: false },
			{ id: 'project', name: 'Project', emoji: '📁', collapsed: false, parentGroupId: 'company' },
			{ id: 'orphan', name: 'Orphan', emoji: '📁', collapsed: false, parentGroupId: 'missing' },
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
		await mountAndWait();

		expect(mockGroupChatList).toHaveBeenCalled();
		expect(useGroupChatStore.getState().groupChats).toHaveLength(1);
	});

	it.each([
		['sets sessionsLoaded to true after loading', 'sessionsLoaded'],
		['sets initialLoadComplete to true after loading', 'initialLoadComplete'],
	] as const)('%s', async (_label, flag) => {
		mockGetAll.mockResolvedValueOnce([]);
		await mountAndWait();
		expect(useSessionStore.getState()[flag]).toBe(true);
	});

	it.each([
		[
			'sets activeSessionId to first session when current is invalid',
			'nonexistent',
			['real-1'],
			'',
			'real-1',
		],
		['restores persisted activeSessionId from disk', '', ['sess-1', 'sess-2'], 'sess-2', 'sess-2'],
		[
			'keeps activeSessionId when it matches a loaded session',
			'loaded-1',
			['loaded-1'],
			'',
			'loaded-1',
		],
	])('%s', async (_label, initialActiveId, sessionIds, persistedActiveId, expectedActiveId) => {
		useSessionStore.setState({ activeSessionId: initialActiveId } as any);
		mockGetAll.mockResolvedValueOnce(sessionIds.map((id) => createMockSession({ id })));
		if (persistedActiveId) {
			vi.mocked(window.maestro.sessions.getActiveSessionId).mockResolvedValueOnce(
				persistedActiveId as never
			);
		}
		await mountAndWait();
		expect(useSessionStore.getState().activeSessionId).toBe(expectedActiveId);
	});

	it('handles IPC failure gracefully (sets empty arrays)', async () => {
		mockGetAll.mockRejectedValueOnce(new Error('IPC dead'));
		await mountAndWait();

		const state = useSessionStore.getState();
		expect(state.sessions).toEqual([]);
		expect(state.groups).toEqual([]);
		expect(state.sessionsLoaded).toBe(true);
		expect(state.initialLoadComplete).toBe(true);
		expect(state.groupsLoaded).toBe(false);
		expect(state.sessionsReadOk).toBe(false);
	});

	describe('session registry load guard', () => {
		it.each([
			[
				'marks the registry read when sessions come back',
				() => mockGetAll.mockResolvedValueOnce([createMockSession({ id: 'loaded-1' })]),
				true,
			],
			[
				'marks the registry read when the user has no agents yet',
				() => mockGetAll.mockResolvedValueOnce([]),
				true,
			],
			[
				'leaves the registry unread when the sessions read fails',
				() => mockGetAll.mockRejectedValueOnce(new Error('sessions store unreadable')),
				false,
			],
		])('%s', async (_label, setupMock, expectedReadOk) => {
			setupMock();
			await mountAndWait();
			expect(useSessionStore.getState().sessionsReadOk).toBe(expectedReadOk);
			if (!expectedReadOk) expect(useSessionStore.getState().initialLoadComplete).toBe(true);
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

	describe('group registry load guard', () => {
		it.each([
			[
				'marks the registry loaded when groups come back',
				[],
				() =>
					mockGroupsGetAll.mockResolvedValueOnce([
						{ id: 'g1', name: 'Group 1', emoji: '', collapsed: false },
					]),
				true,
				1,
				0,
			],
			[
				'marks the registry loaded when the user genuinely has no groups',
				[],
				() => mockGroupsGetAll.mockResolvedValueOnce([]),
				true,
				0,
				0,
			],
			[
				'leaves the registry unloaded when the groups read fails',
				[],
				() => mockGroupsGetAll.mockRejectedValueOnce(new Error('groups store unreadable')),
				false,
				0,
				0,
			],
			[
				'keeps the agent list when the groups read fails',
				[createMockSession({ id: 'loaded-1' })],
				() => mockGroupsGetAll.mockRejectedValueOnce(new Error('groups store unreadable')),
				false,
				0,
				1,
			],
		])(
			'%s',
			async (
				_label,
				sessions,
				setupGroupsMock,
				expectedLoaded,
				expectedGroupsLen,
				expectedSessionsLen
			) => {
				mockGetAll.mockResolvedValueOnce(sessions);
				setupGroupsMock();
				await mountAndWait();

				const state = useSessionStore.getState();
				expect(state.groupsLoaded).toBe(expectedLoaded);
				expect(state.groups).toHaveLength(expectedGroupsLen);
				expect(state.sessions).toHaveLength(expectedSessionsLen);
				if (expectedSessionsLen > 0) expect(state.sessionsLoaded).toBe(true);
			}
		);
	});

	it('handles group chat load failure gracefully', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		mockGroupsGetAll.mockResolvedValueOnce([]);
		mockGroupChatList.mockRejectedValueOnce(new Error('GC fail'));
		await mountAndWait();

		expect(useGroupChatStore.getState().groupChats).toEqual([]);
		expect(useSessionStore.getState().sessionsLoaded).toBe(true);
	});

	it('restores session with terminal tabs correctly', async () => {
		mockGetAll.mockResolvedValueOnce([
			createMockSession({
				terminalTabs: [
					makeTerminal({
						id: 'tt-1',
						name: 'Dev Server',
						cwd: '/projects/app',
						startupCommand: 'npm run dev',
					}),
				],
				activeTerminalTabId: 'tt-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'terminal', id: 'tt-1' },
				],
			}),
		]);
		await mountAndWait();

		const sessions = useSessionStore.getState().sessions;
		expect(sessions).toHaveLength(1);
		expect(sessions[0].terminalTabs).toHaveLength(1);
		expect(sessions[0].terminalTabs[0]).toMatchObject({ id: 'tt-1', name: 'Dev Server' });
		expect(sessions[0].activeTerminalTabId).toBe('tt-1');
	});

	it('fires fetchGitInfoInBackground for SSH sessions after load', async () => {
		mockGetAll.mockResolvedValueOnce([
			createMockSession({ id: 'ssh-1', sshRemoteId: 'remote-1', cwd: '/remote/dir' }),
		]);
		mockGitService.isRepo.mockResolvedValue(true);
		await mountAndWait(100);

		const backgroundCall = mockGitService.isRepo.mock.calls.find((c: any[]) => c[1] === 'remote-1');
		expect(backgroundCall).toBeDefined();
	});

	it('runs loading effect only once per hook instance (ref guard)', async () => {
		mockGetAll.mockResolvedValue([]);
		const { rerender } = await mountAndWait();
		rerender();
		await act(async () => {
			await new Promise((r) => setTimeout(r, 50));
		});
		expect(mockGetAll).toHaveBeenCalledTimes(1);
	});

	it.each([
		['no saved sessions exist', []],
		['getAll returns null', null],
	])('sets empty sessions array when %s', async (_label, payload) => {
		mockGetAll.mockResolvedValueOnce(payload as never);
		await mountAndWait();
		expect(useSessionStore.getState().sessions).toEqual([]);
	});

	it('restores multiple sessions via Promise.all', async () => {
		mockGetAll.mockResolvedValueOnce([
			createMockSession({ id: 's1', cwd: '/a' }),
			createMockSession({ id: 's2', cwd: '/b' }),
		]);
		await mountAndWait();

		const sessions = useSessionStore.getState().sessions;
		expect(sessions.map((s) => s.id)).toEqual(['s1', 's2']);
		expect(sessions.every((s) => s.state === 'idle')).toBe(true);
	});

	it('prunes saved terminal scrollback down to open and snoozed terminal tabs', async () => {
		mockGetAll.mockResolvedValueOnce([
			createMockSession({
				id: 'agent-1',
				terminalTabs: [makeTerminal({ id: 'tt-open', cwd: '/a', createdAt: 1 })],
				snoozedTabs: [
					{
						type: 'terminal',
						tab: makeTerminal({ id: 'tt-snoozed', cwd: '/a', createdAt: 2 }),
						unifiedIndex: 1,
						snoozedAt: 3,
						wakeAt: 4,
					},
				] as any,
			}),
		]);
		await mountAndWait();

		expect(window.maestro.terminalScrollback.prune).toHaveBeenCalledWith([
			'agent-1-terminal-tt-open',
			'agent-1-terminal-tt-snoozed',
		]);
	});

	it('does not prune terminal scrollback from a web-desktop client (not the lifecycle owner)', async () => {
		await bootWebClient([createMockSession({ id: 'agent-1' })], { mockProcess: false });
		expect(mockGetBootstrap).toHaveBeenCalled();
		expect(window.maestro.terminalScrollback.prune).not.toHaveBeenCalled();
	});

	it('does not prune terminal scrollback when no sessions loaded', async () => {
		mockGetAll.mockResolvedValueOnce([]);
		await mountAndWait();
		expect(window.maestro.terminalScrollback.prune).not.toHaveBeenCalled();
	});
});

// ============================================================================
// restoreSession - Terminal tab persistence
// ============================================================================

describe('restoreSession - Terminal tab persistence', () => {
	it('preserves terminal tab metadata (name, shellType, cwd, createdAt) across restart', async () => {
		const createdAt = 1700000000000;
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({
					id: 'tt-1',
					name: 'My Dev Server',
					pid: 12345,
					cwd: '/projects/myapp',
					createdAt,
					startupCommand: 'npm run dev',
				}),
			],
			activeTerminalTabId: 'tt-1',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'terminal', id: 'tt-1' },
			],
		});

		const termTab = restored.terminalTabs.find((t) => t.id === 'tt-1');
		expect(termTab).toMatchObject({
			name: 'My Dev Server',
			shellType: 'zsh',
			cwd: '/projects/myapp',
			createdAt,
		});
	});

	it.each([
		[
			'busy',
			{
				shellType: 'bash',
				pid: 9999,
				state: 'busy' as const,
				exitCode: 1,
				startupCommand: 'npm run dev',
			},
		],
		['exited', { pid: 200, state: 'exited' as const, exitCode: 1, startupCommand: 'npm run dev' }],
	])(
		'resets %s terminal tab runtime state (pid, state, exitCode) on restore',
		async (_label, tabOverrides) => {
			const restored = await runRestore({
				terminalTabs: [makeTerminal(tabOverrides)],
				activeTerminalTabId: 'tt-1',
			});
			const termTab = restored.terminalTabs[0];
			expect(termTab.pid).toBe(0);
			expect(termTab.state).toBe('idle');
			expect(termTab.exitCode).toBeUndefined();
		}
	);

	it.each([
		['preserves activeTerminalTabId across restart', 'tt-active', 'tt-active', 'tt-active'],
		['sets activeTerminalTabId to null when undefined', 'tt-1', undefined, null],
	])('%s', async (_label, tabId, activeTerminalTabId, expectedActive) => {
		const restored = await runRestore({
			terminalTabs: [makeTerminal({ id: tabId, startupCommand: 'npm run dev' })],
			activeTerminalTabId: activeTerminalTabId as any,
		});
		expect(restored.activeTerminalTabId).toBe(expectedActive);
	});

	it.each([
		['empty', []],
		['missing (migration)', undefined as any],
	])(
		'does NOT create a default terminal tab when terminalTabs is %s',
		async (_label, terminalTabs) => {
			const restored = await runRestore({ terminalTabs, activeTerminalTabId: null });
			expect(restored.terminalTabs).toHaveLength(0);
			expect(restored.activeTerminalTabId).toBeNull();
		}
	);

	it('preserves existing unifiedTabOrder without adding a terminal ref when migrating empty terminalTabs', async () => {
		const restored = await runRestore({
			terminalTabs: [],
			activeTerminalTabId: null,
			unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		});
		expect(restored.unifiedTabOrder.find((r) => r.type === 'terminal')).toBeUndefined();
		expect(restored.unifiedTabOrder.find((r) => r.type === 'ai')).toBeDefined();
	});

	it('preserves multiple terminal tabs with all metadata intact', async () => {
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({
					id: 'tt-1',
					name: 'Backend',
					pid: 100,
					cwd: '/projects/backend',
					createdAt: 1000000,
					startupCommand: 'npm run backend',
				}),
				makeTerminal({
					id: 'tt-2',
					name: 'Frontend',
					shellType: 'bash',
					pid: 200,
					cwd: '/projects/frontend',
					createdAt: 2000000,
					state: 'exited',
					exitCode: 1,
					startupCommand: 'npm run frontend',
				}),
			],
			activeTerminalTabId: 'tt-1',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'terminal', id: 'tt-1' },
				{ type: 'terminal', id: 'tt-2' },
			],
		});

		expect(restored.terminalTabs).toHaveLength(2);
		expect(restored.terminalTabs.find((t) => t.id === 'tt-1')).toMatchObject({
			name: 'Backend',
			cwd: '/projects/backend',
			pid: 0,
		});
		const tab2 = restored.terminalTabs.find((t) => t.id === 'tt-2')!;
		expect(tab2).toMatchObject({ name: 'Frontend', state: 'idle' });
		expect(tab2.exitCode).toBeUndefined();
	});

	it('preserves scrollTop and searchQuery on terminal tabs', async () => {
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({ scrollTop: 2000, searchQuery: 'webpack', startupCommand: 'npm run dev' }),
			],
			activeTerminalTabId: null,
		});
		expect(restored.terminalTabs[0]).toMatchObject({ scrollTop: 2000, searchQuery: 'webpack' });
	});

	it('keeps terminal tabs without a startup command on restart', async () => {
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({ id: 'tt-plain', name: 'Scratch', pid: 4242, state: 'exited', exitCode: 1 }),
			],
			activeTerminalTabId: 'tt-plain',
		});

		expect(restored.terminalTabs).toHaveLength(1);
		expect(restored.terminalTabs[0]).toMatchObject({
			id: 'tt-plain',
			pid: 0,
			state: 'idle',
			exitCode: undefined,
		});
		expect(restored.activeTerminalTabId).toBe('tt-plain');
	});

	it('keeps both startup-command and plain terminals in the unified order', async () => {
		const restored = await runRestore({
			terminalTabs: [
				makeTerminal({
					id: 'tt-keep',
					name: 'Dev Server',
					cwd: '/projects/app',
					createdAt: 1000,
					startupCommand: 'npm run dev',
				}),
				makeTerminal({ id: 'tt-plain', name: 'Scratch', cwd: '/projects/app', createdAt: 2000 }),
			],
			activeTerminalTabId: 'tt-plain',
			inputMode: 'terminal',
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'terminal', id: 'tt-keep' },
				{ type: 'terminal', id: 'tt-plain' },
			],
		});

		expect(restored.terminalTabs.map((t) => t.id)).toEqual(['tt-keep', 'tt-plain']);
		expect(restored.unifiedTabOrder.filter((r) => r.type === 'terminal')).toEqual([
			{ type: 'terminal', id: 'tt-keep' },
			{ type: 'terminal', id: 'tt-plain' },
		]);
		expect(restored.activeTerminalTabId).toBe('tt-plain');
		expect(restored.inputMode).toBe('terminal');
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
				setBridgeState('reconnecting');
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
				const recovery = await runAuthoritativeReconcile();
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
				await act(async () => setBridgeState('connected', true));
				expect(save).toHaveBeenCalledTimes(writesBeforeReconnect + 1);
				expect(host).toMatchObject({
					name: expectedName,
					cwd: '/host-progressed',
					bookmarked: true,
				});
				expect(view.result.current.persistence.isPending).toBe(false);
				await act(async () => setBridgeState('connected', true));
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
			setBridgeState('reconnecting');
			mockGetBootstrap.mockResolvedValue([
				kept,
				removed,
				createMockSession({ id: 'late-host-addition' }),
			]);
			await act(async () => {
				const work = dispatchAuthoritativeReconcile();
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
			await act(async () => setBridgeState('connected', true));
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
			setBridgeState('reconnecting');
			mockGetBootstrap.mockResolvedValue([
				{ ...original, name: 'B', deferredContent: { tabIds: ['tab-1'] } },
			]);
			mockGetDeferredContent.mockRejectedValueOnce(new Error('Temporary conversation failure'));
			await act(async () => {
				const work = dispatchAuthoritativeReconcile();
				await expect(Promise.all(work)).rejects.toThrow(
					'Visible host conversation recovery failed'
				);
			});
			expect(useSessionStore.getState().sessions[0].name).toBe('B');
			expect(save).not.toHaveBeenCalled();
			mockGetBootstrap.mockResolvedValue([
				{ ...original, name: 'A', cwd: '/host-progressed', deferredContent: { tabIds: ['tab-1'] } },
			]);
			mockGetDeferredContent.mockResolvedValueOnce({ logs: [] });
			await runAuthoritativeReconcile();
			expect(useSessionStore.getState().sessions[0]).toMatchObject({
				name: 'A',
				cwd: '/host-progressed',
			});
			expect(save).not.toHaveBeenCalled();
		} finally {
			view.unmount();
		}
	});

	it('clears persisted filePreviewTab isLoading, loadRequestId, and loadError on restore so evicted tabs can reload', async () => {
		const stuckEvictedTab = {
			id: 'file-stuck',
			path: '/repo/doc.md',
			name: 'doc',
			extension: '.md',
			content: '',
			contentEvicted: true,
			isLoading: true,
			loadRequestId: 'req-stale',
			loadError: 'Previous crash error',
			scrollTop: 0,
			searchQuery: '',
			editMode: false,
			lastModified: 0,
			createdAt: 1,
		};
		const restored = await runRestore({
			id: 'restore-evicted-file',
			filePreviewTabs: [stuckEvictedTab],
			activeFileTabId: 'file-stuck',
		});
		const restoredTab = restored.filePreviewTabs.find((t) => t.id === 'file-stuck');
		expect(restoredTab).toBeDefined();
		expect(restoredTab?.contentEvicted).toBe(true);
		expect(restoredTab?.isLoading).toBeUndefined();
		expect(restoredTab?.loadRequestId).toBeUndefined();
		expect(restoredTab?.loadError).toBeUndefined();
	});

	it('refreshes expired maestro-media:// image URLs inside snoozed file tabs and snoozed groups on restore', async () => {
		const readFileMock = vi
			.fn()
			.mockResolvedValueOnce('maestro-media://stream/fresh1/2f66696c65732f612e706e67')
			.mockResolvedValueOnce('maestro-media://stream/fresh2/2f66696c65732f622e706e67');
		(window as any).maestro = {
			...(window as any).maestro,
			fs: { ...((window as any).maestro?.fs ?? {}), readFile: readFileMock },
		};

		const snoozedStandaloneImage = makeFile({
			id: 'snoozed-img-1',
			path: '/files/a.png',
			name: 'a',
			extension: '.png',
			content: 'maestro-media://stream/stale1/2f66696c65732f612e706e67',
		});
		const snoozedGroupImage = makeFile({
			id: 'snoozed-img-2',
			path: '/files/b.png',
			name: 'b',
			extension: '.png',
			content: 'maestro-media://stream/stale2/2f66696c65732f622e706e67',
		});

		const restored = await runRestore({
			id: 'restore-snoozed-images',
			snoozedTabs: [
				{
					type: 'file',
					id: 'snz-1',
					tab: snoozedStandaloneImage,
					unifiedIndex: 0,
					snoozedAt: 10,
					wakeAt: 20,
				},
				{
					type: 'group',
					id: 'snz-grp-1',
					group: {
						id: 'grp-1',
						name: 'Images',
						layout: {
							kind: 'leaf',
							id: 'leaf-1',
							tab: { type: 'file', id: 'snoozed-img-2' },
						},
						focusedPaneId: 'leaf-1',
						createdAt: 1,
					},
					members: [{ type: 'file', tab: snoozedGroupImage }],
					unifiedIndex: 1,
					snoozedAt: 10,
					wakeAt: 20,
				},
			],
		});

		const first = restored.snoozedTabs?.[0];
		expect(first?.type).toBe('file');
		if (first?.type === 'file') {
			expect(first.tab.content).toBe('maestro-media://stream/fresh1/2f66696c65732f612e706e67');
		}
		const second = restored.snoozedTabs?.[1];
		expect(second?.type).toBe('group');
		if (second?.type === 'group') {
			expect(second.members[0].type).toBe('file');
			if (second.members[0].type === 'file') {
				expect(second.members[0].tab.content).toBe(
					'maestro-media://stream/fresh2/2f66696c65732f622e706e67'
				);
			}
		}
	});
});
