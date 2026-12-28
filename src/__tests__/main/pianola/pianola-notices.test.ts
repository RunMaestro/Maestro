import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	describeFinished,
	FinishedNotices,
	type FinishedWork,
} from '../../../main/pianola/pianola-notices';

const work = (agentName: string): FinishedWork => ({
	agentId: agentName,
	tabId: 't',
	agentName,
	message: `${agentName} is done`,
});

describe('announcing finished work', () => {
	beforeEach(() => void vi.useFakeTimers());
	afterEach(() => void vi.useRealTimers());

	it('says the first at once, and everything of the next minute together', () => {
		const tell = vi.fn();
		const notices = new FinishedNotices(tell);
		for (const name of ['A', 'B', 'C', 'D', 'E', 'F']) notices.add(work(name));
		expect(tell.mock.calls.map(([list]) => list.length)).toEqual([1]);
		vi.advanceTimersByTime(60_000);
		expect(tell.mock.calls.map(([list]) => list.length)).toEqual([1, 5]);
		expect(describeFinished(tell.mock.calls[1][0])).toEqual({
			title: '5 pieces of work finished',
			message: 'B, C, D and 2 more',
		});
		vi.advanceTimersByTime(60_000);
		notices.add(work('G'));
		expect(tell).toHaveBeenCalledTimes(3);
	});

	it('names one agent once, however much it finished', () => {
		expect(describeFinished([work('A'), work('A')]).message).toBe('A');
		expect(describeFinished([work('A')])).toEqual({ title: 'Finished', message: 'A is done' });
	});
});
