import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	resolveWindowDestination,
	runRemoteWindowCommand,
} from '../../../renderer/services/windowCommands';
import { buildWindowMoveTargets } from '../../../renderer/utils/windowTargets';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession } from '../../helpers/mockSession';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import type { WindowInfo } from '../../../shared/window-types';

const windows: WindowInfo[] = [
	{ id: 'p', isMain: true, sessionIds: [], activeSessionId: null },
	{ id: 'w2', isMain: false, sessionIds: ['b'], activeSessionId: null, name: 'Research' },
];

function makeCtx() {
	return {
		windows,
		moveSessionToNewWindow: vi.fn(async () => ({
			moved: true,
			windowId: 'w3',
			movedAgentIds: ['a'],
		})),
		moveSessionToWindow: vi.fn(async () => ({ moved: true, windowId: 'w2', movedAgentIds: ['a'] })),
		moveGroupToNewWindow: vi.fn(async () => ({ moved: false, error: 'blocked' })),
		moveGroupToWindow: vi.fn(async () => ({ moved: false, windowId: 'p', movedAgentIds: [] })),
	};
}

describe('resolveWindowDestination', () => {
	const targets = buildWindowMoveTargets(windows, '');
	it('matches main, a number, an id, and a custom name', () => {
		expect(resolveWindowDestination('main', targets)?.windowId).toBe('p');
		expect(resolveWindowDestination('2', targets)?.windowId).toBe('w2');
		expect(resolveWindowDestination('w2', targets)?.windowId).toBe('w2');
		expect(resolveWindowDestination('research', targets)?.windowId).toBe('w2');
		expect(resolveWindowDestination('9', targets)).toBeNull();
	});
});

describe('runRemoteWindowCommand', () => {
	beforeEach(() => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'a' }), createMockSession({ id: 'b' })],
			groups: [{ id: 'g', name: 'G', emoji: '', collapsed: false }],
		} as unknown as Parameters<typeof useSessionStore.setState>[0]);
	});

	it('fails outside a multi-window client', async () => {
		const ctx = { ...makeCtx(), windows: [] };
		const result = await runRemoteWindowCommand({ action: 'list' }, ctx);
		expect(result.success).toBe(false);
	});

	it('resolves the live roster including a newly mounted worktree child', async () => {
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'child', name: 'Worker', parentSessionId: 'a' })],
		});
		await expect(runRemoteWindowCommand({ action: 'agent-roster' }, makeCtx())).resolves.toEqual({
			success: true,
			agents: [{ id: 'child', name: 'Worker' }],
		});
	});

	// The caller's next command (a send, a new tab) reads the saved roster, so the
	// ids handed back must already be on disk.
	it('saves pending edits before it answers with the live roster', async () => {
		const order: string[] = [];
		const flush = vi.fn(async () => {
			await Promise.resolve();
			order.push('saved');
		});
		registerSessionPersistenceFlush(flush);
		try {
			useSessionStore.setState({ sessions: [createMockSession({ id: 'a', name: 'Lead' })] });
			const result = await runRemoteWindowCommand({ action: 'agent-roster' }, makeCtx());
			order.push('answered');

			expect(result).toEqual({ success: true, agents: [{ id: 'a', name: 'Lead' }] });
			expect(order).toEqual(['saved', 'answered']);
			// The store's own list: an agent added a moment ago may not have reached
			// the persistence hook through a render yet.
			expect(flush).toHaveBeenCalledWith(useSessionStore.getState().sessions);
		} finally {
			registerSessionPersistenceFlush(null);
		}
	});

	// Every id in the answer has to be saved, so an agent that appears while the
	// save is in flight waits for the next ask.
	it('leaves out an agent added while the save was in flight', async () => {
		const lead = createMockSession({ id: 'a', name: 'Lead' });
		registerSessionPersistenceFlush(async () => {
			useSessionStore.setState({
				sessions: [lead, createMockSession({ id: 'late', name: 'Late' })],
			});
		});
		try {
			useSessionStore.setState({ sessions: [lead] });

			await expect(runRemoteWindowCommand({ action: 'agent-roster' }, makeCtx())).resolves.toEqual({
				success: true,
				agents: [{ id: 'a', name: 'Lead' }],
			});
		} finally {
			registerSessionPersistenceFlush(null);
		}
	});

	// A client with no multi-window support still knows its agents.
	it('answers the live roster with no windows to move between', async () => {
		useSessionStore.setState({ sessions: [createMockSession({ id: 'a', name: 'Lead' })] });
		await expect(
			runRemoteWindowCommand({ action: 'agent-roster' }, { ...makeCtx(), windows: [] })
		).resolves.toEqual({ success: true, agents: [{ id: 'a', name: 'Lead' }] });
	});

	it('routes "new" to the new-window mover', async () => {
		const ctx = makeCtx();
		const result = await runRemoteWindowCommand(
			{ action: 'move-agent', targetId: 'a', to: 'NEW' },
			ctx
		);
		expect(ctx.moveSessionToNewWindow).toHaveBeenCalledWith('a');
		expect(result).toEqual({
			success: true,
			windowId: 'w3',
			windowLabel: 'New Window',
			movedAgentIds: ['a'],
		});
	});

	it('resolves a named window and relays a group move', async () => {
		const ctx = makeCtx();
		const result = await runRemoteWindowCommand(
			{ action: 'move-group', targetId: 'g', to: 'main' },
			ctx
		);
		expect(ctx.moveGroupToWindow).toHaveBeenCalledWith('g', 'p');
		expect(result).toEqual({
			success: true,
			windowId: 'p',
			windowLabel: 'Main Window',
			movedAgentIds: [],
		});
	});

	it('surfaces a blocked move as an error', async () => {
		const result = await runRemoteWindowCommand(
			{ action: 'move-group', targetId: 'g', to: 'new' },
			makeCtx()
		);
		expect(result).toEqual({ success: false, error: 'blocked' });
	});

	it('names unknown agents, groups, and windows', async () => {
		const ctx = makeCtx();
		expect(
			(await runRemoteWindowCommand({ action: 'move-agent', targetId: 'zz', to: 'new' }, ctx)).error
		).toBe('Agent not found: zz');
		expect(
			(await runRemoteWindowCommand({ action: 'move-group', targetId: 'zz', to: 'new' }, ctx)).error
		).toBe('Group not found: zz');
		expect(
			(await runRemoteWindowCommand({ action: 'move-agent', targetId: 'a', to: '7' }, ctx)).error
		).toMatch(/No window matches "7"/);
	});
});
