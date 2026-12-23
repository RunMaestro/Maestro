/**
 * @file tab.test.ts
 * @description Tests for the tab CLI command group
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({ withMaestroClient: vi.fn() }));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => id),
	readActiveAgentId: vi.fn(() => null),
	getSessionById: vi.fn(() => undefined),
}));
vi.mock('../../../cli/services/codex-access', () => ({
	readAgentCodexAccess: vi.fn(() => null),
	describeAgentCodexModelIssue: vi.fn(() => null),
}));
vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import {
	tabNew,
	tabClose,
	tabRename,
	tabStar,
	tabReopen,
	tabMove,
	tabUnread,
	tabSaveToHistory,
	tabThinking,
	tabReadOnly,
	tabModel,
	tabEffort,
	tabCyberAccess,
	tabEnterToSend,
	tabShow,
} from '../../../cli/commands/tab';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { getSessionById, resolveAgentId, readActiveAgentId } from '../../../cli/services/storage';
import { describeAgentCodexModelIssue } from '../../../cli/services/codex-access';
import { formatError } from '../../../cli/output/formatter';

// agent-1 owns three tabs in tab-bar order so reordering has something to move
// against; agent-2's single tab guards against cross-agent index leakage.
function entry(tabId: string, agentId: string, over: Record<string, unknown> = {}) {
	return {
		tabId,
		sessionId: tabId,
		agentId,
		agentName: agentId,
		toolType: 'claude-code',
		name: null,
		agentSessionId: null,
		state: 'idle' as const,
		createdAt: 0,
		starred: false,
		active: false,
		hasUnread: false,
		saveToHistory: true,
		readOnly: false,
		thinking: 'off' as const,
		model: null,
		effort: null,
		enterToSend: null,
		...over,
	};
}

const SESSIONS = [
	entry('tab-aaaa', 'agent-1', { active: true, thinking: 'on' }),
	entry('tab-cccc', 'agent-1'),
	entry('tab-dddd', 'agent-1'),
	entry('tab-bbbb', 'agent-2', {
		active: true,
		model: 'opus',
		effort: 'high',
	}),
];

/**
 * Mock that answers list_desktop_sessions with SESSIONS and captures any other
 * command payload. Works across the two separate connections tab verbs open
 * (resolve owner, then send the command).
 */
function mockTab(result: Record<string, unknown>) {
	let captured: Record<string, unknown> = {};
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
				if (payload.type === 'list_desktop_sessions') {
					return Promise.resolve({ sessions: SESSIONS });
				}
				captured = payload;
				return Promise.resolve(result);
			}),
		} as never)
	);
	return () => captured;
}

describe('tab commands', () => {
	let consoleSpy: MockInstance;
	let processExitSpy: MockInstance;

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
		vi.mocked(readActiveAgentId).mockReturnValue(null);
		consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
		processExitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

	it('tab new (no prompt) sends new_tab and prints the tab id', async () => {
		const getPayload = mockTab({ success: true, tabId: 'tab-new' });
		await tabNew({ agent: 'agent-1' });
		const p = getPayload();
		expect(p.type).toBe('new_tab');
		expect(p.sessionId).toBe('agent-1');
		expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('tab-new'));
	});

	it('tab new --prompt sends new_ai_tab_with_prompt', async () => {
		const getPayload = mockTab({ success: true, tabId: 't' });
		await tabNew({ agent: 'agent-1', prompt: 'hello' });
		const p = getPayload();
		expect(p.type).toBe('new_ai_tab_with_prompt');
		expect(p.prompt).toBe('hello');
	});

	describe('tab new placement', () => {
		// `tab new --prompt` and `dispatch --new-tab` send the SAME
		// new_ai_tab_with_prompt message and disagree about the default: tab new
		// has always focused, dispatch has always been background. That is why the
		// default is keyed by verb rather than by message, and it is what these
		// assertions pin down.
		it('stays foreground by default, on both message shapes', async () => {
			const getNoPrompt = mockTab({ success: true, tabId: 'tab-new' });
			await tabNew({ agent: 'agent-1' });
			expect(getNoPrompt().background).toBe(false);

			const getWithPrompt = mockTab({ success: true, tabId: 'tab-new' });
			await tabNew({ agent: 'agent-1', prompt: 'hello' });
			expect(getWithPrompt().type).toBe('new_ai_tab_with_prompt');
			expect(getWithPrompt().background).toBe(false);
		});

		it('puts background:true on the wire for --background', async () => {
			const getPayload = mockTab({ success: true, tabId: 'tab-new' });
			await tabNew({ agent: 'agent-1', background: true });
			expect(getPayload().background).toBe(true);
			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('background'));
		});

		it('lets --focus name the default explicitly', async () => {
			const getPayload = mockTab({ success: true, tabId: 'tab-new' });
			await tabNew({ agent: 'agent-1', background: true, focus: true });
			expect(getPayload().background).toBe(false);
		});
	});

	describe('tab reopen', () => {
		it('sends reopen_closed_tab for the named agent, foreground by default', async () => {
			const getPayload = mockTab({
				success: true,
				tabId: 'tab-back',
				tabType: 'ai',
				wasDuplicate: false,
				background: false,
			});
			await tabReopen({ agent: 'agent-1' });
			expect(getPayload()).toMatchObject({
				type: 'reopen_closed_tab',
				sessionId: 'agent-1',
				background: false,
			});
			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Reopened ai tab'));
			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('tab-back'));
		});

		it('puts background:true on the wire for --background', async () => {
			const getPayload = mockTab({ success: true, tabId: 't', tabType: 'file', background: true });
			await tabReopen({ agent: 'agent-1', background: true });
			expect(getPayload().background).toBe(true);
		});

		it('prints the restored tab as JSON', async () => {
			mockTab({ success: true, tabId: 'tab-back', tabType: 'browser', wasDuplicate: true });
			await tabReopen({ agent: 'agent-1', json: true });
			expect(JSON.parse(consoleSpy.mock.calls[0][0] as string)).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-back',
				tabType: 'browser',
				wasDuplicate: true,
				background: false,
			});
		});

		it('fails when the agent has nothing to reopen', async () => {
			mockTab({ success: false, error: 'No closed tab to reopen' });
			await expect(tabReopen({ agent: 'agent-1' })).rejects.toThrow('__exit__');
			expect(formatError).toHaveBeenCalledWith('No closed tab to reopen');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	it('tab close resolves the owning agent from the tab id', async () => {
		const getPayload = mockTab({ success: true });
		await tabClose('tab-bbbb', {});
		const p = getPayload();
		expect(p.type).toBe('close_tab');
		expect(p.sessionId).toBe('agent-2');
		expect(p.tabId).toBe('tab-bbbb');
	});

	it('tab close accepts a unique prefix', async () => {
		const getPayload = mockTab({ success: true });
		await tabClose('tab-aa', {});
		expect(getPayload().tabId).toBe('tab-aaaa');
	});

	it('tab close fails on an unknown tab id', async () => {
		mockTab({ success: true });
		await expect(tabClose('does-not-exist', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Tab not found'));
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('tab rename sends newName', async () => {
		const getPayload = mockTab({ success: true });
		await tabRename('tab-aaaa', 'Docs', {});
		const p = getPayload();
		expect(p.type).toBe('rename_tab');
		expect(p.newName).toBe('Docs');
	});

	it('tab star sends starred:true; unstar sends false', async () => {
		const getStar = mockTab({ success: true });
		await tabStar('tab-aaaa', true, {});
		expect(getStar().starred).toBe(true);

		const getUnstar = mockTab({ success: true });
		await tabStar('tab-aaaa', false, {});
		expect(getUnstar().starred).toBe(false);
	});

	it('tab move names the tab by ID and reports the places the desktop answered', async () => {
		const getPayload = mockTab({ success: true, fromIndex: 2, toIndex: 0 });
		await tabMove('tab-dddd', '0', {});
		const p = getPayload();
		expect(p).toMatchObject({
			type: 'reorder_tab',
			sessionId: 'agent-1',
			tabId: 'tab-dddd',
			toIndex: 0,
		});
		// The saved listing lags the strip, so no position is taken from it.
		expect(p.fromIndex).toBeUndefined();
		expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('from position 2 to 0'));
	});

	it('tab move accepts "first" and "last"', async () => {
		const getFirst = mockTab({ success: true, fromIndex: 2, toIndex: 0 });
		await tabMove('tab-dddd', 'first', {});
		expect(getFirst().toIndex).toBe(0);

		const getLast = mockTab({ success: true, fromIndex: 0, toIndex: 2 });
		await tabMove('tab-aaaa', 'last', {});
		// The desktop clamps to the last AI tab; the CLI only asks for "past the end".
		expect(getLast().toIndex).toBeGreaterThan(1000);
		expect(consoleSpy).toHaveBeenLastCalledWith(expect.stringContaining('to 2'));
	});

	it('tab move says so when the tab was already there', async () => {
		mockTab({ success: true, fromIndex: 0, toIndex: 0 });
		await tabMove('tab-aaaa', '0', {});
		expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('already at position 0'));
	});

	it('tab move exits non-zero with the reason the desktop gave', async () => {
		mockTab({ success: false, error: 'Tab tab-aaaa has no place of its own in the tab bar' });
		await expect(tabMove('tab-aaaa', 'last', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('no place of its own'));
	});

	it('tab move rejects a non-numeric position', async () => {
		mockTab({ success: true });
		await expect(tabMove('tab-aaaa', 'middle', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Invalid position'));
	});

	it('tab unread/read ride the allowlisted, flushed config path with a tabId', async () => {
		const getUnread = mockTab({ success: true });
		await tabUnread('tab-aaaa', true, {});
		const p = getUnread();
		expect(p.type).toBe('update_session_config');
		expect(p.sessionId).toBe('agent-1');
		expect(p.configPatch).toEqual({ tabId: 'tab-aaaa', hasUnread: true });

		const getRead = mockTab({ success: true });
		await tabUnread('tab-aaaa', false, {});
		expect(getRead().configPatch).toEqual({ tabId: 'tab-aaaa', hasUnread: false });
	});

	it('tab save-to-history sends an explicit boolean', async () => {
		const getOff = mockTab({ success: true });
		await tabSaveToHistory('tab-bbbb', false, {});
		const p = getOff();
		expect(p.sessionId).toBe('agent-2');
		expect(p.configPatch).toEqual({ tabId: 'tab-bbbb', saveToHistory: false });
	});

	it('tab flag verbs fail on an unknown tab id before contacting the desktop', async () => {
		mockTab({ success: true });
		await expect(tabUnread('nope', true, {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('Tab not found'));
	});

	it('tab thinking sets an explicit mode', async () => {
		const getPayload = mockTab({ success: true });
		await tabThinking('tab-cccc', 'sticky', {});
		expect(getPayload().configPatch).toEqual({ tabId: 'tab-cccc', showThinking: 'sticky' });
	});

	it("tab thinking cycle advances from the tab's live mode, not from off", async () => {
		// tab-aaaa is already on 'on', so one cycle must land on 'sticky'.
		const getPayload = mockTab({ success: true });
		await tabThinking('tab-aaaa', 'cycle', {});
		expect(getPayload().configPatch).toEqual({ tabId: 'tab-aaaa', showThinking: 'sticky' });
	});

	it('tab read-only, model, effort and enter-to-send write their own field', async () => {
		const getReadOnly = mockTab({ success: true });
		await tabReadOnly('tab-cccc', true, {});
		expect(getReadOnly().configPatch).toEqual({ tabId: 'tab-cccc', readOnlyMode: true });

		const getModel = mockTab({ success: true });
		await tabModel('tab-cccc', 'opus', {});
		expect(getModel().configPatch).toEqual({ tabId: 'tab-cccc', customModel: 'opus' });

		const getEffort = mockTab({ success: true });
		await tabEffort('tab-cccc', 'high', {});
		expect(getEffort().configPatch).toEqual({ tabId: 'tab-cccc', customEffort: 'high' });

		const getEnter = mockTab({ success: true });
		await tabEnterToSend('tab-cccc', false, {});
		expect(getEnter().configPatch).toEqual({ tabId: 'tab-cccc', enterToSend: false });
	});

	it('clearing an override sends null so the renderer drops the field', async () => {
		const getModel = mockTab({ success: true });
		await tabModel('tab-bbbb', null, {});
		expect(getModel().configPatch).toEqual({ tabId: 'tab-bbbb', customModel: null });

		const getEnter = mockTab({ success: true });
		await tabEnterToSend('tab-bbbb', null, {});
		expect(getEnter().configPatch).toEqual({ tabId: 'tab-bbbb', enterToSend: null });
	});

	describe('tab cyber-access', () => {
		const codexTab = entry('tab-codex', 'agent-codex', {
			toolType: 'codex',
			model: 'gpt-6.3-astra',
			cyberAccessProgram: 'standard',
		});
		beforeEach(() => SESSIONS.push(codexTab));
		afterEach(() => {
			SESSIONS.pop();
			vi.mocked(getSessionById).mockReturnValue(undefined);
			vi.mocked(describeAgentCodexModelIssue).mockReturnValue(null);
		});

		it('sets the override and clears it with null', async () => {
			const getSet = mockTab({ success: true });
			await tabCyberAccess('tab-codex', 'daybreak_blue', {});
			expect(getSet().configPatch).toEqual({
				tabId: 'tab-codex',
				cyberAccessProgram: 'daybreak_blue',
			});

			const getClear = mockTab({ success: true });
			await tabCyberAccess('tab-codex', null, {});
			expect(getClear().configPatch).toEqual({ tabId: 'tab-codex', cyberAccessProgram: null });
		});

		it('judges the new program against the tab model and returns the warning', async () => {
			const agent = { id: 'agent-codex', toolType: 'codex' } as never;
			vi.mocked(getSessionById).mockReturnValue(agent);
			vi.mocked(describeAgentCodexModelIssue).mockReturnValue('Codex refuses every turn');
			mockTab({ success: true });

			await tabCyberAccess('tab-codex', null, { json: true });

			expect(describeAgentCodexModelIssue).toHaveBeenCalledWith(agent, null, {
				model: 'gpt-6.3-astra',
				cyberAccessProgram: null,
			});
			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toMatchObject({
				cyberAccessProgram: null,
				codexModelWarning: 'Codex refuses every turn',
			});
		});

		it('refuses a tab of another provider', async () => {
			mockTab({ success: true });
			await expect(tabCyberAccess('tab-cccc', 'standard', {})).rejects.toThrow('__exit__');
			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('only applies to Codex'));
		});

		it('tab show names the override', async () => {
			mockTab({ success: true });
			await tabShow('tab-codex', {});
			const out = consoleSpy.mock.calls.map((c: unknown[]) => c[0]).join('\n');
			expect(out).toMatch(/Cyber access:\s+Standard/);
		});
	});

	it('"active" targets the agent named by --agent', async () => {
		const getPayload = mockTab({ success: true });
		await tabThinking('active', 'off', { agent: 'agent-2' });
		const p = getPayload();
		expect(p.sessionId).toBe('agent-2');
		expect(p.configPatch).toEqual({ tabId: 'tab-bbbb', showThinking: 'off' });
	});

	it('"active" falls back to the desktop\'s focused agent', async () => {
		vi.mocked(readActiveAgentId).mockReturnValue('agent-1');
		const getPayload = mockTab({ success: true });
		await tabReadOnly('active', true, {});
		expect(getPayload().configPatch).toEqual({ tabId: 'tab-aaaa', readOnlyMode: true });
	});

	it('"active" fails loudly when no agent is focused and none was named', async () => {
		mockTab({ success: true });
		await expect(tabShow('active', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(expect.stringContaining('No active agent'));
	});

	it('tab show --json returns the whole entry without writing anything', async () => {
		const getPayload = mockTab({ success: true });
		await tabShow('tab-bbbb', { json: true });
		// No mutation was sent: the list call is the only traffic.
		expect(getPayload()).toEqual({});
		const printed = JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string);
		expect(printed.tab.tabId).toBe('tab-bbbb');
		expect(printed.tab.model).toBe('opus');
	});
});
