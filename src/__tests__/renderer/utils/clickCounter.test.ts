import { describe, expect, it } from 'vitest';
import { createClickCounter } from '../../../renderer/utils/clickCounter';

const at = (timeStamp: number, clientX = 10, clientY = 10, button = 0) => ({
	button,
	clientX,
	clientY,
	timeStamp,
});

describe('createClickCounter', () => {
	it('counts quick presses in one place, up to a triple click', () => {
		const clicks = createClickCounter();
		expect([0, 200, 400, 600].map((time) => clicks.press(at(time)))).toEqual([1, 2, 3, 3]);
		expect(clicks.current()).toBe(3);
	});

	it.each([
		['after a pause', at(501)],
		['somewhere else', at(100, 20, 10)],
		['with another button', at(100, 10, 10, 2)],
	])('starts again %s', (_name, second) => {
		const clicks = createClickCounter();
		clicks.press(at(0));
		expect(clicks.press(second)).toBe(1);
		expect(clicks.current()).toBe(1);
	});
});
