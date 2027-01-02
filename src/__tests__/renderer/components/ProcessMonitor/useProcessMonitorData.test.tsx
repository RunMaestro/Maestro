// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveProcess } from '../../../../renderer/components/ProcessMonitor/types';
import { useProcessMonitorData } from '../../../../renderer/components/ProcessMonitor/hooks/useProcessMonitorData';

describe('useProcessMonitorData', () => {
	const prevProcess = window.maestro?.process;
	let getActiveProcesses: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers();
		getActiveProcesses = vi.fn().mockResolvedValue([]);
		window.maestro = {
			...window.maestro,
			process: {
				...prevProcess,
				getActiveProcesses,
			} as typeof window.maestro.process,
		};
	});

	afterEach(() => {
		vi.useRealTimers();
		window.maestro = {
			...window.maestro,
			process: prevProcess,
		};
	});

	it('uses cached reads for mount and automatic polling, and passes bypassCache only on refresh', async () => {
		const { result, unmount } = renderHook(() => useProcessMonitorData());
		await act(async () => {
			await Promise.resolve();
		});
		expect(getActiveProcesses).toHaveBeenCalledTimes(1);
		expect(getActiveProcesses).toHaveBeenNthCalledWith(1, { includeUsage: true });

		// Automatic 2s poll stays cached (no bypassCache option).
		await act(async () => {
			vi.advanceTimersByTime(2000);
			await Promise.resolve();
		});
		expect(getActiveProcesses).toHaveBeenCalledTimes(2);
		expect(getActiveProcesses).toHaveBeenNthCalledWith(2, { includeUsage: true });

		// refresh() (after a kill) explicitly bypasses the 1s TTL cache.
		await act(async () => {
			await result.current.refresh();
		});
		expect(getActiveProcesses).toHaveBeenCalledTimes(3);
		expect(getActiveProcesses).toHaveBeenNthCalledWith(3, {
			includeUsage: true,
			bypassCache: true,
		});

		// Subsequent automatic poll returns to cached reads.
		await act(async () => {
			vi.advanceTimersByTime(2000);
			await Promise.resolve();
		});
		expect(getActiveProcesses).toHaveBeenCalledTimes(4);
		expect(getActiveProcesses).toHaveBeenNthCalledWith(4, { includeUsage: true });

		unmount();
	});

	const proc = (sessionId: string) => ({ sessionId }) as ActiveProcess;
	const flush = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

	it('holds the list and its sample time while paused, and reads at once on resume', async () => {
		getActiveProcesses.mockResolvedValue([proc('a')]);
		const { result } = renderHook(() => useProcessMonitorData());
		await flush();
		const { sampledAt } = result.current;

		act(() => result.current.togglePaused());
		await flush(10_000);
		// Coming back to the window must not restart a list the user froze.
		act(() => void document.dispatchEvent(new Event('visibilitychange')));
		await flush();
		expect(getActiveProcesses).toHaveBeenCalledTimes(1);
		expect(result.current).toMatchObject({ isPaused: true, sampledAt });

		getActiveProcesses.mockResolvedValue([proc('b')]);
		act(() => result.current.togglePaused());
		await flush();
		expect(getActiveProcesses).toHaveBeenCalledTimes(2);
		expect(result.current.activeProcesses).toEqual([proc('b')]);
		expect(result.current.sampledAt).toBeGreaterThan(sampledAt);

		await flush(2000);
		expect(getActiveProcesses).toHaveBeenCalledTimes(3);
	});

	it('drops a poll that lands after the pause, but still applies a requested refresh', async () => {
		getActiveProcesses.mockResolvedValue([proc('a')]);
		const { result } = renderHook(() => useProcessMonitorData());
		await flush();

		let landPoll: (processes: ActiveProcess[]) => void = () => {};
		getActiveProcesses.mockReturnValueOnce(new Promise((resolve) => (landPoll = resolve)));
		await flush(2000);
		act(() => result.current.togglePaused());
		await act(async () => landPoll([proc('late')]));
		expect(result.current.activeProcesses).toEqual([proc('a')]);

		getActiveProcesses.mockResolvedValue([proc('after-kill')]);
		await act(() => result.current.refresh());
		expect(result.current.activeProcesses).toEqual([proc('after-kill')]);
		expect(result.current.isPaused).toBe(true);
	});

	it('still loads the list when paused before the first read lands', async () => {
		let landFirst: (processes: ActiveProcess[]) => void = () => {};
		getActiveProcesses.mockReturnValueOnce(new Promise((resolve) => (landFirst = resolve)));
		const { result } = renderHook(() => useProcessMonitorData());
		act(() => result.current.togglePaused());
		await act(async () => landFirst([proc('a')]));
		expect(result.current).toMatchObject({ isLoading: false, activeProcesses: [proc('a')] });
	});
});
