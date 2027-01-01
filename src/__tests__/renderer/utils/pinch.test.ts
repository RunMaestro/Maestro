import { describe, expect, it, vi } from 'vitest';
import { createPinch } from '../../../renderer/utils/pinch';

const at = (pointerId: number, clientX: number, clientY: number) => ({
	pointerId,
	isPrimary: pointerId === 1,
	clientX,
	clientY,
});

describe('createPinch', () => {
	it('leaves one finger to whoever handles it', () => {
		const pinch = createPinch();
		const onPinch = vi.fn();
		expect(pinch.down(at(1, 100, 100))).toBe(false);
		expect(pinch.move(at(1, 150, 100), onPinch)).toBe(false);
		expect(pinch.up(at(1, 150, 100))).toBe(false);
		expect(onPinch).not.toHaveBeenCalled();
	});

	it('reports the spread and the travel of two fingers', () => {
		const pinch = createPinch();
		const onPinch = vi.fn();
		pinch.down(at(1, 100, 100));
		expect(pinch.down(at(2, 200, 100))).toBe(true);
		expect(pinch.move(at(2, 300, 100), onPinch)).toBe(true);
		expect(onPinch).toHaveBeenCalledExactlyOnceWith({
			at: { x: 200, y: 100 },
			dx: 50,
			dy: 0,
			factor: 2,
		});
	});

	it('owns the touch until the last finger lifts, and only moves with one left', () => {
		const pinch = createPinch();
		const onPinch = vi.fn();
		pinch.down(at(1, 100, 100));
		pinch.down(at(2, 200, 100));
		expect(pinch.up(at(2, 200, 100))).toBe(true);
		expect(pinch.move(at(1, 110, 130), onPinch)).toBe(true);
		expect(onPinch).toHaveBeenCalledExactlyOnceWith({
			at: { x: 110, y: 130 },
			dx: 10,
			dy: 30,
			factor: 1,
		});
		// This lift would otherwise read as a tap on the page.
		expect(pinch.up(at(1, 110, 130))).toBe(true);
		expect(pinch.down(at(1, 100, 100))).toBe(false);
	});

	it('forgets a finger whose lift never came', () => {
		const pinch = createPinch();
		pinch.down(at(1, 100, 100));
		pinch.down(at(2, 200, 100));
		expect(pinch.down(at(1, 50, 50))).toBe(false);
	});
});
