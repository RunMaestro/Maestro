import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	persistSessionStarred,
	onStarredSessionsChanged,
	canStarTab,
	tabStarredRef,
	tabStarNoSessionError,
} from '../../../renderer/utils/starredSessions';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockSession } from '../../helpers/mockSession';

const ref = { agentId: 'claude-code', projectPath: '/proj', agentSessionId: 'asid-1' };

describe('persistSessionStarred', () => {
	beforeEach(() => {
		vi.mocked(window.maestro.claude.updateSessionStarred).mockClear();
		vi.mocked(window.maestro.agentSessions.setSessionStarred).mockClear();
	});

	it('writes a Claude star to the Claude origins store, never the generic store', async () => {
		await persistSessionStarred(ref, true);

		expect(window.maestro.claude.updateSessionStarred).toHaveBeenCalledWith(
			'/proj',
			'asid-1',
			true
		);
		expect(window.maestro.agentSessions.setSessionStarred).not.toHaveBeenCalled();
	});

	it('writes every other provider star to the generic store', async () => {
		await persistSessionStarred({ ...ref, agentId: 'codex' }, false);

		expect(window.maestro.agentSessions.setSessionStarred).toHaveBeenCalledWith(
			'codex',
			'/proj',
			'asid-1',
			false
		);
		expect(window.maestro.claude.updateSessionStarred).not.toHaveBeenCalled();
	});

	it('notifies starred-session listeners once the write resolves', async () => {
		const handler = vi.fn();
		const unsubscribe = onStarredSessionsChanged(handler);

		await persistSessionStarred(ref, true);
		expect(handler).toHaveBeenCalledTimes(1);

		unsubscribe();
	});

	it('rejects and does not notify when the write fails', async () => {
		const handler = vi.fn();
		const unsubscribe = onStarredSessionsChanged(handler);
		vi.mocked(window.maestro.claude.updateSessionStarred).mockRejectedValueOnce(
			new Error('disk full')
		);

		await expect(persistSessionStarred(ref, true)).rejects.toThrow('disk full');
		expect(handler).not.toHaveBeenCalled();

		unsubscribe();
	});
});

describe('tab star eligibility', () => {
	it('allows a tab with a provider session', () => {
		expect(canStarTab(createMockAITab({ agentSessionId: 'asid-1' }))).toBe(true);
	});

	it('refuses a fresh tab that has not run its first turn', () => {
		expect(canStarTab(createMockAITab({ agentSessionId: null }))).toBe(false);
	});

	it('names the tab and the way out in the refusal', () => {
		expect(tabStarNoSessionError('tab-9')).toBe(
			'Tab tab-9 has no conversation yet, so there is nothing to star. Star it after its first turn.'
		);
	});

	it('resolves the provider session a star is written to', () => {
		const session = createMockSession({ toolType: 'codex', projectRoot: '/proj' });
		expect(tabStarredRef(session, createMockAITab({ agentSessionId: 'asid-1' }))).toEqual({
			agentId: 'codex',
			projectPath: '/proj',
			agentSessionId: 'asid-1',
		});
		expect(tabStarredRef(session, createMockAITab({ agentSessionId: null }))).toBeNull();
	});
});
