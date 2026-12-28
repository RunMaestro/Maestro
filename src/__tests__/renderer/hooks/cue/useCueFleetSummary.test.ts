/**
 * Tests for useCueFleetSummary - the data behind the Cue Dashboard's fleet
 * panels.
 *
 * Fetched on mount while enabled, re-fetched every 30 s while the window is
 * visible, and at most every 5 s on Cue activity. A failed fetch surfaces as
 * an error (and keeps the last summary on screen) instead of being swallowed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useCueFleetSummary } from '../../../../renderer/hooks/cue/useCueFleetSummary';
import type { CueFleetSummary } from '../../../../shared/cue/fleet-summary';

function fleet(pipelineCount: number): CueFleetSummary {
	return { pipelineCount, agentCount: 2 } as unknown as CueFleetSummary;
}

const getFleetSummary = () =>
	window.maestro.cue.getFleetSummary as unknown as ReturnType<typeof vi.fn>;
const onActivityUpdate = () =>
	window.maestro.cue.onActivityUpdate as unknown as ReturnType<typeof vi.fn>;

/** Let the pending fetch promise settle inside act. */
async function flush() {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0);
	});
}

async function advance(ms: number) {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms);
	});
}

let activityListener: (() => void) | null;
let unsubscribe: ReturnType<typeof vi.fn>;

function setVisibility(state: DocumentVisibilityState) {
	Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
}

describe('useCueFleetSummary', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 11, 21, 14, 20, 0));
		vi.clearAllMocks();
		getFleetSummary().mockResolvedValue(fleet(3));
		activityListener = null;
		unsubscribe = vi.fn();
		onActivityUpdate().mockImplementation((cb: () => void) => {
			activityListener = cb;
			return unsubscribe;
		});
		setVisibility('visible');
	});

	afterEach(() => {
		vi.useRealTimers();
		setVisibility('visible');
		getFleetSummary().mockResolvedValue(null);
		onActivityUpdate().mockReturnValue(() => {});
	});

	it('fetches the summary on mount', async () => {
		const { result } = renderHook(() => useCueFleetSummary());
		expect(result.current.summary).toBeNull();
		await flush();
		expect(getFleetSummary()).toHaveBeenCalledOnce();
		expect(result.current.summary).toEqual(fleet(3));
		expect(result.current.error).toBeNull();
	});

	it('neither fetches, polls, nor listens while disabled', async () => {
		renderHook(() => useCueFleetSummary(false));
		await advance(60_000);
		expect(getFleetSummary()).not.toHaveBeenCalled();
		expect(onActivityUpdate()).not.toHaveBeenCalled();
	});

	it('fetches once it is enabled', async () => {
		const { result, rerender } = renderHook(({ enabled }) => useCueFleetSummary(enabled), {
			initialProps: { enabled: false },
		});
		await flush();
		expect(getFleetSummary()).not.toHaveBeenCalled();

		rerender({ enabled: true });
		await flush();
		expect(getFleetSummary()).toHaveBeenCalledOnce();
		expect(result.current.summary).toEqual(fleet(3));
	});

	it('stops polling and listening when disabled again', async () => {
		const { rerender } = renderHook(({ enabled }) => useCueFleetSummary(enabled), {
			initialProps: { enabled: true },
		});
		await flush();
		rerender({ enabled: false });
		expect(unsubscribe).toHaveBeenCalledOnce();

		await advance(90_000);
		expect(getFleetSummary()).toHaveBeenCalledOnce();
	});

	describe('polling', () => {
		it('refetches every 30 seconds while the window is visible', async () => {
			renderHook(() => useCueFleetSummary());
			await flush();
			expect(getFleetSummary()).toHaveBeenCalledTimes(1);

			await advance(29_999);
			expect(getFleetSummary()).toHaveBeenCalledTimes(1);
			await advance(1);
			expect(getFleetSummary()).toHaveBeenCalledTimes(2);
			await advance(30_000);
			expect(getFleetSummary()).toHaveBeenCalledTimes(3);
		});

		it('skips the poll while the window is hidden and resumes when it shows', async () => {
			renderHook(() => useCueFleetSummary());
			await flush();

			setVisibility('hidden');
			await advance(90_000);
			expect(getFleetSummary()).toHaveBeenCalledTimes(1);

			setVisibility('visible');
			await advance(30_000);
			expect(getFleetSummary()).toHaveBeenCalledTimes(2);
		});

		it('picks up a newer summary', async () => {
			const { result } = renderHook(() => useCueFleetSummary());
			await flush();
			getFleetSummary().mockResolvedValue(fleet(4));
			await advance(30_000);
			expect(result.current.summary).toEqual(fleet(4));
		});
	});

	describe('Cue activity', () => {
		it('refetches on activity, at most once per 5 seconds', async () => {
			renderHook(() => useCueFleetSummary());
			await flush();
			expect(activityListener).not.toBeNull();
			expect(getFleetSummary()).toHaveBeenCalledTimes(1);

			// The first event refetches right away.
			act(() => activityListener!());
			await flush();
			expect(getFleetSummary()).toHaveBeenCalledTimes(2);

			// A burst inside the window collapses into one trailing refetch.
			act(() => {
				activityListener!();
				activityListener!();
				activityListener!();
			});
			await advance(4_999);
			expect(getFleetSummary()).toHaveBeenCalledTimes(2);
			await advance(1);
			expect(getFleetSummary()).toHaveBeenCalledTimes(3);
		});

		it('drops a trailing activity refetch that lands after the tab is left', async () => {
			const { rerender } = renderHook(({ enabled }) => useCueFleetSummary(enabled), {
				initialProps: { enabled: true },
			});
			await flush();
			act(() => activityListener!());
			await flush();
			expect(getFleetSummary()).toHaveBeenCalledTimes(2);

			// A burst schedules a trailing refetch, then the user leaves the tab.
			act(() => activityListener!());
			rerender({ enabled: false });
			await advance(5_000);
			expect(getFleetSummary()).toHaveBeenCalledTimes(2);
		});

		it('stops listening on unmount', async () => {
			const { unmount } = renderHook(() => useCueFleetSummary());
			await flush();
			unmount();
			expect(unsubscribe).toHaveBeenCalledOnce();

			await advance(60_000);
			expect(getFleetSummary()).toHaveBeenCalledTimes(1);
		});
	});

	describe('errors', () => {
		it('surfaces a failed fetch as its message', async () => {
			getFleetSummary().mockRejectedValue(new Error('no such table: cue_events'));
			const { result } = renderHook(() => useCueFleetSummary());
			await flush();
			expect(result.current.error).toBe('no such table: cue_events');
			expect(result.current.summary).toBeNull();
		});

		it('falls back to a generic message for a non-Error rejection', async () => {
			getFleetSummary().mockRejectedValue('nope');
			const { result } = renderHook(() => useCueFleetSummary());
			await flush();
			expect(result.current.error).toBe('Failed to load the Cue fleet summary');
		});

		it('keeps the last summary on screen when a refetch fails, and clears the error on success', async () => {
			const { result } = renderHook(() => useCueFleetSummary());
			await flush();

			getFleetSummary().mockRejectedValueOnce(new Error('database is locked'));
			await advance(30_000);
			expect(result.current.error).toBe('database is locked');
			expect(result.current.summary).toEqual(fleet(3));

			await advance(30_000);
			expect(result.current.error).toBeNull();
			expect(result.current.summary).toEqual(fleet(3));
		});
	});

	it('refetches on demand through refresh', async () => {
		const { result } = renderHook(() => useCueFleetSummary());
		await flush();
		getFleetSummary().mockResolvedValue(fleet(5));

		await act(async () => {
			await result.current.refresh();
		});
		expect(getFleetSummary()).toHaveBeenCalledTimes(2);
		expect(result.current.summary).toEqual(fleet(5));
	});
});
