/**
 * What the live captions show, and how they look, as pure functions.
 *
 * Kept out of the component so the rules can be tested without a DOM: which
 * line wins when the user and A Cappella overlap, and how each caption option
 * maps to type and placement.
 */

import { MONO_FALLBACK_STACK } from '../../../shared/fontStack';
import type {
	VoiceCaptionFont,
	VoiceCaptionPosition,
	VoiceCaptionSize,
} from '../../../shared/acappella/ui-prefs';
import type { VoiceSessionProjection } from '../../../shared/acappella/hud-state';

/** Who a caption line belongs to. */
export type VoiceCaptionSpeaker = 'you' | 'assistant';

export interface VoiceCaption {
	speaker: VoiceCaptionSpeaker;
	text: string;
}

/** How long a caption stays after the moment it described is over. */
export const CAPTION_LINGER_MS = 2500;

type CaptionSource = Pick<
	VoiceSessionProjection,
	'state' | 'partialTranscript' | 'utterance' | 'speech'
>;

/** The states between a finished sentence and a reply: the request is being handled. */
const HANDLING_STATES = new Set<CaptionSource['state']>(['transcribing', 'routing', 'dispatching']);

/**
 * The caption for this moment, or null when nothing is being said.
 *
 * A Cappella speaking wins: the point of the captions is to read along with the
 * voice. Then, only when `showYou` is on (`captionsShowYou`, off by default),
 * the user's own words as they are recognised, then the finished request while
 * it is being routed, so the user sees what was heard before anything answers.
 * With it off the level halo around the microphone is the only echo of the
 * user's speech.
 */
export function selectVoiceCaption(
	source: CaptionSource,
	{ showYou }: { showYou: boolean }
): VoiceCaption | null {
	const sentences = source.speech?.sentences ?? [];
	if (source.state === 'speaking' && sentences.length > 0) {
		const text = sentences[sentences.length - 1].trim();
		if (text) return { speaker: 'assistant', text };
	}
	if (!showYou) return null;
	const partial = source.partialTranscript.trim();
	if (partial) return { speaker: 'you', text: partial };
	const utterance = source.utterance?.trim();
	if (utterance && HANDLING_STATES.has(source.state)) return { speaker: 'you', text: utterance };
	return null;
}

/** Caption type size, in pixels. */
export const CAPTION_FONT_SIZES: Record<VoiceCaptionSize, number> = {
	small: 18,
	medium: 24,
	large: 32,
	huge: 44,
};

/** Caption typeface. `interface` follows the app's own font. */
export function captionFontFamily(font: VoiceCaptionFont): string {
	if (font === 'mono') return MONO_FALLBACK_STACK;
	if (font === 'serif') return 'Georgia, "Iowan Old Style", "Times New Roman", serif';
	return 'inherit';
}

/** Where the caption block sits in the window. */
export function captionPlacement(position: VoiceCaptionPosition): {
	top?: string;
	bottom?: string;
	transform: string;
} {
	if (position === 'top') return { top: '10%', transform: 'translateX(-50%)' };
	if (position === 'bottom') return { bottom: '10%', transform: 'translateX(-50%)' };
	return { top: '50%', transform: 'translate(-50%, -50%)' };
}
