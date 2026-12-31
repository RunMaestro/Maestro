/**
 * What the film hears. `fifth-envelope.json` is the bundled recording measured
 * once, ahead of time: its loudness curve and its accents. Reading it instead of
 * analysing the audio keeps every frame a pure function of time.
 */
import envelope from '../../../assets/season/fifth-envelope.json';
import { TAU, clamp, lerp, noise } from './filmMath';

/** `[time in seconds, strength 0-1]`, in time order. */
export const ACCENTS = envelope.accents as Array<[number, number]>;
/** One half note at the movement's tempo, seconds. */
export const BEAT = 0.555;

/** Loudness at `t`, 0-1. */
export function loudness(t: number): number {
	const x = clamp(t * envelope.hz, 0, envelope.env.length - 2);
	const i = Math.floor(x);
	return lerp(envelope.env[i], envelope.env[i + 1], x - i);
}

/** Decaying impulses from every accent before `t`. */
export function kick(t: number, rate = 7): number {
	let sum = 0;
	for (const [at, strength] of ACCENTS) {
		if (at > t) break;
		const age = t - at;
		if (age < 1.2) sum += strength * Math.exp(-age * rate);
	}
	return sum;
}

/** How close the next accent is: 0 to 1 over the last `lead` seconds. */
export function anticipation(t: number, lead = 0.22): number {
	const next = ACCENTS.find(([at]) => at > t);
	return next && next[0] - t < lead ? 1 - (next[0] - t) / lead : 0;
}

export const shakeX = (t: number, amount: number): number =>
	amount * kick(t, 11) * noise(t * 31, 1);
export const shakeY = (t: number, amount: number): number =>
	amount * kick(t, 11) * noise(t * 29, 2);

/** The conductor's sway: a rock on the heels, livelier when the music is. */
export function sway(t: number): { lean: number; bob: number } {
	const e = loudness(t);
	return {
		lean: 1.5 * Math.sin((TAU * t) / (BEAT * 4)) * (0.6 + e) - 2.2 * kick(t, 8),
		bob: 6 + 10 * e * Math.abs(Math.sin((Math.PI * t) / BEAT)) + 16 * kick(t, 10),
	};
}
