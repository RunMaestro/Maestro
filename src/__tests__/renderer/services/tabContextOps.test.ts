/**
 * runRemoteTabContextOp - the renderer end of `maestro-cli tab compact|merge|
 * transfer|continuity`. It resolves what the overlay menu resolves by having the tab on
 * screen (default tabs, the modals' target rules), then calls the menu's own
 * handler, which these tests stand in for.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	REMOTE_MERGE_NEW_AGENT_OPTIONS,
	REMOTE_MERGE_OPTIONS,
	runRemoteTabContextOp,
	type TabContextOpHandlers,
} from '../../../renderer/services/tabContextOps';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { DORMANT_PIANOLA_MESSAGE } from '../../../shared/agentVisibility';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { Session } from '../../../renderer/types';

function agent(id: string, overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id,
		aiTabs: [createMockAITab({ id: `${id}-t1` }), createMockAITab({ id: `${id}-t2` })],
		activeTabId: `${id}-t1`,
		...overrides,
	});
}

let handlers: {
	summarizeTab: ReturnType<typeof vi.fn>;
	previewContinuity: ReturnType<typeof vi.fn>;
	mergeTabContext: ReturnType<typeof vi.fn>;
	transferTabContext: ReturnType<typeof vi.fn>;
};
const run = (request: Parameters<typeof runRemoteTabContextOp>[0]) =>
	runRemoteTabContextOp(request, handlers as unknown as TabContextOpHandlers);

beforeEach(() => {
	handlers = {
		summarizeTab: vi.fn(async (sessionId: string, tabId: string) => ({
			success: true,
			sessionId,
			tabId,
			newTabId: 'compacted',
		})),
		previewContinuity: vi.fn(async (sessionId: string, tabId: string) => ({
			success: true,
			sessionId,
			tabId,
			continuity: {
				text: 'Continuity preview',
				entries: 2,
				synopses: { shown: 0, refused: {} },
				notices: [],
				unknowns: [],
			},
		})),
		mergeTabContext: vi.fn().mockResolvedValue({ success: true }),
		transferTabContext: vi.fn().mockResolvedValue({ success: true, newTabId: 'moved' }),
	};
	useSettingsStore.setState({ encoreFeatures: { ...useSettingsStore.getState().encoreFeatures } });
	useSessionStore.setState({
		sessions: [agent('a'), agent('b'), agent('shell', { toolType: 'terminal' })],
		activeSessionId: 'a',
	});
});

describe('compact', () => {
	it('defaults to the active AI tab', async () => {
		const result = await run({ op: 'compact', sessionId: 'a' });

		expect(handlers.summarizeTab).toHaveBeenCalledWith('a', 'a-t1', { background: false });
		expect(result).toEqual({ success: true, sessionId: 'a', tabId: 'a-t1', newTabId: 'compacted' });
	});

	it('takes an explicit tab and the background bit', async () => {
		await run({ op: 'compact', sessionId: 'b', tabId: 'b-t2', background: true });

		expect(handlers.summarizeTab).toHaveBeenCalledWith('b', 'b-t2', { background: true });
	});

	it('passes the handler failure through', async () => {
		handlers.summarizeTab.mockResolvedValueOnce({ success: false, error: 'Context too small' });

		const result = await run({ op: 'compact', sessionId: 'a' });

		expect(result).toEqual({
			success: false,
			error: 'Context too small',
			sessionId: 'a',
			tabId: 'a-t1',
		});
	});

	it('refuses an unknown agent without calling the handler', async () => {
		const result = await run({ op: 'compact', sessionId: 'ghost' });

		expect(result).toEqual({ success: false, error: 'Agent not found: ghost' });
		expect(handlers.summarizeTab).not.toHaveBeenCalled();
	});

	it('refuses a tab the agent does not have', async () => {
		const result = await run({ op: 'compact', sessionId: 'a', tabId: 'b-t1' });

		expect(result).toMatchObject({ success: false, error: 'Tab b-t1 is not an AI tab of agent a' });
		expect(handlers.summarizeTab).not.toHaveBeenCalled();
	});

	it('refuses a dormant Pianola agent', async () => {
		useSessionStore.setState({ sessions: [agent('p', { isPianola: true } as Partial<Session>)] });
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, pianola: false },
		});

		const result = await run({ op: 'compact', sessionId: 'p' });

		expect(result).toEqual({ success: false, error: DORMANT_PIANOLA_MESSAGE });
		expect(handlers.summarizeTab).not.toHaveBeenCalled();
	});
});

describe('continuity', () => {
	it('defaults to the active AI tab and passes the preview through', async () => {
		const result = await run({ op: 'continuity', sessionId: 'a' });

		expect(handlers.previewContinuity).toHaveBeenCalledWith('a', 'a-t1');
		expect(result).toMatchObject({ success: true, sessionId: 'a', tabId: 'a-t1' });
		expect(result.continuity?.text).toBe('Continuity preview');
	});

	it('takes an explicit tab of the agent', async () => {
		await run({ op: 'continuity', sessionId: 'b', tabId: 'b-t2' });

		expect(handlers.previewContinuity).toHaveBeenCalledWith('b', 'b-t2');
	});

	it('never compacts, merges or transfers', async () => {
		await run({ op: 'continuity', sessionId: 'a' });

		expect(handlers.summarizeTab).not.toHaveBeenCalled();
		expect(handlers.mergeTabContext).not.toHaveBeenCalled();
		expect(handlers.transferTabContext).not.toHaveBeenCalled();
	});

	it('refuses an unknown agent without calling the handler', async () => {
		const result = await run({ op: 'continuity', sessionId: 'ghost' });

		expect(result).toEqual({ success: false, error: 'Agent not found: ghost' });
		expect(handlers.previewContinuity).not.toHaveBeenCalled();
	});

	it("refuses another agent's tab without calling the handler (cross-tab rejection)", async () => {
		const result = await run({ op: 'continuity', sessionId: 'a', tabId: 'b-t1' });

		expect(result).toMatchObject({ success: false, error: 'Tab b-t1 is not an AI tab of agent a' });
		expect(handlers.previewContinuity).not.toHaveBeenCalled();
	});

	it('refuses a dormant Pianola agent', async () => {
		useSessionStore.setState({ sessions: [agent('p', { isPianola: true } as Partial<Session>)] });
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, pianola: false },
		});

		const result = await run({ op: 'continuity', sessionId: 'p' });

		expect(result).toEqual({ success: false, error: DORMANT_PIANOLA_MESSAGE });
		expect(handlers.previewContinuity).not.toHaveBeenCalled();
	});

	it('keeps the handler refusal and names the tab it was asked about', async () => {
		handlers.previewContinuity.mockResolvedValueOnce({
			success: false,
			error: "Tab a-t1 holds another agent's consult, not a conversation of this agent.",
		});

		const result = await run({ op: 'continuity', sessionId: 'a' });

		expect(result).toEqual({
			success: false,
			error: "Tab a-t1 holds another agent's consult, not a conversation of this agent.",
			sessionId: 'a',
			tabId: 'a-t1',
		});
	});
});

describe('merge', () => {
	it("merges verbatim into the target's active tab by default", async () => {
		const result = await run({ op: 'merge', sessionId: 'a', targetSessionId: 'b' });

		expect(handlers.mergeTabContext).toHaveBeenCalledWith(
			'a',
			'a-t1',
			'b',
			'b-t1',
			REMOTE_MERGE_OPTIONS,
			{ background: false }
		);
		expect(REMOTE_MERGE_OPTIONS.groomContext).toBe(false);
		expect(result).toEqual({
			success: true,
			sessionId: 'a',
			tabId: 'a-t1',
			targetSessionId: 'b',
			targetTabId: 'b-t1',
		});
	});

	it('allows another tab of the same agent', async () => {
		const result = await run({
			op: 'merge',
			sessionId: 'a',
			targetSessionId: 'a',
			targetTabId: 'a-t2',
		});

		expect(result.success).toBe(true);
		expect(handlers.mergeTabContext).toHaveBeenCalledWith(
			'a',
			'a-t1',
			'a',
			'a-t2',
			REMOTE_MERGE_OPTIONS,
			{ background: false }
		);
	});

	it('refuses a merge of a tab into itself', async () => {
		const result = await run({ op: 'merge', sessionId: 'a', targetSessionId: 'a' });

		expect(result).toMatchObject({ success: false, error: 'Cannot merge a tab into itself' });
		expect(handlers.mergeTabContext).not.toHaveBeenCalled();
	});

	it('reports a background merge into an off-screen tab as staged', async () => {
		const result = await run({
			op: 'merge',
			sessionId: 'a',
			targetSessionId: 'b',
			background: true,
		});

		expect(result).toMatchObject({ success: true, targetTabId: 'b-t1', staged: true });
	});

	it('does not call a background merge into the tab on screen staged', async () => {
		useSessionStore.setState({ activeSessionId: 'b' });

		const result = await run({
			op: 'merge',
			sessionId: 'a',
			targetSessionId: 'b',
			background: true,
		});

		expect(result.staged).toBeUndefined();
	});

	it('refuses a terminal target and an unknown target', async () => {
		await expect(
			run({ op: 'merge', sessionId: 'a', targetSessionId: 'shell' })
		).resolves.toMatchObject({
			success: false,
			error: 'Agent shell is a terminal and has no AI tabs',
		});
		await expect(
			run({ op: 'merge', sessionId: 'a', targetSessionId: 'ghost' })
		).resolves.toMatchObject({ success: false, error: 'Agent not found: ghost' });
		expect(handlers.mergeTabContext).not.toHaveBeenCalled();
	});

	it('maps a merge failure to the reply', async () => {
		handlers.mergeTabContext.mockResolvedValueOnce({ success: false, error: 'Merge busy' });

		const result = await run({ op: 'merge', sessionId: 'a', targetSessionId: 'b' });

		expect(result).toEqual({ success: false, error: 'Merge busy', sessionId: 'a', tabId: 'a-t1' });
	});
});

describe('merge into a new agent', () => {
	const request = {
		op: 'merge' as const,
		sessionId: 'a',
		targetSessionId: 'b',
		newAgent: true,
		background: true,
	};
	const flush = vi.fn();

	beforeEach(() => {
		flush.mockReset().mockResolvedValue(true);
		registerSessionPersistenceFlush(flush);
		return () => registerSessionPersistenceFlush(null);
	});

	it('merges both tabs verbatim and reports the new agent and its tab', async () => {
		handlers.mergeTabContext.mockResolvedValueOnce({
			success: true,
			newSessionId: 'merged',
			newTabId: 'merged-t1',
		});

		const result = await run(request);

		expect(handlers.mergeTabContext).toHaveBeenCalledWith(
			'a',
			'a-t1',
			'b',
			'b-t1',
			REMOTE_MERGE_NEW_AGENT_OPTIONS,
			{ background: true }
		);
		expect(REMOTE_MERGE_NEW_AGENT_OPTIONS).toEqual({
			createNewSession: true,
			groomContext: false,
			preserveTimestamps: false,
		});
		expect(result).toEqual({
			success: true,
			sessionId: 'a',
			tabId: 'a-t1',
			targetSessionId: 'b',
			targetTabId: 'b-t1',
			newAgentId: 'merged',
			newTabId: 'merged-t1',
		});
	});

	it('answers only once the new agent is on disk', async () => {
		handlers.mergeTabContext.mockImplementationOnce(async () => {
			useSessionStore.setState((state) => ({ sessions: [...state.sessions, agent('merged')] }));
			return { success: true, newSessionId: 'merged', newTabId: 'merged-t1' };
		});
		let saved!: (ok: boolean) => void;
		flush.mockReturnValueOnce(new Promise((resolve) => (saved = resolve)));

		let answered = false;
		const pending = run(request).then((result) => {
			answered = true;
			return result;
		});
		await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
		expect(flush.mock.calls[0][0].map((session: Session) => session.id)).toContain('merged');
		expect(answered).toBe(false);

		saved(true);
		await expect(pending).resolves.toMatchObject({ success: true, newAgentId: 'merged' });
	});

	it.each([
		['is refused', () => Promise.resolve(false)],
		['throws', () => Promise.reject(new Error('disk full'))],
	])('names the new agent in a failure when its save %s', async (_name, save) => {
		handlers.mergeTabContext.mockResolvedValueOnce({
			success: true,
			newSessionId: 'merged',
			newTabId: 'merged-t1',
		});
		flush.mockImplementationOnce(save);

		await expect(run(request)).resolves.toEqual({
			success: false,
			error:
				'Agent merged (tab merged-t1) was created with both conversations but is not saved yet. Check those IDs before retrying.',
			sessionId: 'a',
			tabId: 'a-t1',
			newAgentId: 'merged',
			newTabId: 'merged-t1',
		});
	});

	it('reports a refused merge without a new agent', async () => {
		handlers.mergeTabContext.mockResolvedValueOnce({ success: false, error: 'Merge busy' });

		await expect(run(request)).resolves.toEqual({
			success: false,
			error: 'Merge busy',
			sessionId: 'a',
			tabId: 'a-t1',
		});
		expect(flush).not.toHaveBeenCalled();
	});

	it('still refuses to merge a tab with itself', async () => {
		await expect(run({ ...request, targetSessionId: 'a' })).resolves.toMatchObject({
			success: false,
			error: 'Cannot merge a tab into itself',
		});
		expect(handlers.mergeTabContext).not.toHaveBeenCalled();
	});
});

describe('transfer', () => {
	it('sends the raw transcript and reports the new tab', async () => {
		const result = await run({
			op: 'transfer',
			sessionId: 'a',
			tabId: 'a-t2',
			targetSessionId: 'b',
			background: true,
		});

		expect(handlers.transferTabContext).toHaveBeenCalledWith(
			'a',
			'a-t2',
			'b',
			{ targetSessionId: 'b' },
			{ background: true }
		);
		expect(result).toEqual({
			success: true,
			sessionId: 'a',
			tabId: 'a-t2',
			targetSessionId: 'b',
			newTabId: 'moved',
		});
	});

	it('reports a queued transfer', async () => {
		handlers.transferTabContext.mockResolvedValueOnce({
			success: true,
			newTabId: 'm',
			queued: true,
		});

		const result = await run({ op: 'transfer', sessionId: 'a', targetSessionId: 'b' });

		expect(result).toMatchObject({ success: true, queued: true });
	});

	it('refuses the source agent as its own target', async () => {
		const result = await run({ op: 'transfer', sessionId: 'a', targetSessionId: 'a' });

		expect(result).toMatchObject({
			success: false,
			error: 'Source and target agents must be different',
		});
		expect(handlers.transferTabContext).not.toHaveBeenCalled();
	});

	it('refuses a missing target', async () => {
		const result = await run({ op: 'transfer', sessionId: 'a' });

		expect(result).toMatchObject({ success: false, error: 'Missing target agent' });
	});
});
