import { describe, expect, it } from 'vitest';
import { editDistance } from '../../shared/editDistance';

describe('editDistance', () => {
	it.each([
		['sleep', 'sleep', 0],
		['slep', 'sleep', 1],
		['sleeep', 'sleep', 1],
		['sleap', 'sleep', 1],
		['lseep', 'sleep', 1],
		['prvnt', 'prevent', 2],
		['', 'abc', 3],
		['abc', '', 3],
	])('"%s" to "%s" is %i', (a, b, distance) => {
		expect(editDistance(a, b)).toBe(distance);
	});
});
