/**
 * CountdownBar - a thin bar that drains to empty at the moment something
 * happens on its own: a held voice sentence is sent, a failed turn is resent, a
 * panel reloads.
 *
 * Pair it with the words ("Sends in 3s", from `useCountdown()`) and a control
 * that does it now. The words say when; the bar says it is moving, which a
 * number that changes once a second does not. When `endsAt` moves the bar
 * starts over, so a deadline pushed back (a sound held the voice countdown, a
 * retry was rescheduled) reads as a refill.
 *
 * Animated by the compositor through Web Animations, not by re-renders, so it
 * is smooth at any length. Where Web Animations is missing (a test DOM) the bar
 * stays as drawn and the words still count.
 *
 * `<CountdownRing>` is the same countdown drawn round, for a control too small
 * to carry a bar or words (the Left Bar's voice button): it wraps its parent and
 * drains clockwise from the top.
 */

import { useEffect, useRef, type RefObject } from 'react';

import type { Theme } from '../../types';

/** The share of the wait still left, 0 to 1, and the ms until it runs out. */
function countdownStart(endsAt: number, startsAt: number | undefined) {
	const remainingMs = endsAt - Date.now();
	const totalMs = startsAt !== undefined ? endsAt - startsAt : remainingMs;
	const from = totalMs > 0 ? Math.min(1, Math.max(0, remainingMs / totalMs)) : 0;
	return { from, remainingMs };
}

/**
 * Drains `ref` from the share still left to empty by the deadline, restarting
 * whenever the deadline moves. `frame(share)` is the keyframe for a share.
 */
function useDrainAnimation(
	ref: RefObject<Element | null>,
	endsAt: number,
	startsAt: number | undefined,
	frame: (share: number) => Keyframe
) {
	const frameRef = useRef(frame);
	frameRef.current = frame;

	useEffect(() => {
		const element = ref.current as (Element & ElementCSSInlineStyle) | null;
		if (!element) return;
		const { from, remainingMs } = countdownStart(endsAt, startsAt);
		const toFrame = frameRef.current;
		if (!element.animate || remainingMs <= 0) {
			Object.assign(element.style, toFrame(from));
			return;
		}
		const animation = element.animate([toFrame(from), toFrame(0)], {
			duration: remainingMs,
			easing: 'linear',
			fill: 'forwards',
		});
		return () => animation.cancel();
	}, [ref, endsAt, startsAt]);
}

const barFrame = (share: number): Keyframe => ({ transform: `scaleX(${share})` });
/** The ring's circle has `pathLength` 100, so its dash offset is the share gone. */
const ringFrame = (share: number): Keyframe => ({ strokeDashoffset: `${100 * (1 - share)}` });

export function CountdownBar({
	endsAt,
	startsAt,
	theme,
	color,
	className = '',
}: {
	/** Epoch ms the bar reaches empty. */
	endsAt: number;
	/**
	 * Epoch ms the wait began. With it, a bar mounted partway through starts at
	 * the share still left; without it, the bar starts full when it mounts.
	 */
	startsAt?: number;
	theme: Theme;
	/** The fill. Defaults to the theme accent. */
	color?: string;
	className?: string;
}) {
	const fillRef = useRef<HTMLDivElement>(null);
	useDrainAnimation(fillRef, endsAt, startsAt, barFrame);

	return (
		<div
			className={`h-1 w-full overflow-hidden rounded-full ${className}`}
			style={{ backgroundColor: theme.colors.border }}
			aria-hidden="true"
		>
			<div
				ref={fillRef}
				data-testid="countdown-bar"
				className="h-full w-full rounded-full origin-left"
				style={{ backgroundColor: color ?? theme.colors.accent }}
			/>
		</div>
	);
}

/**
 * The countdown drawn as a ring around its parent, which must be positioned
 * (`relative`). Drains clockwise from twelve o'clock; no track, so at rest the
 * control looks exactly as it does without one.
 */
export function CountdownRing({
	endsAt,
	startsAt,
	theme,
	color,
	strokeWidth = 2,
}: {
	/** Epoch ms the ring is gone. */
	endsAt: number;
	/** Epoch ms the wait began; see `CountdownBar`. */
	startsAt?: number;
	theme: Theme;
	/** The stroke. Defaults to the theme accent. */
	color?: string;
	/** Stroke width in px. */
	strokeWidth?: number;
}) {
	const arcRef = useRef<SVGCircleElement>(null);
	useDrainAnimation(arcRef, endsAt, startsAt, ringFrame);

	return (
		<svg
			className="absolute inset-0 w-full h-full pointer-events-none overflow-visible -rotate-90"
			viewBox="0 0 100 100"
			aria-hidden="true"
		>
			<circle
				ref={arcRef}
				data-testid="countdown-ring"
				cx="50"
				cy="50"
				r="48"
				fill="none"
				stroke={color ?? theme.colors.accent}
				strokeWidth={strokeWidth}
				strokeLinecap="round"
				pathLength={100}
				strokeDasharray="100"
				vectorEffect="non-scaling-stroke"
			/>
		</svg>
	);
}
