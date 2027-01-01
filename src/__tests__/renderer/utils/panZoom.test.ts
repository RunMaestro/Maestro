import { describe, expect, it } from 'vitest';
import { clampView, FITTED_VIEW, zoomViewAbout } from '../../../renderer/utils/panZoom';

const LIMITS = { min: 1, max: 8 };

describe('zoomViewAbout', () => {
	it('keeps the point under the fingers where it is', () => {
		const about = { x: 100, y: -40 };
		const from = { zoom: 2, x: 30, y: 10 };
		const to = zoomViewAbout(from, 1.5, about, LIMITS);
		// The picture point at `about`, before and after.
		const pointOf = (view: typeof from) => [
			(about.x - view.x) / view.zoom,
			(about.y - view.y) / view.zoom,
		];
		expect(to.zoom).toBe(3);
		expect(pointOf(to)).toEqual(pointOf(from));
	});

	it('does not move a picture that is at its limit', () => {
		const from = { zoom: 8, x: 30, y: 10 };
		expect(zoomViewAbout(from, 2, { x: 100, y: 100 }, LIMITS)).toEqual(from);
	});
});

describe('clampView', () => {
	it('holds a large picture against the container edges and centers a small side', () => {
		const picture = { width: 400, height: 200 };
		const container = { width: 400, height: 800 };
		expect(clampView({ zoom: 2, x: 999, y: 50 }, picture, container)).toEqual({
			zoom: 2,
			x: 200,
			y: 0,
		});
		expect(clampView({ zoom: 1, x: -70, y: 5 }, picture, container)).toEqual(FITTED_VIEW);
	});
});
