import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
	SEASON_CUES,
	SEASON_FILM_SECONDS,
	type SeasonReviewPlan,
} from '../../../shared/seasonReviewPlan';
import { captureException } from '../../utils/sentry';
import { SCORE_URL, loadFilmArt } from './film/filmAssets';
import { FILM_HEIGHT, FILM_WIDTH } from './film/filmEngine';
import { createSeasonFilm, type SeasonFilm } from './film/seasonFilm';

/** The title card stands in for the picture before the first play and after the last frame. */
const POSTER_SECONDS = SEASON_CUES.card + 2.6;
/** How often the clock under the film moves while it plays, ms. */
const CLOCK_INTERVAL_MS = 200;
/** Frames measured before deciding the picture is too heavy for this computer. */
const PACE_WINDOW = 40;
/** Mean ms between frames above which the picture gets lighter (30 fps is 33). */
const PACE_LIMIT_MS = 24;

/** Motion blur goes first, then resolution. */
const QUALITY_STEPS = [
	{ subFrames: 2, size: 1 },
	{ subFrames: 1, size: 1 },
	{ subFrames: 1, size: 0.67 },
	{ subFrames: 1, size: 0.45 },
] as const;

export type SeasonFilmStatus = 'loading' | 'paused' | 'playing' | 'failed';

export interface SeasonFilmPlayer {
	status: SeasonFilmStatus;
	/** Seconds, updated a few times a second. */
	time: number;
	muted: boolean;
	play: () => void;
	pause: () => void;
	seek: (seconds: number) => void;
	setMuted: (muted: boolean) => void;
}

/** Canvas px per film px that fills the canvas's box on this display. */
function displayScale(canvas: HTMLCanvasElement): number {
	const wanted = (canvas.clientHeight * window.devicePixelRatio) / FILM_HEIGHT;
	return Math.min(1, Math.max(0.4, wanted));
}

/**
 * Plays the film on `canvasRef`. The sound is the clock: every animation frame
 * draws the picture for the audio's current time, so the two cannot drift, and
 * a slow computer drops frames instead of falling behind.
 */
export function useSeasonFilmPlayer(
	canvasRef: RefObject<HTMLCanvasElement>,
	plan: SeasonReviewPlan,
	reducedMotion: boolean
): SeasonFilmPlayer {
	const [status, setStatus] = useState<SeasonFilmStatus>('loading');
	const [time, setTime] = useState(0);
	const [muted, setMutedState] = useState(false);
	const audioRef = useRef<HTMLAudioElement | null>(null);
	/** Draws the frame for the audio's current time. Set once the artwork is in. */
	const drawRef = useRef<(() => void) | null>(null);

	const play = useCallback(() => {
		const audio = audioRef.current;
		if (!audio || !drawRef.current) return;
		if (audio.ended || audio.currentTime >= SEASON_FILM_SECONDS) audio.currentTime = 0;
		void audio.play().catch((error: unknown) => {
			// No user gesture yet, or closed while starting: the Play button is still there.
			const name = error instanceof Error ? error.name : '';
			if (name !== 'NotAllowedError' && name !== 'AbortError') throw error;
		});
	}, []);

	const pause = useCallback(() => audioRef.current?.pause(), []);

	const seek = useCallback((seconds: number) => {
		const audio = audioRef.current;
		if (!audio) return;
		audio.currentTime = seconds;
		setTime(seconds);
	}, []);

	const setMuted = useCallback((next: boolean) => {
		if (audioRef.current) audioRef.current.muted = next;
		setMutedState(next);
	}, []);

	useEffect(() => {
		const canvas = canvasRef.current;
		if (!canvas) return;
		const audio = new Audio(SCORE_URL);
		audio.preload = 'auto';
		audioRef.current = audio;

		let closed = false;
		let frame = 0;
		let releaseArt = () => {};
		const listeners = new AbortController();
		const on = (type: string, listener: () => void) =>
			audio.addEventListener(type, listener, { signal: listeners.signal });

		const fail = (error: unknown) => {
			if (closed) return;
			cancelAnimationFrame(frame);
			audio.pause();
			setStatus('failed');
			captureException(error, { tags: { surface: 'season-review' } });
		};

		const start = async () => {
			const art = await loadFilmArt();
			if (closed) {
				art.release();
				return;
			}
			releaseArt = art.release;

			const fullScale = displayScale(canvas);
			let step = reducedMotion ? 1 : 0;
			let film: SeasonFilm;
			const build = () => {
				film = createSeasonFilm({
					plan,
					canvas,
					images: art.images,
					makeCanvas: (width, height) => new OffscreenCanvas(width, height),
					scale: fullScale * QUALITY_STEPS[step].size,
					flashGain: reducedMotion ? 0.15 : 1,
					motionGain: reducedMotion ? 0 : 1,
				});
			};
			build();

			const draw = () => {
				const atRest = audio.paused && (audio.currentTime === 0 || audio.ended);
				film.renderFrame(
					atRest ? POSTER_SECONDS : audio.currentTime,
					QUALITY_STEPS[step].subFrames
				);
			};
			const safeDraw = () => {
				try {
					draw();
				} catch (error) {
					fail(error);
				}
			};
			drawRef.current = safeDraw;

			let previous = 0;
			let paced: number[] = [];
			let clockAt = 0;
			const tick = (now: number) => {
				if (closed || audio.paused) return;
				// A gap this long is a hidden window or a sleeping computer, not a slow picture.
				if (previous && now - previous < 250) paced.push(now - previous);
				previous = now;
				if (paced.length >= PACE_WINDOW) {
					const mean = paced.reduce((sum, ms) => sum + ms, 0) / paced.length;
					paced = [];
					if (mean > PACE_LIMIT_MS && step < QUALITY_STEPS.length - 1) {
						const { size } = QUALITY_STEPS[step];
						step++;
						if (QUALITY_STEPS[step].size !== size) build();
					}
				}
				safeDraw();
				if (now - clockAt >= CLOCK_INTERVAL_MS) {
					clockAt = now;
					setTime(audio.currentTime);
				}
				if (!closed && !audio.paused) frame = requestAnimationFrame(tick);
			};

			on('playing', () => {
				setStatus('playing');
				cancelAnimationFrame(frame);
				previous = 0;
				frame = requestAnimationFrame(tick);
			});
			const rest = () => {
				cancelAnimationFrame(frame);
				setStatus('paused');
				setTime(audio.currentTime);
				safeDraw();
			};
			on('pause', rest);
			on('ended', rest);
			on('seeked', () => {
				if (audio.paused) safeDraw();
			});

			setStatus('paused');
			safeDraw();
			if (!reducedMotion) play();
		};

		on('error', () => fail(new Error(`Season in Review score: ${audio.error?.message}`)));
		start().catch(fail);

		return () => {
			closed = true;
			listeners.abort();
			cancelAnimationFrame(frame);
			audio.pause();
			// Dropping the source frees the decoder now instead of at the next collection.
			audio.removeAttribute('src');
			audio.load();
			audioRef.current = null;
			drawRef.current = null;
			releaseArt();
		};
	}, [canvasRef, plan, reducedMotion, play]);

	return { status, time, muted, play, pause, seek, setMuted };
}

export const FILM_ASPECT = `${FILM_WIDTH} / ${FILM_HEIGHT}`;
