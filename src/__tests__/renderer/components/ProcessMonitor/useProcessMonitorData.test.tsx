// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

	it('uses cached reads for mount and automatic polling, and passes bypassCache only on manual refresh', async () => {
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

		// Manual Refresh explicitly bypasses the 1s TTL cache.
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
});
