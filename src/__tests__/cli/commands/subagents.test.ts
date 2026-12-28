/** `maestro-cli subagents list|show`: which tab it asks about, and what it prints. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installCliProcessSpies, type CliProcessSpies } from '../helpers/cliCommandHarness';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
	CommandTimeoutError: class CommandTimeoutError extends Error {},
	UnsupportedCommandError: class UnsupportedCommandError extends Error {},
}));
vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => id),
	readActiveAgentId: vi.fn(() => null),
	readLiveSessions: vi.fn(() => []),
	getSessionById: vi.fn(() => undefined),
}));
vi.mock('../../../cli/services/codex-access', () => ({
	readAgentCodexAccess: vi.fn(() => null),
	describeAgentCodexModelIssue: vi.fn(() => null),
}));

import { subagentsList, subagentsShow } from '../../../cli/commands/subagents';
import { withMaestroClient } from '../../../cli/services/maestro-client';

const TABS = [
	{ tabId: 'tab-aaaa', agentId: 'agent-1', active: true },
	{ tabId: 'tab-bbbb', agentId: 'agent-1', active: false },
];
const NODE = {
	id: 'toolu_1',
	name: 'find it',
	agentType: 'Explore',
	model: 'haiku',
	status: 'completed',
	background: false,
	startedAt: 1_000,
	endedAt: 13_000,
	depth: 0,
};
const CHILD = { id: 'toolu_2', name: 'deeper', status: 'running', background: true, depth: 1 };

function mockApp(result: Record<string, unknown>) {
	const sent: Record<string, unknown>[] = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: vi.fn(async (payload: Record<string, unknown>) => {
				if (payload.type === 'list_desktop_sessions') return { sessions: TABS };
				sent.push(payload);
				return result;
			}),
		} as never)
	);
	return sent;
}

describe('subagents commands', () => {
	let spies: CliProcessSpies;
	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies();
	});
	afterEach(() => spies.restore());

	it("lists the agent's active tab, nested, with what each one is", async () => {
		const sent = mockApp({ success: true, subagents: [NODE, CHILD], runningCount: 1 });
		await subagentsList({ agent: 'agent-1' });
		expect(sent).toEqual([
			{ type: 'subagents_command', sessionId: 'agent-1', tabId: 'tab-aaaa', action: 'list' },
		]);
		expect(spies.getLogOutput().split('\n')).toEqual([
			'Subagents in tab tab-aaaa (1 running):',
			'  toolu_1  [completed]  find it  (Explore, haiku, 12s)',
			'    toolu_2  [running]  deeper  (background)',
		]);
	});

	it('takes a named tab, and says when it has none', async () => {
		const sent = mockApp({ success: true, subagents: [], runningCount: 0 });
		await subagentsList({ tab: 'tab-bbbb' });
		expect(sent[0]).toMatchObject({ tabId: 'tab-bbbb' });
		expect(spies.getLogOutput()).toBe('No subagents in tab tab-bbbb');
	});

	it('warns on stderr when the transcripts could not be read', async () => {
		mockApp({ success: true, subagents: [NODE], runningCount: 0, readError: 'no route to host' });
		await subagentsList({ agent: 'agent-1' });
		expect(spies.getErrorOutput()).toContain('no route to host');
		expect(spies.getLogOutput()).toContain('toolu_1');
	});

	it('shows the prompt, the steps and the answer', async () => {
		const sent = mockApp({
			success: true,
			source: 'transcript',
			subagent: {
				...NODE,
				prompt: 'find the file',
				steps: [
					{
						kind: 'tool',
						id: 'c1',
						name: 'Read',
						input: { file_path: 'a.txt' },
						status: 'completed',
					},
					{ kind: 'text', id: 't1', text: 'Found.' },
				],
				answer: 'It is a.txt',
			},
		});
		await subagentsShow('toolu_1', { agent: 'agent-1' });
		expect(sent[0]).toMatchObject({ action: 'show', subagentId: 'toolu_1' });
		const printed = spies.getLogOutput();
		for (const part of ['find the file', 'Steps (2)', 'a.txt', 'Found.', 'It is a.txt']) {
			expect(printed).toContain(part);
		}
	});

	it('hands the whole answer over with --json', async () => {
		mockApp({ success: true, source: 'tab', subagent: { ...NODE, steps: [] } });
		await subagentsShow('toolu_1', { agent: 'agent-1', json: true });
		expect(spies.getJsonOutput()).toMatchObject({
			success: true,
			agentId: 'agent-1',
			tabId: 'tab-aaaa',
			source: 'tab',
			subagent: { id: 'toolu_1' },
		});
	});

	it("exits with the app's reason when it refuses", async () => {
		mockApp({ success: false, error: 'The Subagents plugin is off' });
		await expect(subagentsList({ agent: 'agent-1' })).rejects.toThrow('process.exit(1)');
		expect(spies.getErrorOutput()).toContain('The Subagents plugin is off');
	});
});
