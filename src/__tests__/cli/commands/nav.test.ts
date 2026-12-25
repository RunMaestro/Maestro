/**
 * Tests for the `maestro-cli nav` verbs: a bad argument fails before the
 * desktop is dialled, each verb sends one validated `navigate_command`, the
 * answer is printed as where the window landed, and a refusal exits non-zero
 * with the desktop's own text.
 */

import { Readable } from 'node:stream';
import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

import {
	navAgent,
	navBrowse,
	navCommands,
	navDismiss,
	navFile,
	navPanel,
	navPress,
	navRun,
	navScroll,
	navStream,
	navTab,
	navType,
	navUnread,
	navUnreadFilter,
	navWhere,
	parseStreamLine,
} from '../../../cli/commands/nav';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const LANDED = {
	success: true,
	moved: true,
	location: {
		agentId: 'a-backend',
		agentName: 'Backend',
		tabId: 't-auth',
		tabName: 'Auth bug',
		tabKind: 'ai',
	},
	filters: { agents: true, tabs: false },
};

/** Every message the command sent, in order. */
let sent: Array<Record<string, unknown>>;

function stubDesktop(reply: Record<string, unknown> = LANDED): void {
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((msg: Record<string, unknown>, type: string) => {
				sent.push({ ...msg, responseType: type });
				return reply;
			}),
		} as never)
	);
}

describe('maestro-cli nav', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		stubDesktop();
	});

	it('sends each walk with its direction, defaulting to next', async () => {
		await navUnread(undefined, {});
		await navAgent('previous', {});
		await navTab('next', {});
		expect(sent).toEqual([
			{
				type: 'navigate_command',
				action: 'unread',
				direction: 'next',
				responseType: 'navigate_command_result',
			},
			{
				type: 'navigate_command',
				action: 'agent',
				direction: 'previous',
				responseType: 'navigate_command_result',
			},
			{
				type: 'navigate_command',
				action: 'tab',
				direction: 'next',
				responseType: 'navigate_command_result',
			},
		]);
	});

	it('sends first, last and a number as a place, keeping next and previous as walks', async () => {
		await navAgent('3', {});
		await navAgent('first', {});
		await navTab('last', {});
		expect(sent.map(({ action, index, direction }) => ({ action, index, direction }))).toEqual([
			{ action: 'agent', index: 3, direction: undefined },
			{ action: 'agent', index: 1, direction: undefined },
			{ action: 'tab', index: 'last', direction: undefined },
		]);
	});

	it('refuses a place out of range without dialling the desktop', async () => {
		await expect(navTab('0', {})).rejects.toThrow('process.exit');
		await expect(navAgent('100', {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('1 to 99');
		expect(sent).toEqual([]);
	});

	it('says a place already in front is where the window already is', async () => {
		stubDesktop({ ...LANDED, moved: false });
		await navTab('2', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Already on Backend, Auth bug');
	});

	it('sends any other word as a name, in the case it was typed', async () => {
		await navTab('Release Notes', {});
		await navAgent(' Backend ', {});
		expect(sent.map(({ action, name, direction }) => ({ action, name, direction }))).toEqual([
			{ action: 'tab', name: 'Release Notes', direction: undefined },
			{ action: 'agent', name: 'Backend', direction: undefined },
		]);
		expect(parseStreamLine('tab Release Notes')).toEqual({
			ok: true,
			raw: { action: 'tab', name: 'Release Notes' },
		});
	});

	it('says which modal still covers the tab a walk or a jump landed on', async () => {
		const modal = { surface: 'settings', label: 'Settings', tab: null, tabs: [], under: [] };
		stubDesktop({ ...LANDED, modal });
		await navTab('next', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Backend, Auth bug. Settings is on top');
		stubDesktop({ ...LANDED, modal: { ...modal, floating: true } });
		await navTab('next', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Backend, Auth bug');
	});

	it('does not call a modal closed when it asked first', async () => {
		const modal = { surface: null, label: 'Close Document Graph?', tab: null, tabs: [], under: [] };
		stubDesktop({ ...LANDED, moved: false, modal });
		await navDismiss({});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith(
			'Nothing closed. Close Document Graph? is on top'
		);
	});

	it('refuses a bad direction or filter argument without dialling the desktop', async () => {
		await expect(navUnread('sideways', {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('Direction must be next or previous');
		await expect(navUnreadFilter('everything', 'on', {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[1][0]).toContain('agents, tabs, both');
		expect(sent).toEqual([]);
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('prints where a walk landed, or that nothing moved', async () => {
		await navAgent('next', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Backend, Auth bug');
		stubDesktop({ ...LANDED, moved: false });
		await navUnread('next', {});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith(
			'Nothing to move to. Still on Backend, Auth bug'
		);
	});

	it('where prints the location and the filters together', async () => {
		await navWhere({});
		expect(sent[0]).toMatchObject({ action: 'where' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Backend, Auth bug. Unread only: agents.');
	});

	it('where adds the panels when the desktop reports them', async () => {
		stubDesktop({ ...LANDED, panels: { left: true, right: false, rightTab: 'files' } });
		await navWhere({});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith(
			'Backend, Auth bug. Unread only: agents. Left Bar open, Right Bar closed.'
		);
	});

	it('where names the modal on top, in words and in JSON', async () => {
		const modal = {
			surface: 'usage-dashboard',
			label: 'Usage Dashboard',
			tab: { id: 'tokens', label: 'Tokens', selected: true },
			tabs: [{ id: 'tokens', label: 'Tokens', selected: true }],
			under: [{ surface: 'settings', label: 'Settings' }],
		};
		stubDesktop({ ...LANDED, modal });
		await navWhere({});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith(
			'Backend, Auth bug. Unread only: agents. Usage Dashboard is on top, on Tokens. Under it: Settings.'
		);
		await navWhere({ json: true });
		expect(JSON.parse(spies.consoleSpy.mock.lastCall?.[0] as string)).toMatchObject({ modal });

		stubDesktop({ ...LANDED, modal: null });
		await navWhere({ json: true });
		expect(JSON.parse(spies.consoleSpy.mock.lastCall?.[0] as string)).toMatchObject({
			modal: null,
		});
	});

	it('panel sends side, mode and tab, and prints what it left on screen', async () => {
		stubDesktop({ ...LANDED, panels: { left: true, right: true, rightTab: 'history' } });
		await navPanel('right', undefined, { tab: 'history' });
		expect(sent[0]).toMatchObject({ action: 'panel', side: 'right', mode: 'open', tab: 'history' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Right Bar: History');

		await expect(navPanel('left', 'open', { tab: 'files' })).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('Only the right panel has tabs');
		expect(sent).toHaveLength(1);
	});

	it('commands lists id, label and shortcut, narrowed by --search', async () => {
		stubDesktop({
			...LANDED,
			commands: [
				{ id: 'gitDiff', label: 'Git: View Diff', shortcut: 'Cmd+Shift+D' },
				{ id: 'theme', label: 'Change Theme', keywords: ['dark mode'] },
			],
		});
		await navCommands({});
		expect(spies.consoleSpy.mock.calls.map(([line]) => line)).toEqual([
			'gitDiff\tGit: View Diff\tCmd+Shift+D',
			'theme\tChange Theme',
		]);

		await navCommands({ search: 'dark', json: true });
		expect(spies.getJsonOutput(2)).toEqual({
			commands: [{ id: 'theme', label: 'Change Theme', keywords: ['dark mode'] }],
		});
	});

	it('run, file, browse and dismiss each send one request and print what happened', async () => {
		stubDesktop({ ...LANDED, ran: { id: 'gitDiff', label: 'Git: View Diff' } });
		await navRun('gitDiff', {});
		expect(sent[0]).toMatchObject({ action: 'command', id: 'gitDiff' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Ran Git: View Diff');

		stubDesktop({ ...LANDED, file: { path: 'docs/README.md', name: 'README.md' } });
		await navFile(['read', 'me'], {});
		expect(sent[1]).toMatchObject({ action: 'file', query: 'read me' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Opened docs/README.md');

		stubDesktop({ ...LANDED, url: 'https://github.com/' });
		await navBrowse(['github.com'], {});
		expect(sent[2]).toMatchObject({ action: 'browse', address: 'github.com' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Browsing https://github.com/');

		stubDesktop({ ...LANDED, moved: false });
		await navDismiss({});
		expect(sent[3]).toMatchObject({ action: 'dismiss' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Nothing was open to close');
	});

	it('type joins the words, sends submit only with --submit, and prints where the text went', async () => {
		stubDesktop({ ...LANDED, moved: false, typedInto: 'field', typedLabel: 'Search files' });
		await navType(['find', 'the', 'bug'], {});
		expect(sent[0]).toEqual({
			type: 'navigate_command',
			action: 'type',
			text: 'find the bug',
			responseType: 'navigate_command_result',
		});
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Typed into Search files');

		stubDesktop({
			...LANDED,
			moved: false,
			typedInto: 'composer',
			typedLabel: 'Auth bug',
			submitted: true,
		});
		await navType(['ship', 'it'], { submit: true });
		expect(sent[1]).toMatchObject({ action: 'type', text: 'ship it', submit: true });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith(
			'Typed into the Auth bug composer and sent it'
		);
	});

	it('type --json carries where the text went', async () => {
		stubDesktop({
			...LANDED,
			moved: false,
			typedInto: 'composer',
			typedLabel: 'Auth bug',
			submitted: false,
		});
		await navType(['hello'], { json: true });
		expect(spies.getJsonOutput()).toMatchObject({
			typedInto: 'composer',
			typedLabel: 'Auth bug',
			submitted: false,
		});
	});

	it('type refuses blank text without dialling the desktop', async () => {
		await expect(navType(['   '], {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('Text to type is required');
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	it('unread-filter sends scope and mode and prints the resulting filters', async () => {
		stubDesktop({ ...LANDED, moved: false, filters: { agents: true, tabs: true } });
		await navUnreadFilter('both', 'on', {});
		expect(sent[0]).toMatchObject({ action: 'unread-filter', scope: 'both', mode: 'on' });
		expect(spies.consoleSpy).toHaveBeenLastCalledWith('Unread only: agents and tabs');
	});

	it('--json prints moved, location, and filters', async () => {
		await navTab('next', { json: true });
		expect(spies.getJsonOutput()).toEqual({
			moved: true,
			location: LANDED.location,
			filters: LANDED.filters,
		});
	});

	it('exits non-zero with the desktop error text', async () => {
		stubDesktop({ success: false, error: 'Agent navigation is not available in this window' });
		await expect(navAgent('next', {})).rejects.toThrow('process.exit');
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain(
			'Agent navigation is not available in this window'
		);
	});
});

describe('maestro-cli nav gestures', () => {
	const spies = useCliProcessSpies({ exitBehavior: 'process.exit' }, () => {
		sent = [];
		stubDesktop();
	});

	it('sends a scroll said in words, and refuses a word it cannot place before dialling', async () => {
		await navScroll(['history', 'down', '10'], { json: true });
		expect(sent[0]).toMatchObject({
			action: 'scroll',
			area: 'history',
			direction: 'down',
			amount: { unit: 'entry', count: 10 },
		});
		await expect(navScroll(['histroy', 'down'], {})).rejects.toThrow('process.exit');
		expect(spies.consoleErrorSpy.mock.calls[0][0]).toContain('histroy');
		expect(sent).toHaveLength(1);
	});

	it('passes the refusal code and the near names to a script', async () => {
		stubDesktop({ success: false, error: 'No', code: 'needs-confirm', candidates: ['Delete'] });
		await expect(navPress(['delete'], { json: true })).rejects.toThrow('process.exit');
		expect(JSON.parse(spies.consoleSpy.mock.calls[0][0])).toEqual({
			success: false,
			error: 'No',
			code: 'needs-confirm',
			candidates: ['Delete'],
		});
	});

	it('sends the press flags as fields', async () => {
		await navPress(['src'], { in: 'left panel', expand: true, nth: '2', confirm: true });
		expect(sent[0]).toMatchObject({
			action: 'press',
			name: 'src',
			area: 'left',
			mode: 'expand',
			index: 2,
			confirm: true,
		});
	});

	it('answers each line of a stream in order, over one connection', async () => {
		vi.mocked(withMaestroClient).mockClear();
		await navStream(
			Readable.from(['scroll history down 3\nnonsense\n{"action":"press","name":"Tokens"}\n'])
		);
		const lines = spies.consoleSpy.mock.calls.map(([line]) => JSON.parse(line));
		expect(lines.map((line) => line.success)).toEqual([undefined, true, false, true]);
		expect(sent.map((message) => message.action)).toEqual(['scroll', 'press']);
		expect(withMaestroClient).toHaveBeenCalledTimes(1);
	});
});
