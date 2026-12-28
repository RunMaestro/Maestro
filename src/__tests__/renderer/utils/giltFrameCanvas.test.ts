/**
 * The gilt frame laid out for a canvas (the achievement share card bakes it
 * into the PNG).
 *
 * Pinned: every piece stays inside the frame's box, each edge is covered from
 * corner spacer to corner spacer with no gap or overlap between rail tiles and
 * the ornament, the insets follow the top rail as the CSS frame does (sides
 * 4/3 of it), and pieces land on the device pixel grid.
 */

import { describe, expect, it } from 'vitest';
import {
	giltFrameInsets,
	giltFrameLayout,
	type GiltFramePlacement,
} from '../../../renderer/utils/giltFrameCanvas';

const WIDTH = 680;
const HEIGHT = 600;
const THICKNESS = 30;
const RATIO = 3;

const layout = giltFrameLayout(WIDTH, HEIGHT, THICKNESS, RATIO);
const ofPieces = (...names: string[]) => layout.filter((p) => names.includes(p.piece));

/** The runs along one axis, sorted, must butt end to start. */
function expectContiguous(runs: Array<[number, number]>) {
	const sorted = [...runs].sort((a, b) => a[0] - b[0]);
	for (let i = 1; i < sorted.length; i++) {
		expect(sorted[i][0]).toBeCloseTo(sorted[i - 1][1], 6);
	}
}

describe('giltFrameInsets', () => {
	it('follows the top rail, with the sides 4/3 of it', () => {
		expect(giltFrameInsets(30)).toEqual({ top: 30, right: 40, bottom: 30, left: 40 });
		expect(giltFrameInsets(48)).toEqual({ top: 48, right: 64, bottom: 48, left: 64 });
	});
});

describe('giltFrameLayout', () => {
	it('keeps every piece inside the frame box', () => {
		for (const { x, y, w, h } of layout) {
			expect(x).toBeGreaterThanOrEqual(0);
			expect(y).toBeGreaterThanOrEqual(0);
			expect(x + w).toBeLessThanOrEqual(WIDTH + 1e-9);
			expect(y + h).toBeLessThanOrEqual(HEIGHT + 1e-9);
			expect(w).toBeGreaterThan(0);
			expect(h).toBeGreaterThan(0);
		}
	});

	it('covers each edge between its spacers with rails and one ornament, edge to edge', () => {
		const horizontal = (p: GiltFramePlacement): [number, number] => [p.x, p.x + p.w];
		const vertical = (p: GiltFramePlacement): [number, number] => [p.y, p.y + p.h];
		expectContiguous(ofPieces('r-t-a', 'e-t', 'r-t-b').map(horizontal));
		expectContiguous(ofPieces('r-b-a', 'e-b', 'r-b-b').map(horizontal));
		expectContiguous(ofPieces('r-l-a', 'e-l', 'r-l-b').map(vertical));
		expectContiguous(ofPieces('r-r-a', 'e-r', 'r-r-b').map(vertical));
		for (const ornament of ['e-t', 'e-b', 'e-l', 'e-r']) {
			expect(ofPieces(ornament)).toHaveLength(1);
		}
	});

	it('sits the top rail on the top edge and the corners in the corners', () => {
		for (const piece of ofPieces('r-t-a', 'e-t', 'r-t-b')) {
			expect(piece.y).toBe(0);
			expect(piece.h).toBeCloseTo(THICKNESS, 0);
		}
		const [br] = ofPieces('c-br');
		expect(br.x + br.w).toBeCloseTo(WIDTH, 6);
		expect(br.y + br.h).toBeCloseTo(HEIGHT, 6);
	});

	it('snaps every piece to the device pixel grid', () => {
		for (const { x, y, w, h } of layout) {
			for (const value of [x, y, w, h]) {
				expect(Math.abs(value * RATIO - Math.round(value * RATIO))).toBeLessThan(1e-6);
			}
		}
	});
});
