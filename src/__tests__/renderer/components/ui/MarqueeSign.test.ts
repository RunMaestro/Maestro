/**
 * The marquee's bulbs are laid out from the board's measured size: every
 * side holds whole, evenly spaced bulbs inside the board, and the count is
 * even so the two chase phases alternate all the way round. No bulb reaches
 * into the box the board's padding leaves for the lettering.
 */

import { describe, expect, it } from 'vitest';
import {
	layoutMarqueeBulbs,
	MARQUEE_BULB_RADIUS,
	MARQUEE_RING_DEPTH,
} from '../../../../renderer/components/ui/MarqueeSign';

describe('layoutMarqueeBulbs', () => {
	it.each([
		[420, 120],
		[301, 97],
		[640, 180],
	])('keeps every bulb inside a %ix%i board, with an even count', (width, height) => {
		const bulbs = layoutMarqueeBulbs(width, height);

		expect(bulbs.length).toBeGreaterThan(0);
		expect(bulbs.length % 2).toBe(0);
		for (const { x, y } of bulbs) {
			expect(x).toBeGreaterThanOrEqual(0);
			expect(x).toBeLessThanOrEqual(width);
			expect(y).toBeGreaterThanOrEqual(0);
			expect(y).toBeLessThanOrEqual(height);
		}
	});

	it('spaces the bulbs of a side evenly, about 20px apart', () => {
		const bulbs = layoutMarqueeBulbs(430, 120);
		const top = bulbs.filter((bulb) => bulb.y === bulbs[0].y);
		const gaps = top.slice(1).map((bulb, i) => bulb.x - top[i].x);

		for (const gap of gaps) expect(gap).toBeCloseTo(gaps[0], 6);
		expect(gaps[0]).toBeGreaterThan(15);
		expect(gaps[0]).toBeLessThan(25);
	});

	it('runs round the rim in order, so neighbours in the list are neighbours on the board', () => {
		const bulbs = layoutMarqueeBulbs(400, 140);
		const steps = bulbs.map((bulb, i) => {
			const next = bulbs[(i + 1) % bulbs.length];
			return Math.hypot(next.x - bulb.x, next.y - bulb.y);
		});

		for (const step of steps) expect(step).toBeLessThan(40);
	});

	it.each([
		[420, 120],
		[294, 114],
		[640, 180],
	])('keeps every bulb out of the text box a %ix%i board pads in', (width, height) => {
		// The board's padding starts MARQUEE_RING_DEPTH in from each inner edge
		// (MarqueeSign.css), so that rectangle is the most the lettering can take.
		const text = {
			left: MARQUEE_RING_DEPTH,
			top: MARQUEE_RING_DEPTH,
			right: width - MARQUEE_RING_DEPTH,
			bottom: height - MARQUEE_RING_DEPTH,
		};

		for (const { x, y } of layoutMarqueeBulbs(width, height)) {
			const overlaps =
				x + MARQUEE_BULB_RADIUS > text.left &&
				x - MARQUEE_BULB_RADIUS < text.right &&
				y + MARQUEE_BULB_RADIUS > text.top &&
				y - MARQUEE_BULB_RADIUS < text.bottom;
			expect(overlaps).toBe(false);
		}
	});

	it('lays out no bulbs on a board too small to hold a corner', () => {
		expect(layoutMarqueeBulbs(0, 0)).toEqual([]);
		expect(layoutMarqueeBulbs(400, 30)).toEqual([]);
	});
});
