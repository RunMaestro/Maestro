import { describe, expect, it, vi } from 'vitest';
import { createTouchPan } from '../../../renderer/utils/touchPan';

const at = (clientX: number, clientY: number, pointerId = 1, isPrimary = true) => ({
	pointerId,
	isPrimary,
	clientX,
	clientY,
});

describe('createTouchPan', () => {
	it('reports a finger that lifts where it landed as a tap, at the landing point', () => {
		const pan = createTouchPan();
		const onPan = vi.fn();
		const onTap = vi.fn();
		pan.down(at(100, 200));
		pan.move(at(104, 203), { onPan });
		pan.up(at(104, 203), { onTap });
		expect(onPan).not.toHaveBeenCalled();
		expect(onTap).toHaveBeenCalledExactlyOnceWith({ x: 100, y: 200 });
	});

	it('scrolls toward the end as the finger moves up, and never taps after it', () => {
		const pan = createTouchPan();
		const onPan = vi.fn();
		const onTap = vi.fn();
		pan.down(at(100, 200));
		// The travel that made it a pan is not scrolled.
		pan.move(at(100, 180), { onPan });
		pan.move(at(98, 150), { onPan });
		// Back over the landing point: still a pan.
		pan.move(at(100, 200), { onPan });
		pan.up(at(100, 200), { onTap });
		expect(onPan.mock.calls).toEqual([
			[{ x: 98, y: 150 }, 2, 30],
			[{ x: 100, y: 200 }, -2, -50],
		]);
		expect(onTap).not.toHaveBeenCalled();
	});

	it('ignores a second finger', () => {
		const pan = createTouchPan();
		const onPan = vi.fn();
		const onTap = vi.fn();
		pan.down(at(100, 200));
		pan.down(at(300, 400, 2, false));
		pan.move(at(300, 300, 2, false), { onPan });
		pan.up(at(300, 300, 2, false), { onTap });
		expect(onPan).not.toHaveBeenCalled();
		expect(onTap).not.toHaveBeenCalled();
		pan.up(at(100, 200), { onTap });
		expect(onTap).toHaveBeenCalledTimes(1);
	});

	it('does not tap when the system takes the touch', () => {
		const pan = createTouchPan();
		const onTap = vi.fn();
		pan.down(at(100, 200));
		pan.cancel();
		pan.up(at(100, 200), { onTap });
		expect(onTap).not.toHaveBeenCalled();
	});
});
