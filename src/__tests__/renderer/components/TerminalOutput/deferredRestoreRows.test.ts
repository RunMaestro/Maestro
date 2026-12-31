import { describe, expect, it } from 'vitest';
import {
	nearestPendingRows,
	planDeferredRows,
} from '../../../../renderer/components/TerminalOutput/hooks/useDeferredRestoreRows';

const ids = Array.from({ length: 100 }, (_, i) => `r${i}`);

describe('planDeferredRows', () => {
	it('draws the saved row and its neighbors at once', () => {
		const pending = planDeferredRows(ids, 'r50');
		expect(ids.filter((id) => !pending?.has(id))).toEqual(ids.slice(46, 67));
	});

	it('draws the newest rows when the saved one is unknown or gone', () => {
		expect(planDeferredRows(ids, undefined)?.has('r99')).toBe(false);
		expect(planDeferredRows(ids, 'deleted')?.has('r99')).toBe(false);
	});

	it('holds nothing back in a short transcript', () => {
		expect(planDeferredRows(ids.slice(0, 20), 'r3')).toBeNull();
	});
});

describe('nearestPendingRows', () => {
	it('takes the rows closest to the reader first, and skips drawn ones', () => {
		const pending = new Set(['r10', 'r48', 'r53', 'r90']);
		expect(nearestPendingRows(ids, pending, 50, 2)).toEqual(['r48', 'r53']);
	});

	it('reaches the last row left, however far away', () => {
		expect(nearestPendingRows(ids, new Set(['r0']), 99, 6)).toEqual(['r0']);
	});
});
