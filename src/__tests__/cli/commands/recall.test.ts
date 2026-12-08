/**
 * @file recall.test.ts
 * @description Tests for `maestro-cli recall search` and `recall open`: the
 * request each verb puts on the bridge, how the desktop's answer is printed,
 * and that a refusal or an absent app exits non-zero.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	CommandTimeoutError: class CommandTimeoutError extends Error {},
	UnsupportedCommandError: class UnsupportedCommandError extends Error {},
}));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => id),
	readActiveAgentId: vi.fn(() => null),
	readLiveSessions: vi.fn(() => []),
}));
vi.mock('../../../cli/output/formatter', () => ({
	formatError: vi.fn((msg) => `Error: ${msg}`),
	formatSuccess: vi.fn((msg) => `Success: ${msg}`),
}));

import {
	RECALL_CLI_REPLY_MS,
	describeRecallHit,
	recallOpen,
	recallSearch,
} from '../../../cli/commands/recall';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { MaestroNotRunningError } from '../../../cli/services/maestro-not-running';
import { resolveAgentId } from '../../../cli/services/storage';
import { RECALL_DEFAULT_CLI_LIMIT, type RecallWireHit } from '../../../shared/recallCommands';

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

/** Answer every bridge call with `reply`, and capture the payload and timeout. */
function mockBridge(reply: unknown) {
	const sendCommand = vi.fn().mockResolvedValue(reply);
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({ sendCommand } as never)
	);
	return sendCommand;
}

describe('recall commands', () => {
	let logSpy: MockInstance;
	let errorSpy: MockInstance;
	let exitSpy: MockInstance;

	const printed = () => logSpy.mock.calls.map((call) => String(call[0])).join('\n');

	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
		logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
		errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => {
			throw new Error('__exit__');
		});
	});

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
			expect(printed()).toContain('No messages match "deploy failed"');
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
				exclude: ['when=older'],
			});
			expect(send.mock.calls[0][0]).toMatchObject({
				filters: {
					group: { include: ['Work'] },
					speaker: { include: ['you'] },
					when: { exclude: ['older'] },
				},
			});

			send.mockClear();
			await expect(recallSearch(['deploy'], { filter: ['color=red'] })).rejects.toThrow();
			expect(send).not.toHaveBeenCalled();
		});

		it('prints hits newest first with the ids recall open takes, then a count', async () => {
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

			const lines = logSpy.mock.calls.map((call) => String(call[0]));
			expect(lines[0]).toContain('newer');
			expect(lines[0]).toContain('Deploy (closed)');
			expect(lines[0]).toContain('[agent-1 tab-1 new]');
			expect(lines[1]).toContain('[agent-1 tab-1 old]');
			expect(lines[2]).toBe('2 matches across 1 agent(s)');
		});

		it('says when the list was cut short', async () => {
			mockBridge({ success: true, hits: [hit()], totalMatches: 40, truncated: true });
			await recallSearch(['x'], { limit: '1' });
			expect(printed()).toContain('40 matches, showing the newest 1');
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
			mockBridge({ success: false, error: 'Recall is off.' });
			await expect(recallSearch(['x'], {})).rejects.toThrow('__exit__');
			expect(errorSpy).toHaveBeenCalledWith('Error: Recall is off.');
			expect(exitSpy).toHaveBeenCalledWith(1);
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
			expect(exitSpy).toHaveBeenCalledWith(3);
			expect(JSON.parse(printed())).toMatchObject({ success: false, code: 'MAESTRO_NOT_RUNNING' });
		});
	});

	describe('recall open', () => {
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
			expect(errorSpy).toHaveBeenCalledWith('Error: That message is gone');
		});
	});

	it('describes one hit on one line', () => {
		const line = describeRecallHit(hit({ agentName: '', tabName: '', speaker: '' }));
		expect(line).not.toContain('\n');
		expect(line).toContain('agent-1 / Untitled tab  Other: the deploy finished');
	});
});
