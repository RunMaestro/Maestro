/**
 * The countdown to a held sentence being sent: one reading of the store's
 * `heldUtterance`, for every surface that draws it (the HUD's held notice, the
 * Quick Chat live bubble).
 *
 * The session holds a finished sentence before it sends it, and any sound the
 * speaker makes holds it longer (`speech/utterance-composer.ts`). Each new hold
 * arrives as a new `settlesAt`, so the bar refills when the user makes a noise
 * and drains while they are quiet. That refill is the feedback that a "hmm" was
 * heard.
 */

import { useEffect, useRef, useState } from 'react';

import { humanizeDuration } from '../../../shared/duration';
import { useVoiceSessionStore } from '../../stores/voiceSessionStore';

/** How often the seconds redraw. A second is the unit they show. */
const TICK_MS = 1000;

export interface HeldCountdown {
	/** Epoch ms the sentence is sent at. A new value means the clock restarted. */
	settlesAt: number;
	/** Rounded up to whole seconds: "sends in 0s" while a second is left reads as broken. */
	label: string;
	/** The first send phrase, which sends at once. Absent when send phrases are off. */
	phrase: string | undefined;
}

/** The held sentence's countdown, or null when nothing is held. */
export function useHeldCountdown(): HeldCountdown | null {
	const held = useVoiceSessionStore((s) => s.heldUtterance);
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		if (!held) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), TICK_MS);
		return () => clearInterval(timer);
	}, [held]);

	if (!held) return null;
	const remainingMs = Math.max(0, held.settlesAt - now);
	return {
		settlesAt: held.settlesAt,
		label: humanizeDuration(remainingMs, { round: 'ceil', fallback: '0s' }),
		phrase: held.sendPhrases[0],
	};
}

/**
 * A bar that drains from full to empty by `settlesAt`, and refills when
 * `settlesAt` moves. Animated by the compositor, not by re-renders, so it is
 * smooth at any countdown length.
 */
export function VoiceCountdownBar({
	settlesAt,
	color,
	trackColor,
}: {
	settlesAt: number;
	color: string;
	trackColor: string;
}) {
	const barRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const bar = barRef.current;
		const durationMs = settlesAt - Date.now();
		// No Web Animations (a test DOM) or no time left: the bar stays as drawn,
		// and the seconds beside it still count.
		if (!bar?.animate || durationMs <= 0) return;
		const animation = bar.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], {
			duration: durationMs,
			easing: 'linear',
			fill: 'forwards',
		});
		return () => animation.cancel();
	}, [settlesAt]);

	return (
		<div
			className="h-1 w-full overflow-hidden rounded-full"
			style={{ backgroundColor: trackColor }}
			aria-hidden="true"
		>
			<div
				ref={barRef}
				data-testid="voice-countdown-bar"
				className="h-full w-full rounded-full origin-left"
				style={{ backgroundColor: color }}
			/>
		</div>
	);
}
