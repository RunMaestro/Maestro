/**
 * Runs the whole film against a canvas that only measures text. Nothing is
 * looked at here except the promise the film makes: every figure stays on
 * screen, settled, long enough to read.
 */
import { describe, it, expect } from 'vitest';
import type {
	FilmCanvas,
	FilmImage,
} from '../../../../renderer/components/SeasonReview/film/filmEngine';
import {
	MIN_READABLE_SECONDS,
	createSeasonFilm,
} from '../../../../renderer/components/SeasonReview/film/seasonFilm';
import type { SeasonReviewStats } from '../../../../shared/seasonReview';
import { SEASON_FILM_SECONDS, planSeasonReview } from '../../../../shared/seasonReviewPlan';
import { BUSY_SEASON, NEWCOMER_SEASON, SOLO_SEASON } from '../../../fixtures/seasonReviewStats';

/** Seconds between the moments sampled. A span reads short by up to two of them. */
const STEP = 1 / 10;

function stubCanvas(width = 1, height = 1): FilmCanvas {
	const state: Record<string, unknown> = { font: '16px sans-serif', globalAlpha: 1 };
	const gradient = { addColorStop: () => {} };
	const pixels = (w: number, h: number) => ({
		width: w,
		height: h,
		data: new Uint8ClampedArray(w * h * 4),
	});
	const answers: Record<string, (...args: never[]) => unknown> = {
		measureText: (text: string) => ({
			width: text.length * 0.6 * parseFloat(/([\d.]+)px/.exec(String(state.font))?.[1] ?? '16'),
		}),
		createLinearGradient: () => gradient,
		createRadialGradient: () => gradient,
		createPattern: () => ({ setTransform: () => {} }),
		createImageData: pixels,
		getImageData: (_x: number, _y: number, w: number, h: number) => pixels(w, h),
		getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
	};
	const context = new Proxy(state, {
		get: (target, key: string) => answers[key] ?? (key in target ? target[key] : () => {}),
		set: (target, key: string, value) => {
			target[key] = value;
			return true;
		},
	});
	return { width, height, getContext: () => context } as unknown as FilmCanvas;
}

/** Any artwork by name, so the test does not depend on the asset folder. */
const anyArt = new Proxy({} as Record<string, FilmImage>, {
	get: () => ({ width: 800, height: 1000 }) as unknown as FilmImage,
});

const film = (stats: SeasonReviewStats) =>
	createSeasonFilm({
		plan: planSeasonReview(stats),
		canvas: stubCanvas(),
		images: anyArt,
		makeCanvas: stubCanvas,
		scale: 0.1,
	});

describe('the Season in Review film', () => {
	it.each([
		['a full year', BUSY_SEASON],
		['one agent and no Auto Run', SOLO_SEASON],
		['three days in December', NEWCOMER_SEASON],
	])('holds every figure for three seconds: %s', (_name, stats) => {
		const spans = film(stats).measureReadable(STEP);
		expect(spans.size).toBeGreaterThan(12);
		const short = [...spans]
			.map(([key, [first, last]]) => ({ key, seconds: last - first + 2 * STEP }))
			.filter(({ seconds }) => seconds < MIN_READABLE_SECONDS);
		expect(short).toEqual([]);
	});

	it('draws any moment on its own, before the start and past the end included', () => {
		const { renderFrame } = film(BUSY_SEASON);
		for (const t of [50, -1, 0, SEASON_FILM_SECONDS, SEASON_FILM_SECONDS + 5]) {
			expect(() => renderFrame(t, 2)).not.toThrow();
		}
	});
});
