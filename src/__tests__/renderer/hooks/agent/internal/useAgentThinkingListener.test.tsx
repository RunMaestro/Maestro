import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
	THINKING_CHUNK_FLUSH_INTERVAL_MS,
	drainThinkingForTab,
	useAgentThinkingListener,
} from '../../../../../renderer/hooks/agent/internal/useAgentThinkingListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../../helpers/mockSession';
import { createMockAITab } from '../../../../helpers/mockTab';
import type { LogEntry } from '../../../../../renderer/types';
import { noteRetryProgress } from '../../../../../renderer/stores/retryStore';

vi.mock('../../../../../renderer/stores/retryStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/stores/retryStore')>()),
	noteRetryProgress: vi.fn(),
}));

let handler:
	| ((sessionId: string, content: string, answer?: boolean, retryNotice?: boolean) => void)
	| undefined;
const mockUnsubscribe = vi.fn();

const mockProcess = {
	onThinkingChunk: vi.fn((h: any) => {
		handler = h;
		return mockUnsubscribe;
	}),
};

beforeEach(() => {
	vi.useFakeTimers();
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

afterEach(() => {
	vi.useRealTimers();
});

function flushThinkingTimer() {
	vi.advanceTimersByTime(THINKING_CHUNK_FLUSH_INTERVAL_MS);
}

describe('useAgentThinkingListener', () => {
	it('reports model output to the retry engine even when thinking is hidden', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'off' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentThinkingListener());
		handler!('sess-1-ai-tab-1', 'Working on it');

		expect(noteRetryProgress).toHaveBeenCalledWith('sess-1', 'tab-1');
	});

	// Each failed resend printed "Reconnecting..." first, so every outage read as recovered and the
	// retry delay never grew past its first step.
	it('shows a reconnect notice without reporting it as model output', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentThinkingListener());
		handler!('sess-1-ai-tab-1', 'Reconnecting... 2/5', false, true);
		flushThinkingTimer();

		expect(noteRetryProgress).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs[0].text).toBe(
			'Reconnecting... 2/5'
		);
	});

	it('subscribes once and unsubscribes on unmount', () => {
		const { unmount } = renderHook(() => useAgentThinkingListener());
		expect(mockProcess.onThinkingChunk).toHaveBeenCalledTimes(1);
		unmount();
		expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
	});

	it('appends a thinking log on first chunk and merges on subsequent chunks (120ms timer-batched)', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentThinkingListener());
		handler!('sess-1-ai-tab-1', 'hello ');
		handler!('sess-1-ai-tab-1', 'world');

		// Before 120ms timer fires - no log yet.
		vi.advanceTimersByTime(THINKING_CHUNK_FLUSH_INTERVAL_MS - 1);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(0);

		vi.advanceTimersByTime(1);

		const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
		expect(tabAfter.logs).toHaveLength(1);
		expect(tabAfter.logs[0].source).toBe('thinking');
		expect(tabAfter.logs[0].text).toBe('hello world');
	});

	it('skips when tab.showThinking is off', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'off' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentThinkingListener());
		handler!('sess-1-ai-tab-1', 'should not render');
		flushThinkingTimer();

		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(0);
	});

	it('flushes pending buffered chunks immediately on unmount and cancels the timer', () => {
		const clearTimeoutSpy = vi.spyOn(global, 'clearTimeout');
		// First mount with no events scheduled - nothing to cancel.
		renderHook(() => useAgentThinkingListener()).unmount();
		expect(clearTimeoutSpy).not.toHaveBeenCalled();

		// Second mount: buffer a chunk, unmount, then assert it flushed immediately
		// and advancing timers afterward does not duplicate or re-run the flush.
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		const { unmount } = renderHook(() => useAgentThinkingListener());
		handler!('sess-1-ai-tab-1', 'flushed-on-unmount');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(0);

		unmount();
		expect(clearTimeoutSpy).toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(1);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs[0].text).toBe(
			'flushed-on-unmount'
		);

		flushThinkingTimer();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(1);
		clearTimeoutSpy.mockRestore();
	});

	// Regression: the fast (rAF) writer must not append a thinking log below the
	// turn's answer, which the slow (200ms batched) writer flushed in between.
	describe('stale straggler after the turn answer landed', () => {
		function makeLog(
			source: LogEntry['source'],
			text: string,
			id: string,
			timestamp = 1
		): LogEntry {
			return { id, timestamp, source, text };
		}

		/**
		 * Reproduce the real interleaving: the chunk is buffered FIRST, then the
		 * 200ms batch flushes the answer, then the rAF fires. The stdout log must
		 * therefore carry a timestamp LATER than the moment buffering started -
		 * that ordering is exactly what marks the chunk stale. Placing the answer
		 * with an earlier timestamp would instead model an intermediate assistant
		 * message, which must NOT drop the chunk (see the mid-turn cases below).
		 */
		function landAnswerAfterBuffering(logs: LogEntry[], answerText: string): LogEntry[] {
			return [...logs, makeLog('stdout', answerText, 'answer', Date.now() + 1000)];
		}

		it('drops the chunk when the turn stdout answer landed after buffering', () => {
			const logs = landAnswerAfterBuffering([makeLog('user', 'prompt', 'l1')], 'final answer');
			const tab = createMockAITab({ id: 'tab-1', showThinking: 'on', logs });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentThinkingListener());
			handler!('sess-1-ai-tab-1', 'final ans');
			flushThinkingTimer();

			const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tabAfter.logs).toHaveLength(2);
			expect(tabAfter.logs.some((l) => l.source === 'thinking')).toBe(false);
			expect(tabAfter.logs).toEqual(logs);
		});

		// Greptile P1 on PR #1347: claude-code and factory-droid stream at MESSAGE
		// granularity, so an intermediate assistant message flushes as stdout
		// mid-turn and more reasoning legitimately follows it. A source-only guard
		// treated that as the final answer and silenced thinking for the rest of
		// the turn.
		it('still appends reasoning that arrives AFTER an intermediate stdout message', () => {
			const logs = [
				makeLog('user', 'prompt', 'l1'),
				makeLog('stdout', 'intermediate assistant message', 'l2'),
			];
			const tab = createMockAITab({ id: 'tab-1', showThinking: 'on', logs });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentThinkingListener());
			// Buffered AFTER that stdout already existed, so it is new content.
			handler!('sess-1-ai-tab-1', 'more reasoning');
			flushThinkingTimer();

			const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tabAfter.logs).toHaveLength(3);
			expect(tabAfter.logs[2].source).toBe('thinking');
			expect(tabAfter.logs[2].text).toBe('more reasoning');
		});

		it('still appends when the last log is the user prompt (normal turn start)', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				showThinking: 'on',
				logs: [makeLog('user', 'prompt', 'l1')],
			});
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentThinkingListener());
			handler!('sess-1-ai-tab-1', 'thinking...');
			flushThinkingTimer();

			const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tabAfter.logs).toHaveLength(2);
			expect(tabAfter.logs[1].source).toBe('thinking');
			expect(tabAfter.logs[1].text).toBe('thinking...');
		});

		it('still coalesces into an open thinking log', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				showThinking: 'on',
				logs: [makeLog('user', 'prompt', 'l1'), makeLog('thinking', 'hello ', 'l2')],
			});
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentThinkingListener());
			handler!('sess-1-ai-tab-1', 'world');
			flushThinkingTimer();

			const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tabAfter.logs).toHaveLength(2);
			expect(tabAfter.logs[1].source).toBe('thinking');
			expect(tabAfter.logs[1].text).toBe('hello world');
		});

		it('drops the stale chunk in sticky mode but keeps existing thinking logs', () => {
			const logs = landAnswerAfterBuffering(
				[makeLog('thinking', 'earlier reasoning', 'l1')],
				'final answer'
			);
			const tab = createMockAITab({ id: 'tab-1', showThinking: 'sticky', logs });
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentThinkingListener());
			handler!('sess-1-ai-tab-1', 'final ans');
			flushThinkingTimer();

			const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tabAfter.logs).toEqual(logs);
			expect(tabAfter.logs.filter((l) => l.source === 'thinking')).toHaveLength(1);
		});

		it('still appends when the last log is tool activity (thinking resumes mid-turn)', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				showThinking: 'on',
				logs: [makeLog('user', 'prompt', 'l1'), makeLog('tool', 'Read(file.ts)', 'l2')],
			});
			const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
			useSessionStore.setState({ sessions: [session] } as any);

			renderHook(() => useAgentThinkingListener());
			handler!('sess-1-ai-tab-1', 'back to thinking');
			flushThinkingTimer();

			const tabAfter = useSessionStore.getState().sessions[0].aiTabs[0];
			expect(tabAfter.logs).toHaveLength(3);
			expect(tabAfter.logs[2].source).toBe('thinking');
			expect(tabAfter.logs[2].text).toBe('back to thinking');
		});
	});

	it('drains buffered thinking for a tab synchronously via drainThinkingForTab without spanning boundaries', () => {
		const tab1 = createMockAITab({ id: 'tab-1', showThinking: 'sticky' });
		const tab2 = createMockAITab({ id: 'tab-2', showThinking: 'sticky' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab1, tab2] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentThinkingListener());
		handler!('sess-1-ai-tab-1', 'tab1 reasoning');
		handler!('sess-1-ai-tab-2', 'tab2 reasoning');

		// Drain only tab-1 immediately (before the 120ms timer fires).
		drainThinkingForTab('sess-1', 'tab-1');

		const afterDrain = useSessionStore.getState().sessions[0];
		expect(afterDrain.aiTabs[0].logs).toHaveLength(1);
		expect(afterDrain.aiTabs[0].logs[0].text).toBe('tab1 reasoning');
		// tab-2 stays buffered until its own drain or timer.
		expect(afterDrain.aiTabs[1].logs).toHaveLength(0);

		// Timer flush commits tab-2 and does NOT duplicate tab-1.
		flushThinkingTimer();
		const afterTimer = useSessionStore.getState().sessions[0];
		expect(afterTimer.aiTabs[0].logs).toHaveLength(1);
		expect(afterTimer.aiTabs[1].logs).toHaveLength(1);
		expect(afterTimer.aiTabs[1].logs[0].text).toBe('tab2 reasoning');
	});

	it('ignores non-AI session ids', () => {
		const tab = createMockAITab({ id: 'tab-1', showThinking: 'on' });
		const session = createMockSession({ id: 'sess-1', aiTabs: [tab] });
		useSessionStore.setState({ sessions: [session] } as any);

		renderHook(() => useAgentThinkingListener());
		handler!('sess-1-terminal', 'data');
		flushThinkingTimer();

		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toHaveLength(0);
	});
});
