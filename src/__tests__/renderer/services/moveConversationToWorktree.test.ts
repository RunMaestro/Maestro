import { beforeEach, describe, expect, it, vi } from 'vitest';
import { moveConversationToWorktree } from '../../../renderer/services/studioProviderSwitch';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { isThreadMoving } from '../../../renderer/stores/threadMoveStore';
import { createMockAITab, createMockSession } from '../../helpers';

const removeWorktree = vi.fn();
const thread = () => useSessionStore.getState().sessions[0];
const moving = () => isThreadMoving('thread');

/** Starts a move whose worktree is ready when the returned function is called. */
function beginMove(result: Record<string, unknown> = {}) {
	let ready!: () => void;
	window.maestro.git.worktreeSetup = vi.fn(
		() =>
			new Promise((resolve) => {
				ready = () => resolve({ success: true, created: true, ...result });
			})
	) as never;
	return { done: moveConversationToWorktree('thread', 'fix'), ready: () => ready() };
}

describe('giving a thread its own worktree', () => {
	beforeEach(() => {
		window.maestro.git.removeWorktree = removeWorktree.mockReset().mockResolvedValue({
			success: true,
		});
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'thread',
					sessionKind: 'conversation',
					cwd: '/work/app',
					projectRoot: '/work/app',
					aiTabs: [createMockAITab({ id: 'tab', logs: [], agentSessionId: null })],
					activeTabId: 'tab',
				}),
			],
			activeSessionId: 'thread',
		});
	});

	it('holds the thread until it has moved', async () => {
		const { done, ready } = beginMove();
		expect(moving()).toBe(true);
		expect(await moveConversationToWorktree('thread', 'again')).toBe(false);
		ready();
		expect(await done).toBe(true);
		expect(moving()).toBe(false);
		expect(thread()).toMatchObject({
			cwd: '/work/worktrees/fix',
			worktreeOf: '/work/app',
			isGitRepo: true,
		});
		expect(removeWorktree).not.toHaveBeenCalled();
	});

	it.each([
		['removes the worktree it made', { created: true }, 1],
		['leaves a worktree that was already there', { created: false }, 0],
	])('%s when the thread started meanwhile', async (_name, result, removals) => {
		const { done, ready } = beginMove(result);
		updateAiTab('thread', 'tab', { agentSessionId: 'started-from-another-window' });
		ready();
		expect(await done).toBe(false);
		expect(thread().cwd).toBe('/work/app');
		expect(moving()).toBe(false);
		expect(removeWorktree).toHaveBeenCalledTimes(removals);
		// Never forced: Git keeps a worktree that has work in it.
		if (removals) {
			expect(removeWorktree).toHaveBeenCalledWith('/work/worktrees/fix', false, undefined);
		}
	});

	it('does not take a folder that is on another branch', async () => {
		const { done, ready } = beginMove({
			created: false,
			branchMismatch: true,
			currentBranch: 'release',
		});
		ready();
		expect(await done).toBe(false);
		expect(thread()).toMatchObject({ cwd: '/work/app' });
		expect(thread().worktreeBranch).toBeUndefined();
	});

	it('keeps a worktree another thread works in by now', async () => {
		const { done, ready } = beginMove();
		useSessionStore.setState((s) => ({
			sessions: [
				{
					...s.sessions[0],
					archivedAt: 1,
					aiTabs: [{ ...s.sessions[0].aiTabs[0], agentSessionId: 'x' }],
				},
				createMockSession({ id: 'other', cwd: '/work/worktrees/fix' }),
			],
		}));
		ready();
		expect(await done).toBe(false);
		expect(removeWorktree).not.toHaveBeenCalled();
	});
});
