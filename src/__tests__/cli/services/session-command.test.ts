/**
 * @file session-command.test.ts
 * @description Tests for the agent resolution helpers desktop-driving CLI
 * verbs share: `resolveAgentOrActive` and the `active` keyword of
 * `resolveTabEntry`, which is built on it.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../cli/services/maestro-client', () => ({
	withMaestroClient: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn((id: string) => `resolved-${id}`),
	readActiveAgentId: vi.fn((): string | null => 'active-agent'),
}));

import { resolveAgentOrActive, resolveTabEntry } from '../../../cli/services/session-command';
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

describe('resolveTabEntry with a tab the desktop has just made', () => {
	const NEW_TAB = '2188ce28-1928-4e8a-8b21-52925d6a6461';

	it('waits for a full ID to reach the listing', async () => {
		vi.useFakeTimers();
		try {
			const entry = { agentId: 'active-agent', tabId: NEW_TAB, active: true };
			const sendCommand = vi
				.fn()
				.mockResolvedValueOnce({ sessions: [] })
				.mockResolvedValue({ sessions: [entry] });
			vi.mocked(withMaestroClient).mockImplementation(async (fn) => fn({ sendCommand } as never));
			const resolved = resolveTabEntry(NEW_TAB);
			await vi.advanceTimersByTimeAsync(1_000);
			await expect(resolved).resolves.toMatchObject({ tabId: NEW_TAB });
			expect(sendCommand).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('refuses anything else that matches nothing at once', async () => {
		stubTabs([]);
		await expect(resolveTabEntry('ghost')).rejects.toThrow('Tab not found: ghost');
		expect(withMaestroClient).toHaveBeenCalledTimes(1);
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

	it('refuses while a file, browser or terminal tab is in front of the AI tab', async () => {
		const front = {
			agentId: 'active-agent',
			agentName: 'Maestro',
			tabId: 'file-1',
			tabType: 'file',
			name: 'guide.md',
			active: true,
			front: true,
		};
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({ sendCommand: vi.fn(async () => ({ sessions: tabs, tabs: [front] })) } as never)
		);
		await expect(resolveTabEntry('active')).rejects.toThrow(/is a file tab \(guide\.md\)/);
		// A terminal left selected behind the AI tab is not in front.
		const behind = { ...front, tabType: 'terminal', front: false };
		vi.mocked(withMaestroClient).mockImplementation(async (fn) =>
			fn({ sendCommand: vi.fn(async () => ({ sessions: tabs, tabs: [behind] })) } as never)
		);
		await expect(resolveTabEntry('active')).resolves.toMatchObject({ tabId: 'tab-b' });
		// Another agent's front tab does not get in the way.
		await expect(resolveTabEntry('active', 'agent-7')).resolves.toMatchObject({ tabId: 'tab-c' });
	});

	it('keeps its message when no agent is recorded', async () => {
		stubTabs(tabs);
		vi.mocked(readActiveAgentId).mockReturnValueOnce(null);
		await expect(resolveTabEntry('active')).rejects.toThrow(
			'No active agent recorded. Pass --agent <id> to say whose active tab you mean.'
		);
	});
});
