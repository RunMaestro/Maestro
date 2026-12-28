/**
 * @file recall.test.ts
 * @description Tests for `maestro-cli search` and `search open` (formerly `recall`): the
 * request each verb puts on the bridge, how the desktop's answer is printed,
 * and that a refusal or an absent app exits non-zero.
 */

import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies, mockMaestroClientReply } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	CommandTimeoutError: class CommandTimeoutError extends Error {},
	UnsupportedCommandError: class UnsupportedCommandError extends Error {},
}));
vi.mock('../../../cli/services/storage', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliStorage()
);
vi.mock('../../../cli/output/formatter', async () =>
	(await import('../helpers/cliCommandHarness')).createMockCliFormatter()
);

import {
	RECALL_CLI_REPLY_MS,
	describeRecallHit,
	describeRecallTabHit,
	recallOpen,
	recallRecent,
	recallSearch,
} from '../../../cli/commands/recall';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { MaestroNotRunningError } from '../../../cli/services/maestro-not-running';
import { resolveAgentId } from '../../../cli/services/storage';
import {
	RECALL_DEFAULT_CLI_LIMIT,
	type RecallWireHit,
	type RecallWireTabHit,
} from '../../../shared/recallCommands';

function hit(over: Partial<RecallWireHit> = {}): RecallWireHit {
	return {
		agentId: 'agent-1',
		agentName: 'Backend',
		tabId: 'tab-1',
		tabName: 'Deploy',
		logId: 'log-1',
		timestamp: Date.now() - 60_000,
		speaker: 'Agent',
		snippet: 'the deploy\n  finished',
		closed: false,
		group: '',
		provider: 'claude-code',
		host: '',
		agentSessionId: null,
		deepLink: 'maestro://session/agent-1/tab/tab-1',
		...over,
	};
}

// One clock reading, so a millisecond tick between two hits cannot reorder them.
const NOW = Date.now();

function tabHit(over: Partial<RecallWireTabHit> = {}): RecallWireTabHit {
	return {
		agentId: 'agent-1',
		agentName: 'Backend',
		tabId: null,
		tabName: 'Deploy plan',
		state: 'history',
		agentSessionId: 'sess-1',
		firstActivity: NOW - 7_200_000,
		lastActivity: NOW - 3_600_000,
		turnCount: 4,
		group: '',
		provider: 'claude-code',
		host: '',
		...over,
	};
}

const mockBridge = (reply: unknown) => mockMaestroClientReply(withMaestroClient, reply).sendCommand;

describe('recall commands', () => {
	const spies = useCliProcessSpies({ exitBehavior: '__exit__' }, () => {
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
	});
	const printed = () => spies.getLogOutput();

	describe('recall search', () => {
		it('sends the joined query with the default limit and the CLI deadline', async () => {
			const send = mockBridge({ success: true, hits: [], totalMatches: 0 });
			await recallSearch(['deploy', 'failed'], {});

			expect(send).toHaveBeenCalledWith(
				{
					type: 'recall_command',
					action: 'search',
					query: 'deploy failed',
					limit: RECALL_DEFAULT_CLI_LIMIT,
				},
				'recall_command_result',
				RECALL_CLI_REPLY_MS
			);
			expect(printed()).toContain('No messages or tab names match "deploy failed"');
		});

		it('passes --regex, --case-sensitive, --limit, and resolved --agent ids (comma or repeat)', async () => {
			vi.mocked(resolveAgentId).mockImplementation((id: string) => `full-${id}`);
			const send = mockBridge({ success: true, hits: [] });
			await recallSearch(['^fix'], {
				regex: true,
				caseSensitive: true,
				limit: '5',
				agent: ['a,b', 'a', 'c'],
			});

			expect(send.mock.calls[0][0]).toEqual({
				type: 'recall_command',
				action: 'search',
				query: '^fix',
				limit: 5,
				regex: true,
				caseSensitive: true,
				agentIds: ['full-a', 'full-b', 'full-c'],
			});
		});

		it('passes --filter and --exclude as wire filters, and refuses a bad one before sending', async () => {
			const send = mockBridge({ success: true, hits: [] });
			await recallSearch(['deploy'], {
				filter: ['group=Work', 'speaker=you'],
				exclude: ['tab=history'],
			});
			expect(send.mock.calls[0][0]).toMatchObject({
				filters: {
					group: { include: ['Work'] },
					speaker: { include: ['you'] },
					tab: { exclude: ['history'] },
				},
			});

			send.mockClear();
			await expect(recallSearch(['deploy'], { filter: ['color=red'] })).rejects.toThrow();
			expect(send).not.toHaveBeenCalled();
		});

		it('passes --in, --since and --until, and refuses bad ones before sending', async () => {
			const send = mockBridge({ success: true, hits: [] });
			const before = Date.now();
			// Far enough ahead that "2h ago" is always before it, whatever day the suite runs.
			const UNTIL = '2100-01-01T00:00:00Z';
			await recallSearch(['deploy'], { in: 'Tabs', since: '2h', until: UNTIL });
			const request = send.mock.calls[0][0];
			expect(request).toMatchObject({ scope: 'tabs', until: Date.parse(UNTIL) });
			expect(request.since).toBeGreaterThanOrEqual(before - 2 * 3_600_000);
			expect(request.since).toBeLessThanOrEqual(Date.now() - 2 * 3_600_000);

			send.mockClear();
			await expect(recallSearch(['x'], { in: 'files' })).rejects.toThrow('__exit__');
			await expect(recallSearch(['x'], { since: 'whenever' })).rejects.toThrow('__exit__');
			await expect(recallSearch(['x'], { since: '1h', until: '2d' })).rejects.toThrow('__exit__');
			expect(send).not.toHaveBeenCalled();
		});

		it('prints tab hits above the messages, with the ids search open takes', async () => {
			mockBridge({
				success: true,
				hits: [hit()],
				totalMatches: 1,
				// Pin the open tab older than the History hit: both fixtures read Date.now(),
				// so an unpinned order flips on a millisecond.
				tabHits: [
					tabHit(),
					tabHit({ tabId: 'tab-9', state: 'open', tabName: 'Deploy', lastActivity: 1_000 }),
				],
				totalTabMatches: 2,
			});
			await recallSearch(['deploy'], {});
			const lines = spies.consoleSpy.mock.calls.map((call) => String(call[0]));
			expect(lines[0]).toBe('Tabs:');
			// Newest activity first; a History tab is opened by its session id.
			expect(lines[1]).toContain('[agent-1 sess-1]');
			expect(lines[1]).toContain('(history, 4 History entries)');
			expect(lines[3]).toBe('2 tabs');
			expect(lines[4]).toBe('Messages:');
			expect(lines[5]).toContain('[agent-1 tab-1 log-1]');
		});

		it('prints hits newest first with the ids search open takes, then a count', async () => {
			const now = Date.now();
			mockBridge({
				success: true,
				hits: [
					hit({ logId: 'old', timestamp: now - 3_600_000, snippet: 'older' }),
					hit({ logId: 'new', timestamp: now - 60_000, snippet: 'newer', closed: true }),
				],
				totalMatches: 2,
				truncated: false,
				agentCount: 1,
			});
			await recallSearch(['x'], {});

			const lines = spies.consoleSpy.mock.calls.map((call) => String(call[0]));
			expect(lines[0]).toContain('newer');
			expect(lines[0]).toContain('Deploy (closed)');
			expect(lines[0]).toContain('[agent-1 tab-1 new]');
			expect(lines[1]).toContain('[agent-1 tab-1 old]');
			expect(lines[2]).toBe('2 message matches across 1 agent(s)');
		});

		it('says when the list was cut short', async () => {
			mockBridge({ success: true, hits: [hit()], totalMatches: 40, truncated: true });
			await recallSearch(['x'], { limit: '1' });
			expect(printed()).toContain('40 message matches');
			expect(printed()).toContain('Showing the newest (raise --limit');
		});

		it('prints --json as data', async () => {
			mockBridge({
				success: true,
				hits: [hit()],
				totalMatches: 1,
				truncated: false,
				agentCount: 3,
			});
			await recallSearch(['x'], { json: true });
			const out = JSON.parse(printed());
			expect(out).toMatchObject({ success: true, query: 'x', totalMatches: 1, agentCount: 3 });
			expect(out.hits[0]).toMatchObject({ agentId: 'agent-1', tabId: 'tab-1', logId: 'log-1' });
		});

		it('refuses a bad --limit without reaching the desktop', async () => {
			const send = mockBridge({ success: true });
			await expect(recallSearch(['x'], { limit: '0' })).rejects.toThrow('__exit__');
			await expect(recallSearch(['x'], { limit: 'lots' })).rejects.toThrow('__exit__');
			await expect(recallSearch(['x'], { limit: '501' })).rejects.toThrow('__exit__');
			expect(send).not.toHaveBeenCalled();
		});

		it("reports the desktop's own refusal and exits 1", async () => {
			mockBridge({ success: false, error: 'The window is busy.' });
			await expect(recallSearch(['x'], {})).rejects.toThrow('__exit__');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: The window is busy.');
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('reports a generic error frame instead of reading it as no hits', async () => {
			mockBridge({ type: 'error', message: 'Unknown message type' });
			await expect(recallSearch(['x'], { json: true })).rejects.toThrow('__exit__');
			expect(JSON.parse(printed())).toEqual({ success: false, error: 'Unknown message type' });
		});

		it('exits 3 with the standard message when the desktop is not running', async () => {
			vi.mocked(withMaestroClient).mockRejectedValue(
				new MaestroNotRunningError('no-discovery-file')
			);
			await expect(recallSearch(['x'], { json: true })).rejects.toThrow('__exit__');
			expect(spies.processExitSpy).toHaveBeenCalledWith(3);
			expect(JSON.parse(printed())).toMatchObject({ success: false, code: 'MAESTRO_NOT_RUNNING' });
		});
	});

	describe('search open', () => {
		it('opens a tab when no message id is given', async () => {
			const send = mockBridge({
				success: true,
				openedTab: { agentId: 'agent-1', tabId: 'tab-new', via: 'resumed' },
			});
			await recallOpen('agent-1', 'sess-1', undefined, {});
			expect(send.mock.calls[0][0]).toEqual({
				type: 'recall_command',
				action: 'openTab',
				agentId: 'agent-1',
				tab: 'sess-1',
			});
			expect(printed()).toContain('resumed from History into a new tab');
		});

		it('sends the resolved agent, tab, message, and Find seed', async () => {
			vi.mocked(resolveAgentId).mockImplementation(() => 'agent-full');
			const send = mockBridge({
				success: true,
				opened: { agentId: 'agent-full', tabId: 'tab-1', logId: 'log-1', reopened: true },
			});
			await recallOpen('agent', 'tab-1', 'log-1', { query: 'deploy', regex: true });

			expect(send.mock.calls[0][0]).toEqual({
				type: 'recall_command',
				action: 'open',
				agentId: 'agent-full',
				tabId: 'tab-1',
				logId: 'log-1',
				query: 'deploy',
				regex: true,
			});
			expect(printed()).toContain('reopened the closed tab first');
		});

		it('prints --json with whether the tab was reopened', async () => {
			mockBridge({
				success: true,
				opened: { agentId: 'agent-1', tabId: 'tab-1', logId: 'log-1', reopened: false },
			});
			await recallOpen('agent-1', 'tab-1', 'log-1', { json: true });
			expect(JSON.parse(printed())).toEqual({
				success: true,
				agentId: 'agent-1',
				tabId: 'tab-1',
				logId: 'log-1',
				reopened: false,
			});
		});

		it('reports a message the desktop could not find', async () => {
			mockBridge({ success: false, error: 'That message is gone' });
			await expect(recallOpen('agent-1', 'tab-1', 'log-1', {})).rejects.toThrow('__exit__');
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: That message is gone');
		});
	});

	it('describes one tab hit on one line', () => {
		const line = describeRecallTabHit(tabHit({ tabId: 'tab-2', state: 'closed', turnCount: 1 }));
		expect(line).not.toContain('\n');
		expect(line).toContain('Backend / tab "Deploy plan" (closed, 1 messages)  [agent-1 tab-2]');
	});

	it('describes one hit on one line', () => {
		const line = describeRecallHit(hit({ agentName: '', tabName: '', speaker: '' }));
		expect(line).not.toContain('\n');
		expect(line).toContain('agent-1 / Untitled tab  Other: the deploy finished');
	});

	describe('search recent', () => {
		it('prints the recent searches and tabs with the ids `search open` takes', async () => {
			const send = mockBridge({
				success: true,
				recentSearches: ['deploy'],
				recentTabs: [tabHit()],
			});
			await recallRecent({});
			expect(send.mock.calls[0][0]).toEqual({ type: 'recall_command', action: 'recent' });
			expect(printed()).toContain('deploy');
			expect(printed()).toContain('tab "Deploy plan" (history)  [agent-1 sess-1]');
		});

		it('--clear asks the window to forget the searches', async () => {
			const send = mockBridge({ success: true, recentSearches: [], recentTabs: [] });
			await recallRecent({ clear: true });
			expect(send.mock.calls[0][0]).toMatchObject({ action: 'recent', clear: true });
			expect(printed()).toContain('No recent searches');
		});
	});
});
