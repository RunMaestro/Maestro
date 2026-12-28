/**
 * The renderer's one way to a tab's subagents: when the files are read, what the
 * badges count, and that the shortcut always answers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {} from '../../../renderer/global';
import type { SubagentRecord } from '../../../shared/subagents/types';
import type { AITab, LogEntry, Session } from '../../../renderer/types';
import { useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useSubagentStore } from '../../../renderer/stores/subagentStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import {
	goToSubagents,
	readActiveSubagentTab,
	readDueSubagentTabs,
	refreshSubagentRecords,
	runningSubagentCount,
	tabSubagentTree,
} from '../../../renderer/services/subagents';
import { runRemoteSubagentsCommand } from '../../../renderer/services/subagentCommands';
import { createModeSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { resetAllStores } from '../../helpers/resetStores';

const listSubagents = vi.mocked(window.maestro.agentSessions.listSubagents);
const readSubagent = vi.mocked(window.maestro.agentSessions.readSubagent);

const spawnRow = (id: string, over: Record<string, unknown> = {}): LogEntry => ({
	id: `tool-${id}`,
	source: 'tool',
	text: 'Agent',
	timestamp: 1_000,
	metadata: { toolState: { status: 'running', input: { description: `job ${id}` }, ...over } },
});
const backgroundRow = (id: string) =>
	spawnRow(id, {
		status: 'completed',
		output: 'Async agent launched successfully.',
		input: { description: `job ${id}`, run_in_background: true },
	});
const record = (toolCallId: string, over: Partial<SubagentRecord> = {}): SubagentRecord => ({
	toolCallId,
	agentId: `agent-${toolCallId}`,
	background: false,
	ended: null,
	...over,
});

function seed(
	tab: Partial<AITab> = {},
	session: Partial<Session> = {},
	mode: 'local' | 'ssh' | 'hosted' = 'local'
) {
	const aiTab = createMockAITab({ id: 'tab-1', agentSessionId: 'prov-1', state: 'busy', ...tab });
	const agent = createModeSession(mode, {
		id: 'agent-1',
		toolType: 'claude-code',
		projectRoot: '/project',
		cwd: '/project',
		aiTabs: [aiTab],
		activeTabId: 'tab-1',
		...session,
	});
	useSessionStore.setState({ sessions: [agent], activeSessionId: 'agent-1' });
	return { session: agent, tab: agent.aiTabs[0] };
}
const setPlugin = (on: boolean) =>
	useSettingsStore.setState((state) => ({
		encoreFeatures: { ...state.encoreFeatures, subagents: on },
	}));
const read = () => useSubagentStore.getState().reads['tab-1'];

describe('subagents service', () => {
	beforeEach(() => {
		resetAllStores();
		vi.clearAllMocks();
		listSubagents.mockResolvedValue([]);
		readSubagent.mockResolvedValue(null);
		setPlugin(true);
	});

	describe('tabSubagentTree', () => {
		it('answers nothing for a provider that does not report its subagents', () => {
			const { session, tab } = seed({ logs: [spawnRow('a')] }, { toolType: 'codex' });
			expect(tabSubagentTree(session, tab).nodes).toEqual([]);
		});

		it('drops the subagents of a tab whose provider session was reset', () => {
			const { session, tab } = seed({
				logs: [spawnRow('a')],
				agentSessionId: null,
				state: 'idle',
			});
			expect(tabSubagentTree(session, tab).nodes).toEqual([]);
		});

		it('ignores a read made for the conversation before this one', () => {
			const { session, tab } = seed({ logs: [spawnRow('a')] });
			useSubagentStore.getState().setRead('tab-1', {
				providerSessionId: 'prov-0',
				records: [record('old')],
				recordsRead: { at: 0, duringTurn: false },
				lastRead: { at: 0, duringTurn: false },
				error: null,
			});
			expect(tabSubagentTree(session, tab).nodes.map((node) => node.id)).toEqual(['a']);
		});
	});

	it('counts running subagents across the working tabs, or in one of them', () => {
		const second = createMockAITab({
			id: 'tab-2',
			agentSessionId: 'prov-2',
			state: 'busy',
			logs: [spawnRow('b'), spawnRow('c')],
		});
		const idle = createMockAITab({ id: 'tab-3', agentSessionId: 'prov-3', logs: [spawnRow('d')] });
		const { session } = seed({ logs: [spawnRow('a')] });
		const agent = { ...session, aiTabs: [...session.aiTabs, second, idle] };
		expect(runningSubagentCount(agent, {})).toBe(3);
		expect(runningSubagentCount(agent, {}, 'tab-2')).toBe(2);
		expect(runningSubagentCount(agent, {}, 'tab-3')).toBe(0);
	});

	describe('refreshSubagentRecords', () => {
		it('keeps the last records and says why when a read fails', async () => {
			seed({ logs: [spawnRow('a')] });
			listSubagents.mockResolvedValueOnce([record('a')]);
			await refreshSubagentRecords('agent-1', 'tab-1');
			expect(listSubagents).toHaveBeenCalledWith('claude-code', '/project', 'prov-1', 'agent-1');

			listSubagents.mockRejectedValueOnce(new Error('Unable to connect over SSH'));
			await refreshSubagentRecords('agent-1', 'tab-1');
			expect(read()).toMatchObject({
				records: [{ toolCallId: 'a' }],
				error: 'Unable to connect over SSH',
			});
		});

		it('keeps the identity of an answer that did not change', async () => {
			seed({ logs: [spawnRow('a')] });
			listSubagents.mockResolvedValueOnce([record('a', { model: 'opus' })]);
			await refreshSubagentRecords('agent-1', 'tab-1');
			const first = read().records;
			// The same facts, with the keys in another order.
			listSubagents.mockResolvedValueOnce([{ model: 'opus', ...record('a') }]);
			await refreshSubagentRecords('agent-1', 'tab-1');
			expect(read().records).toBe(first);
		});

		it('reads the new conversation while the read of the one before it is under way', async () => {
			let answerOld = (_: SubagentRecord[]) => {};
			seed({ state: 'idle' });
			listSubagents.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
			const old = refreshSubagentRecords('agent-1', 'tab-1');

			seed({ state: 'idle', agentSessionId: 'prov-2' });
			listSubagents.mockResolvedValueOnce([record('new')]);
			await refreshSubagentRecords('agent-1', 'tab-1');
			answerOld([record('old')]);
			await old;
			expect(read()).toMatchObject({
				providerSessionId: 'prov-2',
				records: [{ toolCallId: 'new' }],
			});
		});

		it('reads nothing for a hosted agent: its host keeps the transcripts', async () => {
			useSettingsStore.setState({ federationHostedAgents: true });
			seed({ logs: [spawnRow('a')] }, {}, 'hosted');
			await refreshSubagentRecords('agent-1', 'tab-1');
			expect(listSubagents).not.toHaveBeenCalled();
		});
	});

	describe('readDueSubagentTabs', () => {
		it('reads a working tab that waits on a background subagent, and no other', () => {
			seed({ logs: [spawnRow('a')] });
			readDueSubagentTabs();
			expect(listSubagents).not.toHaveBeenCalled();

			seed({ logs: [backgroundRow('bg')] });
			readDueSubagentTabs();
			expect(listSubagents).toHaveBeenCalledTimes(1);
		});

		it('reads a working tab while the user looks at its subagents', () => {
			seed({ logs: [spawnRow('a')] });
			useUIStore.setState({ rightPanelOpen: true, activeRightTab: 'subagents' });
			readDueSubagentTabs();
			expect(listSubagents).toHaveBeenCalledTimes(1);
		});

		it('waits for the interval, which is longer over SSH', async () => {
			for (const [mode, due] of [
				['local', 3_000],
				['ssh', 15_000],
			] as const) {
				resetAllStores();
				seed({ logs: [backgroundRow('bg')] }, {}, mode);
				await refreshSubagentRecords('agent-1', 'tab-1');
				listSubagents.mockClear();
				readDueSubagentTabs(read().lastRead.at + due - 1);
				expect(listSubagents, mode).not.toHaveBeenCalled();
				readDueSubagentTabs(read().lastRead.at + due);
				expect(listSubagents, mode).toHaveBeenCalledTimes(1);
				// Joins the read in flight, so it cannot land in the next round.
				await refreshSubagentRecords('agent-1', 'tab-1');
			}
		});

		it('follows an idle tab until its late subagent ends, then stops', async () => {
			seed({ logs: [backgroundRow('bg')], state: 'idle' });
			const working = record('bg', { background: true, lastActivityAt: Date.now() });
			listSubagents.mockResolvedValueOnce([working]);
			await refreshSubagentRecords('agent-1', 'tab-1');

			listSubagents.mockResolvedValueOnce([{ ...working, ended: 'completed' }]);
			readDueSubagentTabs(read().lastRead.at + 60_000);
			await vi.waitFor(() => expect(read().records[0].ended).toBe('completed'), { interval: 5 });
			const { session, tab } = seed({ logs: [backgroundRow('bg')], state: 'idle' });
			expect(tabSubagentTree(session, tab).nodes[0].status).toBe('completed');

			listSubagents.mockClear();
			readDueSubagentTabs(read().lastRead.at + 600_000);
			expect(listSubagents).not.toHaveBeenCalled();
		});

		it('follows a quiet unfinished subagent for as long as the user looks at it', async () => {
			seed({ logs: [backgroundRow('bg')], state: 'idle' });
			listSubagents.mockResolvedValue([record('bg', { background: true, lastActivityAt: 1 })]);
			await refreshSubagentRecords('agent-1', 'tab-1');
			listSubagents.mockClear();
			const later = read().lastRead.at + 600_000;
			readDueSubagentTabs(later);
			expect(listSubagents).not.toHaveBeenCalled();

			useUIStore.setState({ rightPanelOpen: true, activeRightTab: 'subagents' });
			readDueSubagentTabs(later);
			expect(listSubagents).toHaveBeenCalledTimes(1);
		});

		it('reads a tab once more when a turn ended since its last read, seen or not', async () => {
			seed({ state: 'idle' });
			await refreshSubagentRecords('agent-1', 'tab-1');
			listSubagents.mockClear();
			const later = () => read().lastRead.at + 600_000;
			readDueSubagentTabs(later());
			expect(listSubagents).not.toHaveBeenCalled();

			const answered = { id: 'r', source: 'stdout', text: 'done', timestamp: 1, turnEnded: true };
			seed({
				state: 'idle',
				logs: [{ ...answered, turnEndedAt: read().lastRead.at + 1 } as LogEntry],
			});
			readDueSubagentTabs(later());
			expect(listSubagents).toHaveBeenCalledTimes(1);
			await refreshSubagentRecords('agent-1', 'tab-1');
		});

		it('forgets the reads of closed tabs', async () => {
			seed({ logs: [spawnRow('a')] });
			await refreshSubagentRecords('agent-1', 'tab-1');
			useSessionStore.setState({ sessions: [] });
			readDueSubagentTabs();
			expect(read()).toBeUndefined();
		});
	});

	describe('readActiveSubagentTab', () => {
		const answer = (turnEndedAt: number): LogEntry => ({
			id: 'reply',
			source: 'stdout',
			text: 'done',
			timestamp: 1,
			turnEnded: true,
			turnEndedAt,
		});

		beforeEach(() => void vi.useFakeTimers({ now: 10_000 }));
		afterEach(() => void vi.useRealTimers());

		it('reads a tab again that worked while the user was in another one', async () => {
			seed({ state: 'idle', logs: [answer(9_000)] });
			await refreshSubagentRecords('agent-1', 'tab-1');
			readActiveSubagentTab();
			expect(listSubagents).toHaveBeenCalledTimes(1);

			seed({ state: 'idle', logs: [answer(12_000)] });
			vi.setSystemTime(13_000);
			readActiveSubagentTab();
			expect(listSubagents).toHaveBeenCalledTimes(2);
			await refreshSubagentRecords('agent-1', 'tab-1');
		});

		it('does not take a slow read from before a turn for a read of that turn', async () => {
			let answerSlow = (_: SubagentRecord[]) => {};
			seed({ state: 'idle' });
			listSubagents.mockReturnValueOnce(new Promise((resolve) => (answerSlow = resolve)));
			const slow = refreshSubagentRecords('agent-1', 'tab-1');

			// A turn starts and ends before that read answers.
			vi.setSystemTime(12_000);
			seed({ state: 'idle', logs: [answer(12_000)] });
			answerSlow([]);
			await slow;
			readActiveSubagentTab();
			expect(listSubagents).toHaveBeenCalledTimes(2);
			await refreshSubagentRecords('agent-1', 'tab-1');
		});

		it('looks again at a subagent with no ending each time the tab comes up', async () => {
			seed({ state: 'idle', logs: [answer(9_000)] });
			listSubagents.mockResolvedValue([record('bg', { background: true, lastActivityAt: 1 })]);
			await refreshSubagentRecords('agent-1', 'tab-1');
			readActiveSubagentTab();
			expect(listSubagents).toHaveBeenCalledTimes(2);
			await refreshSubagentRecords('agent-1', 'tab-1');
		});
	});

	describe('goToSubagents', () => {
		const flash = () => useCenterFlashStore.getState().active;

		it('shows the tab when there is a subagent', () => {
			seed({ logs: [spawnRow('a')] });
			useUIStore.setState({ rightPanelOpen: false, activeRightTab: 'files' });
			expect(goToSubagents()).toBe(true);
			expect(useUIStore.getState()).toMatchObject({
				rightPanelOpen: true,
				activeRightTab: 'subagents',
			});
			expect(flash()).toBeNull();
		});

		it('says so when there is none, and leaves the Right Bar alone', () => {
			seed();
			useUIStore.setState({ rightPanelOpen: false, activeRightTab: 'files' });
			expect(goToSubagents()).toBe(false);
			expect(flash()).toMatchObject({ message: 'This tab has no subagents' });
			expect(useUIStore.getState()).toMatchObject({
				rightPanelOpen: false,
				activeRightTab: 'files',
			});
		});

		it('names a provider that never reports them', () => {
			seed({}, { toolType: 'codex' });
			goToSubagents();
			expect(flash()).toMatchObject({ detail: 'This provider does not report its subagents' });
		});

		it('does nothing at all while the plugin is off', () => {
			setPlugin(false);
			seed({ logs: [spawnRow('a')] });
			expect(goToSubagents()).toBe(false);
			expect(flash()).toBeNull();
		});
	});

	describe('runRemoteSubagentsCommand', () => {
		const target = { sessionId: 'agent-1', tabId: 'tab-1' };

		it('lists what the tab shows, and passes a failed read on', async () => {
			seed({ logs: [spawnRow('a'), spawnRow('b', { status: 'completed', output: 'done' })] });
			listSubagents.mockRejectedValueOnce(new Error('no route to host'));
			const result = await runRemoteSubagentsCommand({ action: 'list', ...target });
			expect(result).toMatchObject({
				success: true,
				runningCount: 1,
				readError: 'no route to host',
				subagents: [
					{ id: 'a', status: 'running' },
					{ id: 'b', status: 'completed' },
				],
			});
			expect(result.subagents![0]).not.toHaveProperty('steps');
		});

		it('answers for the conversation the tab is in when the read ends', async () => {
			seed({ state: 'idle' });
			listSubagents.mockImplementationOnce(async () => {
				seed({ state: 'idle', agentSessionId: 'prov-2' });
				return [record('old')];
			});
			listSubagents.mockResolvedValueOnce([record('new', { ended: 'completed' })]);
			expect(await runRemoteSubagentsCommand({ action: 'list', ...target })).toMatchObject({
				success: true,
				subagents: [{ id: 'new' }],
				readError: undefined,
			});

			// It never settles, so the short list says why.
			let session = 2;
			listSubagents.mockImplementation(async () => {
				seed({ state: 'idle', agentSessionId: `prov-${++session}` });
				return [record('old')];
			});
			const result = await runRemoteSubagentsCommand({ action: 'list', ...target });
			expect(result).toMatchObject({ success: true, subagents: [] });
			expect(result.readError).toContain('changed');
		});

		it('shows one by a prefix of its id, from the transcript when it can be read', async () => {
			seed({ logs: [spawnRow('toolu_9', { status: 'completed', output: 'cut' })], state: 'idle' });
			readSubagent.mockResolvedValueOnce({
				record: record('toolu_9'),
				prompt: 'full prompt',
				steps: [],
				answer: 'full answer',
			});
			const show = () =>
				runRemoteSubagentsCommand({ action: 'show', subagentId: 'toolu', ...target });
			expect(await show()).toMatchObject({
				source: 'transcript',
				subagent: { id: 'toolu_9', prompt: 'full prompt', answer: 'full answer' },
			});

			readSubagent.mockRejectedValueOnce(new Error('no route to host'));
			expect(await show()).toMatchObject({
				success: true,
				source: 'tab',
				readError: 'no route to host',
				subagent: { answer: 'cut' },
			});
		});

		it('refuses an unknown subagent, an unknown tab, and a plugin that is off', async () => {
			seed({ logs: [spawnRow('a')] });
			expect(
				await runRemoteSubagentsCommand({ action: 'show', subagentId: 'zz', ...target })
			).toEqual({ success: false, error: 'No subagent matches "zz"' });
			expect(
				await runRemoteSubagentsCommand({ action: 'list', sessionId: 'agent-1', tabId: 'gone' })
			).toMatchObject({ success: false });

			setPlugin(false);
			listSubagents.mockClear();
			const off = await runRemoteSubagentsCommand({ action: 'list', ...target });
			expect(off.success).toBe(false);
			expect(off.error).toContain('maestro-cli encore enable subagents');
			expect(listSubagents).not.toHaveBeenCalled();
		});
	});
});
