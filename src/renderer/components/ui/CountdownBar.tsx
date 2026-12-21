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
 */

import { useEffect, useRef } from 'react';

import type { Theme } from '../../types';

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

	useEffect(() => {
		const fill = fillRef.current;
		const now = Date.now();
		const remainingMs = endsAt - now;
		const totalMs = startsAt !== undefined ? endsAt - startsAt : remainingMs;
		const from = totalMs > 0 ? Math.min(1, Math.max(0, remainingMs / totalMs)) : 0;
		if (!fill) return;
		if (!fill.animate || remainingMs <= 0) {
			fill.style.transform = `scaleX(${from})`;
			return;
		}
		const animation = fill.animate([{ transform: `scaleX(${from})` }, { transform: 'scaleX(0)' }], {
			duration: remainingMs,
			easing: 'linear',
			fill: 'forwards',
		});
		return () => animation.cancel();
	}, [endsAt, startsAt]);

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
