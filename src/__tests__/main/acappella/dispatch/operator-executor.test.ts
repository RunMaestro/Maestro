/**
 * The Operator's executor: each action reaches the renderer through a channel a
 * click or `maestro-cli` already uses, and says back one short line.
 *
 * What is pinned here: a go-to is a navigation (empty prompt, so nothing is
 * ever sent), a walk says so honestly when there is nothing to move to, a
 * surface whose Encore Feature is off is refused by name instead of opened,
 * every tab action lands on the agent the WINDOW has in front, and an action
 * the screen already shows is flashed there instead of spoken.
 */

import { describe, expect, it, vi } from 'vitest';

// The bridge is faked per test; these keep Electron out of the module graph.
vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../../../main/utils/safe-send', () => ({
	isWebContentsAvailable: (win: unknown) => !!win,
}));
vi.mock('../../../../main/web-server/callbacks/remoteRequest', () => ({
	requestFromRenderer: vi.fn(),
	createRendererBridge: vi.fn(),
}));

import { createVoiceOperatorExecutor } from '../../../../main/acappella/dispatch/operator-executor';
import { VoiceDispatchError } from '../../../../main/acappella/voice-session-service';
import type { RosterAgent } from '../../../../shared/acappella/protocol';
import type { RouteDecision } from '../../../../shared/acappella/route-decision';
import type {
	NavigateLocation,
	NavigateRequest,
	NavigateResult,
} from '../../../../shared/interfaceNavigation';
import type { WorkspaceOverview } from '../../../../shared/workspaceOverview';
import type { NewAITabWithPromptResult } from '../../../../main/web-server/types';

const ROSTER: RosterAgent[] = [
	{
		sessionId: 'a-backend',
		name: 'Backend',
		agentType: 'claude-code',
		cwd: '/repo',
		tabs: [
			{ id: 't-auth', name: 'Auth bug', lastActiveAt: null },
			{ id: 't-blank', name: null, lastActiveAt: null },
		],
	},
	{
		sessionId: 'a-docs',
		name: 'Docs',
		agentType: 'codex',
		cwd: '/docs',
		tabs: [{ id: 't-readme', name: 'Readme', lastActiveAt: null }],
	},
];

const OVERVIEW: WorkspaceOverview = {
	activeAgentId: 'a-backend',
	agents: [
		{
			id: 'a-backend',
			name: 'Backend',
			state: 'idle',
			queued: 0,
			tabs: [{ id: 't-auth', kind: 'ai', name: 'Auth bug', unread: true }],
			snoozed: [],
		},
	],
	groups: [],
	groupChats: [],
};

const AT_AUTH: NavigateLocation = {
	agentId: 'a-backend',
	agentName: 'Backend',
	tabId: 't-auth',
	tabName: 'Auth bug',
	tabKind: 'ai',
};

function setup(
	options: {
		encore?: Record<string, boolean>;
		/** What every navigate answers; `where` reads it as the agent in front. */
		navigated?: Partial<NavigateResult>;
		working?: string[];
		wrote?: { success: boolean; error?: string; tabId?: string; tabName?: string };
	} = {}
) {
	const navigate = vi.fn(async (decision: RouteDecision) => ({
		agentSessionId: 'a-backend',
		agentName: 'Backend',
		tabId: decision.tabId ?? (decision.tabAction === 'new' ? 't-new' : 't-auth'),
		...(decision.tabAction === 'new' ? {} : { tabName: 'Auth bug' }),
		action:
			decision.tabAction === 'new'
				? ('created' as const)
				: decision.tabAction === 'recall'
					? ('recalled' as const)
					: ('focused' as const),
		promptSent: false,
	}));
	const bridge = {
		navigate: vi.fn(
			async (_request: NavigateRequest): Promise<NavigateResult> => ({
				success: true,
				moved: false,
				location: AT_AUTH,
				filters: { agents: false, tabs: false },
				...options.navigated,
			})
		),
		readOverview: vi.fn(async (): Promise<WorkspaceOverview | null> => OVERVIEW),
		openSurface: vi.fn(),
		flash: vi.fn(),
		openTerminalTab: vi.fn(async () => ({ success: true, tabId: 'term-1' })),
		openBrowserTab: vi.fn(async () => ({ success: true, tabId: 'web-1' })),
		writeTerminalTab: vi.fn(async () => options.wrote ?? { success: true, tabName: 'Terminal 1' }),
		closeAiTab: vi.fn(async () => true),
		closeBrowserTab: vi.fn(async () => true),
		askInBackground: vi.fn(
			async (_sessionId: string, _prompt: string): Promise<NewAITabWithPromptResult> => ({
				success: true,
				tabId: 't-new',
			})
		),
	};
	const operate = createVoiceOperatorExecutor({
		navigate,
		bridge,
		getEncoreFeatures: () => options.encore ?? {},
		isAgentWorking: (id) => (options.working ?? []).includes(id),
		getBrowserHomeUrl: () => 'about:blank',
	});
	return { operate, navigate, bridge };
}

describe('createVoiceOperatorExecutor: go-to', () => {
	it('navigates with an empty prompt, so nothing reaches the agent', async () => {
		const { operate, navigate } = setup();
		const result = await operate({ kind: 'go-to', sessionId: 'a-backend' }, { roster: ROSTER });

		expect(navigate).toHaveBeenCalledWith(
			{ target: { sessionId: 'a-backend' }, tabAction: 'current', prompt: '', confidence: 1 },
			ROSTER
		);
		expect(result).toMatchObject({ ok: true, spoken: 'Backend, Auth bug.' });
		expect(result.landing).toMatchObject({ agentSessionId: 'a-backend', tabId: 't-auth' });
	});

	it('recalls a named tab and opens a fresh one, by the same navigator', async () => {
		const { operate, navigate } = setup();
		await operate({ kind: 'go-to', sessionId: 'a-backend', tabId: 't-auth' }, { roster: ROSTER });
		expect(navigate.mock.calls[0][0]).toMatchObject({
			tabAction: 'recall',
			tabId: 't-auth',
			prompt: '',
		});

		const created = await operate(
			{ kind: 'go-to', sessionId: 'a-backend', newTab: true, tabName: 'Perf' },
			{ roster: ROSTER }
		);
		expect(navigate.mock.calls[1][0]).toMatchObject({
			tabAction: 'new',
			tabName: 'Perf',
			prompt: '',
		});
		expect(created.spoken).toBe('New tab on Backend.');
	});

	it('lets a navigator failure reach the session service', async () => {
		const { operate, navigate } = setup();
		navigate.mockRejectedValueOnce(new VoiceDispatchError('The tab is gone'));
		await expect(
			operate({ kind: 'go-to', sessionId: 'a-backend', tabId: 't-gone' }, { roster: ROSTER })
		).rejects.toBeInstanceOf(VoiceDispatchError);
	});
});

const walk = (action: 'unread' | 'agent' | 'tab', direction: 'next' | 'previous' = 'next') =>
	({ kind: 'navigate', request: { action, direction } }) as const;

describe('createVoiceOperatorExecutor: navigate', () => {
	it('says there is nothing unread rather than claiming a move', async () => {
		const { operate, bridge } = setup({ navigated: { moved: false } });
		const result = await operate(walk('unread', 'previous'), { roster: ROSTER });
		expect(bridge.navigate).toHaveBeenCalledWith({ action: 'unread', direction: 'previous' });
		expect(result).toEqual({ ok: false, spoken: 'Nothing unread.' });
	});

	it('names where a walk landed, from the window rather than the store', async () => {
		const { operate } = setup({ navigated: { moved: true } });
		const result = await operate(walk('agent'), { roster: ROSTER });
		expect(result).toMatchObject({ ok: true, spoken: 'Backend, Auth bug.' });
		expect(result.landing).toMatchObject({ tabId: 't-auth', action: 'focused' });
	});

	it('says which modal is on top before where the window is', async () => {
		const modal = { surface: 'settings', label: 'Settings', tab: null, tabs: [], under: [] };
		const { operate } = setup({ navigated: { moved: false, modal } });
		const where = { kind: 'navigate', request: { action: 'where' } } as const;
		expect((await operate(where, { roster: ROSTER })).spoken).toMatch(/^Settings is on top\. /);
	});

	it('says a cycle with nowhere to go is nothing to move to', async () => {
		const { operate } = setup({ navigated: { moved: false } });
		expect((await operate(walk('tab'), { roster: ROSTER })).spoken).toBe('Nothing to move to.');
	});

	it('names the filters an unread-filter command left on', async () => {
		const { operate, bridge } = setup({ navigated: { filters: { agents: true, tabs: true } } });
		const request = { action: 'unread-filter', scope: 'both', mode: 'on' } as const;
		const result = await operate({ kind: 'navigate', request }, { roster: ROSTER });
		expect(bridge.navigate).toHaveBeenCalledWith(request);
		expect(result.spoken).toBe('Unread only.');

		const off = setup({ navigated: { filters: { agents: false, tabs: false } } });
		const cleared = await off.operate(
			{ kind: 'navigate', request: { ...request, mode: 'off' } },
			{ roster: ROSTER }
		);
		expect(cleared.spoken).toBe('Showing everything.');
	});

	it('turns a refused navigate into an error the user hears', async () => {
		const { operate } = setup({ navigated: { success: false, error: 'No window' } });
		await expect(operate(walk('agent'), { roster: ROSTER })).rejects.toThrow('No window');
	});

	it('says a place already in front is where the user is, not nothing to move to', async () => {
		const { operate } = setup({ navigated: { moved: false } });
		const place = { kind: 'navigate', request: { action: 'tab', index: 2 } } as const;
		const result = await operate(place, { roster: ROSTER });
		expect(result).toMatchObject({ ok: true });
		expect(result.spoken).toMatch(/^Already on /);
	});

	it('speaks a place past the end as the count the window refused it with', async () => {
		const { operate } = setup({
			navigated: { success: false, error: 'There are only 4 agents.' },
		});
		const place = { kind: 'navigate', request: { action: 'agent', index: 9 } } as const;
		await expect(operate(place, { roster: ROSTER })).rejects.toThrow('There are only 4 agents.');
	});
});

describe('createVoiceOperatorExecutor: tabs and terminals', () => {
	it('opens a new chat tab on the agent in front through the navigator', async () => {
		const { operate, navigate } = setup();
		const result = await operate({ kind: 'open-tab', tab: 'ai' }, { roster: ROSTER });
		expect(navigate.mock.calls[0][0]).toMatchObject({
			target: { sessionId: 'a-backend' },
			tabAction: 'new',
			prompt: '',
		});
		expect(result.spoken).toBe('New tab on Backend.');
	});

	it('opens a terminal, a blank browser, and an address on the agent in front', async () => {
		const { operate, bridge } = setup();
		expect(await operate({ kind: 'open-tab', tab: 'terminal' }, { roster: ROSTER })).toEqual({
			ok: true,
			spoken: 'New terminal on Backend',
			quiet: true,
		});
		expect(bridge.openTerminalTab).toHaveBeenCalledWith('a-backend', {});

		await operate({ kind: 'open-tab', tab: 'browser' }, { roster: ROSTER });
		expect(bridge.openBrowserTab).toHaveBeenLastCalledWith('a-backend', 'about:blank');

		const site = await operate(
			{ kind: 'open-tab', tab: 'browser', url: 'https://github.com' },
			{ roster: ROSTER }
		);
		expect(bridge.openBrowserTab).toHaveBeenLastCalledWith('a-backend', 'https://github.com');
		expect(site).toEqual({ ok: true, spoken: 'github.com', quiet: true });
		expect(bridge.flash).toHaveBeenLastCalledWith('github.com');
	});

	it('refuses a tab action when no agent is open', async () => {
		const { operate } = setup({
			navigated: {
				location: { agentId: null, agentName: null, tabId: null, tabName: null, tabKind: null },
			},
		});
		await expect(operate({ kind: 'close-tab' }, { roster: ROSTER })).rejects.toThrow(
			'No agent is open.'
		);
	});

	it('says a group chat is in front, not an agent, when a tab action covers one', async () => {
		const { operate } = setup({
			navigated: {
				location: {
					agentId: null,
					agentName: null,
					tabId: null,
					tabName: null,
					tabKind: null,
					groupChat: { id: 'g-1', name: 'Launch plan' },
				},
			},
		});
		await expect(operate({ kind: 'close-tab' }, { roster: ROSTER })).rejects.toThrow(
			'A group chat is in front, not an agent.'
		);
	});

	it('closes the chat tab in front, and a browser tab by its own verb', async () => {
		const chat = setup();
		expect((await chat.operate({ kind: 'close-tab' }, { roster: ROSTER })).spoken).toBe(
			'Closed Auth bug'
		);
		expect(chat.bridge.closeAiTab).toHaveBeenCalledWith('a-backend', 't-auth');

		const page = setup({
			navigated: {
				location: { ...AT_AUTH, tabId: 'web-1', tabName: 'GitHub', tabKind: 'browser' },
			},
		});
		await page.operate({ kind: 'close-tab' }, { roster: ROSTER });
		expect(page.bridge.closeBrowserTab).toHaveBeenCalledWith('web-1');
		expect(page.bridge.closeAiTab).not.toHaveBeenCalled();
	});

	it('runs a command with Enter and types one without it', async () => {
		const { operate, bridge } = setup();
		const ran = await operate(
			{ kind: 'terminal-input', text: 'npm test', submit: true },
			{ roster: ROSTER }
		);
		expect(bridge.writeTerminalTab).toHaveBeenLastCalledWith('a-backend', { data: 'npm test\n' });
		expect(ran.spoken).toBe('Running in Terminal 1.');

		await operate(
			{ kind: 'terminal-input', text: 'git status', submit: false },
			{ roster: ROSTER }
		);
		expect(bridge.writeTerminalTab).toHaveBeenLastCalledWith('a-backend', { data: 'git status' });
	});

	it('writes to the terminal in front by its id', async () => {
		const { operate, bridge } = setup({
			navigated: { location: { ...AT_AUTH, tabId: 'term-2', tabKind: 'terminal' } },
		});
		await operate({ kind: 'terminal-input', text: 'ls', submit: true }, { roster: ROSTER });
		expect(bridge.writeTerminalTab).toHaveBeenCalledWith('a-backend', {
			tabRef: 'term-2',
			data: 'ls\n',
		});
	});

	it('opens a terminal that starts with the command when the agent has none', async () => {
		const { operate, bridge } = setup({ wrote: { success: false, error: 'No terminal tab' } });
		const result = await operate(
			{ kind: 'terminal-input', text: 'npm test', submit: true },
			{ roster: ROSTER }
		);
		expect(bridge.openTerminalTab).toHaveBeenCalledWith('a-backend', { command: 'npm test' });
		expect(result.spoken).toBe('Running in a new terminal on Backend.');
	});

	it('types into a new empty terminal when the agent has none, and names the tab it used', async () => {
		const { operate, bridge } = setup();
		bridge.writeTerminalTab
			.mockResolvedValueOnce({ success: false, error: 'No terminal tab' })
			.mockResolvedValueOnce({ success: true, tabId: 'term-1', tabName: 'Terminal 1' });
		const result = await operate(
			{ kind: 'terminal-input', text: 'npm test', submit: false },
			{ roster: ROSTER }
		);
		// No command: a typed line waits at the new shell's prompt instead of running.
		expect(bridge.openTerminalTab).toHaveBeenCalledWith('a-backend', {});
		expect(bridge.writeTerminalTab).toHaveBeenLastCalledWith('a-backend', {
			tabRef: 'term-1',
			data: 'npm test',
		});
		expect(result.spoken).toBe('Typed in a new terminal on Backend.');
		expect(result.terminal).toEqual({
			agentSessionId: 'a-backend',
			tabId: 'term-1',
			tabName: 'Terminal 1',
		});
	});

	it('writes to a chosen terminal without asking what is in front, and reports it gone', async () => {
		const target = { agentSessionId: 'a-docs', tabId: 'term-9', tabName: 'Terminal 2' };
		const { operate, bridge } = setup({
			wrote: { success: true, tabId: 'term-9', tabName: 'Terminal 2' },
		});
		const result = await operate(
			{ kind: 'terminal-input', text: '', submit: true, target },
			{ roster: ROSTER }
		);
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.writeTerminalTab).toHaveBeenCalledWith('a-docs', {
			tabRef: 'term-9',
			data: '\n',
		});
		expect(result.spoken).toBe('Running in Terminal 2.');

		bridge.writeTerminalTab.mockResolvedValueOnce({ success: false, error: 'Terminal has exited' });
		await expect(
			operate({ kind: 'terminal-input', text: '', submit: true, target }, { roster: ROSTER })
		).rejects.toThrow('Terminal has exited');
		// A chosen terminal is never swapped for a new one.
		expect(bridge.openTerminalTab).not.toHaveBeenCalled();
	});
});

describe('createVoiceOperatorExecutor: report-working', () => {
	it('names the agents that are working right now', async () => {
		expect((await setup().operate({ kind: 'report-working' }, { roster: ROSTER })).spoken).toBe(
			'Nobody is working.'
		);
		const both = setup({ working: ['a-backend', 'a-docs'] });
		expect((await both.operate({ kind: 'report-working' }, { roster: ROSTER })).spoken).toBe(
			'Backend and Docs are working.'
		);
	});
});

describe('createVoiceOperatorExecutor: answer', () => {
	const question = { ask: 'count', subject: 'tab', state: 'unread' } as const;

	it('answers out loud from a read that raises no window', async () => {
		const { operate, bridge } = setup();
		expect(await operate({ kind: 'answer', question }, { roster: ROSTER })).toEqual({
			ok: true,
			spoken: '1 unread tab, on Backend.',
			answer: true,
		});
		expect(bridge.navigate).not.toHaveBeenCalled();
	});

	it('fails out loud rather than saying zero when the window does not answer', async () => {
		const { operate, bridge } = setup();
		bridge.readOverview.mockResolvedValueOnce(null);
		await expect(operate({ kind: 'answer', question }, { roster: ROSTER })).rejects.toBeInstanceOf(
			VoiceDispatchError
		);
	});
});

describe('createVoiceOperatorExecutor: ask-agents', () => {
	const fleet: WorkspaceOverview = {
		...OVERVIEW,
		agents: [
			{ ...OVERVIEW.agents[0], worktrees: 2 },
			{ id: 'a-docs', name: 'Docs', state: 'idle', queued: 0, tabs: [], snoozed: [], worktrees: 1 },
			{ id: 'a-site', name: 'Site', state: 'idle', queued: 0, tabs: [], snoozed: [] },
		],
	};
	const request = {
		kind: 'ask-agents' as const,
		audience: { state: 'worktrees' as const },
		prompt: 'Clean up any finished work trees.',
	};
	const members = [
		{ id: 'a-backend', name: 'Backend' },
		{ id: 'a-docs', name: 'Docs' },
	];

	it('names the agents and sends nothing until a yes', async () => {
		const { operate, bridge } = setup();
		bridge.readOverview.mockResolvedValueOnce(fleet);
		expect(await operate(request, { roster: ROSTER })).toEqual({
			ok: false,
			spoken: '2 agents with worktrees: Backend and Docs. Say yes to ask them.',
			confirm: { ...request, members },
		});
		expect(bridge.askInBackground).not.toHaveBeenCalled();
	});

	it('sends the request to exactly the agents that were named', async () => {
		const { operate, bridge } = setup();
		expect(await operate({ ...request, members }, { roster: ROSTER })).toMatchObject({
			ok: true,
			spoken: 'Asked 2 agents.',
		});
		expect(bridge.askInBackground.mock.calls).toEqual([
			['a-backend', request.prompt],
			['a-docs', request.prompt],
		]);
		expect(bridge.readOverview).not.toHaveBeenCalled();
	});

	it('names an agent that did not take it', async () => {
		const { operate, bridge } = setup();
		bridge.askInBackground.mockResolvedValueOnce({ success: false, error: 'No such agent' });
		expect(await operate({ ...request, members }, { roster: ROSTER })).toMatchObject({
			ok: true,
			spoken: 'Asked 1 agent. I got no answer from Backend.',
		});
	});

	it('says there are none instead of asking for a yes', async () => {
		const { operate } = setup();
		expect(await operate(request, { roster: ROSTER })).toEqual({
			ok: false,
			spoken: 'No agents with worktrees.',
		});
	});
});

describe('createVoiceOperatorExecutor: open-surface', () => {
	it('opens a surface over the maestro-cli open channel', async () => {
		const { operate, bridge } = setup();
		const result = await operate({ kind: 'open-surface', surface: 'settings' }, { roster: ROSTER });
		expect(bridge.openSurface).toHaveBeenCalledWith({ surface: 'settings' });
		// On screen the moment it opens, so it is flashed and not spoken.
		expect(result).toEqual({ ok: true, spoken: 'Settings', quiet: true });
		expect(bridge.flash).toHaveBeenCalledWith('Settings');
	});

	it('opens a surface on one of its tabs', async () => {
		const { operate, bridge } = setup();
		const result = await operate(
			{ kind: 'open-surface', surface: 'settings', tab: 'shortcuts' },
			{ roster: ROSTER }
		);
		expect(bridge.openSurface).toHaveBeenCalledWith({ surface: 'settings', tab: 'shortcuts' });
		expect(result.spoken).toBe('Settings: Shortcuts');
	});

	it("opens one agent's surface on the agent in front", async () => {
		const { operate, bridge } = setup();
		await operate({ kind: 'open-surface', surface: 'agent-settings' }, { roster: ROSTER });
		expect(bridge.openSurface).toHaveBeenCalledWith({
			surface: 'agent-settings',
			agent: 'a-backend',
		});
	});

	it('refuses a surface whose Encore Feature is off, and says how to turn it on', async () => {
		const { operate, bridge } = setup({ encore: { maestroCue: false } });
		const result = await operate({ kind: 'open-surface', surface: 'cue' }, { roster: ROSTER });
		expect(bridge.openSurface).not.toHaveBeenCalled();
		expect(result.ok).toBe(false);
		expect(result.spoken).toContain('Maestro Cue');
		expect(result.spoken).not.toContain('→');
	});

	it('opens it once the feature is on', async () => {
		const { operate, bridge } = setup({ encore: { maestroCue: true } });
		await operate({ kind: 'open-surface', surface: 'cue' }, { roster: ROSTER });
		expect(bridge.openSurface).toHaveBeenCalledWith({ surface: 'cue' });
	});

	it('fails by name for a surface that does not exist', async () => {
		const { operate } = setup();
		await expect(
			operate({ kind: 'open-surface', surface: 'nowhere' }, { roster: ROSTER })
		).rejects.toBeInstanceOf(VoiceDispatchError);
	});
});

describe('createVoiceOperatorExecutor: panels, the palette, files, and the browser', () => {
	it('sends a panel command as maestro-cli nav panel does, and flashes what it left', async () => {
		const { operate, bridge } = setup({
			navigated: { moved: true, panels: { left: false, right: true, rightTab: 'history' } },
		});
		const left = await operate({ kind: 'panel', side: 'left', mode: 'close' }, { roster: ROSTER });
		expect(bridge.navigate).toHaveBeenLastCalledWith({
			action: 'panel',
			side: 'left',
			mode: 'close',
		});
		expect(left).toEqual({ ok: true, spoken: 'Left Bar hidden', quiet: true });

		const right = await operate(
			{ kind: 'panel', side: 'right', mode: 'open', tab: 'history' },
			{ roster: ROSTER }
		);
		expect(bridge.navigate).toHaveBeenLastCalledWith({
			action: 'panel',
			side: 'right',
			mode: 'open',
			tab: 'history',
		});
		expect(right.spoken).toBe('Right Bar: History');
	});

	it('runs a palette command by id and acknowledges it by the label the window ran', async () => {
		const { operate, bridge } = setup({
			navigated: { moved: true, ran: { id: 'gitDiff', label: 'Git: View Diff' } },
		});
		const result = await operate(
			{ kind: 'run-command', id: 'gitDiff', label: 'a stale label' },
			{ roster: ROSTER }
		);
		expect(bridge.navigate).toHaveBeenLastCalledWith({ action: 'command', id: 'gitDiff' });
		expect(result).toEqual({ ok: true, spoken: 'Git: View Diff', quiet: true });
	});

	it('says out loud that a palette command is gone', async () => {
		const { operate } = setup({ navigated: { success: false, error: 'No command "x" right now' } });
		await expect(
			operate({ kind: 'run-command', id: 'x', label: 'X' }, { roster: ROSTER })
		).rejects.toThrow('No command "x" right now');
	});

	it('opens a file by query and a page by address', async () => {
		const file = setup({
			navigated: { moved: true, file: { path: 'docs/README.md', name: 'README.md' } },
		});
		expect(
			await file.operate({ kind: 'open-file', query: 'read me.md' }, { roster: ROSTER })
		).toEqual({ ok: true, spoken: 'Opened README.md', quiet: true });
		expect(file.bridge.navigate).toHaveBeenLastCalledWith({ action: 'file', query: 'read me.md' });

		const page = setup({ navigated: { moved: true, url: 'https://news.ycombinator.com/' } });
		expect(
			await page.operate({ kind: 'browse', address: 'hacker news' }, { roster: ROSTER })
		).toEqual({ ok: true, spoken: 'news.ycombinator.com', quiet: true });
		expect(page.bridge.navigate).toHaveBeenLastCalledWith({
			action: 'browse',
			address: 'hacker news',
		});
	});

	it('closes the modal on top, and says so when nothing was open', async () => {
		const open = setup({ navigated: { moved: true } });
		expect(await open.operate({ kind: 'dismiss' }, { roster: ROSTER })).toEqual({
			ok: true,
			spoken: 'Closed',
			quiet: true,
		});
		const none = setup({ navigated: { moved: false } });
		expect(await none.operate({ kind: 'dismiss' }, { roster: ROSTER })).toEqual({
			ok: false,
			spoken: 'Nothing is open to close.',
		});
		expect(none.bridge.flash).not.toHaveBeenCalled();
	});

	it('says what is waiting when the modal asked before it closed', async () => {
		const modal = { surface: null, label: 'Close Document Graph?', tab: null, tabs: [], under: [] };
		const asked = setup({ navigated: { moved: false, modal } });
		expect(await asked.operate({ kind: 'dismiss' }, { roster: ROSTER })).toEqual({
			ok: false,
			spoken: 'Nothing closed. Close Document Graph? is on top.',
		});
	});
});

describe('Operator composer input', () => {
	it('types through the same navigate request as maestro-cli nav type', async () => {
		const { operate, bridge, navigate } = setup({
			navigated: { typedInto: 'composer', typedLabel: 'Auth bug', submitted: false },
		});
		const result = await operate(
			{ kind: 'composer-input', text: 'Review this change' },
			{ roster: ROSTER }
		);
		expect(bridge.navigate).toHaveBeenCalledWith({ action: 'type', text: 'Review this change' });
		expect(result).toEqual({ ok: true, spoken: 'Typed into the Auth bug composer.' });
		expect(navigate).not.toHaveBeenCalled();
	});

	it('submits a dictated line through the same request with submit', async () => {
		const { operate, bridge } = setup({
			navigated: { typedInto: 'field', typedLabel: 'Commit message', submitted: true },
		});
		const result = await operate(
			{ kind: 'composer-input', text: 'Fix the header, again.', submit: true },
			{ roster: ROSTER }
		);
		expect(bridge.navigate).toHaveBeenCalledWith({
			action: 'type',
			text: 'Fix the header, again.',
			submit: true,
		});
		expect(result).toEqual({ ok: true, spoken: 'Typed into Commit message and submitted it.' });
	});

	it('says which box took the text when one had focus', async () => {
		const { operate } = setup({ navigated: { typedInto: 'field', typedLabel: 'Search files' } });
		expect(
			await operate({ kind: 'composer-input', text: 'auth' }, { roster: ROSTER })
		).toMatchObject({ ok: true, spoken: 'Typed into Search files.' });
	});

	it('speaks the refusal when nothing can take the text', async () => {
		const { operate } = setup({
			navigated: { success: false, error: 'No agent is open to type into' },
		});
		await expect(
			operate({ kind: 'composer-input', text: 'hello' }, { roster: ROSTER })
		).rejects.toThrow('No agent is open to type into');
	});
});

describe('createVoiceOperatorExecutor: gestures', () => {
	const place = {
		area: 'history' as const,
		label: 'History',
		axis: 'vertical' as const,
		unit: 'pixel' as const,
		position: 900,
		max: 900,
		percent: 100,
		atTop: false,
		atBottom: true,
	};
	const scroll = {
		kind: 'navigate' as const,
		request: { action: 'scroll' as const, area: 'history' as const, direction: 'down' as const },
	};

	it('says nothing over a scroll that moved, and flashes one that could not', async () => {
		const moved = setup({ navigated: { moved: true, scroll: { ...place, movedBy: 300 } } });
		expect(await moved.operate(scroll, { roster: ROSTER })).toMatchObject({
			ok: true,
			quiet: true,
		});
		expect(moved.bridge.flash).not.toHaveBeenCalled();

		const stuck = setup({ navigated: { moved: false, scroll: { ...place, movedBy: 0 } } });
		await stuck.operate(scroll, { roster: ROSTER });
		expect(stuck.bridge.flash).toHaveBeenCalledWith(
			expect.stringContaining('History did not move, at the bottom')
		);
	});

	it('turns a guarded button into a question whose yes carries the confirmation', async () => {
		const { operate } = setup({
			navigated: {
				success: false,
				error: 'needs a yes',
				code: 'needs-confirm',
				candidates: ['Delete'],
			},
		});
		const action = {
			kind: 'press' as const,
			request: { action: 'press' as const, name: 'delete' },
		};
		expect(await operate(action, { roster: ROSTER })).toEqual({
			ok: false,
			spoken: 'Delete. Say yes to confirm.',
			confirm: { kind: 'press', request: { action: 'press', name: 'delete', confirm: true } },
		});
	});
});
