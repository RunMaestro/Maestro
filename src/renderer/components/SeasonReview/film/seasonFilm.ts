/**
 * The Season in Review film as one function of time.
 *
 * `createSeasonFilm()` binds a plan to a canvas and returns `renderFrame(t)`.
 * The player calls it with the audio's clock and one or two sub-frames; a video
 * export can call the same function frame by frame with sixteen. It knows
 * nothing of React, the window, or the sound.
 */
import {
	SEASON_FILM_SECONDS,
	SEASON_SLOTS,
	type SeasonReviewPlan,
} from '../../../../shared/seasonReviewPlan';
import {
	FILM_FPS,
	FILM_HEIGHT,
	FILM_WIDTH,
	createFilmEngine,
	type FilmEngineOptions,
	type ReadableSpans,
} from './filmEngine';
import { clamp, sat } from './filmMath';
import { SCENES, SLOT_ORDER, drawFinale } from './filmScenes';

/** Every figure must stay on screen, settled, at least this long. */
export const MIN_READABLE_SECONDS = 3;

export interface SeasonFilm {
	/**
	 * Draw the finished frame at `t` seconds. More than one sub-frame averages
	 * that many moments across half a frame, which is motion blur.
	 */
	renderFrame(t: number, subFrames?: number): void;
	/** When each figure is readable, stepping the whole film every `step` seconds. */
	measureReadable(step: number): ReadableSpans;
}

export function createSeasonFilm(
	options: FilmEngineOptions & { plan: SeasonReviewPlan }
): SeasonFilm {
	const { plan } = options;
	const film = createFilmEngine(options);
	let blend: { canvas: ReturnType<typeof options.makeCanvas>; ctx: typeof film.ctx } | null = null;

	function black(alpha: number, color = '4,1,9'): void {
		if (alpha > 0) film.fillFrame(`rgba(${color},${alpha})`);
	}

	/** The cut at `time`: the scene on screen, its entrance, and the dip into the next. */
	function drawAt(time: number): void {
		const t = clamp(time, 0, SEASON_FILM_SECONDS);
		film.setTime(t);
		film.reset();
		let index = SLOT_ORDER.length - 1;
		while (index > 0 && t < SEASON_SLOTS[SLOT_ORDER[index]][0]) index--;
		const [from, to] = SEASON_SLOTS[SLOT_ORDER[index]];
		const { draw, entrance } = SCENES[SLOT_ORDER[index]];
		const lt = t - from;
		draw({ film, plan, lt, t, from, to, dur: to - from });
		film.reset();

		let dip = entrance?.kind === 'dip' ? 1 - sat(lt, 0, entrance.seconds) : 0;
		if (entrance?.kind === 'flash') film.flash(0.9 * Math.exp(-lt * 6));
		const next = SLOT_ORDER[index + 1];
		if (next && SCENES[next].entrance?.kind === 'dip') {
			const at = SEASON_SLOTS[next][0];
			dip = Math.max(dip, sat(t, at - 0.22, at));
		}
		black(dip);
		drawFinale(film, plan, t);
		film.reset();
		black(
			Math.max(1 - sat(t, 0, 0.12), sat(t, SEASON_FILM_SECONDS - 1, SEASON_FILM_SECONDS - 0.15)),
			'0,0,0'
		);
	}

	return {
		renderFrame(t, subFrames = 1) {
			if (subFrames <= 1) {
				drawAt(t);
			} else {
				if (!blend) {
					const canvas = options.makeCanvas(film.canvas.width, film.canvas.height);
					blend = { canvas, ctx: film.context(canvas, { alpha: false }) };
				}
				const shutter = 0.5 / FILM_FPS;
				for (let k = 0; k < subFrames; k++) {
					drawAt(t + ((k + 0.5) / subFrames - 0.5) * shutter);
					blend.ctx.globalAlpha = 1 / (k + 1);
					blend.ctx.drawImage(film.canvas, 0, 0);
				}
				film.reset();
				film.ctx.drawImage(blend.canvas, 0, 0, FILM_WIDTH, FILM_HEIGHT);
			}
			film.finish(t);
		},
		measureReadable(step) {
			const spans: ReadableSpans = new Map();
			film.collectReadable(spans);
			for (let t = 0; t <= SEASON_FILM_SECONDS; t += step) drawAt(t);
			film.collectReadable(null);
			return spans;
		},
	};
}
