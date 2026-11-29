import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAgentCommandExitListener } from '../../../../../renderer/hooks/agent/internal/useAgentCommandExitListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import { useQueueProcessing } from '../../../../../renderer/hooks/agent/useQueueProcessing';
import { enqueuePromptForTab } from '../../../../../renderer/services/queuedPrompt';
import { closeTab, settleTabThinkingState } from '../../../../../renderer/utils/tabHelpers';

let handler: ((sessionId: string, code: number) => void) | undefined;
const mockUnsubscribe = vi.fn();

const mockProcess = {
	onCommandExit: vi.fn((h: any) => {
		handler = h;
		return mockUnsubscribe;
	}),
};

beforeEach(() => {
	vi.clearAllMocks();
	handler = undefined;
	useSessionStore.setState({
		sessions: [],
		groups: [],
		activeSessionId: '',
		initialLoadComplete: false,
		removedWorktreePaths: new Set(),
	});
	(window as any).maestro = { ...((window as any).maestro || {}), process: mockProcess };
});

describe('useAgentCommandExitListener', () => {
	it('appends a system log on non-zero exit code', () => {
		const session = createMockSession({ id: 'sess-1', shellLogs: [] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentCommandExitListener());
		handler!('sess-1', 2);

		const updated = useSessionStore.getState().sessions[0];
		const sysLog = updated.shellLogs[updated.shellLogs.length - 1];
		expect(sysLog?.text).toContain('exited with code 2');
		expect(sysLog?.source).toBe('system');
	});

	it('does not append a log on zero exit code', () => {
		const session = createMockSession({ id: 'sess-1', shellLogs: [] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentCommandExitListener());
		handler!('sess-1', 0);

		expect(useSessionStore.getState().sessions[0].shellLogs).toEqual([]);
	});

	it('keeps session busy when an AI tab is still busy', () => {
		const tab = createMockAITab({ id: 'tab-1', state: 'busy' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentCommandExitListener());
		handler!('sess-1', 0);

		expect(useSessionStore.getState().sessions[0].state).toBe('busy');
	});

	it('transitions session to idle when no AI tabs busy', () => {
		const tab = createMockAITab({ id: 'tab-1', state: 'idle' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			activeTabId: 'tab-1',
			state: 'busy',
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentCommandExitListener());
		handler!('sess-1', 0);

		expect(useSessionStore.getState().sessions[0].state).toBe('idle');
	});

	it('drains an idle closed tab after terminal exit through regular queue recovery', async () => {
		const { process, agents, prompts } = window.maestro;
		vi.useFakeTimers();
		try {
			const original = createMockAITab({
				id: 'closed',
				state: 'busy',
				agentSessionId: 'original-provider-session',
			});
			const sibling = createMockAITab({ id: 'sibling', state: 'idle' });
			const session = createMockSession({
				id: 'sess-1',
				state: 'busy',
				busySource: 'terminal',
				toolType: 'claude-code',
				aiTabs: [original, sibling],
				activeTabId: sibling.id,
			});
			useSessionStore.setState({ sessions: [session], sessionsLoaded: true });
			const item = enqueuePromptForTab({
				sessionId: session.id,
				tabId: original.id,
				text: 'Queued request',
			});
			const queued = useSessionStore.getState().sessions[0];
			const closed = closeTab(queued, original.id)!.session;
			const settled = settleTabThinkingState(closed, original.id);
			useSessionStore.setState({
				sessions: [{ ...settled, state: 'busy', busySource: 'terminal' }],
			});
			const spawn = vi.fn().mockResolvedValue({ success: true, pid: 42 });
			window.maestro.process = { ...window.maestro.process, spawn };
			window.maestro.agents = {
				...window.maestro.agents,
				get: vi.fn().mockResolvedValue({ command: 'claude', args: [] }),
			};
			window.maestro.prompts = {
				...window.maestro.prompts,
				get: vi.fn().mockResolvedValue({ success: false }),
			};

			renderHook(() => {
				useAgentCommandExitListener();
				useQueueProcessing({
					conductorProfile: '',
					customAICommandsRef: { current: [] },
					speckitCommandsRef: { current: [] },
					openspecCommandsRef: { current: [] },
				});
			});
			await act(async () => vi.advanceTimersByTimeAsync(500));
			expect(spawn).not.toHaveBeenCalled();
			expect(useSessionStore.getState().sessions[0].executionQueue).toEqual([item]);

			await act(async () => {
				handler!(session.id, 0);
				expect(useSessionStore.getState().sessions[0].state).toBe('idle');
			});

			expect(spawn).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					sessionId: 'sess-1-ai-closed',
					agentSessionId: 'original-provider-session',
					prompt: 'Queued request',
				})
			);
			const drained = useSessionStore.getState().sessions[0];
			expect(drained.executionQueue).toEqual([]);
			expect(drained.aiTabs).toMatchObject([{ id: sibling.id, state: 'idle', logs: [] }]);
			expect(drained.orphanedThinkingTabs).toMatchObject([
				{ id: original.id, state: 'busy', logs: [{ source: 'user', text: 'Queued request' }] },
			]);
		} finally {
			Object.assign(window.maestro, { process, agents, prompts });
			useSessionStore.setState({ sessionsLoaded: false });
			vi.useRealTimers();
		}
	});

	it('skips no-op render when session is missing (orphan event)', () => {
		const setSessionsSpy = vi.spyOn(useSessionStore.getState(), 'setSessions');
		renderHook(() => useAgentCommandExitListener());
		handler!('missing', 0);
		expect(setSessionsSpy).not.toHaveBeenCalled();
	});
});
