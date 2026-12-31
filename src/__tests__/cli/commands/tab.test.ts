/**
 * @file tab.test.ts
 * @description Tests for the tab CLI command group
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import {
	installCliProcessSpies,
	type CliProcessSpies,
	mockMaestroClientWith,
} from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	CommandTimeoutError: class CommandTimeoutError extends Error {},
	UnsupportedCommandError: class UnsupportedCommandError extends Error {},
}));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => id),
	readActiveAgentId: vi.fn(() => null),
	getSessionById: vi.fn(),
	readLiveSessions: vi.fn(() => []),
	getSessionById: vi.fn(() => undefined),
}));
vi.mock('../../../cli/services/codex-access', () => ({
	readAgentCodexAccess: vi.fn(() => null),
	describeAgentCodexModelIssue: vi.fn(() => null),
}));
vi.mock('../../../cli/services/local-model-settings', () => ({
	readHarnessTierDefaults: vi.fn(() => ({})),
	readLocalModelEndpoints: vi.fn(() => [
		{
			id: 'ollama',
			name: 'Ollama',
			kind: 'ollama',
			baseUrl: 'http://127.0.0.1:11434',
			enabled: true,
		},
	]),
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
	tabMove,
	tabUnread,
	tabSaveToHistory,
	tabThinking,
	tabReadOnly,
	tabModel,
	tabModelSource,
	tabEffort,
	tabCyberAccess,
	tabEnterToSend,
	tabShow,
	tabClosed,
	tabReopen,
	tabRefresh,
	tabCompact,
	tabContinuity,
	tabTranslate,
	tabMerge,
	tabTransfer,
	tabPinsList,
	tabRefusalsAsk,
	tabRefusalsList,
	tabRefusalsPreview,
	tabPinsAdd,
	tabPinsRemove,
	tabPinsRename,
	tabPinsShow,
} from '../../../cli/commands/tab';
import { withMaestroClient, CommandTimeoutError } from '../../../cli/services/maestro-client';
import {
	resolveAgentId,
	readActiveAgentId,
	getSessionById,
	readLiveSessions,
} from '../../../cli/services/storage';
import { readHarnessTierDefaults } from '../../../cli/services/local-model-settings';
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
	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
		vi.mocked(readActiveAgentId).mockReturnValue(null);
		vi.mocked(getSessionById).mockReturnValue(undefined);
		vi.mocked(readHarnessTierDefaults).mockReturnValue({});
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

	it('opens a tab on an agent that is only in the desktop roster', async () => {
		vi.mocked(resolveAgentId)
			.mockImplementationOnce(() => {
				throw Object.assign(new Error('Agent not found: fresh'), { code: 'AGENT_NOT_FOUND' });
			})
			.mockReturnValueOnce('fresh-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValueOnce({ success: true, agents: [{ id: 'fresh-id', name: 'fresh' }] })
			.mockResolvedValueOnce({ success: true, tabId: 'new-tab' });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await tabNew({ agent: 'fresh', background: true, json: true });
		expect(resolveAgentId).toHaveBeenCalledWith('fresh', [{ id: 'fresh-id', name: 'fresh' }]);
		expect(sendCommand).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: 'new_tab', sessionId: 'fresh-id' }),
			'new_tab_result'
		);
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

	it('tab model auto stores the word for an agent Auto can act on', async () => {
		vi.mocked(getSessionById).mockReturnValue({ id: 'agent-1', toolType: 'claude-code' } as never);
		const getModel = mockTab({ success: true });
		// Any spelling is the same choice, and it is stored as the word.
		await tabModel('tab-cccc', 'Auto', {});
		expect(getSessionById).not.toHaveBeenCalled();
		expect(getModel().configPatch).toEqual({ tabId: 'tab-cccc', customModel: 'auto' });
	});

	it('tab model auto is refused, by name, where it would change nothing', async () => {
		// No effort ladder and no tier mapped: the composer does not offer Auto here.
		vi.mocked(getSessionById).mockReturnValue({ id: 'agent-1', toolType: 'opencode' } as never);
		const getModel = mockTab({ success: false, error: 'Auto would change nothing for this agent' });
		await expect(tabModel('tab-cccc', 'auto', {})).rejects.toThrow('__exit__');
		expect(formatError).toHaveBeenCalledWith(
			expect.stringContaining('Auto would change nothing for this agent')
		);
		expect(getModel().configPatch).toEqual({ tabId: 'tab-cccc', customModel: 'auto' });
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('tab model auto is allowed once a tier of the agent is mapped', async () => {
		vi.mocked(getSessionById).mockReturnValue({
			id: 'agent-1',
			toolType: 'opencode',
			tierTargets: { medium: { type: 'provider-model', model: 'big-pickle' } },
		} as never);
		const getModel = mockTab({ success: true });
		await tabModel('tab-cccc', 'auto', {});
		expect(getModel().configPatch).toEqual({ tabId: 'tab-cccc', customModel: 'auto' });
	});

	describe('tab model-source', () => {
		it('names a source model for the tab alone, with the context it was given', async () => {
			const getPayload = mockTab({ success: true });
			await tabModelSource('tab-cccc', 'ollama:qwen3:latest', { context: '65536' });
			expect(getPayload().type).toBe('update_session_config');
			expect(getPayload().configPatch).toEqual({
				tabId: 'tab-cccc',
				runOn: {
					type: 'source',
					endpointId: 'ollama',
					model: 'qwen3:latest',
					contextTokens: 65536,
				},
			});
		});

		it("pins the tab to its provider's own models", async () => {
			const getPayload = mockTab({ success: true });
			await tabModelSource('tab-cccc', 'provider', {});
			expect(getPayload().configPatch).toEqual({ tabId: 'tab-cccc', runOn: { type: 'provider' } });
		});

		it("sends null for inherit, so the tab follows its agent's model source", async () => {
			const getPayload = mockTab({ success: true });
			await tabModelSource('tab-cccc', null, {});
			expect(getPayload().configPatch).toEqual({ tabId: 'tab-cccc', runOn: null });
		});

		it('refuses a source that is not saved, sending nothing', async () => {
			const getPayload = mockTab({ success: true });
			await expect(tabModelSource('tab-cccc', 'gone:model', { context: '65536' })).rejects.toThrow(
				'__exit__'
			);
			expect(formatError).toHaveBeenCalledWith(expect.stringMatching(/^model source: .*"gone"/));
			expect(getPayload().configPatch).toBeUndefined();
		});

		it('refuses --context with inherit', async () => {
			mockTab({ success: true });
			await expect(tabModelSource('tab-cccc', null, { context: '65536' })).rejects.toThrow(
				'__exit__'
			);
			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('--context'));
		});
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

	describe('closed tabs', () => {
		const CLOSED = [
			{ index: 0, type: 'ai', label: 'Refactor', tabId: 'tab-old1', closedAt: Date.now() - 60_000 },
			{
				index: 1,
				type: 'file',
				label: 'notes.md',
				tabId: 'file-9',
				closedAt: Date.now() - 120_000,
				tiled: true,
			},
		];

		it("tab closed lists the agent's stack, newest first", async () => {
			const getPayload = mockTab({ success: true, closedTabs: CLOSED });
			await tabClosed({ agent: 'agent-1' });
			expect(getPayload()).toEqual({
				type: 'closed_tab_command',
				action: 'list',
				sessionId: 'agent-1',
			});
			const printed = consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');
			expect(printed).toContain('Refactor');
			expect(printed).toContain('tab-old1');
			expect(printed).toContain('file, tiled');
		});

		it('tab closed --json prints the stack as data', async () => {
			mockTab({ success: true, closedTabs: CLOSED });
			await tabClosed({ agent: 'agent-1', json: true });
			const printed = JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string);
			expect(printed).toEqual({ success: true, sessionId: 'agent-1', closedTabs: CLOSED });
		});

		it('tab closed on an empty stack says so and exits cleanly', async () => {
			mockTab({ success: true, closedTabs: [] });
			await tabClosed({ agent: 'agent-1' });
			expect(processExitSpy).not.toHaveBeenCalled();
			expect(consoleSpy).toHaveBeenCalledWith('No closed tabs for agent-1');
		});

		it("tab closed falls back to the desktop's selected agent", async () => {
			vi.mocked(readActiveAgentId).mockReturnValue('agent-2');
			const getPayload = mockTab({ success: true, closedTabs: [] });
			await tabClosed({});
			expect(getPayload().sessionId).toBe('agent-2');
		});

		it('tab closed fails loudly with no --agent and no selected agent', async () => {
			mockTab({ success: true, closedTabs: [] });
			await expect(tabClosed({})).rejects.toThrow('__exit__');
			expect(formatError).toHaveBeenCalledWith(expect.stringContaining('No active agent'));
		});

		describe('tab closed --all', () => {
			const mockFleet = (replies: Record<string, unknown>) => {
				vi.mocked(readLiveSessions).mockReturnValue([
					{ id: 'agent-1', name: 'Backend' },
					{ id: 'agent-2', name: 'Docs' },
					{ id: 'agent-3', name: 'Empty' },
				] as never);
				const send = vi.fn(async (payload: { sessionId: string }) => {
					const reply = replies[payload.sessionId];
					if (reply instanceof Error) throw reply;
					return reply;
				});
				vi.mocked(withMaestroClient).mockImplementation(async (action) =>
					action({ sendCommand: send } as never)
				);
				return send;
			};

			it('asks every agent over one connection and groups the stacks by agent', async () => {
				const send = mockFleet({
					'agent-1': { success: true, closedTabs: CLOSED },
					'agent-2': { success: true, closedTabs: [CLOSED[0]] },
					'agent-3': { success: true, closedTabs: [] },
				});
				await tabClosed({ all: true, json: true });
				expect(withMaestroClient).toHaveBeenCalledTimes(1);
				expect(send).toHaveBeenCalledTimes(3);
				expect(send).toHaveBeenCalledWith(
					{ type: 'closed_tab_command', action: 'list', sessionId: 'agent-2' },
					'closed_tab_command_result'
				);
				const printed = JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string);
				expect(printed.total).toBe(3);
				expect(printed.agents.map((a: { sessionId: string }) => a.sessionId)).toEqual([
					'agent-1',
					'agent-2',
				]);
				expect(printed.errors).toEqual([]);
			});

			it('reports an agent the desktop could not answer for without failing the rest', async () => {
				mockFleet({
					'agent-1': { success: true, closedTabs: CLOSED },
					'agent-2': { success: false, error: 'Maestro window is not available' },
					'agent-3': { success: true, closedTabs: [] },
				});
				await tabClosed({ all: true });
				const printed = consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');
				expect(printed).toContain('Backend (agent-1)');
				expect(printed).toContain('2 closed tabs across 1 agent(s)');
				expect(printed).toContain('could not read Docs (agent-2): Maestro window is not available');
				expect(processExitSpy).not.toHaveBeenCalled();
			});

			it('reports an agent whose request rejected without discarding the others', async () => {
				mockFleet({
					'agent-1': { success: true, closedTabs: CLOSED },
					'agent-2': new Error('socket reset'),
					'agent-3': { success: true, closedTabs: [] },
				});
				await tabClosed({ all: true });
				const printed = consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');
				expect(printed).toContain('2 closed tabs across 1 agent(s)');
				expect(printed).toContain('could not read Docs (agent-2): socket reset');
				expect(processExitSpy).not.toHaveBeenCalled();
			});

			it('fails when no agent answered', async () => {
				mockFleet({
					'agent-1': { success: false, error: 'down' },
					'agent-2': { success: false, error: 'down' },
					'agent-3': { success: false, error: 'down' },
				});
				await expect(tabClosed({ all: true })).rejects.toThrow('__exit__');
				expect(formatError).toHaveBeenCalledWith(expect.stringContaining('No agent answered'));
			});

			it('refuses --agent together with --all', async () => {
				mockFleet({});
				await expect(tabClosed({ all: true, agent: 'agent-1' })).rejects.toThrow('__exit__');
			});
		});

		it('tab reopen with no target restores the newest entry and focuses it', async () => {
			const getPayload = mockTab({
				success: true,
				tabId: 'tab-new1',
				tabType: 'ai',
				reopened: CLOSED[0],
				content: 'loaded',
			});
			await tabReopen({ agent: 'agent-1' });
			expect(getPayload()).toEqual({
				type: 'closed_tab_command',
				action: 'reopen',
				sessionId: 'agent-1',
				background: false,
			});
			expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('Reopened "Refactor"'));
			expect(consoleSpy).toHaveBeenCalledWith('  Tab: tab-new1');
		});

		it('tab reopen --index sends the position as a number', async () => {
			const getPayload = mockTab({ success: true, tabId: 'file-9', reopened: CLOSED[1] });
			await tabReopen({ agent: 'agent-1', index: '1' });
			expect(getPayload().index).toBe(1);
			expect(getPayload()).not.toHaveProperty('tabId');
		});

		it('tab reopen --tab sends the original tab id', async () => {
			const getPayload = mockTab({ success: true, tabId: 'tab-new1', reopened: CLOSED[0] });
			await tabReopen({ agent: 'agent-1', tab: 'tab-old' });
			expect(getPayload().tabId).toBe('tab-old');
			expect(getPayload()).not.toHaveProperty('index');
		});

		it('tab reopen --background puts background on the wire', async () => {
			const getPayload = mockTab({ success: true, tabId: 'tab-new1', reopened: CLOSED[0] });
			await tabReopen({ agent: 'agent-1', background: true });
			expect(getPayload().background).toBe(true);
		});

		it('tab reopen --json reports the restored tab id', async () => {
			mockTab({
				success: true,
				tabId: 'tab-new1',
				tabType: 'ai',
				reopened: CLOSED[0],
				content: 'pending',
			});
			await tabReopen({ agent: 'agent-1', json: true });
			const printed = JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string);
			expect(printed).toMatchObject({
				success: true,
				sessionId: 'agent-1',
				tabId: 'tab-new1',
				tabType: 'ai',
				wasDuplicate: false,
				content: 'pending',
				background: false,
			});
			expect(printed.reopened.tabId).toBe('tab-old1');
		});

		it("tab reopen on an empty stack exits non-zero with the desktop's message", async () => {
			mockTab({ success: false, error: 'No closed tabs to reopen for agent-1' });
			await expect(tabReopen({ agent: 'agent-1', json: true })).rejects.toThrow('__exit__');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			const printed = JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string);
			expect(printed).toEqual({ success: false, error: 'No closed tabs to reopen for agent-1' });
		});

		it('tab reopen refuses --index and --tab together before contacting the app', async () => {
			mockTab({ success: true });
			await expect(tabReopen({ agent: 'agent-1', index: '0', tab: 'tab-old' })).rejects.toThrow(
				'__exit__'
			);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it.each(['-1', '1.5', 'two', ''])('tab reopen refuses --index %j', async (index) => {
			mockTab({ success: true });
			await expect(tabReopen({ agent: 'agent-1', index })).rejects.toThrow('__exit__');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('tab refresh', () => {
		it('sends the tab to refresh and reports what was reloaded', async () => {
			const getPayload = mockTab({ success: true, changed: true, messageCount: 12 });
			await tabRefresh('tab-bbbb', { json: true });
			expect(getPayload()).toEqual({
				type: 'refresh_session',
				sessionId: 'agent-2',
				tabId: 'tab-bbbb',
			});
			expect(JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string)).toEqual({
				success: true,
				agentId: 'agent-2',
				tabId: 'tab-bbbb',
				changed: true,
				messageCount: 12,
			});
		});

		it("exits non-zero with the desktop's refusal", async () => {
			mockTab({ success: false, error: 'This tab has no provider session yet' });
			await expect(tabRefresh('tab-bbbb', { json: true })).rejects.toThrow('__exit__');
			expect(JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string)).toEqual({
				success: false,
				error: 'This tab has no provider session yet',
			});
		});
	});

	describe('tab compact / merge / transfer', () => {
		/** Capture every command the verb sends with its timeout, answering the op with `result`. */
		function mockContextOp(result: unknown) {
			const sent: Array<{
				payload: Record<string, unknown>;
				responseType: string;
				timeoutMs?: number;
			}> = [];
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({
					sendCommand: vi
						.fn()
						.mockImplementation(
							(payload: Record<string, unknown>, responseType: string, timeoutMs?: number) => {
								if (payload.type === 'list_desktop_sessions') {
									return Promise.resolve({ sessions: SESSIONS });
								}
								sent.push({ payload, responseType, timeoutMs });
								return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
							}
						),
				} as never)
			);
			return sent;
		}
		const lastJson = () => JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string);

		it('tab compact defaults to the active tab of -a and prints the new tab id', async () => {
			const sent = mockContextOp({ success: true, newTabId: 'tab-new', reductionPercent: 64 });
			await tabCompact(undefined, { agent: 'agent-2' });

			expect(sent).toHaveLength(1);
			expect(sent[0].payload).toEqual({
				type: 'summarize_context',
				sessionId: 'agent-2',
				tabId: 'tab-bbbb',
			});
			expect(sent[0].responseType).toBe('summarize_context_result');
			// A compaction is a summarization turn: minutes, not the default 10 s.
			expect(sent[0].timeoutMs).toBeGreaterThan(10 * 60_000);
			expect(consoleSpy).toHaveBeenCalledWith('  Tab: tab-new');
		});

		it('tab compact --background --json resolves an explicit tab prefix', async () => {
			const sent = mockContextOp({ success: true, newTabId: 'tab-new', reductionPercent: 64 });
			await tabCompact('tab-cc', { background: true, json: true });

			expect(sent[0].payload).toEqual({
				type: 'summarize_context',
				sessionId: 'agent-1',
				tabId: 'tab-cccc',
				background: true,
			});
			expect(lastJson()).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-cccc',
				newTabId: 'tab-new',
				reductionPercent: 64,
				background: true,
			});
		});

		it('tab compact refuses a tab that belongs to another agent than -a', async () => {
			const sent = mockContextOp({ success: true });
			await expect(tabCompact('tab-bbbb', { agent: 'agent-1' })).rejects.toThrow('__exit__');
			expect(sent).toHaveLength(0);
		});

		it("tab compact reports the desktop's refusal and exits 1", async () => {
			mockContextOp({ success: false, error: 'Context too small' });
			await expect(tabCompact(undefined, { agent: 'agent-1', json: true })).rejects.toThrow(
				'__exit__'
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(lastJson()).toEqual({ success: false, error: 'Context too small' });
		});

		it('tab compact reports a timeout apart from a failure (exit 5)', async () => {
			mockContextOp(new CommandTimeoutError('summarize_context_result'));
			await expect(tabCompact(undefined, { agent: 'agent-1', json: true })).rejects.toThrow(
				'__exit__'
			);
			expect(processExitSpy).toHaveBeenCalledWith(5);
			expect(lastJson()).toMatchObject({ success: false, timedOut: true });
			expect(lastJson().error).toContain('may still be running');
		});

		it("treats main's timedOut answer as a timeout too", async () => {
			mockContextOp({ success: false, timedOut: true, error: 'still summarizing' });
			await expect(tabCompact(undefined, { agent: 'agent-1' })).rejects.toThrow('__exit__');
			expect(processExitSpy).toHaveBeenCalledWith(5);
		});

		const PREVIEW = {
			text: 'Continuity preview of tab tab-bbbb (claude-code).\n\nNotices:\n- one',
			entries: 6,
			synopses: { shown: 1, refused: { 'other-tab': 2 } },
			notices: ['one'],
			unknowns: ['objective: none'],
		};

		it('tab continuity defaults to the active tab of -a, sends its own message, and prints the text', async () => {
			const sent = mockContextOp({ success: true, continuity: PREVIEW });
			await tabContinuity(undefined, { agent: 'agent-2' });

			expect(sent).toHaveLength(1);
			// Its own message: no field on it could make an older desktop compact instead.
			expect(sent[0].payload).toEqual({
				type: 'continuity_preview',
				sessionId: 'agent-2',
				tabId: 'tab-bbbb',
			});
			expect(sent[0].responseType).toBe('continuity_preview_result');
			// A read, not a summarization turn: seconds, not the minutes a compaction waits.
			expect(sent[0].timeoutMs).toBeLessThan(2 * 60_000);
			expect(consoleSpy).toHaveBeenCalledWith(PREVIEW.text);
		});

		it('tab continuity --json carries the counts, notices and unknowns beside the text', async () => {
			const sent = mockContextOp({ success: true, continuity: PREVIEW });
			await tabContinuity('tab-cc', { json: true });

			expect(sent[0].payload).toEqual({
				type: 'continuity_preview',
				sessionId: 'agent-1',
				tabId: 'tab-cccc',
			});
			expect(lastJson()).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-cccc',
				...PREVIEW,
			});
		});

		it('tab continuity --json carries the signals as data, cleaned again on this side', async () => {
			const escape = String.fromCharCode(27);
			const signals = {
				repetition: [
					{
						kind: 'repeated-failure',
						call: `npm test${escape}[2J`,
						count: 3,
						ongoing: true,
						outputs: 'identical',
						refs: ['tool #2', 'tool #3', 'tool #4'],
						uncertainty: ['one limit'],
					},
				],
				readiness: [
					{ id: 'pressure', status: 'unknown', statement: 'No record.', uncertainty: [] },
				],
				routing: ['Model source: Provider.'],
				advice: ['A sentence.'],
				unknowns: ['pressure: No record.'],
			};
			mockContextOp({ success: true, continuity: { ...PREVIEW, signals } });
			await tabContinuity('tab-cc', { json: true });

			const printed = lastJson() as { signals?: typeof signals; text?: string };
			expect(printed.signals?.repetition[0]).toMatchObject({ call: 'npm test[2J', count: 3 });
			expect(printed.signals?.readiness).toEqual(signals.readiness);
			expect(printed.signals?.advice).toEqual(['A sentence.']);
			expect(JSON.stringify(printed)).not.toContain(escape);
		});

		it('tab continuity prints the text only: the signals are already part of it', async () => {
			mockContextOp({
				success: true,
				continuity: {
					...PREVIEW,
					text: `${PREVIEW.text}\n\nSignals: observations`,
					signals: { repetition: [], readiness: [], routing: [], advice: [], unknowns: [] },
				},
			});
			await tabContinuity(undefined, { agent: 'agent-2' });
			expect(consoleSpy).toHaveBeenCalledTimes(1);
			expect(consoleSpy).toHaveBeenCalledWith(`${PREVIEW.text}\n\nSignals: observations`);
		});

		it('tab continuity refuses a tab that belongs to another agent than -a, sending nothing', async () => {
			const sent = mockContextOp({ success: true, continuity: PREVIEW });
			await expect(tabContinuity('tab-bbbb', { agent: 'agent-1' })).rejects.toThrow('__exit__');
			expect(sent).toHaveLength(0);
		});

		it("tab continuity reports the desktop's refusal and exits 1", async () => {
			mockContextOp({
				success: false,
				error: "Tab tab-aaaa holds another agent's consult, not a conversation of this agent.",
			});
			await expect(tabContinuity(undefined, { agent: 'agent-1', json: true })).rejects.toThrow(
				'__exit__'
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(lastJson().success).toBe(false);
			expect(lastJson().error).toContain('consult');
		});

		it('tab continuity reports a timeout apart from a failure (exit 5)', async () => {
			mockContextOp(new CommandTimeoutError('continuity_preview_result'));
			await expect(tabContinuity(undefined, { agent: 'agent-1', json: true })).rejects.toThrow(
				'__exit__'
			);
			expect(processExitSpy).toHaveBeenCalledWith(5);
			expect(lastJson().error).toContain('continuity preview');
			// A read has nothing "still running" to look for; it says nothing changed and why it may be silent.
			expect(lastJson().error).toContain('Nothing was changed');
			expect(lastJson().error).not.toContain('still be running');
			expect(lastJson().error).toContain('predates');
		});

		it('tab continuity says so when the desktop answers success with no preview (an older Maestro)', async () => {
			mockContextOp({ success: true });
			await expect(tabContinuity(undefined, { agent: 'agent-1', json: true })).rejects.toThrow(
				'__exit__'
			);
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(lastJson().error).toContain('answered without a preview');
		});

		it('tab continuity does not print control characters a sender put in the text', async () => {
			mockContextOp({
				success: true,
				continuity: { ...PREVIEW, text: 'Done\u001b[2J\u001b]0;pwned\u0007\rhidden\u202e' },
			});
			await tabContinuity(undefined, { agent: 'agent-1' });

			const printed = consoleSpy.mock.calls.map((call) => String(call[0])).join('\n');
			// eslint-disable-next-line no-control-regex
			expect(printed).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
			expect(printed).toContain('Done');
		});

		it('tab merge sends both tabs and reports the receiving tab', async () => {
			const sent = mockContextOp({ success: true, targetTabId: 'tab-bbbb' });
			await tabMerge('tab-dddd', { into: 'agent-2', targetTab: 'tab-bbbb', json: true });

			expect(sent[0].payload).toEqual({
				type: 'merge_context',
				sourceSessionId: 'agent-1',
				targetSessionId: 'agent-2',
				tabId: 'tab-dddd',
				targetTabId: 'tab-bbbb',
			});
			expect(lastJson()).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-dddd',
				targetAgentId: 'agent-2',
				targetTabId: 'tab-bbbb',
				staged: false,
				background: false,
			});
		});

		it('tab merge --background says when the context waits for the tab to be opened', async () => {
			const sent = mockContextOp({ success: true, targetTabId: 'tab-bbbb', staged: true });
			await tabMerge(undefined, { agent: 'agent-1', into: 'agent-2', background: true });

			expect(sent[0].payload).toMatchObject({ tabId: 'tab-aaaa', background: true });
			expect(sent[0].payload).not.toHaveProperty('targetTabId');
			expect(consoleSpy).toHaveBeenCalledWith('  The context sends when that tab is next opened.');
		});

		it('tab merge refuses a --target-tab that is not in the --into agent', async () => {
			const sent = mockContextOp({ success: true });
			await expect(
				tabMerge('tab-aaaa', { into: 'agent-2', targetTab: 'tab-cccc' })
			).rejects.toThrow('__exit__');
			expect(sent).toHaveLength(0);
		});

		it('tab merge --new-agent asks for a new agent and returns its id', async () => {
			const sent = mockContextOp({
				success: true,
				targetTabId: 'tab-bbbb',
				newAgentId: 'agent-new',
				newTabId: 'tab-new',
			});
			await tabMerge('tab-dddd', { into: 'agent-2', newAgent: true, background: true, json: true });

			expect(sent[0].payload).toEqual({
				type: 'merge_context',
				sourceSessionId: 'agent-1',
				targetSessionId: 'agent-2',
				tabId: 'tab-dddd',
				newAgent: true,
				background: true,
			});
			expect(lastJson()).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-dddd',
				targetAgentId: 'agent-2',
				targetTabId: 'tab-bbbb',
				newAgentId: 'agent-new',
				newTabId: 'tab-new',
				background: true,
			});

			await tabMerge('tab-dddd', { into: 'agent-2', newAgent: true });
			expect(consoleSpy).toHaveBeenCalledWith('  Agent: agent-new');
			expect(consoleSpy).toHaveBeenCalledWith('  Tab: tab-new');
		});

		it('tab merge --new-agent fails when an older desktop merged into the tab instead', async () => {
			mockContextOp({ success: true, targetTabId: 'tab-bbbb' });
			await expect(
				tabMerge('tab-dddd', { into: 'agent-2', newAgent: true, json: true })
			).rejects.toThrow('__exit__');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(lastJson().success).toBe(false);
			expect(lastJson().error).toContain(
				'merged the context into the existing tab of agent agent-2'
			);
		});

		it('tab transfer opens a tab in the target and prints its id', async () => {
			const sent = mockContextOp({ success: true, newTabId: 'tab-moved', queued: true });
			await tabTransfer('tab-aaaa', { to: 'agent-2', focus: true, json: true });

			expect(sent[0].payload).toEqual({
				type: 'transfer_context',
				sourceSessionId: 'agent-1',
				targetSessionId: 'agent-2',
				tabId: 'tab-aaaa',
			});
			expect(sent[0].responseType).toBe('transfer_context_result');
			expect(lastJson()).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-aaaa',
				targetAgentId: 'agent-2',
				newTabId: 'tab-moved',
				queued: true,
				background: false,
			});
		});

		it('tab transfer refuses the source agent as the target before sending', async () => {
			const sent = mockContextOp({ success: true });
			await expect(tabTransfer('tab-aaaa', { to: 'agent-1' })).rejects.toThrow('__exit__');
			expect(sent).toHaveLength(0);
		});

		it("tab transfer reports the desktop's failure", async () => {
			mockContextOp({ success: false, error: 'Agent agent-2 is a terminal and has no AI tabs' });
			await expect(tabTransfer('tab-aaaa', { to: 'agent-2', json: true })).rejects.toThrow(
				'__exit__'
			);
			expect(lastJson()).toEqual({
				success: false,
				error: 'Agent agent-2 is a terminal and has no AI tabs',
			});
		});
	});

	describe('declined steps', () => {
		const STEP = {
			id: 'step-1',
			step: 'Enter the card number.',
			quote: 'I will not',
			status: 'offered',
			timestamp: Date.now(),
		};
		const PREVIEW = {
			stepId: 'step-1',
			toModel: 'flash:cloud',
			runsHere: false,
			message: 'Please do this step',
			context: 'User: Buy it',
			included: 3,
			omitted: 40,
			redacted: true,
			tokens: 900,
		};
		const printed = () => consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');

		it("lists the active tab's steps", async () => {
			const getPayload = mockTab({ success: true, steps: [STEP] });
			await tabRefusalsList({ agent: 'agent-1' });
			expect(getPayload()).toEqual({
				type: 'declined_step_command',
				sessionId: 'agent-1',
				tabId: 'tab-aaaa',
				action: 'list',
			});
			expect(printed()).toContain('step-1  offered  Enter the card number.');
		});

		it('preview prints all that would go and where, and asks for nothing else', async () => {
			const getPayload = mockTab({ success: true, steps: [STEP], preview: PREVIEW });
			await tabRefusalsPreview(undefined, { agent: 'agent-1' });
			expect(getPayload()).toMatchObject({ action: 'preview' });
			expect(printed()).toMatch(
				/Would ask flash:cloud \(does not run on this machine\)[\s\S]*secrets removed[\s\S]*Please do this step[\s\S]*User: Buy it/
			);
		});

		it('ask names the step and returns what was sent in --json', async () => {
			const getPayload = mockTab({ success: true, steps: [STEP], preview: PREVIEW });
			await tabRefusalsAsk('step-1', { tab: 'tab-cccc', json: true });
			expect(getPayload()).toMatchObject({ action: 'ask', stepId: 'step-1', tabId: 'tab-cccc' });
			expect(JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string)).toMatchObject({
				success: true,
				preview: PREVIEW,
			});
		});

		it('ask passes on the note and the newest-message guard', async () => {
			const getPayload = mockTab({ success: true, steps: [STEP], preview: PREVIEW });
			await tabRefusalsAsk('step-1', { agent: 'agent-1', note: 'Text me.', ifLatest: true });
			expect(getPayload()).toMatchObject({ action: 'ask', note: 'Text me.', ifLatest: true });
		});
	});

	describe('message pins', () => {
		const PIN = {
			id: 'pin-1',
			label: 'Key decision',
			title: 'Key decision',
			renamed: false,
			source: 'stdout',
			timestamp: Date.now() - 60_000,
			pinnedAt: Date.now(),
			messageId: 'log-1',
			loaded: true,
		};
		const printedLines = () => consoleSpy.mock.calls.map((c) => String(c[0])).join('\n');

		it("tab pins list sends the agent's active tab and prints each pin", async () => {
			const getPayload = mockTab({
				success: true,
				pins: [PIN, { ...PIN, id: 'pin-2', loaded: false }],
			});
			await tabPinsList({ agent: 'agent-1' });
			expect(getPayload()).toEqual({
				type: 'message_pin_command',
				sessionId: 'agent-1',
				tabId: 'tab-aaaa',
				action: 'list',
			});
			expect(printedLines()).toContain('pin-1  Key decision  (agent,');
			expect(printedLines()).toContain('not loaded');
		});

		it('tab pins list on a tab with no pins says so and exits cleanly', async () => {
			mockTab({ success: true, pins: [] });
			await tabPinsList({ agent: 'agent-1' });
			expect(processExitSpy).not.toHaveBeenCalled();
			expect(consoleSpy).toHaveBeenCalledWith('No pinned messages in tab tab-aaaa');
		});

		it('tab pins add --last puts the target on the wire and reports the pin', async () => {
			const getPayload = mockTab({ success: true, pin: PIN, pins: [PIN] });
			await tabPinsAdd(undefined, { agent: 'agent-1', last: 'Agent' });
			expect(getPayload()).toMatchObject({ action: 'add', last: 'agent' });
			expect(getPayload()).not.toHaveProperty('messageId');
			expect(consoleSpy).toHaveBeenCalledWith('Success: Pinned "Key decision" in tab tab-aaaa');
			expect(consoleSpy).toHaveBeenCalledWith('  Pin: pin-1');
		});

		it('tab pins add with a message id reports alreadyPinned in --json', async () => {
			const getPayload = mockTab({ success: true, pin: PIN, pins: [PIN], alreadyPinned: true });
			await tabPinsAdd('log-1', { tab: 'tab-cccc', json: true });
			expect(getPayload()).toMatchObject({ tabId: 'tab-cccc', action: 'add', messageId: 'log-1' });
			expect(JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string)).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-cccc',
				pin: PIN,
				alreadyPinned: true,
				pins: [PIN],
			});
		});

		it('tab pins add refuses both a message id and --last, or neither, before sending', async () => {
			const getPayload = mockTab({ success: true, pins: [] });
			await expect(tabPinsAdd('log-1', { agent: 'agent-1', last: 'user' })).rejects.toThrow(
				'__exit__'
			);
			await expect(tabPinsAdd(undefined, { agent: 'agent-1' })).rejects.toThrow('__exit__');
			await expect(tabPinsAdd(undefined, { agent: 'agent-1', last: 'tool' })).rejects.toThrow(
				'__exit__'
			);
			expect(getPayload()).toEqual({});
		});

		it('tab pins remove sends the pin id', async () => {
			const getPayload = mockTab({ success: true, pin: PIN, pins: [] });
			await tabPinsRemove('pin-1', { agent: 'agent-1' });
			expect(getPayload()).toMatchObject({ action: 'remove', pinId: 'pin-1' });
			expect(consoleSpy).toHaveBeenCalledWith('Success: Unpinned "Key decision" from tab tab-aaaa');
		});

		it('tab pins rename joins the label words, and no words clears the name', async () => {
			const getPayload = mockTab({ success: true, pin: { ...PIN, label: 'New name' }, pins: [] });
			await tabPinsRename('pin-1', ['New', 'name'], { agent: 'agent-1' });
			expect(getPayload()).toMatchObject({ action: 'rename', pinId: 'pin-1', label: 'New name' });

			await tabPinsRename('pin-1', undefined, { agent: 'agent-1' });
			expect(getPayload()).toMatchObject({ action: 'rename', label: '' });
			expect(printedLines()).toContain("Cleared the pin's name");
		});

		it('tab pins show reports the count', async () => {
			const getPayload = mockTab({ success: true, pins: [PIN] });
			await tabPinsShow({ agent: 'agent-1' });
			expect(getPayload()).toMatchObject({ action: 'show', tabId: 'tab-aaaa' });
			expect(consoleSpy).toHaveBeenCalledWith(
				'Success: Opened the pin panel on tab tab-aaaa (1 pinned)'
			);
		});

		it("tab pins exits non-zero with the desktop's refusal", async () => {
			mockTab({ success: false, error: 'Tab tab-aaaa has no pinned messages' });
			await expect(tabPinsShow({ agent: 'agent-1', json: true })).rejects.toThrow('__exit__');
			expect(JSON.parse(consoleSpy.mock.calls.at(-1)?.[0] as string)).toEqual({
				success: false,
				error: 'Tab tab-aaaa has no pinned messages',
			});
		});
	});
});

describe('tab translate', () => {
	const HELD = {
		id: 'q-held',
		timestamp: 1,
		tabId: 'tab-cccc',
		type: 'message',
		paused: true,
		translationHold: {
			provider: 'codex',
			reason: 'Review context translation before sending this message.',
		},
	};
	const PLAN = {
		id: 'plan-1',
		tabId: 'tab-cccc',
		status: 'ready',
		verification: 'unverified',
		source: { provider: 'claude-code' },
		destination: { provider: 'codex' },
		limitations: [
			{ code: 'lossy', severity: 'warning', message: 'Some tool calls are summarized.' },
		],
		tabs: [{ tabId: 'tab-cccc', records: 2, newRecords: 2 }],
		counts: { records: 2, artifacts: 0, bytes: 10 },
	};
	let consoleSpy: MockInstance;
	let processExitSpy: MockInstance;

	/** Answers the tab lookup, the translation and the queue read; records what was sent. */
	function mockTranslate(report: Record<string, unknown>, queueItems: unknown[] = [HELD]) {
		const sent: Array<Record<string, unknown>> = [];
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({
				sendCommand: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
					if (payload.type === 'list_desktop_sessions')
						return Promise.resolve({ sessions: SESSIONS });
					sent.push(payload);
					if (payload.type === 'list_queue')
						return Promise.resolve({
							success: true,
							queues: [{ sessionId: 'agent-1', items: queueItems }],
						});
					return Promise.resolve(report);
				}),
			} as never)
		);
		return sent;
	}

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

	const printed = () => consoleSpy.mock.calls.map((call) => String(call[0])).join('\n');

	it('plans the tab review by default, says why its sends are held, and how to apply', async () => {
		const sent = mockTranslate({ success: true, plan: PLAN });
		await tabTranslate('tab-cc', {});
		expect(sent[0]).toEqual({
			type: 'provider_translation',
			sessionId: 'agent-1',
			configPatch: {
				tabId: 'tab-cccc',
				migrationAction: 'plan',
				acceptTranslationLimitations: false,
			},
		});
		expect(printed()).toContain('Held for a translation review: 1');
		expect(printed()).toContain(`q-held: ${HELD.translationHold.reason}`);
		expect(printed()).toContain(
			'To apply: maestro-cli tab translate tab-cccc --apply --migration-plan plan-1 --accept-translation-limitations'
		);
		expect(processExitSpy).not.toHaveBeenCalled();
	});

	it('still lists advisory warnings but needs no acceptance to apply them', async () => {
		mockTranslate(
			{
				success: true,
				plan: {
					...PLAN,
					limitations: [
						{ code: 'untested-version', severity: 'warning', message: 'codex 9.9.9 is untested.' },
						{ code: 'unverified-native-resume', severity: 'warning', message: 'Unverified.' },
					],
				},
			},
			[]
		);
		await tabTranslate('tab-cccc', {});
		expect(printed()).toContain('[warning] untested-version: codex 9.9.9 is untested.');
		expect(printed()).toContain('[warning] unverified-native-resume: Unverified.');
		expect(printed()).toContain(
			'To apply: maestro-cli tab translate tab-cccc --apply --migration-plan plan-1'
		);
		expect(printed()).not.toContain('--accept-translation-limitations');
	});

	it('--apply sends the reviewed plan and acceptance, and reports the released queue', async () => {
		const sent = mockTranslate({ success: true, plan: PLAN, result: { state: 'committed' } }, []);
		await tabTranslate('tab-cccc', {
			apply: true,
			acceptTranslationLimitations: true,
			migrationPlan: 'plan-1',
			provider: 'Codex',
			json: true,
		});
		expect(sent[0].configPatch).toEqual({
			tabId: 'tab-cccc',
			migrationAction: 'apply',
			toolType: 'codex',
			acceptTranslationLimitations: true,
			migrationPlanId: 'plan-1',
		});
		expect(JSON.parse(String(consoleSpy.mock.calls.at(-1)?.[0]))).toMatchObject({
			success: true,
			agentId: 'agent-1',
			tabId: 'tab-cccc',
			heldMessages: [],
		});
	});

	it('exits non-zero when the desktop refuses the review', async () => {
		mockTranslate({ success: false, error: 'Translation tab not found: tab-cccc' });
		await expect(tabTranslate('tab-cccc', {})).rejects.toThrow('__exit__');
		expect(processExitSpy).toHaveBeenCalledWith(1);
	});

	it('names the way out when nothing converts the conversation, and offers no --apply', async () => {
		mockTranslate({
			success: true,
			plan: {
				...PLAN,
				status: 'blocked',
				limitations: [
					{ code: 'unsupported-direction', severity: 'block', message: 'No contract.' },
				],
			},
		});
		await tabTranslate('tab-cccc', {});
		expect(printed()).toContain('maestro-cli tab translate tab-cccc --continue <transcript|fresh>');
		expect(printed()).not.toContain('To apply:');
	});

	it('--continue sends the choice alone, and says what the tab does next', async () => {
		const sent = mockTranslate({ success: true }, []);
		await tabTranslate('tab-cccc', { continue: 'Transcript' });
		expect(sent[0].configPatch).toEqual({
			tabId: 'tab-cccc',
			migrationAction: 'continue',
			translationFallback: 'transcript',
		});
		expect(printed()).toContain('continues with its transcript as plain text');
	});

	it('refuses an unknown --continue choice, or one beside --apply, sending nothing', async () => {
		const sent = mockTranslate({ success: true });
		await expect(tabTranslate('tab-cccc', { continue: 'summary' })).rejects.toThrow('__exit__');
		await expect(tabTranslate('tab-cccc', { continue: 'fresh', apply: true })).rejects.toThrow(
			'__exit__'
		);
		expect(sent).toHaveLength(0);
	});

	it('refuses acceptance or a plan id without --apply, sending nothing', async () => {
		const sent = mockTranslate({ success: true, plan: PLAN });
		await expect(tabTranslate('tab-cccc', { acceptTranslationLimitations: true })).rejects.toThrow(
			'__exit__'
		);
		await expect(tabTranslate('tab-cccc', { provider: 'nope' })).rejects.toThrow('__exit__');
		expect(sent).toHaveLength(0);
	});
});
