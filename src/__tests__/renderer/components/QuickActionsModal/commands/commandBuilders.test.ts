import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useGroupChatStore } from '../../../../../renderer/stores/groupChatStore';
import {
	AGENT_MODES,
	createMockSession,
	createModeSession,
	type AgentMode,
} from '../../../../helpers/mockSession';
import { buildAgentPanelCommands } from '../../../../../renderer/components/QuickActionsModal/commands/agentPanelCommands';
import { buildAgentSwitcherCommands } from '../../../../../renderer/components/QuickActionsModal/commands/agentSwitcherCommands';
import { buildActiveTabContextCommands } from '../../../../../renderer/components/QuickActionsModal/commands/contextCommands';
import { buildDebugCommands } from '../../../../../renderer/components/QuickActionsModal/commands/debugCommands';
import {
	buildDelegationGraphCommands,
	delegationGraphGroupCommandId,
} from '../../../../../renderer/components/QuickActionsModal/commands/delegationGraphCommands';
import { buildFeatureCommands } from '../../../../../renderer/components/QuickActionsModal/commands/featureCommands';
import { buildGitWorktreeCommands } from '../../../../../renderer/components/QuickActionsModal/commands/gitWorktreeCommands';
import {
	buildGroupChatCommands,
	buildGroupChatJumpCommands,
	buildGroupChatSwitcherCommands,
} from '../../../../../renderer/components/QuickActionsModal/commands/groupChatCommands';
import { buildMoveToGroupCommands } from '../../../../../renderer/components/QuickActionsModal/commands/moveToGroupCommands';
import { buildNavigationCommands } from '../../../../../renderer/components/QuickActionsModal/commands/navigationCommands';
import { buildRightPanelCommands } from '../../../../../renderer/components/QuickActionsModal/commands/rightPanelCommands';
import { buildSearchCommands } from '../../../../../renderer/components/QuickActionsModal/commands/searchCommands';
import {
	buildSessionJumpCommands,
	buildSessionManagementCommands,
} from '../../../../../renderer/components/QuickActionsModal/commands/sessionCommands';
import {
	buildNewTabCommands,
	buildTabCommands,
} from '../../../../../renderer/components/QuickActionsModal/commands/tabCommands';
import { buildTabGroupCommands } from '../../../../../renderer/components/QuickActionsModal/commands/tabGroupCommands';
import { buildSupportCommands } from '../../../../../renderer/components/QuickActionsModal/commands/supportCommands';
import { filterAndSortQuickActions } from '../../../../../renderer/components/QuickActionsModal/utils/quickActionSorting';
import { createGroupFromTabRefs } from '../../../../../renderer/utils/panelLayout';
import { createMockAITab } from '../../../../helpers/mockTab';
import { useAuthOutageStore } from '../../../../../renderer/stores/authOutageStore';
import { useModalStore } from '../../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { useTabStore } from '../../../../../renderer/stores/tabStore';
import { HOLD_SEND_EVENT } from '../../../../../renderer/hooks/input/useInputKeyDown';
import { openFolderInFileManager } from '../../../../../renderer/services/fileActions';

vi.mock('../../../../../renderer/services/fileActions', () => ({
	openFolderInFileManager: vi.fn(),
}));

// Whether this client can reach the host's file manager (false on the web interface).
const hostShell = vi.hoisted(() => ({ available: true }));
vi.mock('../../../../../renderer/services/hostShell', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/services/hostShell')>()),
	hostShellAvailable: () => hostShell.available,
}));

const runtimeMocks = vi.hoisted(() => ({ isWebDesktop: vi.fn(() => false) }));
vi.mock('../../../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<object>()),
	...runtimeMocks,
}));

const noop = () => {};
const setSessions = vi.fn();
const close = vi.fn();

describe('QuickActions command builders', () => {
	it('builds session jump and management commands', () => {
		const session = createMockSession({ id: 's1', name: 'Atlas', bookmarked: true });
		const jump = buildSessionJumpCommands({
			sessions: [session],
			setActiveSessionId: vi.fn(),
			revealJumpTarget: vi.fn(),
		});
		expect(jump[0]).toMatchObject({ id: 'jump-s1', label: 'Jump to: Atlas' });

		const management = buildSessionManagementCommands({
			activeSession: session,
			activeSessionId: 's1',
			sessions: [session],
			setSessions,
			setQuickActionOpen: close,
			setRenameInstanceModalOpen: vi.fn(),
			setRenameInstanceValue: vi.fn(),
			deleteSession: vi.fn(),
			openClearBookmarksConfirm: vi.fn(),
		});
		expect(management.map((a) => a.id)).toContain('toggleBookmark');
		expect(management.map((a) => a.id)).toContain('clearAllBookmarks');

		// Export opens the Export Agent modal on the active agent; Import uses its group.
		management.find((a) => a.id === 'exportAgent')!.action();
		expect(useModalStore.getState().getData('agentExport')).toEqual({ sessionId: 's1' });
		management.find((a) => a.id === 'importAgent')!.action();
		expect(useModalStore.getState().isOpen('agentImport')).toBe(true);
	});

	it('offers no Export Agent for a terminal agent', () => {
		const terminal = createMockSession({ id: 't1', name: 'Shell', toolType: 'terminal' });
		const management = buildSessionManagementCommands({
			activeSession: terminal,
			activeSessionId: 't1',
			sessions: [terminal],
			setSessions,
			setQuickActionOpen: close,
			setRenameInstanceModalOpen: vi.fn(),
			setRenameInstanceValue: vi.fn(),
			deleteSession: vi.fn(),
			openClearBookmarksConfirm: vi.fn(),
		});
		expect(management.map((a) => a.id)).not.toContain('exportAgent');
		expect(management.map((a) => a.id)).toContain('importAgent');
	});

	describe('Re-authenticate Provider', () => {
		const reauthCommands = (session: ReturnType<typeof createMockSession>) => {
			useSessionStore.setState({ sessions: [session] } as never);
			return buildSessionManagementCommands({
				activeSession: session,
				activeSessionId: session.id,
				sessions: [session],
				setSessions,
				setQuickActionOpen: close,
				setRenameInstanceModalOpen: vi.fn(),
				setRenameInstanceValue: vi.fn(),
				deleteSession: vi.fn(),
				openClearBookmarksConfirm: vi.fn(),
			}).filter((a) => a.id.startsWith('reauthenticate'));
		};
		const signedInProvider = () => {
			const { providerKey } = useModalStore.getState().getData('reauth')!;
			return useAuthOutageStore.getState().outages[providerKey].toolType;
		};

		beforeEach(() => useAuthOutageStore.setState({ outages: {} }));

		it('offers one entry while the active tab is on the agent default', () => {
			const commands = reauthCommands(
				createMockSession({
					id: 's1',
					name: 'Atlas',
					toolType: 'claude-code',
					activeTabId: 't1',
					// Another tab on another provider does not matter; the active one decides.
					aiTabs: [
						createMockAITab({ id: 't1' }),
						createMockAITab({ id: 't2', tabProvider: 'codex' }),
					],
				})
			);
			expect(commands.map((a) => a.label)).toEqual(['Re-authenticate Provider: Claude Code']);
		});

		it('signs in the active tab provider first and keeps the default reachable', () => {
			const commands = reauthCommands(
				createMockSession({
					id: 's1',
					name: 'Atlas',
					toolType: 'claude-code',
					activeTabId: 't1',
					aiTabs: [createMockAITab({ id: 't1', tabProvider: 'codex' })],
				})
			);
			// Through the palette's own sort, so Enter lands on the tab's provider.
			expect(filterAndSortQuickActions(commands, 'auth', 'main').map((a) => a.label)).toEqual([
				'Re-authenticate Provider: Codex',
				"Re-authenticate the Agent's Default Provider: Claude Code",
			]);

			commands.find((a) => a.id === 'reauthenticateProvider')!.action();
			expect(signedInProvider()).toBe('codex');
			commands.find((a) => a.id === 'reauthenticateDefaultProvider')!.action();
			expect(signedInProvider()).toBe('claude-code');
		});

		it('is found by the words people type for a login', () => {
			const commands = reauthCommands(createMockSession({ id: 's1', toolType: 'claude-code' }));
			for (const search of ['login', 'log in', 'sign in', 'refresh', 'session', 'auth']) {
				expect(filterAndSortQuickActions(commands, search, 'main'), search).toHaveLength(1);
			}
		});

		it('is hidden for an agent with no login of its own', () => {
			expect(reauthCommands(createMockSession({ id: 's1', toolType: 'terminal' }))).toEqual([]);
		});
	});

	it('offers the Show/Hide Hidden Groups toggle only while a group is hidden', () => {
		const build = (groups: any[], showHiddenGroups: boolean, setShowHiddenGroups = vi.fn()) =>
			buildAgentPanelCommands({
				activeSession: undefined,
				groups,
				sessions: [],
				setGroups: vi.fn(),
				setSessions,
				setQuickActionOpen: close,
				setRenameGroupModalOpen: vi.fn(),
				setRenameGroupId: vi.fn(),
				setRenameGroupValue: vi.fn(),
				setRenameGroupEmoji: vi.fn(),
				setRenameGroupIcon: vi.fn(),
				setRenameGroupColor: vi.fn(),
				setCreateGroupModalOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				setActiveRightTab: vi.fn(),
				setMode: vi.fn(),
				resetSelectionToFirst: vi.fn(),
				ungroupedCollapsed: false,
				setUngroupedCollapsed: vi.fn(),
				bookmarksCollapsed: false,
				setBookmarksCollapsed: vi.fn(),
				groupChatsExpanded: true,
				setGroupChatsExpanded: vi.fn(),
				showHiddenGroups,
				setShowHiddenGroups,
			}).find((a) => a.id === 'toggleHiddenGroups');

		expect(build([{ id: 'g1', name: 'G', emoji: 'G', collapsed: false }], false)).toBeUndefined();

		const hiddenGroups = [
			{ id: 'g1', name: 'G1', emoji: 'G', collapsed: false, hidden: true },
			{ id: 'g2', name: 'G2', emoji: 'G', collapsed: false, hidden: true },
			{ id: 'g3', name: 'G3', emoji: 'G', collapsed: false },
		];
		const setShow = vi.fn();
		const show = build(hiddenGroups, false, setShow);
		expect(show?.label).toBe('Show Hidden Groups (2)');
		show?.action();
		expect(setShow).toHaveBeenCalledWith(true);

		const setHide = vi.fn();
		const hide = build(hiddenGroups, true, setHide);
		expect(hide?.label).toBe('Hide Hidden Groups (2)');
		hide?.action();
		expect(setHide).toHaveBeenCalledWith(false);
	});

	it('builds agent panel, move-to-group, switcher, and group-chat commands', () => {
		const session = createMockSession({
			id: 's1',
			name: 'Atlas',
			state: 'busy',
			fileTree: [{ name: 'src', path: '/src', type: 'folder', children: [] }] as any,
		});
		expect(
			buildAgentPanelCommands({
				activeSession: session,
				groups: [{ id: 'g1', name: 'Group', emoji: 'G', collapsed: true }],
				sessions: [session],
				setGroups: vi.fn(),
				setSessions,
				setQuickActionOpen: close,
				setRenameGroupModalOpen: vi.fn(),
				setRenameGroupId: vi.fn(),
				setRenameGroupValue: vi.fn(),
				setRenameGroupEmoji: vi.fn(),
				setRenameGroupIcon: vi.fn(),
				setRenameGroupColor: vi.fn(),
				setCreateGroupModalOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				setActiveRightTab: vi.fn(),
				setMode: vi.fn(),
				resetSelectionToFirst: vi.fn(),
				ungroupedCollapsed: false,
				setUngroupedCollapsed: vi.fn(),
				bookmarksCollapsed: false,
				setBookmarksCollapsed: vi.fn(),
				groupChatsExpanded: true,
				setGroupChatsExpanded: vi.fn(),
				showHiddenGroups: false,
				setShowHiddenGroups: vi.fn(),
			}).map((a) => a.id)
		).toContain('expandAllFolders');

		expect(
			buildMoveToGroupCommands({
				initialMode: 'main',
				groups: [{ id: 'g1', name: 'Group', emoji: 'G', collapsed: false }],
				handleMoveToGroup: vi.fn(),
				handleCreateGroup: vi.fn(),
				setMode: vi.fn(),
				resetSelectionToFirst: vi.fn(),
			}).map((a) => a.id)
		).toEqual(['back', 'no-group', 'group-g1', 'create-new']);

		expect(
			buildAgentSwitcherCommands({
				sessions: [session],
				activeBatchSessionIds: ['s1'],
				setActiveSessionId: vi.fn(),
				revealJumpTarget: vi.fn(),
			})[0]
		).toMatchObject({ label: 'Atlas', isRunningAgent: true, isInBatch: true });

		expect(
			buildAgentSwitcherCommands({
				sessions: [session],
				activeBatchSessionIds: ['s1'],
				batchRunStates: {
					s1: {
						totalTasksAcrossAllDocs: 3,
						completedTasksAcrossAllDocs: 1,
						totalTasks: 0,
						completedTasks: 0,
					},
				},
				setActiveSessionId: vi.fn(),
				revealJumpTarget: vi.fn(),
			})[0].autoRunProgress
		).toEqual({ percent: 33, goalMode: false });

		// A paused run is not in the active list, so it gets no progress either.
		expect(
			buildAgentSwitcherCommands({
				sessions: [session],
				activeBatchSessionIds: [],
				batchRunStates: {
					s1: {
						totalTasksAcrossAllDocs: 3,
						completedTasksAcrossAllDocs: 1,
						totalTasks: 0,
						completedTasks: 0,
					},
				},
				setActiveSessionId: vi.fn(),
				revealJumpTarget: vi.fn(),
			})[0].autoRunProgress
		).toBeUndefined();

		expect(
			buildGroupChatJumpCommands({
				groupChats: [{ id: 'chat1', name: 'Squad', participants: ['s1', 's2'] } as any],
				onOpenGroupChat: vi.fn(),
				setQuickActionOpen: close,
			})[0].subtext
		).toBe('2 participants');
		expect(
			buildGroupChatCommands({
				sessions: [session, createMockSession({ id: 's2', toolType: 'codex' })],
				activeGroupChatId: 'chat1',
				groupChats: [{ id: 'chat1', name: 'Squad', participants: [] } as any],
				onNewGroupChat: vi.fn(),
				onCloseGroupChat: vi.fn(),
				onDeleteGroupChat: vi.fn(),
				setQuickActionOpen: close,
			}).map((a) => a.id)
		).toEqual([
			'newGroupChat',
			'closeGroupChat',
			'toggleGroupChatModeratorOnly',
			'toggleGroupChatUnread',
			'deleteGroupChat',
		]);
	});

	it('jumps a running agent to its busy tab, reopening one closed mid-turn', () => {
		const session = createMockSession({
			id: 's1',
			name: 'Atlas',
			state: 'busy',
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			activeTabId: 'tab-1',
			unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
			orphanedThinkingTabs: [createMockAITab({ id: 'orphan-1', name: 'Deploy', state: 'busy' })],
		});
		useSessionStore.setState({ sessions: [session] } as any);
		const setActiveSessionId = vi.fn();
		const revealJumpTarget = vi.fn();

		const [command] = buildAgentSwitcherCommands({
			sessions: [session],
			activeBatchSessionIds: [],
			setActiveSessionId,
			revealJumpTarget,
		});
		expect(command.runningInfo?.busyTabName).toBe('Deploy');

		command.action();

		const updated = useSessionStore.getState().sessions[0];
		expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		expect(updated.activeTabId).toBe('orphan-1');
		expect(updated.aiTabs.map((t) => t.id)).toEqual(['tab-1', 'orphan-1']);
		expect(updated.orphanedThinkingTabs).toBeUndefined();

		// The main-mode "Jump to:" entry lands on the same tab.
		useSessionStore.setState({ sessions: [session] } as any);
		buildSessionJumpCommands({
			sessions: [session],
			setActiveSessionId,
			revealJumpTarget,
		})[0].action();
		expect(useSessionStore.getState().sessions[0].activeTabId).toBe('orphan-1');
	});

	it('lists only running group chats in the agent switcher, bucketed live', () => {
		const chats = [
			{ id: 'chat1', name: 'Squad', participants: [] },
			{ id: 'chat2', name: 'Idle Room', participants: [] },
		] as any;
		const onOpenGroupChat = vi.fn();
		const commands = buildGroupChatSwitcherCommands({
			groupChats: chats,
			busySnapshot: {
				activeGroupChatId: 'chat1',
				groupChatState: 'moderator-thinking',
			},
			onOpenGroupChat,
		});

		expect(commands).toHaveLength(1);
		expect(commands[0]).toMatchObject({
			id: 'jump-groupchat-chat1',
			label: 'Group Chat: Squad',
			isRunningAgent: true,
			runningInfo: { state: 'busy', statusLabel: 'Moderator thinking', queueCount: 0 },
		});

		commands[0].action();
		expect(onOpenGroupChat).toHaveBeenCalledWith('chat1');
	});

	it('builds navigation, tab, context, right-panel, and search commands', async () => {
		const session = createMockSession({
			id: 's1',
			name: 'Atlas',
			activeTabId: 'tab-1',
			aiTabs: [
				{ id: 'tab-1', name: 'Tab', logs: [{ id: 'l1' }], agentSessionId: 'provider-1' },
			] as any,
			unifiedTabOrder: [
				{ type: 'ai', id: 'tab-1' },
				{ type: 'file', id: 'file-1' },
			],
		});

		expect(
			buildNavigationCommands({
				activeSession: session,
				activeSessionId: 's1',
				setQuickActionOpen: close,
				setLeftSidebarOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				addNewSession: vi.fn(),
				deleteSession: vi.fn(),
				getOpenInLabel: () => 'Open',
				platform: 'darwin',
				onGoToNextUnread: vi.fn(),
				onGoToPreviousUnread: vi.fn(),
				shortcuts: {},
			}).map((a) => a.id)
		).toEqual(
			expect.arrayContaining(['nextUnreadTab', 'previousUnreadTab', 'openWorkingDirectory'])
		);

		// No host file manager to open (the web interface): no command.
		hostShell.available = false;
		expect(
			buildNavigationCommands({
				activeSession: session,
				activeSessionId: 's1',
				setQuickActionOpen: close,
				setLeftSidebarOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				addNewSession: vi.fn(),
				deleteSession: vi.fn(),
				getOpenInLabel: () => 'Open',
				platform: 'darwin',
				onGoToNextUnread: vi.fn(),
				onGoToPreviousUnread: vi.fn(),
				shortcuts: {},
			}).map((a) => a.id)
		).not.toContain('openWorkingDirectory');
		hostShell.available = true;

		expect(
			buildNewTabCommands({
				activeSession: session,
				onNewTab: vi.fn(),
				setQuickActionOpen: close,
			}).map((a) => a.id)
		).toEqual(['newAiChat']);
		expect(
			buildTabCommands({
				activeSession: session,
				isAiMode: true,
				activeTabInfo: {
					isTerminalMode: false,
					hasActiveTab: true,
					activeUnifiedIndex: 0,
					unifiedTabCount: 2,
					activeTabType: 'ai',
				},
				enterToSendAI: true,
				onRenameTab: vi.fn(),
				onCloseOtherTabs: vi.fn(),
				setQuickActionOpen: close,
				shortcuts: {},
				toggleInputMode: vi.fn(),
			}).map((a) => a.id)
		).toContain('closeOtherTabs');

		const copied: string[] = [];
		const context = buildActiveTabContextCommands({
			activeSession: session,
			activeSessionId: 's1',
			activeTabType: 'ai',
			ghCliAvailable: true,
			setSessions,
			setQuickActionOpen: close,
			safeClipboardWrite: async (text) => {
				copied.push(text);
				return true;
			},
			flashCopiedToClipboard: vi.fn(),
			onCopyTabContext: vi.fn(),
			onExportTabHtml: vi.fn(),
			onPublishTabGist: vi.fn(),
		});
		await context.find((a) => a.id === 'copySessionId')!.action();
		expect(copied).toContain('provider-1');

		expect(
			buildRightPanelCommands({
				autoRunDisabled: false,
				autoRunSelectedDocument: 'todo.md',
				autoRunCompletedTaskCount: 1,
				setRightPanelOpen: vi.fn(),
				setActiveRightTab: vi.fn(),
				setQuickActionOpen: close,
				onAutoRunResetTasks: vi.fn(),
				shortcuts: {},
			}).map((a) => a.id)
		).toContain('resetAutoRunTasks');

		expect(
			buildSearchCommands({
				setQuickActionOpen: close,
				setLeftSidebarOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				setActiveRightTab: vi.fn(),
				setActiveFocus: vi.fn(),
				setSessionFilterOpen: vi.fn(),
				setOutputSearchOpen: vi.fn(),
				setFileTreeFilterOpen: vi.fn(),
				setHistorySearchFilterOpen: vi.fn(),
			}).map((a) => a.id)
		).toEqual(['searchAgents', 'searchMessages', 'recall', 'searchFiles', 'searchHistory']);
	});

	it('offers Show last Auto Run programme only with Auto Run on, and runs it on select', () => {
		const onOpenAutoRunProgramme = vi.fn();
		const base = {
			setRightPanelOpen: vi.fn(),
			setActiveRightTab: vi.fn(),
			setQuickActionOpen: close,
			onOpenAutoRunProgramme,
			shortcuts: { autoRunProgramme: { id: 'autoRunProgramme', label: 'x', keys: [] } },
		};
		expect(
			buildRightPanelCommands({ ...base, autoRunDisabled: true }).map((a) => a.id)
		).not.toContain('autoRunProgramme');

		const command = buildRightPanelCommands({ ...base, autoRunDisabled: false }).find(
			(a) => a.id === 'autoRunProgramme'
		);
		expect(command?.label).toBe('Show last Auto Run programme');
		command?.action();
		expect(onOpenAutoRunProgramme).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledWith(false);
	});

	it('offers Reopen Closed Tab only while closed-tab history exists', () => {
		const close = vi.fn();
		const activeTabInfo = {
			isTerminalMode: false,
			hasActiveTab: true,
			activeUnifiedIndex: 0,
			unifiedTabCount: 1,
			activeTabType: 'ai' as const,
		};
		const build = (session: ReturnType<typeof createMockSession>) =>
			buildTabCommands({
				activeSession: session,
				isAiMode: true,
				activeTabInfo,
				enterToSendAI: true,
				setQuickActionOpen: close,
				shortcuts: {},
				tabShortcuts: {
					reopenClosedTab: { id: 'reopenClosedTab', label: 'Reopen', keys: ['Meta', 'Shift', 't'] },
				},
				toggleInputMode: vi.fn(),
			});

		const empty = createMockSession({ unifiedClosedTabHistory: [], closedTabHistory: [] });
		expect(build(empty).map((a) => a.id)).not.toContain('reopenClosedTab');

		const withHistory = createMockSession({
			unifiedClosedTabHistory: [{ type: 'ai', tab: createMockAITab(), unifiedIndex: 0 }] as any,
		});
		const legacyOnly = createMockSession({
			unifiedClosedTabHistory: [],
			closedTabHistory: [{ tab: createMockAITab(), index: 0, closedAt: 1 }] as any,
		});
		expect(build(legacyOnly).map((a) => a.id)).toContain('reopenClosedTab');

		const reopen = vi.fn(() => null);
		const original = useTabStore.getState().reopenClosedTab;
		useTabStore.setState({ reopenClosedTab: reopen });
		try {
			const entry = build(withHistory).find((a) => a.id === 'reopenClosedTab')!;
			expect(entry.shortcut?.keys).toEqual(['Meta', 'Shift', 't']);
			entry.action();
			expect(reopen).toHaveBeenCalledTimes(1);
			expect(close).toHaveBeenCalledWith(false);
		} finally {
			useTabStore.setState({ reopenClosedTab: original });
		}
	});

	describe('Browser: Viewport commands', () => {
		const browserTab = (viewportPreset?: string) =>
			({
				id: 'b1',
				url: 'https://example.com',
				title: 'Example',
				createdAt: 1,
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
				...(viewportPreset ? { viewportPreset } : {}),
			}) as any;

		function viewportCommands(viewportPreset?: string) {
			const setBrowserViewportPreset = vi.fn();
			const setQuickActionOpen = vi.fn();
			const commands = buildActiveTabContextCommands({
				activeSession: createMockSession({
					id: 's1',
					browserTabs: [browserTab(viewportPreset)],
					activeBrowserTabId: 'b1',
				}),
				activeSessionId: 's1',
				activeTabType: 'browser',
				setSessions,
				setQuickActionOpen,
				safeClipboardWrite: async () => true,
				flashCopiedToClipboard: vi.fn(),
				mainPanelRef: { current: { setBrowserViewportPreset } } as any,
			}).filter((a) => a.id.startsWith('browserViewport-'));
			return { commands, setBrowserViewportPreset, setQuickActionOpen };
		}

		it('lists Fit, then each preset from widest to narrowest, so typing "viewport" finds them all', () => {
			expect(viewportCommands().commands.map((a) => a.label)).toEqual([
				'Browser: Viewport Fit',
				'Browser: Viewport Desktop (1440)',
				'Browser: Viewport Laptop (1280)',
				'Browser: Viewport Tablet (768)',
				'Browser: Viewport Phone (390)',
			]);
		});

		it('says what each entry does, and names the preset the tab is at now', () => {
			const { commands } = viewportCommands('tablet');
			const byId = Object.fromEntries(commands.map((a) => [a.id, a.subtext]));

			expect(byId['browserViewport-tablet']).toBe('Current: Tablet (768 px wide)');
			expect(byId['browserViewport-phone']).toBe(
				'Show the page 390 px wide, scaled to fit the tab'
			);
			expect(byId['browserViewport-fit']).toBe("Show the page at the tab's own width");
		});

		it('counts Fit as current for a tab with no saved preset', () => {
			const { commands } = viewportCommands();

			expect(commands.find((a) => a.id === 'browserViewport-fit')!.subtext).toBe(
				"Current: Fit (the tab's width)"
			);
		});

		it('closes the palette and sets the preset through the MainPanel handle', () => {
			const { commands, setBrowserViewportPreset, setQuickActionOpen } = viewportCommands();

			commands.find((a) => a.id === 'browserViewport-phone')!.action();

			expect(setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(setBrowserViewportPreset).toHaveBeenCalledWith('phone');
		});

		it('offers nothing on other kinds of tab', () => {
			const commands = buildActiveTabContextCommands({
				activeSession: createMockSession({ id: 's1' }),
				activeSessionId: 's1',
				activeTabType: 'terminal',
				setSessions,
				setQuickActionOpen: vi.fn(),
				safeClipboardWrite: async () => true,
				flashCopiedToClipboard: vi.fn(),
				mainPanelRef: { current: {} } as any,
			});

			expect(commands.some((a) => a.id.startsWith('browserViewport-'))).toBe(false);
		});
	});

	it.each([
		['toggleStarTab', 'requestStarTab'],
		['markTabUnread', 'requestMarkTabUnread'],
	])('runs %s through the desktop in the browser', async (commandId, method) => {
		runtimeMocks.isWebDesktop.mockReturnValueOnce(true);
		const request = vi.fn().mockResolvedValue({ success: true });
		Object.assign(window.maestro.web, { [method]: request });
		const session = createMockSession({
			id: 's1',
			activeTabId: 'tab-1',
			aiTabs: [createMockAITab({ id: 'tab-1', agentSessionId: 'p1' })],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 's1' });
		const setSessionsHere = vi.fn();
		const commands = buildActiveTabContextCommands({
			activeSession: session,
			activeSessionId: 's1',
			activeTabType: 'ai',
			setSessions: setSessionsHere,
			setQuickActionOpen: close,
			safeClipboardWrite: async () => true,
			flashCopiedToClipboard: vi.fn(),
		});

		await commands.find((a) => a.id === commandId)!.action();

		expect(request).toHaveBeenCalledWith('s1', 'tab-1', true);
		expect(setSessionsHere).not.toHaveBeenCalled();
	});

	it('builds tab-type-aware Context / Buffer / Content commands', () => {
		const session = createMockSession({
			id: 's1',
			activeTabId: 'tab-1',
			aiTabs: [{ id: 'tab-1', name: 'Tab', logs: [{ id: 'l1' }], agentSessionId: 'p1' }] as any,
		});
		const baseArgs = {
			activeSession: session,
			activeSessionId: 's1',
			ghCliAvailable: true,
			setSessions,
			setQuickActionOpen: close,
			safeClipboardWrite: async () => true,
			flashCopiedToClipboard: vi.fn(),
			onCopyTabContext: vi.fn(),
			onExportTabHtml: vi.fn(),
			onPublishTabGist: vi.fn(),
		};

		// Terminal tab -> "Buffer" actions routed through the MainPanel handle.
		const sendActiveTerminalBufferToAgent = vi.fn();
		const terminalRef = {
			current: {
				copyActiveTerminalBuffer: vi.fn(),
				sendActiveTerminalBufferToAgent,
				publishActiveTerminalBufferGist: vi.fn(),
			},
		} as any;
		const terminal = buildActiveTabContextCommands({
			...baseArgs,
			activeTabType: 'terminal',
			mainPanelRef: terminalRef,
		});
		expect(terminal.map((a) => a.id)).toEqual([
			'copyTerminalBuffer',
			'sendTerminalBufferToAgent',
			'publishTerminalBufferGist',
		]);
		terminal.find((a) => a.id === 'sendTerminalBufferToAgent')!.action();
		expect(sendActiveTerminalBufferToAgent).toHaveBeenCalled();

		// Browser tab -> "Content" actions, no Gist option.
		const copyActiveBrowserContent = vi.fn();
		const toggleBrowserDesignMode = vi.fn();
		const browserRef = {
			current: {
				copyActiveBrowserContent,
				sendActiveBrowserContentToAgent: vi.fn(),
				toggleBrowserDesignMode,
			},
		} as any;
		const browser = buildActiveTabContextCommands({
			...baseArgs,
			activeTabType: 'browser',
			mainPanelRef: browserRef,
		});
		expect(browser.map((a) => a.id)).toEqual([
			'copyBrowserContent',
			'sendBrowserContentToAgent',
			'toggleBrowserDesignMode',
			'browserViewport-fit',
			'browserViewport-desktop',
			'browserViewport-laptop',
			'browserViewport-tablet',
			'browserViewport-phone',
		]);
		browser.find((a) => a.id === 'copyBrowserContent')!.action();
		expect(copyActiveBrowserContent).toHaveBeenCalled();
		browser.find((a) => a.id === 'toggleBrowserDesignMode')!.action();
		expect(toggleBrowserDesignMode).toHaveBeenCalled();

		// File previews expose no context/buffer/content actions, and no delete
		// entry either while there is no open preview tab to act on.
		expect(buildActiveTabContextCommands({ ...baseArgs, activeTabType: 'file' })).toEqual([]);

		// ...but an open file preview offers the (confirmed) delete action.
		const fileSession = createMockSession({
			id: 's1',
			inputMode: 'ai',
			activeFileTabId: 'file-1',
			filePreviewTabs: [
				{ id: 'file-1', path: '/repo/notes.md', name: 'notes', extension: '.md' },
			] as any,
		});
		const fileCommands = buildActiveTabContextCommands({
			...baseArgs,
			activeSession: fileSession,
			activeTabType: 'file',
		});
		expect(fileCommands.map((a) => a.id)).toEqual([
			// Chat is offered without the A Cappella flag: typing needs no voice
			// stack, so gating it would take text chat away from a default install.
			'chatWithPreviewedDocument',
			'deletePreviewedFile',
		]);
		expect(fileCommands[0].subtext).toBe('notes.md');

		// A file tab selected while the panel shows a terminal is not a live
		// preview, so the delete entry stays out of the palette.
		expect(
			buildActiveTabContextCommands({
				...baseArgs,
				activeSession: { ...fileSession, inputMode: 'terminal' } as any,
				activeTabType: 'file',
			})
		).toEqual([]);

		// AI-context feature commands (Compact / Merge / Send) hide on non-AI tabs.
		const featureArgs = {
			activeSession: session,
			canSummarizeActiveTab: true,
			hasActiveSessionCapability: () => true,
			setQuickActionOpen: close,
			setSuccessFlashNotification: vi.fn(),
			setAgentSessionsOpen: vi.fn(),
			setActiveAgentSessionId: vi.fn(),
			onSummarizeAndContinue: vi.fn(),
			onOpenMergeSession: vi.fn(),
			onOpenSendToAgent: vi.fn(),
			bionifyReadingMode: false,
			setBionifyReadingMode: vi.fn(),
			audioFeedbackEnabled: false,
			setAudioFeedbackEnabled: vi.fn(),
			idleNotificationEnabled: false,
			setIdleNotificationEnabled: vi.fn(),
			showStarredSessionsSection: true,
			setShowStarredSessionsSection: vi.fn(),
			shortcuts: {},
		};
		const aiFeatureIds = buildFeatureCommands({ ...featureArgs, activeTabType: 'ai' }).map(
			(a) => a.id
		);
		expect(aiFeatureIds).toEqual(
			expect.arrayContaining(['summarizeAndContinue', 'mergeSession', 'sendToAgent'])
		);
		const terminalFeatureIds = buildFeatureCommands({
			...featureArgs,
			activeTabType: 'terminal',
		}).map((a) => a.id);
		// The AgentRun Dashboard is offered only when App hands the opener down,
		// which it does only while the Pianola Encore Feature is on.
		expect(aiFeatureIds).not.toContain('agent-run-dashboard');
		expect(
			buildFeatureCommands({ ...featureArgs, setAgentRunDashboardOpen: vi.fn() }).map((a) => a.id)
		).toContain('agent-run-dashboard');
		expect(terminalFeatureIds).not.toContain('summarizeAndContinue');
		expect(terminalFeatureIds).not.toContain('mergeSession');
		expect(terminalFeatureIds).not.toContain('sendToAgent');
	});

	it('builds git/worktree, feature, support, and debug commands', async () => {
		const session = createMockSession({
			id: 's1',
			name: 'Atlas',
			isGitRepo: true,
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' } as any,
			worktreeBranch: 'feat/test',
			parentSessionId: 'parent',
		});
		// The git entries delegate to useGitAgentActions (exercised in its own
		// suite); here we assert the palette surfaces the whole set and wires
		// each entry to the matching action.
		const gitActions = {
			isGitRepo: true,
			branch: 'feat/test',
			ahead: 2,
			behind: 1,
			canCreatePR: true,
			canConfigureWorktrees: true,
			changes: { fileCount: 5, additions: 206, deletions: 37, modified: 5 },
			viewLog: vi.fn(),
			viewDiff: vi.fn().mockResolvedValue(undefined),
			pull: vi.fn(),
			push: vi.fn(),
			switchBranch: vi.fn(),
			createPR: vi.fn(),
			configureWorktrees: vi.fn(),
		};
		const git = buildGitWorktreeCommands({
			activeSession: session,
			sessions: [createMockSession({ id: 'parent', name: 'Parent' }), session],
			gitActions,
			setQuickActionOpen: close,
			onQuickCreateWorktree: vi.fn(),
			onOpenCreatePR: vi.fn(),
			onRefreshGitFileState: vi.fn(),
			shortcuts: {},
			gitService: { getRemoteBrowserUrl: vi.fn().mockResolvedValue(null) },
			notifyToast: vi.fn(),
			openUrl: vi.fn(),
			logger: { error: vi.fn() },
		});

		// Every git menu entry has a palette equivalent.
		expect(git.map((a) => a.id)).toEqual(
			expect.arrayContaining([
				'gitLog',
				'gitDiff',
				'gitPull',
				'gitPush',
				'changeBranch',
				'createPR',
				'configureWorktrees',
			])
		);

		// The palette says whether the diff has anything in it, like the menu badges.
		expect(git.find((a) => a.id === 'gitDiff')!.subtext).toBe('+206 −37 ~5 in 5 files');

		await git.find((a) => a.id === 'gitDiff')!.action();
		expect(gitActions.viewDiff).toHaveBeenCalled();
		git.find((a) => a.id === 'gitPull')!.action();
		expect(gitActions.pull).toHaveBeenCalled();
		git.find((a) => a.id === 'gitPush')!.action();
		expect(gitActions.push).toHaveBeenCalled();
		git.find((a) => a.id === 'changeBranch')!.action();
		expect(gitActions.switchBranch).toHaveBeenCalled();
		git.find((a) => a.id === 'configureWorktrees')!.action();
		expect(gitActions.configureWorktrees).toHaveBeenCalled();

		expect(
			buildFeatureCommands({
				activeSession: session,
				activeTabType: 'ai',
				canSummarizeActiveTab: true,
				isFilePreviewOpen: true,
				ghCliAvailable: true,
				lastGraphFocusFile: 'README.md',
				hasActiveSessionCapability: () => true,
				setQuickActionOpen: close,
				setSuccessFlashNotification: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				setActiveAgentSessionId: vi.fn(),
				setMemoryViewerOpen: vi.fn(),
				setFuzzyFileSearchOpen: vi.fn(),
				setUsageDashboardOpen: vi.fn(),
				onSummarizeAndContinue: vi.fn(),
				onOpenMergeSession: vi.fn(),
				onOpenSendToAgent: vi.fn(),
				onOpenQueueBrowser: vi.fn(),
				onOpenPlaybookExchange: vi.fn(),
				onOpenSymphony: vi.fn(),
				onOpenDirectorNotes: vi.fn(),
				onOpenMaestroCue: vi.fn(),
				onConfigureCue: vi.fn(),
				onOpenLastDocumentGraph: vi.fn(),
				onPublishGist: vi.fn(),
				bionifyReadingMode: false,
				setBionifyReadingMode: vi.fn(),
				audioFeedbackEnabled: false,
				setAudioFeedbackEnabled: vi.fn(),
				idleNotificationEnabled: false,
				setIdleNotificationEnabled: vi.fn(),
				showStarredSessionsSection: true,
				setShowStarredSessionsSection: vi.fn(),
				shortcuts: {},
			}).map((a) => a.id)
		).toContain('maestro-cue');

		// "View in Document Graph" appears only when an active markdown file is open,
		// and its action focuses the graph on that file then closes the palette.
		const onOpenCurrentFileInGraph = vi.fn();
		const graphCommands = buildFeatureCommands({
			activeSession: session,
			currentGraphFile: 'NOTES.md',
			onOpenCurrentFileInGraph,
			setQuickActionOpen: close,
			setSuccessFlashNotification: vi.fn(),
			setAgentSessionsOpen: vi.fn(),
			setActiveAgentSessionId: vi.fn(),
			bionifyReadingMode: false,
			setBionifyReadingMode: vi.fn(),
			audioFeedbackEnabled: false,
			setAudioFeedbackEnabled: vi.fn(),
			idleNotificationEnabled: false,
			setIdleNotificationEnabled: vi.fn(),
			showStarredSessionsSection: true,
			setShowStarredSessionsSection: vi.fn(),
			shortcuts: {},
		});
		const viewInGraph = graphCommands.find((a) => a.id === 'viewInDocumentGraph');
		expect(viewInGraph).toBeDefined();
		viewInGraph!.action();
		expect(onOpenCurrentFileInGraph).toHaveBeenCalled();

		// Hidden when no markdown file is active.
		expect(
			buildFeatureCommands({
				activeSession: session,
				onOpenCurrentFileInGraph,
				setQuickActionOpen: close,
				setSuccessFlashNotification: vi.fn(),
				setAgentSessionsOpen: vi.fn(),
				setActiveAgentSessionId: vi.fn(),
				bionifyReadingMode: false,
				setBionifyReadingMode: vi.fn(),
				audioFeedbackEnabled: false,
				setAudioFeedbackEnabled: vi.fn(),
				idleNotificationEnabled: false,
				setIdleNotificationEnabled: vi.fn(),
				showStarredSessionsSection: true,
				setShowStarredSessionsSection: vi.fn(),
				shortcuts: {},
			}).map((a) => a.id)
		).not.toContain('viewInDocumentGraph');

		const supportIds = buildSupportCommands({
			setQuickActionOpen: close,
			setSettingsModalOpen: vi.fn(),
			setSettingsTab: vi.fn(),
			setShortcutsHelpOpen: vi.fn(),
			setAboutModalOpen: vi.fn(),
			onOpenDidYouKnow: vi.fn(),
			onOpenLeaderboardRegistration: vi.fn(),
			isLeaderboardRegistered: false,
			setFeedbackModalOpen: vi.fn(),
			setLogViewerOpen: vi.fn(),
			setProcessMonitorOpen: vi.fn(),
			setUpdateCheckModalOpen: vi.fn(),
			setDebugPackageModalOpen: vi.fn(),
			getFeedbackDraft: () => ({ isMinimized: false, setMinimized: vi.fn() }),
			createDebugPackage: vi.fn(),
			notifyToast: vi.fn(),
			notifyCenterFlash: vi.fn(),
			openUrl: vi.fn(),
			toggleDevtools: vi.fn(),
			shortcuts: {},
		}).map((a) => a.id);
		expect(supportIds).toContain('createDebugPackage');
		// No start time yet: no uptime row to show a blank answer in.
		expect(supportIds).not.toContain('appUptime');
		expect(supportIds).toContain('leaderboard');
		expect(supportIds).toContain('privacy');
		expect(supportIds[supportIds.indexOf('about') + 1]).toBe('didYouKnow');
		expect(supportIds).toContain('swag');

		const debugCommandIds = buildDebugCommands({
			activeSession: createMockSession({
				executionQueue: [{ type: 'message', text: 'x' }] as any,
			}),
			activeSessionId: 'session-1',
			sessions: [createMockSession()],
			setSessions,
			setQuickActionOpen: close,
			setPlaygroundOpen: vi.fn(),
			setDebugApplicationStatsOpen: vi.fn(),
			setDebugAgentProbeOpen: vi.fn(),
			onDebugReleaseQueuedItem: vi.fn(),
			getInstallationId: vi.fn().mockResolvedValue('install-1'),
			safeClipboardWrite: vi.fn().mockResolvedValue(true),
			flashCopiedToClipboard: vi.fn(),
			notifyToast: vi.fn(),
			logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		}).map((a) => a.id);
		expect(debugCommandIds).toContain('debugReleaseQueued');
		expect(debugCommandIds).toContain('debugAgentProbe');
	});

	it('shows the app uptime in the palette row and flashes it on Enter', () => {
		const notifyCenterFlash = vi.fn();
		const setQuickActionOpen = vi.fn();
		const now = Date.now();
		const commands = buildSupportCommands({
			setQuickActionOpen,
			setSettingsModalOpen: vi.fn(),
			setSettingsTab: vi.fn(),
			setShortcutsHelpOpen: vi.fn(),
			setAboutModalOpen: vi.fn(),
			onOpenLeaderboardRegistration: vi.fn(),
			isLeaderboardRegistered: false,
			setFeedbackModalOpen: vi.fn(),
			setLogViewerOpen: vi.fn(),
			setProcessMonitorOpen: vi.fn(),
			getFeedbackDraft: () => ({ isMinimized: false, setMinimized: vi.fn() }),
			createDebugPackage: vi.fn(),
			notifyToast: vi.fn(),
			notifyCenterFlash,
			appStartedAt: now - (6 * 24 + 7) * 60 * 60 * 1000,
			openUrl: vi.fn(),
			toggleDevtools: vi.fn(),
			shortcuts: {},
		});
		const uptime = commands.find((a) => a.id === 'appUptime');
		expect(uptime?.label).toBe('Show Maestro Uptime');
		// The label is what the palette searches, so "uptime" must be in it.
		expect(uptime?.label.toLowerCase()).toContain('uptime');
		expect(uptime?.subtext).toMatch(/^Up 6d 7h, since /);

		uptime?.action();
		expect(notifyCenterFlash).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'Maestro up 6d 7h' })
		);
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);
	});

	it('offers one Check for Updates or Rollback command', () => {
		const close = vi.fn();
		const setUpdateCheckModalOpen = vi.fn();
		const commands = buildSupportCommands({
			setQuickActionOpen: close,
			setSettingsModalOpen: vi.fn(),
			setSettingsTab: vi.fn(),
			setShortcutsHelpOpen: vi.fn(),
			setAboutModalOpen: vi.fn(),
			setFeedbackModalOpen: vi.fn(),
			setLogViewerOpen: vi.fn(),
			setProcessMonitorOpen: vi.fn(),
			setUpdateCheckModalOpen,
			getFeedbackDraft: () => ({ isMinimized: false, setMinimized: vi.fn() }),
			createDebugPackage: vi.fn(),
			notifyToast: vi.fn(),
			openUrl: vi.fn(),
			toggleDevtools: vi.fn(),
			shortcuts: {},
		} as Parameters<typeof buildSupportCommands>[0]);

		expect(commands.find((c) => c.id === 'updateRollback')).toBeUndefined();
		const updates = commands.find((c) => c.id === 'updateCheck');
		expect(updates?.label).toBe('Check for Updates or Rollback');
		updates!.action();
		expect(setUpdateCheckModalOpen).toHaveBeenCalledWith(true);
		expect(close).toHaveBeenCalledWith(false);
	});

	it('labels restartWhenIdle per mode and hides it once committed', () => {
		const base = {
			setQuickActionOpen: vi.fn(),
			setSettingsModalOpen: vi.fn(),
			setSettingsTab: vi.fn(),
			setShortcutsHelpOpen: vi.fn(),
			setAboutModalOpen: vi.fn(),
			setFeedbackModalOpen: vi.fn(),
			setLogViewerOpen: vi.fn(),
			setProcessMonitorOpen: vi.fn(),
			onToggleRestartWhenIdle: vi.fn(),
			getFeedbackDraft: () => ({ isMinimized: false, setMinimized: vi.fn() }),
			createDebugPackage: vi.fn(),
			notifyToast: vi.fn(),
			openUrl: vi.fn(),
			toggleDevtools: vi.fn(),
			shortcuts: {},
		} as Parameters<typeof buildSupportCommands>[0];

		const idle = buildSupportCommands({ ...base, restartMode: null }).find(
			(c) => c.id === 'restartWhenIdle'
		);
		expect(idle?.label).toBe('Restart Maestro When Idle');
		expect(idle?.subtext).toBe(
			'Relaunch into the installed build when safe; long Auto Runs resume'
		);

		const pendingRelaunch = buildSupportCommands({ ...base, restartMode: 'relaunch' }).find(
			(c) => c.id === 'restartWhenIdle'
		);
		expect(pendingRelaunch?.label).toBe('Cancel Pending Restart');
		expect(pendingRelaunch?.subtext).toBe('Cancel the scheduled restart into the installed build');

		const pendingUpdate = buildSupportCommands({ ...base, restartMode: 'update' }).find(
			(c) => c.id === 'restartWhenIdle'
		);
		expect(pendingUpdate?.label).toBe('Cancel Pending Restart');
		expect(pendingUpdate?.subtext).toBe(
			'Cancel the scheduled restart to install the downloaded update'
		);

		const committed = buildSupportCommands({
			...base,
			restartMode: 'relaunch',
			restartCommitted: true,
		}).find((c) => c.id === 'restartWhenIdle');
		expect(committed).toBeUndefined();
	});

	describe('buildTabGroupCommands', () => {
		const groupSession = (activeGroupId: string | null) => {
			const group = createGroupFromTabRefs(
				[
					{ type: 'ai', id: 'tab-a' },
					{ type: 'ai', id: 'tab-b' },
				],
				'My Group'
			);
			const session = createMockSession({
				id: 's1',
				tabGroups: [group],
				activeGroupId: activeGroupId === 'match' ? group.id : activeGroupId,
			});
			return { session, group };
		};

		it('emits no commands when not under a tab group', () => {
			const { session } = groupSession(null);
			expect(buildTabGroupCommands({ activeSession: session, setQuickActionOpen: close })).toEqual(
				[]
			);
		});

		it('emits no commands when activeGroupId does not resolve to a group', () => {
			const { session } = groupSession('missing-group');
			expect(buildTabGroupCommands({ activeSession: session, setQuickActionOpen: close })).toEqual(
				[]
			);
		});

		it('emits rename and break-apart when under a tab group', () => {
			const { session } = groupSession('match');
			const ids = buildTabGroupCommands({
				activeSession: session,
				setQuickActionOpen: close,
			}).map((a) => a.id);
			expect(ids).toEqual(['renameTabGroup', 'breakApartTabGroup']);
		});

		it('emits Close Tab Group when a close handler is wired, gated by a confirm', () => {
			const { session, group } = groupSession('match');
			const onCloseTabGroup = vi.fn();
			const closeCommand = buildTabGroupCommands({
				activeSession: session,
				setQuickActionOpen: close,
				onCloseTabGroup,
			}).find((a) => a.id === 'closeTabGroup');
			expect(closeCommand?.subtext).toBe('Close "My Group" and the 2 tabs in it');

			closeCommand?.action();
			expect(onCloseTabGroup).not.toHaveBeenCalled();
			const confirm = useModalStore.getState().modals.get('confirm')?.data as {
				onConfirm: () => void;
				destructive?: boolean;
			};
			expect(confirm.destructive).toBe(true);
			confirm.onConfirm();
			expect(onCloseTabGroup).toHaveBeenCalledWith(group.id);
			useModalStore.getState().closeModal('confirm');
		});

		it('shows the live Rename Tab Group binding on the rename entry', () => {
			const { session } = groupSession('match');
			const shortcut = {
				id: 'renameTabGroup',
				label: 'Rename Tab Group',
				keys: ['Meta', 'Alt', 'g'],
			};
			const rename = buildTabGroupCommands({
				activeSession: session,
				setQuickActionOpen: close,
				renameTabGroupShortcut: shortcut,
			}).find((a) => a.id === 'renameTabGroup');
			expect(rename?.shortcut).toBe(shortcut);
		});
	});
});

// Command-K agent-switching must respect window ownership (Phase 5, task 7):
// picking an agent owned by another window focuses that window instead of
// yanking the agent into this one. Both the main-mode "Jump to: X" list and the
// dedicated agents-mode switcher route through the shared makeAgentJumpAction.
describe('agent-switch window scoping', () => {
	const focusWindow = vi.mocked(window.maestro.windows.focusWindow);

	beforeEach(() => {
		focusWindow.mockClear();
	});

	it('jumps locally when no window context is provided (single-window default)', () => {
		const session = createMockSession({ id: 's1', name: 'Atlas' });
		const setActiveSessionId = vi.fn();
		const revealJumpTarget = vi.fn();

		buildSessionJumpCommands({
			sessions: [session],
			setActiveSessionId,
			revealJumpTarget,
		})[0].action();

		expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		expect(revealJumpTarget).toHaveBeenCalledWith(session);
		expect(focusWindow).not.toHaveBeenCalled();
	});

	it('jumps locally when this window owns the agent (getSessionWindow returns null)', () => {
		const session = createMockSession({ id: 's1', name: 'Atlas' });
		const setActiveSessionId = vi.fn();
		const revealJumpTarget = vi.fn();

		buildSessionJumpCommands({
			sessions: [session],
			setActiveSessionId,
			revealJumpTarget,
			getSessionWindow: () => null,
		})[0].action();

		expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		expect(revealJumpTarget).toHaveBeenCalledWith(session);
		expect(focusWindow).not.toHaveBeenCalled();
	});

	it('focuses the owning window (no local switch) when another window owns the agent', () => {
		const session = createMockSession({ id: 's1', name: 'Atlas' });
		const setActiveSessionId = vi.fn();
		const revealJumpTarget = vi.fn();

		buildSessionJumpCommands({
			sessions: [session],
			setActiveSessionId,
			revealJumpTarget,
			getSessionWindow: (id) => (id === 's1' ? { windowId: 'win-2', windowNumber: 2 } : null),
		})[0].action();

		expect(focusWindow).toHaveBeenCalledWith('win-2');
		expect(setActiveSessionId).not.toHaveBeenCalled();
		expect(revealJumpTarget).not.toHaveBeenCalled();
	});

	it('agents-mode switcher: switches locally for an owned agent', () => {
		const session = createMockSession({ id: 's1', name: 'Atlas' });
		const setActiveSessionId = vi.fn();
		const revealJumpTarget = vi.fn();

		buildAgentSwitcherCommands({
			sessions: [session],
			activeBatchSessionIds: [],
			setActiveSessionId,
			revealJumpTarget,
			getSessionWindow: () => null,
		})[0].action();

		expect(setActiveSessionId).toHaveBeenCalledWith('s1');
		expect(revealJumpTarget).toHaveBeenCalledWith(session);
		expect(focusWindow).not.toHaveBeenCalled();
	});

	it('agents-mode switcher: focuses the owning window for a remote agent', () => {
		const session = createMockSession({ id: 's1', name: 'Atlas' });
		const setActiveSessionId = vi.fn();
		const revealJumpTarget = vi.fn();

		buildAgentSwitcherCommands({
			sessions: [session],
			activeBatchSessionIds: [],
			setActiveSessionId,
			revealJumpTarget,
			getSessionWindow: () => ({ windowId: 'win-3', windowNumber: 3 }),
		})[0].action();

		expect(focusWindow).toHaveBeenCalledWith('win-3');
		expect(setActiveSessionId).not.toHaveBeenCalled();
		expect(revealJumpTarget).not.toHaveBeenCalled();
	});
	it('offers the model/effort picker for an AI tab and targets the focused pane', () => {
		const session = createMockSession({
			id: 's1',
			aiTabs: [createMockAITab({ id: 'tab-1' }), createMockAITab({ id: 'tab-2' })],
			activeTabId: 'tab-1',
		});
		const args = {
			activeSession: session,
			isAiMode: true,
			activeTabInfo: {
				isTerminalMode: false,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 2,
				activeTabType: 'ai' as const,
			},
			enterToSendAI: true,
			setQuickActionOpen: close,
			shortcuts: {},
			toggleInputMode: vi.fn(),
		};

		const command = buildTabCommands(args).find((a) => a.id === 'changeModelEffort');
		expect(command?.label).toBe('Change Tabs Model and Effort');
		command!.action();
		expect(useModalStore.getState().modals.get('modelEffort')).toMatchObject({
			open: true,
			data: { tabId: 'tab-1' },
		});

		// A tiled group owns the panel: the focused pane wins over the standalone
		// tab hidden behind it.
		useModalStore.getState().closeModal('modelEffort');
		const group = createGroupFromTabRefs([
			{ type: 'ai', id: 'tab-2' },
			{ type: 'ai', id: 'tab-1' },
		]);
		const grouped = createMockSession({
			...session,
			tabGroups: [group],
			activeGroupId: group.id,
		});
		buildTabCommands({ ...args, activeSession: grouped })
			.find((a) => a.id === 'changeModelEffort')!
			.action();
		expect(useModalStore.getState().modals.get('modelEffort')?.data).toMatchObject({
			tabId: 'tab-2',
		});
	});

	// A group chat has no model of its own, and opening one does not clear
	// `activeSession` - it still points at whichever agent was selected before the
	// room was opened. So the entry has to be ABSENT, not merely inert: left in
	// place it resolved a live target and retuned a background agent's tab.
	it('withholds the model/effort picker while a group chat owns the view', () => {
		const session = createMockSession({
			id: 's1',
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			activeTabId: 'tab-1',
		});
		const args = {
			activeSession: session,
			isAiMode: true,
			activeTabInfo: {
				isTerminalMode: false,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 1,
				activeTabType: 'ai' as const,
			},
			enterToSendAI: true,
			setQuickActionOpen: close,
			shortcuts: {},
			toggleInputMode: vi.fn(),
		};

		expect(buildTabCommands(args).find((a) => a.id === 'changeModelEffort')).toBeDefined();
		expect(
			buildTabCommands({ ...args, activeGroupChatId: 'chat-1' }).find(
				(a) => a.id === 'changeModelEffort'
			)
		).toBeUndefined();
	});

	// The count in "Close all N tabs" has to match what a close-all actually takes
	// out, and hidden consult tabs survive it.
	it('counts only visible tabs in the Close All Tabs subtext', () => {
		const session = createMockSession({
			id: 's1',
			aiTabs: [
				createMockAITab({ id: 'tab-1' }),
				createMockAITab({ id: 'tab-2' }),
				createMockAITab({ id: 'consult', hidden: true }),
			],
			activeTabId: 'tab-1',
		});

		const command = buildTabCommands({
			activeSession: session,
			isAiMode: true,
			activeTabInfo: {
				isTerminalMode: false,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 2,
				activeTabType: 'ai',
			},
			enterToSendAI: true,
			onCloseAllTabs: vi.fn(),
			setQuickActionOpen: vi.fn(),
			shortcuts: {},
			toggleInputMode: vi.fn(),
		}).find((a) => a.id === 'closeAllTabs');

		expect(command?.subtext).toBe('Close all 2 tabs');
	});

	// An agent whose only other tabs are hidden consults has one closable tab, so
	// the entry must not offer to close a plural it cannot reach.
	it('omits Close All Tabs when every tab is a hidden consult', () => {
		const session = createMockSession({
			id: 's1',
			aiTabs: [createMockAITab({ id: 'consult', hidden: true })],
			activeTabId: 'consult',
		});

		const ids = buildTabCommands({
			activeSession: session,
			isAiMode: true,
			activeTabInfo: {
				isTerminalMode: false,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 0,
				activeTabType: 'ai',
			},
			enterToSendAI: true,
			onCloseAllTabs: vi.fn(),
			setQuickActionOpen: vi.fn(),
			shortcuts: {},
			toggleInputMode: vi.fn(),
		}).map((a) => a.id);

		expect(ids).not.toContain('closeAllTabs');
	});

	it('hides the model/effort picker when the active tab is not an AI tab', () => {
		const session = createMockSession({
			id: 's1',
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			activeTabId: 'tab-1',
			inputMode: 'terminal',
			activeTerminalTabId: 'term-1',
		});

		const ids = buildTabCommands({
			activeSession: session,
			isAiMode: false,
			activeTabInfo: {
				isTerminalMode: true,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 1,
				activeTabType: 'terminal',
			},
			enterToSendAI: true,
			setQuickActionOpen: close,
			shortcuts: {},
			toggleInputMode: vi.fn(),
		}).map((a) => a.id);

		expect(ids).not.toContain('changeModelEffort');
	});

	it('withholds clearTerminal while a group chat owns the view', () => {
		const session = createMockSession({
			id: 's1',
			inputMode: 'terminal',
			activeTerminalTabId: 'term-1',
		});
		const args = {
			activeSession: session,
			isAiMode: false,
			activeTabInfo: {
				isTerminalMode: true,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 1,
				activeTabType: 'terminal' as const,
			},
			enterToSendAI: true,
			onClearActiveTerminal: vi.fn(),
			setQuickActionOpen: close,
			shortcuts: {
				clearTerminal: {
					id: 'clearTerminal',
					label: 'Clear Terminal',
					keys: ['Meta', 'Shift', 'k'],
				},
			},
			toggleInputMode: vi.fn(),
		};

		expect(buildTabCommands(args).find((a) => a.id === 'clearTerminal')).toBeDefined();
		expect(
			buildTabCommands({ ...args, activeGroupChatId: 'chat-1' }).find(
				(a) => a.id === 'clearTerminal'
			)
		).toBeUndefined();
	});

	it("offers Edit Last Queued Message and Steer Running Turn for the room's queue in a group chat", () => {
		const session = createMockSession({
			id: 's1',
			executionQueue: [{ id: 'q1', type: 'message', text: 'hello' }] as any,
		});
		const args = {
			activeSession: session,
			canSummarizeActiveTab: true,
			hasActiveSessionCapability: () => true,
			setQuickActionOpen: close,
			setSuccessFlashNotification: vi.fn(),
			setAgentSessionsOpen: vi.fn(),
			setActiveAgentSessionId: vi.fn(),
			bionifyReadingMode: false,
			setBionifyReadingMode: vi.fn(),
			audioFeedbackEnabled: false,
			setAudioFeedbackEnabled: vi.fn(),
			idleNotificationEnabled: false,
			setIdleNotificationEnabled: vi.fn(),
			showStarredSessionsSection: true,
			setShowStarredSessionsSection: vi.fn(),
			shortcuts: {},
		};

		expect(buildFeatureCommands(args).find((a) => a.id === 'editLastQueuedMessage')).toBeDefined();

		useGroupChatStore.setState({
			groupChatQueues: {
				'chat-1': {
					items: [
						{ id: 'r1', timestamp: 1, text: 'a' },
						{ id: 'r2', timestamp: 2, text: 'b' },
					],
					paused: false,
				},
			},
		} as never);
		try {
			const room = buildFeatureCommands({ ...args, activeGroupChatId: 'chat-1' });
			// Counts the ROOM's queue, not the one item queued on the agent under it.
			expect(room.find((a) => a.id === 'editLastQueuedMessage')?.subtext).toBe(
				'Edit the newest of 2 queued messages in this room'
			);
			expect(room.find((a) => a.id === 'steerSend')).toBeDefined();
		} finally {
			useGroupChatStore.setState({ groupChatQueues: {} } as never);
		}
	});

	it('lists Queue Held for an AI-mode agent and withholds it over a group chat', () => {
		const session = createMockSession({ id: 's1', inputMode: 'ai' });
		const args = {
			activeSession: session,
			canSummarizeActiveTab: true,
			hasActiveSessionCapability: () => true,
			setQuickActionOpen: close,
			setSuccessFlashNotification: vi.fn(),
			setAgentSessionsOpen: vi.fn(),
			setActiveAgentSessionId: vi.fn(),
			bionifyReadingMode: false,
			setBionifyReadingMode: vi.fn(),
			audioFeedbackEnabled: false,
			setAudioFeedbackEnabled: vi.fn(),
			idleNotificationEnabled: false,
			setIdleNotificationEnabled: vi.fn(),
			showStarredSessionsSection: true,
			setShowStarredSessionsSection: vi.fn(),
			shortcuts: {},
		};

		const hold = buildFeatureCommands(args).find((a) => a.id === 'holdSend');
		expect(hold?.label).toBe('Queue Held');
		const held = vi.fn();
		window.addEventListener(HOLD_SEND_EVENT, held);
		hold?.action();
		window.removeEventListener(HOLD_SEND_EVENT, held);
		expect(held).toHaveBeenCalledTimes(1);
		expect(close).toHaveBeenCalledWith(false);

		expect(
			buildFeatureCommands({ ...args, activeGroupChatId: 'chat-1' }).find(
				(a) => a.id === 'holdSend'
			)
		).toBeUndefined();
	});

	it('withholds toggleStarTab while a group chat owns the view', () => {
		const session = createMockSession({
			id: 's1',
			activeTabId: 'tab-1',
			aiTabs: [
				{ id: 'tab-1', name: 'Tab', logs: [], agentSessionId: 'ag-1', starred: false },
			] as any,
		});
		const args = {
			activeSession: session,
			activeSessionId: 's1',
			activeTabType: 'ai' as const,
			setSessions,
			setQuickActionOpen: close,
			safeClipboardWrite: async () => true,
			flashCopiedToClipboard: vi.fn(),
			toggleTabStarShortcut: {
				id: 'toggleTabStar',
				label: 'Toggle Tab Star',
				keys: ['Meta', 'Shift', 's'],
			},
		};

		expect(buildActiveTabContextCommands(args).find((a) => a.id === 'toggleStarTab')).toBeDefined();
		const roomCommands = buildActiveTabContextCommands({ ...args, activeGroupChatId: 'chat-1' });
		expect(roomCommands.find((a) => a.id === 'toggleStarTab')).toBeUndefined();
		expect(roomCommands.find((a) => a.id === 'copySessionId')).toBeDefined();
		expect(roomCommands.find((a) => a.id === 'markTabUnread')).toBeDefined();
	});
});

describe('buildTabCommands: Tab Cleanup Suggestions', () => {
	const args = {
		activeSession: createMockSession({ id: 's1' }),
		isAiMode: true,
		activeTabInfo: {
			isTerminalMode: false,
			hasActiveTab: false,
			activeUnifiedIndex: -1,
			unifiedTabCount: 0,
			activeTabType: null,
		},
		enterToSendAI: true,
		shortcuts: {},
		toggleInputMode: vi.fn(),
	};

	it('opens the modal and closes the palette', () => {
		const setQuickActionOpen = vi.fn();
		const command = buildTabCommands({ ...args, setQuickActionOpen }).find(
			(a) => a.id === 'tabCleanupSuggestions'
		);

		expect(command?.label).toBe('Tab Cleanup Suggestions');
		try {
			command!.action();
			expect(setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(useModalStore.getState().isOpen('tabCleanup')).toBe(true);
		} finally {
			useModalStore.getState().closeModal('tabCleanup');
		}
	});

	it('shows the chord the user bound, and none by default', () => {
		const bound = { id: 'tabCleanupSuggestions', label: 'Tab Cleanup Suggestions', keys: ['k'] };
		const find = (shortcuts: Record<string, unknown>) =>
			buildTabCommands({ ...args, setQuickActionOpen: vi.fn(), shortcuts }).find(
				(a) => a.id === 'tabCleanupSuggestions'
			);

		expect(find({})?.shortcut).toBeUndefined();
		expect(find({ tabCleanupSuggestions: bound })?.shortcut).toBe(bound);
	});
});

describe('buildSupportCommands: Models settings', () => {
	it('opens Settings on the Models tab and closes the palette', () => {
		const setQuickActionOpen = vi.fn();
		const setSettingsModalOpen = vi.fn();
		const setSettingsTab = vi.fn();
		const commands = buildSupportCommands({
			setQuickActionOpen,
			setSettingsModalOpen,
			setSettingsTab,
			setShortcutsHelpOpen: vi.fn(),
			setAboutModalOpen: vi.fn(),
			onOpenLeaderboardRegistration: vi.fn(),
			isLeaderboardRegistered: false,
			setFeedbackModalOpen: vi.fn(),
			setLogViewerOpen: vi.fn(),
			setProcessMonitorOpen: vi.fn(),
			getFeedbackDraft: () => ({ isMinimized: false, setMinimized: vi.fn() }),
			createDebugPackage: vi.fn(),
			notifyToast: vi.fn(),
			openUrl: vi.fn(),
			toggleDevtools: vi.fn(),
			shortcuts: {},
		});

		const entry = commands.find((c) => c.id === 'openLocalModelsSettings');
		expect(entry?.label).toBe('Open Models Settings');
		entry!.action();

		expect(setSettingsModalOpen).toHaveBeenCalledWith(true);
		expect(setSettingsTab).toHaveBeenCalledWith('models');
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);
	});
});

describe('Group Settings command', () => {
	const setQuickActionOpen = vi.fn();

	function build(group: Record<string, unknown> | null, groupId: string | undefined = 'g1') {
		return buildAgentPanelCommands({
			activeSession: createMockSession({ id: 's1', groupId }),
			groups: group ? [{ id: 'g1', name: 'Backend', emoji: '🚀', collapsed: false, ...group }] : [],
			sessions: [],
			setGroups: vi.fn(),
			setSessions,
			setQuickActionOpen,
			setRenameGroupModalOpen: vi.fn(),
			setRenameGroupId: vi.fn(),
			setRenameGroupValue: vi.fn(),
			setRenameGroupEmoji: vi.fn(),
			setRenameGroupIcon: vi.fn(),
			setRenameGroupColor: vi.fn(),
			setCreateGroupModalOpen: vi.fn(),
			setRightPanelOpen: vi.fn(),
			setActiveRightTab: vi.fn(),
			setMode: vi.fn(),
			resetSelectionToFirst: vi.fn(),
			ungroupedCollapsed: false,
			setUngroupedCollapsed: vi.fn(),
			bookmarksCollapsed: false,
			setBookmarksCollapsed: vi.fn(),
			groupChatsExpanded: true,
			setGroupChatsExpanded: vi.fn(),
		});
	}

	beforeEach(() => {
		setQuickActionOpen.mockClear();
		useModalStore.getState().closeModal('groupSettings');
	});

	it("sits directly after Rename Group and names the active agent's group", () => {
		const ids = build({}).map((command) => command.id);
		expect(ids.indexOf('groupSettings')).toBe(ids.indexOf('renameGroup') + 1);

		const command = build({}).find((entry) => entry.id === 'groupSettings');
		expect(command).toMatchObject({
			label: 'Group Settings',
			subtext: 'Defaults for new agents in 🚀 Backend',
		});
	});

	it('opens Group Settings on that group and closes the palette', () => {
		build({})
			.find((entry) => entry.id === 'groupSettings')
			?.action();

		expect(useModalStore.getState().isOpen('groupSettings')).toBe(true);
		expect(useModalStore.getState().getData('groupSettings')).toEqual({ groupId: 'g1' });
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);
	});

	it('is absent for a worktree group, by kind or by the worktree emoji', () => {
		expect(build({ kind: 'worktree' }).map((command) => command.id)).not.toContain('groupSettings');
		expect(build({ emoji: '🌳' }).map((command) => command.id)).not.toContain('groupSettings');
		// Rename Group has no such gate.
		expect(build({ kind: 'worktree' }).map((command) => command.id)).toContain('renameGroup');
	});

	it('is absent when the active agent is in no group, or in one that no longer exists', () => {
		expect(build({}, '').map((command) => command.id)).not.toContain('groupSettings');
		expect(build(null).map((command) => command.id)).not.toContain('groupSettings');
	});
});

describe('buildDelegationGraphCommands', () => {
	it('opens the Delegation Graph on every agent and closes the palette', () => {
		const setQuickActionOpen = vi.fn();
		const [command] = buildDelegationGraphCommands({ setQuickActionOpen });

		expect(command.label).toBe('Delegation Graph');
		try {
			command.action();
			expect(setQuickActionOpen).toHaveBeenCalledWith(false);
			expect(useModalStore.getState().isOpen('delegationGraph')).toBe(true);
			// No scope: the graph opens on every agent.
			expect(useModalStore.getState().getData('delegationGraph')).toBeUndefined();
		} finally {
			useModalStore.getState().closeModal('delegationGraph');
		}
	});

	it('shows the chord the user bound, and none by default', () => {
		const bound = { id: 'openDelegationGraph', label: 'Delegation Graph', keys: ['y'] };

		expect(buildDelegationGraphCommands({ setQuickActionOpen: vi.fn() })[0].shortcut).toBe(
			undefined
		);
		expect(
			buildDelegationGraphCommands({
				setQuickActionOpen: vi.fn(),
				openDelegationGraphShortcut: bound,
			})[0].shortcut
		).toBe(bound);
	});

	describe('one command per group', () => {
		const PLATFORM = { id: 'g-platform', name: 'Platform', emoji: '' };
		const RESEARCH = { id: 'g-research', name: 'Research', emoji: '🔬' };
		const bound = { id: 'openDelegationGraph', label: 'Delegation Graph', keys: ['y'] };

		it('adds none when there is no group', () => {
			expect(buildDelegationGraphCommands({ setQuickActionOpen: vi.fn() })).toHaveLength(1);
			expect(
				buildDelegationGraphCommands({ setQuickActionOpen: vi.fn(), groups: [] })
			).toHaveLength(1);
		});

		it('follows the all-agents command, in the order the scope picker lists groups', () => {
			const commands = buildDelegationGraphCommands({
				setQuickActionOpen: vi.fn(),
				// Given out of order, and the emoji must not decide the order.
				groups: [RESEARCH, PLATFORM],
			});

			expect(commands.map((command) => command.id)).toEqual([
				'openDelegationGraph',
				delegationGraphGroupCommandId(PLATFORM.id),
				delegationGraphGroupCommandId(RESEARCH.id),
			]);
			expect(commands.map((command) => command.label)).toEqual([
				'Delegation Graph',
				'Delegation Graph: Platform',
				'Delegation Graph: 🔬 Research',
			]);
		});

		it('opens the graph on that group and closes the palette', () => {
			const setQuickActionOpen = vi.fn();
			const commands = buildDelegationGraphCommands({
				setQuickActionOpen,
				groups: [PLATFORM, RESEARCH],
			});
			const research = commands.find(
				(command) => command.id === delegationGraphGroupCommandId(RESEARCH.id)
			)!;

			try {
				research.action();
				expect(setQuickActionOpen).toHaveBeenCalledWith(false);
				expect(useModalStore.getState().isOpen('delegationGraph')).toBe(true);
				expect(useModalStore.getState().getData('delegationGraph')).toEqual({
					scope: { kind: 'group', groupId: RESEARCH.id },
				});
			} finally {
				useModalStore.getState().closeModal('delegationGraph');
			}
		});

		it('still opens on every agent from the first command', () => {
			const [all] = buildDelegationGraphCommands({
				setQuickActionOpen: vi.fn(),
				groups: [PLATFORM],
			});

			try {
				all.action();
				expect(useModalStore.getState().getData('delegationGraph')).toBeUndefined();
			} finally {
				useModalStore.getState().closeModal('delegationGraph');
			}
		});

		it('keeps the chord on the all-agents command only', () => {
			const commands = buildDelegationGraphCommands({
				setQuickActionOpen: vi.fn(),
				openDelegationGraphShortcut: bound,
				groups: [PLATFORM],
			});

			expect(commands[0].shortcut).toBe(bound);
			expect(commands[1].shortcut).toBeUndefined();
		});

		it('gives every group its own id, so two groups with one name are two commands', () => {
			const commands = buildDelegationGraphCommands({
				setQuickActionOpen: vi.fn(),
				groups: [PLATFORM, { ...PLATFORM, id: 'g-platform-2' }],
			});

			expect(new Set(commands.map((command) => command.id)).size).toBe(3);
		});
	});
});

describe('Context: Preview Continuity palette entry', () => {
	const logEntry = (id: string) => ({
		id,
		timestamp: 1_000,
		source: 'user' as const,
		text: `Entry ${id}`,
	});

	function sessionWith(tabs = [createMockAITab({ id: 'tab-1', logs: [logEntry('1')] })]) {
		return createMockSession({ id: 'agent-1', aiTabs: tabs, activeTabId: tabs[0].id });
	}

	function buildArgs(overrides: Record<string, unknown> = {}) {
		return {
			activeSession: sessionWith(),
			activeTabType: 'ai' as const,
			setQuickActionOpen: vi.fn(),
			setSuccessFlashNotification: vi.fn(),
			setAgentSessionsOpen: vi.fn(),
			setActiveAgentSessionId: vi.fn(),
			bionifyReadingMode: false,
			setBionifyReadingMode: vi.fn(),
			audioFeedbackEnabled: false,
			setAudioFeedbackEnabled: vi.fn(),
			idleNotificationEnabled: false,
			setIdleNotificationEnabled: vi.fn(),
			showStarredSessionsSection: true,
			setShowStarredSessionsSection: vi.fn(),
			shortcuts: {},
			...overrides,
		};
	}

	const find = (overrides: Record<string, unknown> = {}) =>
		buildFeatureCommands(buildArgs(overrides)).find((a) => a.id === 'continuityPreview');

	beforeEach(() => {
		useModalStore.getState().closeModal('continuityPreview');
	});

	it('is offered for an AI tab that has an entry to read, with no hotkey', () => {
		const command = find();
		expect(command).toMatchObject({
			id: 'continuityPreview',
			label: 'Context: Preview Continuity',
		});
		// A tab-scoped Context action: Compact, Merge Into and Send to Agent have no chord either.
		expect(command?.shortcut).toBeUndefined();
	});

	it('sits right after Context: Compact, before Merge Into and Send to Agent', () => {
		const ids = buildFeatureCommands(
			buildArgs({
				canSummarizeActiveTab: true,
				hasActiveSessionCapability: () => true,
				onSummarizeAndContinue: vi.fn(),
				onOpenMergeSession: vi.fn(),
				onOpenSendToAgent: vi.fn(),
			})
		).map((a) => a.id);
		const at = (id: string) => ids.indexOf(id);

		expect(at('summarizeAndContinue')).toBeGreaterThanOrEqual(0);
		expect(at('continuityPreview')).toBe(at('summarizeAndContinue') + 1);
		expect(at('mergeSession')).toBe(at('continuityPreview') + 1);
		expect(at('sendToAgent')).toBe(at('mergeSession') + 1);
	});

	it('does not borrow the compaction or merge gates: it asks no provider anything', () => {
		expect(
			find({
				canSummarizeActiveTab: false,
				hasActiveSessionCapability: () => false,
				onSummarizeAndContinue: undefined,
				onOpenMergeSession: undefined,
				onOpenSendToAgent: undefined,
			})
		).toBeDefined();
	});

	it.each(['file', 'terminal', 'browser'] as const)('is not offered on a %s tab', (type) => {
		expect(find({ activeTabType: type })).toBeUndefined();
	});

	it('is not offered for a tab with no entries, or with no active agent', () => {
		expect(
			find({ activeSession: sessionWith([createMockAITab({ id: 'tab-1', logs: [] })]) })
		).toBeUndefined();
		expect(find({ activeSession: undefined })).toBeUndefined();
	});

	it('closes the palette first, then opens the modal for the active tab and no other', () => {
		const tabs = [
			createMockAITab({ id: 'tab-1', logs: [logEntry('1')] }),
			createMockAITab({ id: 'tab-2', logs: [logEntry('2')] }),
		];
		const activeSession = createMockSession({
			id: 'agent-1',
			aiTabs: tabs,
			activeTabId: 'tab-2',
		});
		let openWhenPaletteClosed: boolean | undefined;
		const setQuickActionOpen = vi.fn((open: boolean) => {
			if (!open) {
				openWhenPaletteClosed = useModalStore.getState().modals.get('continuityPreview')?.open;
			}
		});

		find({ activeSession, setQuickActionOpen })!.action();

		expect(setQuickActionOpen).toHaveBeenCalledTimes(1);
		expect(setQuickActionOpen).toHaveBeenCalledWith(false);
		// The palette was already closed when the modal opened, so closing it cannot take the modal's layer down.
		expect(openWhenPaletteClosed).toBeFalsy();
		expect(useModalStore.getState().modals.get('continuityPreview')).toMatchObject({
			open: true,
			data: { sessionId: 'agent-1', tabId: 'tab-2' },
		});
	});

	it('stores the tab it was opened for and nothing else', () => {
		find()!.action();
		expect(useModalStore.getState().getData('continuityPreview')).toEqual({
			sessionId: 'agent-1',
			tabId: 'tab-1',
		});
	});
});

describe('mode parity (local, SSH, hosted)', () => {
	/** Every agent-scoped palette command the builders offer, as the palette lists it. */
	function paletteFor(mode: AgentMode) {
		const session = createModeSession(mode, {
			id: 's1',
			name: 'Atlas',
			isGitRepo: true,
			worktreeBranch: 'feat/x',
			parentSessionId: 'parent',
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			activeTabId: 'tab-1',
			unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		});
		const commands = [
			...buildNavigationCommands({
				activeSession: session,
				activeSessionId: 's1',
				setQuickActionOpen: close,
				setLeftSidebarOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				addNewSession: vi.fn(),
				deleteSession: vi.fn(),
				getOpenInLabel: () => 'Open in Finder',
				platform: 'darwin',
				shortcuts: {},
			}),
			...buildSessionManagementCommands({
				activeSession: session,
				activeSessionId: 's1',
				sessions: [session],
				setSessions,
				setQuickActionOpen: close,
				setRenameInstanceModalOpen: vi.fn(),
				setRenameInstanceValue: vi.fn(),
				deleteSession: vi.fn(),
				openClearBookmarksConfirm: vi.fn(),
			}),
			...buildNewTabCommands({
				activeSession: session,
				onNewTab: vi.fn(),
				setQuickActionOpen: close,
			}),
			...buildTabCommands({
				activeSession: session,
				isAiMode: true,
				activeTabInfo: {
					isTerminalMode: false,
					hasActiveTab: true,
					activeUnifiedIndex: 0,
					unifiedTabCount: 1,
					activeTabType: 'ai',
				},
				enterToSendAI: true,
				onRenameTab: vi.fn(),
				setQuickActionOpen: close,
				shortcuts: {},
				toggleInputMode: vi.fn(),
			}),
			...buildGitWorktreeCommands({
				activeSession: session,
				sessions: [createMockSession({ id: 'parent', name: 'Parent' }), session],
				gitActions: {
					isGitRepo: true,
					branch: 'feat/x',
					ahead: 0,
					behind: 0,
					canCreatePR: true,
					canConfigureWorktrees: true,
					changes: { fileCount: 1, additions: 2, deletions: 1, modified: 1 },
					viewLog: vi.fn(),
					viewDiff: vi.fn(),
					pull: vi.fn(),
					push: vi.fn(),
					switchBranch: vi.fn(),
					createPR: vi.fn(),
					configureWorktrees: vi.fn(),
				} as any,
				setQuickActionOpen: close,
				onQuickCreateWorktree: vi.fn(),
				onOpenCreatePR: vi.fn(),
				onRefreshGitFileState: vi.fn(),
				shortcuts: {},
				gitService: { getRemoteBrowserUrl: vi.fn().mockResolvedValue(null) },
				notifyToast: vi.fn(),
				openUrl: vi.fn(),
				logger: { error: vi.fn() },
			}),
		];
		return commands.map(({ id, label, subtext, shortcut }) => ({ id, label, subtext, shortcut }));
	}

	it('offers local, SSH, and hosted agents the same commands', () => {
		const [local, ssh, hosted] = AGENT_MODES.map(paletteFor);
		expect(local.map((c) => c.id)).toContain('openWorkingDirectory');
		expect(ssh).toEqual(local);
		expect(hosted).toEqual(local);
	});

	it.each(AGENT_MODES)(
		'%s: Open Working Directory opens the folder, or shows a remote one in the Files panel',
		(mode) => {
			const session = createModeSession(mode, { id: 's1', fullPath: '/work/atlas' });
			const action = buildNavigationCommands({
				activeSession: session,
				activeSessionId: 's1',
				setQuickActionOpen: close,
				setLeftSidebarOpen: vi.fn(),
				setRightPanelOpen: vi.fn(),
				addNewSession: vi.fn(),
				deleteSession: vi.fn(),
				getOpenInLabel: () => 'Open in Finder',
				platform: 'darwin',
				shortcuts: {},
			}).find((c) => c.id === 'openWorkingDirectory')!;
			action.action();
			expect(openFolderInFileManager).toHaveBeenCalledWith(
				{ path: '/work/atlas', sshRemoteId: mode === 'local' ? undefined : 'r1' },
				{ sessionId: 's1' }
			);
			expect(close).toHaveBeenCalledWith(false);
		}
	);

	it('offers Open Working Directory for an SSH agent before its first spawn', () => {
		const pending = createMockSession({
			id: 's1',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' },
		} as any);
		const ids = buildNavigationCommands({
			activeSession: pending,
			activeSessionId: 's1',
			setQuickActionOpen: close,
			setLeftSidebarOpen: vi.fn(),
			setRightPanelOpen: vi.fn(),
			addNewSession: vi.fn(),
			deleteSession: vi.fn(),
			getOpenInLabel: () => 'Open',
			platform: 'darwin',
			shortcuts: {},
		}).map((a) => a.id);
		expect(ids).toContain('openWorkingDirectory');
	});
});

describe('Toggle Edit/Preview chord badge', () => {
	// The entry toggles the file tab's edit mode when a file tab is active and
	// the chat's plain-text mode otherwise, so its badge names whichever
	// shortcut fires that same action. The chat one ships unbound.
	const fileChord = { id: 'toggleMarkdownMode', label: 'Toggle Edit/Preview', keys: ['Meta', 'e'] };
	const chatChord = { id: 'toggleChatRawText', label: 'Toggle Chat', keys: [] };
	const badgeFor = (activeFileTabId: string | null) =>
		buildTabCommands({
			activeSession: createMockSession({ id: 's1', activeFileTabId }),
			isAiMode: true,
			activeTabInfo: {
				isTerminalMode: false,
				hasActiveTab: true,
				activeUnifiedIndex: 0,
				unifiedTabCount: 1,
				activeTabType: activeFileTabId ? ('file' as const) : ('ai' as const),
			},
			enterToSendAI: true,
			onToggleMarkdownEditMode: vi.fn(),
			setQuickActionOpen: close,
			shortcuts: { toggleMarkdownMode: fileChord, toggleChatRawText: chatChord },
		}).find((a) => a.id === 'toggleMarkdown')?.shortcut;

	it('badges the chat chord when no file tab is active', () => {
		expect(badgeFor(null)).toBe(chatChord);
	});

	it('badges Cmd+E when a file tab is active', () => {
		expect(badgeFor('file-1')).toBe(fileChord);
	});
});
