// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
	THROUGHPUT_PUBLISH_MS,
	throughputTracker,
	useThroughputCapture,
} from '../../../../renderer/components/ThroughputGauge/useThroughputCapture';
import {
	THROUGHPUT_HISTORY_LENGTH,
	useThroughputGaugeStore,
} from '../../../../renderer/stores/throughputGaugeStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { createMockSession } from '../../../helpers/mockSession';
import { ZERO_THROUGHPUT_RATES } from '../../../../shared/throughputRate';

vi.mock('../../../../renderer/hooks/agent/internal/useOwnedSessionGate', () => ({
	useOwnedSessionGate: () => ({ current: () => true }),
}));

describe('useThroughputCapture lazy timer lifecycle', () => {
	let thinkingHandler: ((sessionId: string, content: string) => void) | null = null;
	let dataHandler: ((sessionId: string, data: string) => void) | null = null;

	beforeEach(() => {
		vi.useFakeTimers();
		thinkingHandler = null;
		dataHandler = null;
		throughputTracker.clear();
		useThroughputGaugeStore.getState().restartReadings();
		useThroughputGaugeStore.getState().publish(ZERO_THROUGHPUT_RATES);

		const session = createMockSession({ id: 'agent-1', name: 'Agent 1' });
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		useSettingsStore.setState((state) => ({
			throughputGaugeSettings: {
				...state.throughputGaugeSettings,
				scope: 'all',
				windowMs: 1_000,
			},
		}));

		window.maestro.process.onThinkingChunk = vi.fn((cb) => {
			thinkingHandler = cb;
			return () => {
				thinkingHandler = null;
			};
		});
		window.maestro.process.onData = vi.fn((cb) => {
			dataHandler = cb;
			return () => {
				dataHandler = null;
			};
		});
		window.maestro.process.onCallUsage = vi.fn(() => () => {});
		window.maestro.process.onUsage = vi.fn(() => () => {});
		window.maestro.process.onExit = vi.fn(() => () => {});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('schedules zero timers while idle, starts lazily on first metric event, and clears once drained to zero', () => {
		const { unmount } = renderHook(() => useThroughputCapture());

		// Idle mount: zero intervals running.
		expect(vi.getTimerCount()).toBe(0);

		// Regular shell output does not start the timer.
		act(() => {
			dataHandler?.('agent-1-terminal', 'shell output');
		});
		expect(vi.getTimerCount()).toBe(0);

		// First AI thinking chunk lazily starts the 250ms publish interval.
		act(() => {
			thinkingHandler?.('agent-1-ai-tab1', 'a'.repeat(400));
		});
		expect(vi.getTimerCount()).toBe(1);

		// First tick publishes a positive output rate.
		act(() => {
			vi.advanceTimersByTime(THROUGHPUT_PUBLISH_MS);
		});
		expect(useThroughputGaugeStore.getState().rates.out).toBeGreaterThan(0);

		// Advance past the rolling window + full sparkline history drain so rates and
		// history return to 0 and the 250ms timer stops automatically.
		act(() => {
			vi.advanceTimersByTime(1_000 + THROUGHPUT_PUBLISH_MS * (THROUGHPUT_HISTORY_LENGTH + 4));
		});
		expect(useThroughputGaugeStore.getState().rates.combined).toBe(0);
		expect(vi.getTimerCount()).toBe(0);

		unmount();
	});

	it('ticks immediately and restarts the interval when widening windowMs while idle reveals retained samples', () => {
		const { unmount } = renderHook(() => useThroughputCapture());

		// Emit a thinking chunk under a 1s window, let it tick and drain to 0 so the timer stops.
		act(() => {
			thinkingHandler?.('agent-1-ai-tab1', 'a'.repeat(400));
		});
		act(() => {
			vi.advanceTimersByTime(1_000 + THROUGHPUT_PUBLISH_MS * (THROUGHPUT_HISTORY_LENGTH + 4));
		});
		expect(useThroughputGaugeStore.getState().rates.combined).toBe(0);
		expect(vi.getTimerCount()).toBe(0);

		// Widen windowMs to 30s while idle: the retained sample is now back inside the window!
		act(() => {
			useSettingsStore.setState((state) => ({
				throughputGaugeSettings: {
					...state.throughputGaugeSettings,
					windowMs: 30_000,
				},
			}));
		});

		// Immediate tick published the nonzero rate AND restarted the interval so it ages out.
		expect(useThroughputGaugeStore.getState().rates.out).toBeGreaterThan(0);
		expect(vi.getTimerCount()).toBe(1);

		// Advancing past the 30s window + history drain returns rates to 0 and stops the timer again.
		act(() => {
			vi.advanceTimersByTime(30_000 + THROUGHPUT_PUBLISH_MS * (THROUGHPUT_HISTORY_LENGTH + 4));
		});
		expect(useThroughputGaugeStore.getState().rates.combined).toBe(0);
		expect(vi.getTimerCount()).toBe(0);

		unmount();
	});
});
