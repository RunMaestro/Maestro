import { describe, it, expect, vi } from 'vitest';
import { resolve } from '../../../renderer/stores/utils';

describe('stores/utils resolve()', () => {
	it('returns a direct value unchanged without calling anything', () => {
		expect(resolve('next', 'prev')).toBe('next');
		expect(resolve(42, 0)).toBe(42);
		expect(resolve(false, true)).toBe(false);
		expect(resolve(null, 'prev')).toBeNull();
		const obj = { a: 1 };
		expect(resolve(obj, { a: 0 })).toBe(obj);
	});

	it('calls an updater function with the previous value and returns its result', () => {
		const updater = vi.fn((prev: number) => prev + 10);
		expect(resolve(updater, 5)).toBe(15);
		expect(updater).toHaveBeenCalledTimes(1);
		expect(updater).toHaveBeenCalledWith(5);
	});

	it('works with array and object state updaters', () => {
		const prev = ['a', 'b'];
		expect(resolve((items) => [...items, 'c'], prev)).toEqual(['a', 'b', 'c']);
	});
});
