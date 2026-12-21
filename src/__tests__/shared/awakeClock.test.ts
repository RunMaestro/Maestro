/**
 * The awake clock: liveness budgets that must not count time the machine slept.
 *
 * Pinned: a timer fires on time while the machine stays awake; a sleep is taken
 * out of both a timer and `awakeSince()`, even when the native timer behind it
 * fires early on the wake (a Mac's timers keep running through sleep); a sleep
 * before the window being measured is not subtracted from it.
 *
 * Sleep is modelled by freezing the wall clock while fake timers advance: no
 * sample sees time pass, as no code runs on a sleeping machine, and the native
 * timers still come due, as they do on a real wake.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAwakeClock } from '../../shared/awakeClock';

describe('createAwakeClock', () => {
	let frozenAt: number | null;
	const wall = (): number => frozenAt ?? Date.now();
	const sleep = (ms: number): void => {
		frozenAt = Date.now();
		vi.advanceTimersByTime(ms);
		frozenAt = null;
	};

	beforeEach(() => {
		vi.useFakeTimers();
		frozenAt = null;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('fires a timer on time while the machine stays awake', () => {
		const clock = createAwakeClock({ now: wall });
		const fired = vi.fn();
		clock.setTimeout(fired, 30_000);
		vi.advanceTimersByTime(29_999);
		expect(fired).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(fired).toHaveBeenCalledTimes(1);
		clock.stop();
	});

	it('does not count a sleep against a timer, though its native timer fires during it', () => {
		const clock = createAwakeClock({ now: wall });
		const fired = vi.fn();
		clock.setTimeout(fired, 30_000);
		vi.advanceTimersByTime(2_000);
		sleep(600_000);
		// 2 s were spent before the sleep, so 28 s remain after the wake.
		vi.advanceTimersByTime(27_999);
		expect(fired).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(fired).toHaveBeenCalledTimes(1);
		expect(clock.suspendedMs()).toBe(600_000);
		clock.stop();
	});

	it('leaves a sleep out of awakeSince, but only the part after the stamp', () => {
		const clock = createAwakeClock({ now: wall });
		vi.advanceTimersByTime(5_000);
		const beforeSleep = Date.now();
		vi.advanceTimersByTime(5_000);
		sleep(3_600_000);
		// Any query samples, so the gap ends here rather than at the next heartbeat.
		clock.suspendedMs();
		const afterWake = Date.now();
		vi.advanceTimersByTime(4_000);
		expect(clock.awakeSince(beforeSleep)).toBe(10_000);
		expect(clock.awakeSince(afterWake)).toBe(4_000);
		clock.stop();
	});

	it('treats a short stall as awake time', () => {
		const clock = createAwakeClock({ now: wall });
		const start = Date.now();
		sleep(4_000);
		vi.advanceTimersByTime(1_000);
		expect(clock.awakeSince(start)).toBe(5_000);
		clock.stop();
	});

	it('never fires a cleared or stopped timer', () => {
		const clock = createAwakeClock({ now: wall });
		const cleared = vi.fn();
		const stopped = vi.fn();
		clock.setTimeout(cleared, 1_000).clear();
		clock.setTimeout(stopped, 2_000);
		clock.stop();
		vi.advanceTimersByTime(5_000);
		expect(cleared).not.toHaveBeenCalled();
		expect(stopped).not.toHaveBeenCalled();
	});
});
