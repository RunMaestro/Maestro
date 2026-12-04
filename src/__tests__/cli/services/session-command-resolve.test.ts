/**
 * @file session-command-resolve.test.ts
 * @description Tests for the agent resolution helpers desktop-driving CLI
 * verbs share: `resolveAgentOrActive` and the `active` keyword of
 * `resolveTabEntry`, which is built on it, and `resolveDesktopAgentId`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => `resolved-${id}`),
	readActiveAgentId: vi.fn((): string | null => 'active-agent'),
}));

import {
	resolveAgentOrActive,
	resolveDesktopAgentId,
	resolveTabEntry,
} from '../../../cli/services/session-command';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import { readActiveAgentId, resolveAgentId } from '../../../cli/services/storage';

/** Stub the desktop's open-tab list. */
function stubTabs(sessions: Array<{ agentId: string; tabId: string; active: boolean }>) {
	vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
		fn({ sendCommand: vi.fn(async () => ({ sessions })) } as never)
	);
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe('resolveAgentOrActive', () => {
	it('resolves --agent by ID, prefix or name', () => {
		expect(resolveAgentOrActive('agent-7', 'whose composer you mean')).toBe('resolved-agent-7');
		expect(resolveAgentId).toHaveBeenCalledWith('agent-7');
		expect(readActiveAgentId).not.toHaveBeenCalled();
	});

	it('falls back to the agent the desktop has selected', () => {
		expect(resolveAgentOrActive(undefined, 'whose composer you mean')).toBe('active-agent');
		expect(resolveAgentOrActive('', 'whose composer you mean')).toBe('active-agent');
		expect(resolveAgentId).not.toHaveBeenCalled();
	});

	it('throws, saying what the agent was wanted for, when none is recorded', () => {
		vi.mocked(readActiveAgentId).mockReturnValueOnce(null);
		expect(() => resolveAgentOrActive(undefined, 'whose composer you mean')).toThrow(
			'No active agent recorded. Pass --agent <id> to say whose composer you mean.'
		);
	});

	it('lets an --agent that names nothing fail with its own message', () => {
		vi.mocked(resolveAgentId).mockImplementationOnce(() => {
			throw new Error('Agent not found: ghost');
		});
		expect(() => resolveAgentOrActive('ghost', 'whose composer you mean')).toThrow(
			'Agent not found: ghost'
		);
	});
});

describe('resolveTabEntry with the active keyword', () => {
	const tabs = [
		{ agentId: 'active-agent', tabId: 'tab-a', active: false },
		{ agentId: 'active-agent', tabId: 'tab-b', active: true },
		{ agentId: 'resolved-agent-7', tabId: 'tab-c', active: true },
	];

	it("finds the selected tab of the desktop's agent, or of --agent", async () => {
		stubTabs(tabs);
		await expect(resolveTabEntry('active')).resolves.toMatchObject({ tabId: 'tab-b' });
		await expect(resolveTabEntry('ACTIVE', 'agent-7')).resolves.toMatchObject({ tabId: 'tab-c' });
	});

	it('keeps its message when no agent is recorded', async () => {
		stubTabs(tabs);
		vi.mocked(readActiveAgentId).mockReturnValueOnce(null);
		await expect(resolveTabEntry('active')).rejects.toThrow(
			'No active agent recorded. Pass --agent <id> to say whose active tab you mean.'
		);
	});
});

describe('resolveDesktopAgentId', () => {
	const notSaved = () =>
		Object.assign(new Error('Agent not found: fresh'), { code: 'AGENT_NOT_FOUND' });
	const stubRoster = (reply: unknown) => {
		const sendCommand = vi.fn(async () => reply);
		vi.mocked(withMaestroClient).mockImplementation(async (fn) => fn({ sendCommand } as never));
		return sendCommand;
	};

	it('answers from the saved roster without asking the desktop', async () => {
		await expect(resolveDesktopAgentId('agent-7')).resolves.toBe('resolved-agent-7');
		expect(withMaestroClient).not.toHaveBeenCalled();
	});

	// A worktree child, or an agent made in the app a moment ago, can be on
	// screen before the saved roster has it.
	it('asks the desktop for its live roster when the saved one has no such agent', async () => {
		vi.mocked(resolveAgentId).mockImplementationOnce(() => {
			throw notSaved();
		});
		const sendCommand = stubRoster({ success: true, agents: [{ id: 'fresh-id', name: 'fresh' }] });

		await expect(resolveDesktopAgentId('fresh')).resolves.toBe('resolved-fresh');
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'window_command', action: 'agent-roster' },
			'window_command_result'
		);
		expect(resolveAgentId).toHaveBeenLastCalledWith('fresh', [{ id: 'fresh-id', name: 'fresh' }]);
	});

	it('reports the agent as not found when the live roster has none either', async () => {
		vi.mocked(resolveAgentId)
			.mockImplementationOnce(() => {
				throw notSaved();
			})
			.mockImplementationOnce(() => {
				throw notSaved();
			});
		stubRoster({ success: true, agents: [] });

		await expect(resolveDesktopAgentId('fresh')).rejects.toThrow('Agent not found: fresh');
	});

	it.each([
		['the desktop is not running', new Error('Maestro desktop app is not running')],
		['an older desktop does not know the question', { success: false, error: 'Invalid action' }],
		['the reply carries no roster', { success: true }],
	])('keeps the not-found answer when %s', async (_case, reply) => {
		vi.mocked(resolveAgentId).mockImplementationOnce(() => {
			throw notSaved();
		});
		if (reply instanceof Error) vi.mocked(withMaestroClient).mockRejectedValueOnce(reply);
		else stubRoster(reply);

		await expect(resolveDesktopAgentId('fresh')).rejects.toThrow('Agent not found: fresh');
		expect(resolveAgentId).toHaveBeenCalledTimes(1);
	});

	// An ambiguous name, a dormant agent: not a miss the desktop could settle.
	it('lets any other resolution error through without asking the desktop', async () => {
		vi.mocked(resolveAgentId).mockImplementationOnce(() => {
			throw new Error("Ambiguous agent ID 'a'");
		});

		await expect(resolveDesktopAgentId('a')).rejects.toThrow("Ambiguous agent ID 'a'");
		expect(withMaestroClient).not.toHaveBeenCalled();
	});
});
