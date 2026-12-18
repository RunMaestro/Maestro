import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
	KILLED_PROCESS_EXIT_WAIT_MS,
	watchProcessExits,
} from '../../../../renderer/hooks/batch/internal/processExitWatch';
import { INTERACTIVE_STOP_GRACE_MS } from '../../../../shared/maestro-lib/control/termination';
import { STDIO_CLOSE_GRACE_MS } from '../../../../shared/maestro-lib/control/stdio-close-watchdog';

const exitListeners = new Set<(processId: string, code: number) => void>();
const emitExit = (processId: string) => {
	for (const listener of [...exitListeners]) listener(processId, 0);
};

beforeEach(() => {
	exitListeners.clear();
	(window as unknown as { maestro: unknown }).maestro = {
		process: {
			onExit: (listener: (processId: string, code: number) => void) => {
				exitListeners.add(listener);
				return () => {
					exitListeners.delete(listener);
				};
			},
		},
	};
});

afterEach(() => {
	vi.useRealTimers();
});

describe('watchProcessExits', () => {
	it('settles at once when there is nothing to wait for', async () => {
		const watch = watchProcessExits();

		await expect(watch.settled([], 1000)).resolves.toEqual([]);
	});

	it('settles once every awaited process has exited, in any order', async () => {
		const watch = watchProcessExits();
		const settled = vi.fn();
		void watch.settled(['a', 'b'], 60_000).then(settled);

		emitExit('b');
		emitExit('unrelated');
		await Promise.resolve();
		expect(settled).not.toHaveBeenCalled();

		emitExit('a');
		await vi.waitFor(() => expect(settled).toHaveBeenCalledWith([]));
	});

	it('counts an exit that landed before the wait began', async () => {
		const watch = watchProcessExits();
		emitExit('a');

		await expect(watch.settled(['a'], 60_000)).resolves.toEqual([]);
	});

	it('gives up after the timeout and names what is still running', async () => {
		vi.useFakeTimers();
		const watch = watchProcessExits();
		const settled = vi.fn();
		void watch.settled(['a', 'b'], 5000).then(settled);

		emitExit('a');
		await vi.advanceTimersByTimeAsync(4999);
		expect(settled).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(settled).toHaveBeenCalledWith(['b']);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('clears its timer when the processes exit in time', async () => {
		vi.useFakeTimers();
		const watch = watchProcessExits();
		const settled = watch.settled(['a'], 5000);

		emitExit('a');
		await expect(settled).resolves.toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it('stops listening when asked', () => {
		const watch = watchProcessExits();
		expect(exitListeners.size).toBe(1);

		watch.stop();
		expect(exitListeners.size).toBe(0);
	});

	it('outlasts the time main can take to kill a process and announce its exit', () => {
		// The renderer cannot import either constant, so the three are tied here:
		// SIGKILL follows SIGTERM after the stop grace, and the exit is announced
		// once the process's stdio has closed, which main gives its own grace.
		expect(KILLED_PROCESS_EXIT_WAIT_MS).toBeGreaterThan(
			INTERACTIVE_STOP_GRACE_MS + STDIO_CLOSE_GRACE_MS
		);
	});
});
