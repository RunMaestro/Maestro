/**
 * `navigate_command`, answered in the renderer: the keyboard's own walks and
 * filters, each answering with where the window landed.
 *
 * Pinned here: `where` reads the tab really in front (by kind and name), the
 * filter verbs drive the two stores to the asked state rather than flipping
 * them blindly, a walk reports `moved` from what actually changed, and a window
 * without App's agent walk says so instead of claiming a move. The panels are
 * driven to the asked state, a palette row runs by id through the registry the
 * headless palette publishes to, a file opens as Fuzzy File Search's first hit,
 * and an address goes to the browser tab in front.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openAgentFile = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/services/openAgentFile', () => ({ openAgentFile }));
/** No window is drawn here: which modal is on top is what the test says it is. */
const readOpenModal = vi.hoisted(() => vi.fn());
const modalRaisedSince = vi.hoisted(() => vi.fn(() => false));
vi.mock('../../../renderer/utils/openModals', () => ({
	readOpenModal,
	markModals: () => ({ drawn: [], asked: '' }),
	modalsAskedSince: () => false,
	modalsDrawnSince: () => true,
	modalRaisedSince,
}));

import { resetAllStores } from '../../helpers/resetStores';
import { createMockSession } from '../../helpers/mockSession';
import {
	createMockAITab,
	createMockBrowserTab,
	createMockTerminalTab,
} from '../../helpers/mockTab';
import {
	readNavigateLocation,
	readPanelState,
	registerCycleAgent,
	registerDismissTopLayer,
	runNavigateCommand,
} from '../../../renderer/services/interfaceNavigation';
import {
	publishPaletteCommands,
	requestPaletteCommands,
	resetPaletteCommandRegistry,
} from '../../../renderer/services/paletteCommandRegistry';
import { registerGoToUnread } from '../../../renderer/services/unreadNavigation';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { GroupChat } from '../../../shared/group-chat-types';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { cycleSession, jumpToCycleRow } from '../../../renderer/hooks/session/useCycleSession';

const BACKEND = createMockSession({
	id: 'a-backend',
	name: 'Backend',
	aiTabs: [createMockAITab({ id: 't-auth', name: 'Auth bug' })],
	activeTabId: 't-auth',
	terminalTabs: [createMockTerminalTab({ id: 'term-1', name: 'Build' })],
});
const DOCS = createMockSession({
	id: 'a-docs',
	name: 'Docs',
	aiTabs: [createMockAITab({ id: 't-readme', name: 'Readme' })],
	activeTabId: 't-readme',
});

const ROOM = { id: 'g-1', name: 'Launch plan' } as GroupChat;

beforeEach(() => {
	resetAllStores();
	readOpenModal.mockReturnValue(null);
	useSessionStore.setState({ sessions: [BACKEND, DOCS], activeSessionId: 'a-backend' });
});

afterEach(() => {
	registerCycleAgent(null);
	registerGoToUnread(null);
	registerDismissTopLayer(null);
	resetPaletteCommandRegistry();
	openAgentFile.mockClear();
});

describe('readNavigateLocation', () => {
	it('names the agent and the AI tab in front', () => {
		expect(readNavigateLocation()).toEqual({
			agentId: 'a-backend',
			agentName: 'Backend',
			tabId: 't-auth',
			tabName: 'Auth bug',
			tabKind: 'ai',
		});
	});

	it('names a terminal tab when the agent is in terminal mode', () => {
		useSessionStore.setState({
			sessions: [{ ...BACKEND, inputMode: 'terminal', activeTerminalTabId: 'term-1' }, DOCS],
		});
		expect(readNavigateLocation()).toMatchObject({ tabId: 'term-1', tabKind: 'terminal' });
	});

	it('names the group chat in front instead of the agent behind it', () => {
		useGroupChatStore.setState({
			groupChats: [ROOM],
			activeGroupChatId: 'g-1',
		});
		expect(readNavigateLocation()).toEqual({
			agentId: null,
			agentName: null,
			tabId: null,
			tabName: null,
			tabKind: null,
			groupChat: { id: 'g-1', name: 'Launch plan' },
		});
	});

	it('is all nulls with no agent', () => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		expect(readNavigateLocation().agentId).toBeNull();
	});
});

describe('runNavigateCommand: overview', () => {
	it('reports each agent with the tabs the strip draws, and moves nothing', async () => {
		const busy = createMockSession({
			id: 'a-busy',
			name: 'Busy',
			state: 'busy',
			aiTabs: [
				createMockAITab({ id: 't-1', name: 'Auth bug', hasUnread: true, starred: true }),
				createMockAITab({ id: 't-2', name: null, inputValue: 'half a thought' }),
				// A consult: unread, but no chip exists to clear it.
				createMockAITab({ id: 't-3', name: 'Consult', hasUnread: true, hidden: true }),
			],
			activeTabId: 't-1',
			unifiedTabOrder: [
				{ type: 'ai', id: 't-1' },
				{ type: 'ai', id: 't-2' },
				{ type: 'ai', id: 't-3' },
			],
		});
		useSessionStore.setState({ sessions: [busy], activeSessionId: 'a-busy' });

		const result = await runNavigateCommand({ action: 'overview' });
		expect(result.moved).toBe(false);
		expect(result.overview).toMatchObject({
			activeAgentId: 'a-busy',
			agents: [
				{
					id: 'a-busy',
					state: 'working',
					tabs: [
						{ id: 't-1', kind: 'ai', name: 'Auth bug', unread: true, starred: true },
						{ id: 't-2', kind: 'ai', name: null, draft: true },
					],
				},
			],
		});
		expect(result.overview?.agents[0].tabs).toHaveLength(2);
	});

	it('counts worktrees on their parent, and marks an agent whose group is parked', async () => {
		useSessionStore.setState({
			sessions: [
				createMockSession({ id: 'a-parent', name: 'Parent' }),
				createMockSession({ id: 'a-tree', name: 'fix/one', parentSessionId: 'a-parent' }),
				createMockSession({ id: 'a-old', name: 'Old', groupId: 'g-old' }),
			],
			groups: [{ id: 'g-old', name: 'Archive', emoji: '', collapsed: false, hidden: true }],
			activeSessionId: 'a-parent',
		});

		const [parent, tree, old] = (await runNavigateCommand({ action: 'overview' })).overview!.agents;
		expect(parent).toMatchObject({ id: 'a-parent', worktrees: 1 });
		expect(tree).not.toHaveProperty('worktrees');
		expect(old).toMatchObject({ group: 'Archive', parked: true });
		expect(parent).not.toHaveProperty('parked');
	});
});

describe('runNavigateCommand: unread filters', () => {
	it('drives both filters on, then one off, to the state asked', () => {
		const on = runNavigateCommand({ action: 'unread-filter', scope: 'both', mode: 'on' });
		expect(on.filters).toEqual({ agents: true, tabs: true });

		// "On" again is not a flip: asking for the state twice leaves it there.
		runNavigateCommand({ action: 'unread-filter', scope: 'both', mode: 'on' });
		expect(useUIStore.getState().showUnreadOnly).toBe(true);

		const off = runNavigateCommand({ action: 'unread-filter', scope: 'tabs', mode: 'off' });
		expect(off.filters).toEqual({ agents: true, tabs: false });
	});

	it('toggles one filter without touching the other', () => {
		runNavigateCommand({ action: 'unread-filter', scope: 'agents', mode: 'toggle' });
		expect(useUIStore.getState()).toMatchObject({
			showUnreadAgentsOnly: true,
			showUnreadOnly: false,
		});
	});

	it('completes a half-filtered view when both are toggled', () => {
		useUIStore.setState({ showUnreadAgentsOnly: true, showUnreadOnly: false });
		const result = runNavigateCommand({ action: 'unread-filter', scope: 'both', mode: 'toggle' });
		expect(result.filters).toEqual({ agents: true, tabs: true });
	});
});

describe('runNavigateCommand: walks', () => {
	it('reports an agent walk as moved only when the agent changed', async () => {
		const jumpTo = () => ({ count: 0, landed: false });
		registerCycleAgent({
			cycle: () => {
				useSessionStore.setState({ activeSessionId: 'a-docs' });
				return { count: 2, landed: true };
			},
			jumpTo,
		});
		const moved = await runNavigateCommand({ action: 'agent', direction: 'next' });
		expect(moved).toMatchObject({ success: true, moved: true });
		expect(moved.location).toMatchObject({ agentName: 'Docs', tabName: 'Readme' });

		registerCycleAgent({ cycle: () => ({ count: 1, landed: true }), jumpTo });
		const still = await runNavigateCommand({ action: 'agent', direction: 'previous' });
		expect(still.moved).toBe(false);
	});

	it('refuses an agent walk in a window without App, instead of claiming one', async () => {
		expect(await runNavigateCommand({ action: 'agent', direction: 'next' })).toMatchObject({
			success: false,
		});
	});

	it('walks unread through the registered walk and reports whether it jumped', () => {
		expect(runNavigateCommand({ action: 'unread', direction: 'next' }).moved).toBe(false);
		registerGoToUnread(() => ({ jumped: true, agentSessionId: 'a-docs' }));
		expect(runNavigateCommand({ action: 'unread', direction: 'next' }).moved).toBe(true);
	});

	it('says which modal is on top, and null rather than nothing when none is', () => {
		expect(runNavigateCommand({ action: 'where' })).toMatchObject({ modal: null });
		const modal = { surface: 'settings', label: 'Settings', tab: null, tabs: [], under: [] };
		readOpenModal.mockReturnValue(modal);
		expect(runNavigateCommand({ action: 'where' })).toMatchObject({ moved: false, modal });
	});

	it('answers where without moving', () => {
		expect(runNavigateCommand({ action: 'where' })).toMatchObject({
			success: true,
			moved: false,
			filters: { agents: false, tabs: false },
		});
	});
});

describe('runNavigateCommand: an agent by place', () => {
	const OPS = createMockSession({
		id: 'a-ops',
		name: 'Ops',
		aiTabs: [createMockAITab({ id: 't-deploy', name: 'Deploy' })],
		activeTabId: 't-deploy',
	});

	beforeEach(() => {
		useSessionStore.setState({ sessions: [BACKEND, DOCS, OPS], activeSessionId: 'a-backend' });
		// The real walk, on the collapsed Left Bar's order, so a place and a step
		// are counted on one list.
		const deps = { sortedSessions: [BACKEND, DOCS, OPS], handleOpenGroupChat: vi.fn() };
		useUIStore.setState({ leftSidebarOpen: false });
		registerCycleAgent({
			cycle: (direction) => cycleSession(direction, deps),
			jumpTo: (position) => jumpToCycleRow(position, deps),
		});
	});

	it('lands on the agent a step would reach from the one before it', async () => {
		const third = await runNavigateCommand({ action: 'agent', index: 3 });
		expect(third).toMatchObject({ success: true, moved: true });
		expect(third.location?.agentName).toBe('Ops');

		useSessionStore.setState({ activeSessionId: 'a-docs' });
		const step = await runNavigateCommand({ action: 'agent', direction: 'next' });
		expect(step.location?.agentName).toBe('Ops');
	});

	it('reads last as the end of the walk, and a place already in front as no move', async () => {
		const last = await runNavigateCommand({ action: 'agent', index: 'last' });
		expect(last.location?.agentName).toBe('Ops');
		expect(await runNavigateCommand({ action: 'agent', index: 3 })).toMatchObject({
			success: true,
			moved: false,
		});
	});

	it('refuses a place past the end with the count, and stays put', async () => {
		expect(await runNavigateCommand({ action: 'agent', index: 4 })).toEqual({
			success: false,
			error: 'There are only 3 agents.',
		});
		expect(useSessionStore.getState().activeSessionId).toBe('a-backend');
	});

	it('counts only the agents the Left Bar filter leaves', async () => {
		useUIStore.setState({ sessionFilter: 'docs' });
		const first = await runNavigateCommand({ action: 'agent', index: 1 });
		expect(first.location?.agentName).toBe('Docs');
		expect(await runNavigateCommand({ action: 'agent', index: 2 })).toMatchObject({
			success: false,
			error: 'There is only 1 agent.',
		});
	});
});

describe('runNavigateCommand: the walk onto a group chat', () => {
	beforeEach(() => {
		useGroupChatStore.setState({
			groupChats: [ROOM],
			activeGroupChatId: null,
		});
		useUIStore.setState({ leftSidebarOpen: true });
		useSettingsStore.setState({ groupChatsExpanded: true, ungroupedCollapsed: false });
		// The real walk, with a room that opens after its record loads, as App's does.
		const deps = {
			sortedSessions: [BACKEND, DOCS],
			handleOpenGroupChat: (id: string) =>
				void setTimeout(() => useGroupChatStore.setState({ activeGroupChatId: id }), 20),
		};
		registerCycleAgent({
			cycle: (direction) => cycleSession(direction, deps),
			jumpTo: (position) => jumpToCycleRow(position, deps),
		});
	});

	it('waits for the room, says it landed there, and says so again as no move', async () => {
		const landed = await runNavigateCommand({ action: 'agent', index: 'last' });
		expect(landed).toMatchObject({
			success: true,
			moved: true,
			location: { agentName: null, groupChat: { name: 'Launch plan' } },
		});
		expect(await runNavigateCommand({ action: 'agent', index: 'last' })).toMatchObject({
			moved: false,
			location: { groupChat: { id: 'g-1' } },
		});
	});

	it('counts leaving the room as a move, even back to the agent that was under it', async () => {
		useGroupChatStore.setState({ activeGroupChatId: 'g-1' });
		expect(await runNavigateCommand({ action: 'agent', index: 1 })).toMatchObject({
			moved: true,
			location: { agentName: 'Backend' },
		});
	});

	it('refuses the tab verbs while the room is in front', () => {
		useGroupChatStore.setState({ activeGroupChatId: 'g-1' });
		const tab = runNavigateCommand({ action: 'tab', direction: 'next' });
		expect(tab).toMatchObject({ success: false });
		expect(tab.error).toContain('Launch plan');
	});
});

describe('runNavigateCommand: an agent or a tab by name', () => {
	it('lands on the tab of that name in any case, and says when there is none', () => {
		const tabs = [
			createMockAITab({ id: 't-1', name: 'Auth bug' }),
			createMockAITab({ id: 't-2', name: 'Release Notes' }),
		];
		useSessionStore.setState({
			sessions: [{ ...BACKEND, aiTabs: tabs, activeTabId: 't-1' }, DOCS],
		});
		// The unread filter hides it from the strip, not from its name.
		useUIStore.setState({ showUnreadOnly: true });
		expect(runNavigateCommand({ action: 'tab', name: 'release notes' })).toMatchObject({
			success: true,
			moved: true,
			location: { tabId: 't-2' },
		});
		expect(runNavigateCommand({ action: 'tab', name: 'Readme' })).toEqual({
			success: false,
			error: 'There is no tab "Readme" on Backend',
		});
	});

	it('reaches a tab tiled into a group through its pane, which has no slot in the strip', () => {
		const tabs = [
			createMockAITab({ id: 't-1', name: 'Auth bug' }),
			createMockAITab({ id: 't-2', name: 'Release Notes' }),
		];
		useSessionStore.setState({
			sessions: [
				{
					...BACKEND,
					aiTabs: tabs,
					activeTabId: 't-1',
					unifiedTabOrder: [{ type: 'ai', id: 't-1' }],
				},
				DOCS,
			],
		});
		expect(runNavigateCommand({ action: 'tab', name: 'Release Notes' })).toMatchObject({
			success: true,
			moved: true,
			location: { tabId: 't-2' },
		});
	});

	it('lands on the agent of that name, and leaves the one in front alone', async () => {
		expect(await runNavigateCommand({ action: 'agent', name: 'docs' })).toMatchObject({
			moved: true,
			location: { agentName: 'Docs' },
		});
		expect(await runNavigateCommand({ action: 'agent', name: 'Docs' })).toMatchObject({
			success: true,
			moved: false,
		});
	});
});

describe('runNavigateCommand: a tab by place', () => {
	const tabs = ['t-1', 't-2', 't-3'].map((id, i) =>
		createMockAITab({ id, name: `Tab ${i + 1}`, hasUnread: id === 't-3' })
	);
	const WORK = createMockSession({ id: 'a-work', name: 'Work', aiTabs: tabs, activeTabId: 't-1' });

	beforeEach(() => {
		useSessionStore.setState({ sessions: [WORK], activeSessionId: 'a-work' });
	});

	it('lands on the tab at that place in the strip, and on the last one', () => {
		const second = runNavigateCommand({ action: 'tab', index: 2 });
		expect(second).toMatchObject({ success: true, moved: true });
		expect(second.location?.tabName).toBe('Tab 2');
		expect(runNavigateCommand({ action: 'tab', index: 'last' }).location?.tabName).toBe('Tab 3');
		expect(runNavigateCommand({ action: 'tab', index: 3 }).moved).toBe(false);
	});

	it('refuses a place past the end with the count', () => {
		expect(runNavigateCommand({ action: 'tab', index: 5 })).toEqual({
			success: false,
			error: 'There are only 3 tabs.',
		});
	});

	it('counts the strip the unread filter draws, as Cmd+2 does', () => {
		useUIStore.setState({ showUnreadOnly: true });
		// The tab in front and the unread one are drawn; Tab 2 is not.
		expect(runNavigateCommand({ action: 'tab', index: 3 })).toMatchObject({
			success: false,
			error: 'There are only 2 tabs.',
		});
		expect(runNavigateCommand({ action: 'tab', index: 2 }).location?.tabName).toBe('Tab 3');
	});
});

describe('runNavigateCommand: panels', () => {
	it('closes and opens the Left Bar, bringing it back from hidden', () => {
		expect(runNavigateCommand({ action: 'panel', side: 'left', mode: 'close' })).toMatchObject({
			moved: true,
			panels: { left: false },
		});
		// Already closed: asked for, and nothing changed.
		expect(runNavigateCommand({ action: 'panel', side: 'left', mode: 'close' }).moved).toBe(false);

		useUIStore.setState({ leftSidebarHidden: true });
		runNavigateCommand({ action: 'panel', side: 'left', mode: 'open' });
		expect(useUIStore.getState()).toMatchObject({
			leftSidebarOpen: true,
			leftSidebarHidden: false,
		});
	});

	it('turns the Right Bar to a tab and opens it', () => {
		useUIStore.setState({ rightPanelOpen: false, activeRightTab: 'files' });
		const result = runNavigateCommand({
			action: 'panel',
			side: 'right',
			mode: 'open',
			tab: 'history',
		});
		expect(result.panels).toEqual({ ...readPanelState(), right: true, rightTab: 'history' });
	});

	it('toggling to a tab that is not showing turns the open bar to it instead of closing it', () => {
		useUIStore.setState({ rightPanelOpen: true, activeRightTab: 'files' });
		runNavigateCommand({ action: 'panel', side: 'right', mode: 'toggle', tab: 'autorun' });
		expect(readPanelState()).toMatchObject({ right: true, rightTab: 'autorun' });

		// The same tab again is a plain toggle.
		runNavigateCommand({ action: 'panel', side: 'right', mode: 'toggle', tab: 'autorun' });
		expect(readPanelState().right).toBe(false);
	});
});

describe('runNavigateCommand: the command palette', () => {
	it('lists the published rows without the ones that only work inside the open palette', async () => {
		publishPaletteCommands([
			{ id: 'gitDiff', label: 'Git: View Diff', keywords: ['changes'], run: () => {} },
			{ id: 'moveToGroup', label: 'Move to Group...', run: () => {} },
		]);
		const result = await runNavigateCommand({ action: 'commands' });
		expect(result.commands).toEqual([
			{ id: 'gitDiff', label: 'Git: View Diff', keywords: ['changes'] },
		]);
	});

	it('runs a row by id and answers which one ran', async () => {
		const run = vi.fn();
		publishPaletteCommands([{ id: 'gitDiff', label: 'Git: View Diff', run }]);
		const result = await runNavigateCommand({ action: 'command', id: 'gitDiff' });
		expect(run).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({
			success: true,
			ran: { id: 'gitDiff', label: 'Git: View Diff' },
		});
	});

	it('refuses an id the palette does not list right now', async () => {
		publishPaletteCommands([{ id: 'gitDiff', label: 'Git: View Diff', run: () => {} }]);
		expect(await runNavigateCommand({ action: 'command', id: 'gone' })).toMatchObject({
			success: false,
		});
	});

	it('raises demand and waits for the headless palette to publish', async () => {
		const pending = requestPaletteCommands(1000);
		publishPaletteCommands([{ id: 'a', label: 'A', run: () => {} }]);
		expect((await pending)?.map((command) => command.id)).toEqual(['a']);
	});

	it('answers null, never a hang, when no palette ever publishes', async () => {
		vi.useFakeTimers();
		try {
			const pending = requestPaletteCommands(50);
			await vi.advanceTimersByTimeAsync(60);
			expect(await pending).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('runNavigateCommand: files, the browser, and dismiss', () => {
	const tree = [
		{
			name: 'docs',
			type: 'folder',
			children: [{ name: 'README.md', type: 'file' }],
		},
		{ name: 'package.json', type: 'file' },
	];

	it("opens Fuzzy File Search's first hit under the agent's Files root", () => {
		useSessionStore.setState({
			// projectRoot is the working directory the Files panel roots at; cwd alone is the fallback.
			sessions: [{ ...BACKEND, cwd: '/repo', projectRoot: '/repo', fileTree: tree }, DOCS],
		});
		const result = runNavigateCommand({ action: 'file', query: 'readme' });
		expect(result).toMatchObject({ success: true, file: { path: 'docs/README.md' } });
		expect(openAgentFile).toHaveBeenCalledWith('a-backend', '/repo/docs/README.md');
	});

	it('says no file matches, and that a file list has not loaded, without opening anything', () => {
		expect(runNavigateCommand({ action: 'file', query: 'readme' })).toMatchObject({
			success: false,
		});
		useSessionStore.setState({ sessions: [{ ...BACKEND, fileTree: tree }, DOCS] });
		expect(runNavigateCommand({ action: 'file', query: 'zzzqqq' })).toMatchObject({
			success: false,
			error: 'No file matches "zzzqqq"',
		});
		expect(openAgentFile).not.toHaveBeenCalled();
	});

	it('points the browser tab in front at an address through its explicit-navigation field', () => {
		useSessionStore.setState({
			sessions: [
				{
					...BACKEND,
					browserTabs: [createMockBrowserTab({ id: 'web-1' })],
					activeBrowserTabId: 'web-1',
				},
				DOCS,
			],
		});
		const result = runNavigateCommand({ action: 'browse', address: 'github.com' });
		expect(result).toMatchObject({ success: true, url: 'https://github.com/' });
		const tab = useSessionStore.getState().sessions[0].browserTabs?.[0];
		expect(tab).toMatchObject({ url: 'https://github.com/', requestedUrl: 'https://github.com/' });
	});

	it('refuses a file: address to the browser, which opens local files only through nav file', () => {
		useSessionStore.setState({
			sessions: [
				{
					...BACKEND,
					browserTabs: [createMockBrowserTab({ id: 'web-1' })],
					activeBrowserTabId: 'web-1',
				},
				DOCS,
			],
		});
		const result = runNavigateCommand({ action: 'browse', address: 'file:///etc/passwd' });
		expect(result).toMatchObject({ success: false });
		const untouched = createMockBrowserTab({ id: 'web-1' });
		expect(useSessionStore.getState().sessions[0].browserTabs?.[0]).toMatchObject({
			url: untouched.url,
		});
	});

	it('closes the top modal through the layer stack and reports whether one closed', async () => {
		expect(await runNavigateCommand({ action: 'dismiss' })).toMatchObject({ success: false });
		registerDismissTopLayer(async () => true);
		expect(await runNavigateCommand({ action: 'dismiss' })).toMatchObject({ moved: true });
		registerDismissTopLayer(async () => false);
		expect(await runNavigateCommand({ action: 'dismiss' })).toMatchObject({ moved: false });
	});

	it('does not count a modal that raised its own question as closed', async () => {
		registerDismissTopLayer(async () => true);
		modalRaisedSince.mockReturnValueOnce(true);
		expect(await runNavigateCommand({ action: 'dismiss' })).toMatchObject({
			success: true,
			moved: false,
		});
	});
});
