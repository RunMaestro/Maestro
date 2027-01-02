/**
 * The level halo: rings around a microphone glyph that swell with the real input
 * level, the way a VU meter's needle moves with the room.
 *
 * This is how a voice session says "I hear you" without putting the user's words
 * on screen (captioning them is opt-in, `captionsShowYou`). Two rings with
 * different gains read as motion rather than as a border changing thickness, and
 * a still, faint ring stays at rest so an open microphone in a quiet room still
 * reads as open.
 *
 * Like `VoiceIndicator`, it reads the level itself: `audio-level` lands ~20 times
 * a second, and the halo is the smallest thing that draws it, so it is the only
 * thing that re-renders at meter rate. Under `prefers-reduced-motion` the rings
 * hold still at rest size. The halo is drawn only while `live`: a ring that moved
 * over a shut microphone would be the one lie this surface must never tell.
 */

import { memo, type ReactNode } from 'react';
import type { Theme } from '../../types';
import { usePrefersReducedMotion } from '../../hooks/utils/usePrefersReducedMotion';
import { selectVoiceAudioLevel, useVoiceSessionStore } from '../../stores/voiceSessionStore';
import { meterFill } from './VoiceIndicator';

/** How far each ring grows past the glyph at full level, as a share of its size. */
const RING_GAINS = [0.45, 0.85] as const;

export interface VoiceLevelHaloProps {
	theme: Theme;
	/** True while the microphone is open and listening. */
	live: boolean;
	/** Diameter of the glyph inside, in px; the rings start at this size. */
	size: number;
	children: ReactNode;
}

export const VoiceLevelHalo = memo(function VoiceLevelHalo({
	theme,
	live,
	size,
	children,
}: VoiceLevelHaloProps) {
	const level = useVoiceSessionStore(selectVoiceAudioLevel);
	const reducedMotion = usePrefersReducedMotion();
	const fill = live && !reducedMotion ? meterFill(level) : 0;

	return (
		<span
			data-testid="voice-level-halo"
			data-live={live ? 'true' : 'false'}
			data-level={fill.toFixed(2)}
			className="relative inline-flex items-center justify-center shrink-0"
			style={{ width: size, height: size }}
		>
			{live &&
				RING_GAINS.map((gain, index) => (
					<span
						key={gain}
						aria-hidden="true"
						className="absolute inset-0 rounded-full pointer-events-none"
						style={{
							border: `${index === 0 ? 2 : 1}px solid ${theme.colors.accent}`,
							opacity: (index === 0 ? 0.35 : 0.2) + 0.55 * fill,
							transform: `scale(${(1 + gain * fill).toFixed(3)})`,
							transition: reducedMotion ? undefined : 'transform 70ms linear, opacity 70ms linear',
						}}
					/>
				))}
			{children}
		</span>
	);
});
