/**
 * Live voice captions: the words being said, large and floating over the app.
 *
 * With the HUD docked, this is how a voice session reads on screen. While
 * A Cappella answers it shows the sentence being spoken; what the user says is
 * captioned too only with `captionsShowYou` on (off by default, the level halo
 * around the microphone says "heard" without the words). While an agent works on
 * a spoken request, a spinner names that agent, whichever one voice is bound to
 * now. It never takes a click (pointer events off) and screen readers skip it, because the HUD's feed already carries the same
 * words in order.
 *
 * Font, size, backdrop opacity and position come from `acappella.ui.captions*`
 * (Settings, or `maestro-cli settings`). Only the window that owns the session
 * draws them, so a second window never shows another window's conversation.
 */

import { memo, useEffect, useState } from 'react';
import { selectACappellaEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useVoiceSessionStore } from '../../stores/voiceSessionStore';
import { useVoiceUiStore } from '../../stores/voiceUiStore';
import type { Theme } from '../../types';
import { Spinner } from '../ui/Spinner';
import { useOwnsVoiceSession } from './useOwnsVoiceSession';
import {
	CAPTION_FONT_SIZES,
	CAPTION_LINGER_MS,
	CAPTION_THINKING_SCALE,
	captionFontFamily,
	captionPlacement,
	selectVoiceCaption,
	selectVoiceCaptionThinking,
	type VoiceCaption,
} from './voiceCaptionModel';

interface VoiceCaptionsProps {
	theme: Theme;
}

export const VoiceCaptions = memo(function VoiceCaptions({ theme }: VoiceCaptionsProps) {
	const enabled = useSettingsStore(selectACappellaEnabled);
	const ownsSession = useOwnsVoiceSession();
	const captionsEnabled = useVoiceUiStore((s) => s.captionsEnabled);
	const showYou = useVoiceUiStore((s) => s.captionsShowYou);
	const position = useVoiceUiStore((s) => s.captionsPosition);
	const size = useVoiceUiStore((s) => s.captionsSize);
	const font = useVoiceUiStore((s) => s.captionsFont);
	const opacity = useVoiceUiStore((s) => s.captionsOpacity);

	const state = useVoiceSessionStore((s) => s.state);
	const partialTranscript = useVoiceSessionStore((s) => s.partialTranscript);
	const utterance = useVoiceSessionStore((s) => s.utterance);
	const speech = useVoiceSessionStore((s) => s.speech);
	const thinking = useVoiceSessionStore(selectVoiceCaptionThinking);
	const live = selectVoiceCaption({ state, partialTranscript, utterance, speech }, { showYou });
	const liveSpeaker = live?.speaker ?? null;
	const liveText = live?.text ?? null;

	// A caption stays a moment after its moment ends, so the last words of a
	// reply can still be read once the voice stops.
	const [shown, setShown] = useState<VoiceCaption | null>(null);
	useEffect(() => {
		if (liveSpeaker && liveText) {
			setShown({ speaker: liveSpeaker, text: liveText });
			return;
		}
		const timer = setTimeout(() => setShown(null), CAPTION_LINGER_MS);
		return () => clearTimeout(timer);
	}, [liveSpeaker, liveText]);

	if (!enabled || !captionsEnabled || !ownsSession || (!shown && !thinking)) return null;

	const fontSize = CAPTION_FONT_SIZES[size];
	const thinkingSize = Math.round(fontSize * CAPTION_THINKING_SCALE);
	// A real see-through backdrop: the app shows through it, which a color
	// blended against a fixed background could not do.
	const backdrop =
		opacity > 0
			? `color-mix(in srgb, ${theme.colors.bgMain} ${Math.round(opacity * 100)}%, transparent)`
			: null;

	return (
		<div
			aria-hidden
			data-testid="voice-captions"
			data-speaker={shown?.speaker}
			className="fixed z-40 pointer-events-none select-none"
			style={{
				left: '50%',
				...captionPlacement(position),
				maxWidth: 'min(80vw, 1100px)',
			}}
		>
			<div
				className="rounded-2xl px-6 py-3 text-center"
				style={{
					fontFamily: captionFontFamily(font),
					fontSize,
					lineHeight: 1.3,
					fontWeight: shown?.speaker === 'you' ? 500 : 600,
					color: shown?.speaker === 'you' ? theme.colors.textDim : theme.colors.textMain,
					backgroundColor: backdrop ?? 'transparent',
					textShadow: backdrop ? undefined : `0 1px 6px ${theme.colors.bgMain}`,
					boxShadow: backdrop ? '0 8px 32px rgba(0, 0, 0, 0.25)' : undefined,
				}}
			>
				{shown && (
					<div style={{ fontStyle: shown.speaker === 'you' ? 'italic' : 'normal' }}>
						{shown.text}
					</div>
				)}
				{thinking && (
					<div
						data-testid="voice-captions-thinking"
						className="flex items-center justify-center gap-2"
						style={{ fontSize: thinkingSize, fontWeight: 500 }}
					>
						<Spinner size={thinkingSize} color={theme.colors.accent} decorative />
						<span className="truncate">{thinking}</span>
					</div>
				)}
			</div>
		</div>
	);
});
