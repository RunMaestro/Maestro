import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
	TOOL_PROGRESS_COALESCE_MS,
	cancelPendingToolUpdates,
	useAgentToolExecutionListener,
} from '../../../../../renderer/hooks/agent/internal/useAgentToolExecutionListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import { noteRetryProgress } from '../../../../../renderer/stores/retryStore';

vi.mock('../../../../../renderer/stores/retryStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/stores/retryStore')>()),
	noteRetryProgress: vi.fn(),
}));

let handler: ((sessionId: string, toolEvent: any) => void) | undefined;
const mockUnsubscribe = vi.fn();

const mockProcess = {
	onToolExecution: vi.fn((h: any) => {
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

describe('useAgentToolExecutionListener', () => {
	it('reports a tool call to the retry engine', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'off' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});

		expect(noteRetryProgress).toHaveBeenCalledWith('sess-1', 'tab-1');
	});

	it('notes that a re-asked turn ran a tool, also while thinking is hidden', () => {
		const chain = { turn: { provider: 'claude-code' as const }, asked: [] };
		const reasked = createMockAITab({
			id: 'tab-1',
			showThinking: 'off',
			turnRefusalChain: chain,
		});
		const ordinary = createMockAITab({ id: 'tab-2' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [reasked, ordinary] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		for (const tabId of ['tab-1', 'tab-2']) {
			handler!(`sess-1-ai-${tabId}`, {
				toolName: 'Bash',
				state: { status: 'completed' },
				timestamp: 1,
				toolCallId: tabId,
			});
		}

		const [first, second] = useSessionStore.getState().sessions[0].aiTabs;
		expect(first.turnUsedTools).toBe(true);
		expect(second.turnUsedTools).toBeUndefined();
	});

	it('appends a tool log when targetTab has thinking enabled', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'running' },
			timestamp: 1700000000000,
			toolCallId: 'call-1',
		});

		const updated = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(updated.logs).toHaveLength(1);
		expect(updated.logs[0].source).toBe('tool');
		expect(updated.logs[0].text).toBe('Read');
	});

	it('merges completed event into a previously-running entry by toolCallId', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'completed', output: 'ok' },
			timestamp: 2,
			toolCallId: 'c1',
		});

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(tabAfter.logs).toHaveLength(1);
		expect(tabAfter.logs[0].metadata?.toolState?.status).toBe('completed');
		expect(tabAfter.logs[0].metadata?.toolState?.output).toBe('ok');
	});

	it('records tool events even when showThinking is off (hidden at render)', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'off' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});

		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(1);
	});

	it('records tool events when showThinking is not set', () => {
		const tab = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});

		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(1);
	});

	it('attributes finalising event to most recent running entry without toolCallId', () => {
		const tab = createMockAITab({
			id: 'tab-1',
			showThinking: 'on',
			logs: [
				{
					id: 'tool-prev',
					timestamp: 1,
					source: 'tool',
					text: 'Bash',
					metadata: { toolState: { status: 'running' } },
				},
			],
		});
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Bash',
			state: { status: 'completed' },
			timestamp: 2,
		});

		const updated = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(updated.logs).toHaveLength(1);
		expect(updated.logs[0].metadata?.toolState?.status).toBe('completed');
	});

	it('skips no-op render when session is missing (orphan event)', () => {
		const setSessionsSpy = vi.spyOn(useSessionStore.getState(), 'setSessions');
		renderHook(() => useAgentToolExecutionListener());
		handler!('missing-session-ai-tab-1', { toolName: 'Read', timestamp: 1 });
		expect(setSessionsSpy).not.toHaveBeenCalled();
	});

	it('ignores non-AI session ids', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-terminal', { toolName: 'Read', timestamp: 1 });

		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(0);
	});

	it('tags new tool logs with renderStyle:text-stream when session is in interactive mode', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Bash',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});

		const log = useSessionStore.getState().sessions[0].aiTabs[0].logs[0];
		expect(log.renderStyle).toBe('text-stream');
	});

	it('stores parentToolUseId in metadata for subagent tool events', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Grep',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'child-1',
			parentToolUseId: 'toolu_task_1',
		});

		const log = useSessionStore.getState().sessions[0].aiTabs[0].logs[0];
		expect(log.metadata?.parentToolUseId).toBe('toolu_task_1');
	});

	it('preserves parentToolUseId when a later event omits it', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Grep',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'child-1',
			parentToolUseId: 'toolu_task_1',
		});
		handler!('sess-1-ai-tab-1', {
			toolName: 'Grep',
			state: { status: 'completed', output: 'done' },
			timestamp: 2,
			toolCallId: 'child-1',
		});

		const logs = useSessionStore.getState().sessions[0].aiTabs[0].logs;
		expect(logs).toHaveLength(1);
		expect(logs[0].metadata?.parentToolUseId).toBe('toolu_task_1');
		expect(logs[0].metadata?.toolState?.status).toBe('completed');
	});

	it('omits parentToolUseId for main-transcript tool events', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Read',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});

		const log = useSessionStore.getState().sessions[0].aiTabs[0].logs[0];
		expect(log.metadata?.parentToolUseId).toBeUndefined();
	});

	it('omits renderStyle on tool logs when session is in api mode', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({
			id: 'sess-1',
			aiTabs: [tab],
			claudeInteractive: { mode: 'api', modeReason: 'auto' },
		});
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentToolExecutionListener());
		handler!('sess-1-ai-tab-1', {
			toolName: 'Bash',
			state: { status: 'running' },
			timestamp: 1,
			toolCallId: 'c1',
		});

		const log = useSessionStore.getState().sessions[0].aiTabs[0].logs[0];
		expect(log.renderStyle).toBeUndefined();
	});

	it('coalesces rapid non-terminal running updates per toolCallId over 80ms and flushes immediately on terminal state', () => {
		vi.useFakeTimers();
		try {
			const tab = createMockAITab({ id: 'tab-1', showThinking: 'on', state: 'busy' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], state: 'busy' });
			useSessionStore.setState({ sessions: [session] } as any);

			const setSessionsSpy = vi.spyOn(useSessionStore.getState(), 'setSessions');
			renderHook(() => useAgentToolExecutionListener());

			// First running event commits immediately (leading edge).
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', input: { cmd: 'ls' }, output: 'part-1' },
				timestamp: 1,
				toolCallId: 'c-stream',
			});
			expect(setSessionsSpy).toHaveBeenCalledTimes(1);
			expect(
				useSessionStore.getState().sessions[0].aiTabs[0].logs[0].metadata?.toolState?.output
			).toBe('part-1');

			// Subsequent rapid running progress updates within 80ms coalesce into one store write.
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'part-2' },
				timestamp: 2,
				toolCallId: 'c-stream',
			});
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'part-3' },
				timestamp: 3,
				toolCallId: 'c-stream',
			});
			expect(setSessionsSpy).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(TOOL_PROGRESS_COALESCE_MS);
			expect(setSessionsSpy).toHaveBeenCalledTimes(2);
			const midState = useSessionStore.getState().sessions[0].aiTabs[0].logs[0].metadata?.toolState;
			expect(midState?.output).toBe('part-3');
			expect(midState?.input).toEqual({ cmd: 'ls' });

			// Queue another running progress update, then finalize immediately -> merges & commits synchronously.
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'part-4' },
				timestamp: 4,
				toolCallId: 'c-stream',
				parentToolUseId: 'parent-1',
			});
			expect(setSessionsSpy).toHaveBeenCalledTimes(2);

			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'completed', output: 'final' },
				timestamp: 5,
				toolCallId: 'c-stream',
			});
			expect(setSessionsSpy).toHaveBeenCalledTimes(3);
			const finalLog = useSessionStore.getState().sessions[0].aiTabs[0].logs[0];
			expect(finalLog.metadata?.toolState?.status).toBe('completed');
			expect(finalLog.metadata?.toolState?.output).toBe('final');
			expect(finalLog.metadata?.parentToolUseId).toBe('parent-1');
		} finally {
			vi.useRealTimers();
		}
	});

	it('flushes pending coalesced running tool updates on unmount', () => {
		vi.useFakeTimers();
		try {
			const tab = createMockAITab({ id: 'tab-1', showThinking: 'on', state: 'busy' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], state: 'busy' });
			useSessionStore.setState({ sessions: [session] } as any);

			const { unmount } = renderHook(() => useAgentToolExecutionListener());
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'initial' },
				timestamp: 1,
				toolCallId: 'c-unmount',
			});
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'buffered-before-unmount' },
				timestamp: 2,
				toolCallId: 'c-unmount',
			});

			expect(
				useSessionStore.getState().sessions[0].aiTabs[0].logs[0].metadata?.toolState?.output
			).toBe('initial');

			unmount();
			expect(
				useSessionStore.getState().sessions[0].aiTabs[0].logs[0].metadata?.toolState?.output
			).toBe('buffered-before-unmount');
		} finally {
			vi.useRealTimers();
		}
	});

	it('cancels pending throttled updates via cancelPendingToolUpdates and never recreates or reopens stopped cards', () => {
		vi.useFakeTimers();
		try {
			const tab = createMockAITab({ id: 'tab-1', showThinking: 'sticky', state: 'busy' });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab], state: 'busy' });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentToolExecutionListener());

			// Case 1: cancelPendingToolUpdates drops pending timer updates on Stop/exit.
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'step-1' },
				timestamp: 1,
				toolCallId: 'c-stop',
			});
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'stale-after-stop' },
				timestamp: 2,
				toolCallId: 'c-stop',
			});
			cancelPendingToolUpdates('sess-1', 'tab-1');
			vi.advanceTimersByTime(TOOL_PROGRESS_COALESCE_MS * 2);
			expect(
				useSessionStore.getState().sessions[0].aiTabs[0].logs[0].metadata?.toolState?.output
			).toBe('step-1');

			// Case 2: Even without explicit cancel, timer-driven progress never reopens a failed card.
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'step-2' },
				timestamp: 3,
				toolCallId: 'c-reopen',
			});
			handler!('sess-1-ai-tab-1', {
				toolName: 'Bash',
				state: { status: 'running', output: 'late-progress' },
				timestamp: 4,
				toolCallId: 'c-reopen',
			});
			// Simulate Stop marking the card failed before the 80ms timer fires.
			useSessionStore.getState().setSessions((prev) =>
				prev.map((s) => ({
					...s,
					aiTabs: s.aiTabs.map((t) => ({
						...t,
						logs: t.logs.map((l) =>
							l.id === 'tool-c-reopen'
								? { ...l, metadata: { ...l.metadata, toolState: { status: 'failed' as const } } }
								: l
						),
					})),
				}))
			);
			vi.advanceTimersByTime(TOOL_PROGRESS_COALESCE_MS);
			const reopenedCard = useSessionStore
				.getState()
				.sessions[0].aiTabs[0].logs.find((l) => l.id === 'tool-c-reopen');
			expect(reopenedCard?.metadata?.toolState?.status).toBe('failed');
			expect(reopenedCard?.metadata?.toolState?.output).toBeUndefined();

			// Case 3: Timer-driven progress never recreates a card removed at turn end.
			handler!('sess-1-ai-tab-1', {
				toolName: 'Read',
				state: { status: 'running', output: 'start' },
				timestamp: 5,
				toolCallId: 'c-removed',
			});
			handler!('sess-1-ai-tab-1', {
				toolName: 'Read',
				state: { status: 'running', output: 'late' },
				timestamp: 6,
				toolCallId: 'c-removed',
			});
			useSessionStore.getState().setSessions((prev) =>
				prev.map((s) => ({
					...s,
					aiTabs: s.aiTabs.map((t) => ({
						...t,
						logs: t.logs.filter((l) => l.id !== 'tool-c-removed'),
					})),
				}))
			);
			vi.advanceTimersByTime(TOOL_PROGRESS_COALESCE_MS);
			expect(
				useSessionStore.getState().sessions[0].aiTabs[0].logs.find((l) => l.id === 'tool-c-removed')
			).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});
});
