/**
 * The applause the Standing Ovation plays when a new conductor level is
 * reached (setting `applauseOnLevelUp`, off by default).
 *
 * The recording is a real curtain call: "2023-06-03 Ronacher Wien
 * Schlussaplaus Publikum-Musical" by DrTrumpet, Wikimedia Commons,
 * CC BY-SA 4.0 (credited in Settings, General, Applause, and in
 * docs/achievements.md). The asset is its first 13 seconds, mono, with a
 * soft fade in and out baked in, so it plays once from the top with no
 * click at either end.
 */
import applauseSrc from '../assets/theatre/applause.mp3';
import { logger } from '../utils/logger';

/** Playback volume: present, not startling. */
export const APPLAUSE_VOLUME = 0.55;
/** How long the applause takes to fade out when the overlay closes early, ms. */
export const APPLAUSE_STOP_FADE_MS = 600;
/** Volume steps in that fade. */
const FADE_STEPS = 12;

/** The slice of `HTMLAudioElement` the player uses, so a test can stand in for it. */
export interface ApplauseAudio {
	volume: number;
	play(): Promise<void> | void;
	pause(): void;
}

/**
 * Start the applause, once. Returns a stop function that fades it out over
 * `APPLAUSE_STOP_FADE_MS` (for an overlay closed before the recording ends);
 * calling it twice, or after the recording finished, is harmless.
 *
 * A playback the browser refuses (no user gesture yet, or the element torn
 * down mid-start) is an expected, silent outcome: the ovation goes on without
 * sound. Any other failure is rethrown so it reaches error reporting.
 */
export function playLevelUpApplause(
	createAudio: (src: string) => ApplauseAudio = (src) => new Audio(src)
): () => void {
	const audio = createAudio(applauseSrc);
	audio.volume = APPLAUSE_VOLUME;
	let stopped = false;
	let fadeTimer: ReturnType<typeof setInterval> | null = null;

	void Promise.resolve(audio.play()).catch((error: unknown) => {
		const name = error instanceof Error ? error.name : '';
		if (name === 'NotAllowedError' || name === 'AbortError') {
			logger.debug('Level-up applause did not start:', undefined, name);
			return;
		}
		throw error;
	});

	return () => {
		if (stopped) return;
		stopped = true;
		let step = 0;
		const start = audio.volume;
		fadeTimer = setInterval(() => {
			step += 1;
			audio.volume = Math.max(0, start * (1 - step / FADE_STEPS));
			if (step >= FADE_STEPS && fadeTimer) {
				clearInterval(fadeTimer);
				fadeTimer = null;
				audio.pause();
			}
		}, APPLAUSE_STOP_FADE_MS / FADE_STEPS);
	};
}
