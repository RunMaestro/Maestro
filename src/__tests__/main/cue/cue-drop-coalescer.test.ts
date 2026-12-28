import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CUE_DROP_COALESCE_WINDOW_MS,
	createCueDropCoalescer,
} from '../../../main/cue/cue-drop-coalescer';

describe('createCueDropCoalescer', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it('emits the first report at once and a single summary at window end', () => {
		const emit = vi.fn();
		const c = createCueDropCoalescer<number>(emit);
		c.record('a', 1);
		expect(emit).toHaveBeenCalledWith(1, 1);
		c.record('a', 2);
		c.record('a', 3);
		expect(emit).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(CUE_DROP_COALESCE_WINDOW_MS);
		expect(emit).toHaveBeenLastCalledWith(3, 2);
		expect(emit).toHaveBeenCalledTimes(2);
	});

	it('emits no summary for a lone report and reopens after the window', () => {
		const emit = vi.fn();
		const c = createCueDropCoalescer<string>(emit);
		c.record('a', 'x');
		vi.advanceTimersByTime(CUE_DROP_COALESCE_WINDOW_MS);
		expect(emit).toHaveBeenCalledTimes(1);
		c.record('a', 'y');
		expect(emit).toHaveBeenLastCalledWith('y', 1);
	});

	it('keeps keys apart', () => {
		const emit = vi.fn();
		const c = createCueDropCoalescer<string>(emit);
		c.record('a', 'a');
		c.record('b', 'b');
		expect(emit.mock.calls).toEqual([
			['a', 1],
			['b', 1],
		]);
	});

	it('flush emits pending summaries; dispose drops them', () => {
		const emit = vi.fn();
		const c = createCueDropCoalescer<string>(emit);
		c.record('a', 'a');
		c.record('a', 'a2');
		c.flush();
		expect(emit).toHaveBeenLastCalledWith('a2', 1);
		c.record('b', 'b');
		c.record('b', 'b2');
		c.dispose();
		vi.advanceTimersByTime(CUE_DROP_COALESCE_WINDOW_MS);
		expect(emit).toHaveBeenCalledTimes(3);
	});

	it('hostile: a 500k-drop storm emits two reports and loses no count', () => {
		const emit = vi.fn();
		const c = createCueDropCoalescer<number>(emit);
		for (let i = 0; i < 500_000; i++) c.record('storm', i);
		vi.advanceTimersByTime(CUE_DROP_COALESCE_WINDOW_MS);
		expect(emit).toHaveBeenCalledTimes(2);
		const total = emit.mock.calls.reduce((n, [, count]) => n + (count as number), 0);
		expect(total).toBe(500_000);
		expect(vi.getTimerCount()).toBe(0);
	});
});
