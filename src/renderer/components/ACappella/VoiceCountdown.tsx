/**
 * The countdown to a held sentence being sent: one reading of the store's
 * `heldUtterance`, for every surface that draws it (the HUD's held notice, the
 * Quick Chat live bubble). They draw it with `<CountdownBar>`.
 *
 * The session holds a finished sentence before it sends it, and any sound the
 * speaker makes holds it longer (`speech/utterance-composer.ts`). Each new hold
 * arrives as a new `settlesAt`, so the bar refills when the user makes a noise
 * and drains while they are quiet. That refill is the feedback that a "hmm" was
 * heard.
 */

import { humanizeDuration } from '../../../shared/duration';
import { useCountdown } from '../../hooks/ui/useCountdown';
import { useVoiceSessionStore } from '../../stores/voiceSessionStore';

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
	const remainingMs = useCountdown(held?.settlesAt);

	if (!held || remainingMs === null) return null;
	return {
		settlesAt: held.settlesAt,
		label: humanizeDuration(remainingMs, { round: 'ceil', fallback: '0s' }),
		phrase: held.sendPhrases[0],
	};
}
