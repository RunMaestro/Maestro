/**
 * Easing and noise for the Season in Review film. Every function is pure: a
 * frame depends on its time and nothing else, which is what lets the player
 * seek and a later export render out of order.
 */
import { seasonHash } from '../../../../shared/seasonReviewPlan';

export const TAU = Math.PI * 2;
export const hash = seasonHash;

export const clamp = (x: number, a = 0, b = 1): number => Math.max(a, Math.min(b, x));
export const lerp = (a: number, b: number, u: number): number => a + (b - a) * u;
/** 0 before `a`, 1 after `b`, linear between. */
export const sat = (t: number, a: number, b: number): number => clamp((t - a) / (b - a));
export const outCubic = (x: number): number => 1 - Math.pow(1 - clamp(x), 3);
export const outQuint = (x: number): number => 1 - Math.pow(1 - clamp(x), 5);
export const outExpo = (x: number): number => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(x)));
export const inCubic = (x: number): number => Math.pow(clamp(x), 3);
export const inExpo = (x: number): number => (x <= 0 ? 0 : Math.pow(2, 10 * clamp(x) - 10));

export function inOut(value: number): number {
	const x = clamp(value);
	return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function inOutExpo(x: number): number {
	if (x <= 0) return 0;
	if (x >= 1) return 1;
	return x < 0.5 ? Math.pow(2, 20 * x - 10) / 2 : (2 - Math.pow(2, -20 * x + 10)) / 2;
}

export function outBack(value: number, s = 1.7): number {
	const x = clamp(value);
	return 1 + (s + 1) * Math.pow(x - 1, 3) + s * Math.pow(x - 1, 2);
}

/** Under-damped spring from 0 to 1: `f` oscillations per second, `z` damping ratio. */
export function spring(t: number, f = 3.2, z = 0.5): number {
	if (t <= 0) return 0;
	const w = TAU * f;
	const d = z * w;
	const wd = w * Math.sqrt(1 - z * z);
	return 1 - Math.exp(-d * t) * (Math.cos(wd * t) + (d / wd) * Math.sin(wd * t));
}

/** Smooth noise, -1 to 1. */
export function noise(t: number, seed = 0): number {
	const i = Math.floor(t);
	const f = t - i;
	const u = f * f * (3 - 2 * f);
	return lerp(hash(i + seed * 57.3), hash(i + 1 + seed * 57.3), u) * 2 - 1;
}
