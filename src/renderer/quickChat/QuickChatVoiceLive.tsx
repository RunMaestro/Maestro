/**
 * QuickChatVoiceLive - what the Quick Chat window shows while its microphone is
 * open, drawn where the sent message will land.
 *
 * Three moments, one place:
 *
 *   - **Waiting.** A status line that says the microphone is open and how a
 *     message ends: a pause, counted down where the words will appear.
 *   - **Hearing.** The words as the recogniser hears them, live, in a dashed
 *     bubble (a hypothesis, not yet a message). Sound before any word reads
 *     "Hearing you", so the speaker knows the microphone has them.
 *   - **Holding.** The sentence is finished and waits out the send countdown
 *     (`QUICK_CHAT_SEND_COUNTDOWN_MS`). A bar drains under the words; any sound
 *     the speaker makes stops it and it refills once they are quiet. "Send now"
 *     skips the wait, and a send phrase does too.
 */

import { QUICK_CHAT_SEND_COUNTDOWN_MS } from '../../shared/acappella/quick-chat-scope';
import { VOICE_HUD_STATE_DESCRIPTIONS } from '../../shared/acappella/hud-state';
import { humanizeDuration } from '../../shared/duration';
import { useHeldCountdown, VoiceCountdownBar } from '../components/ACappella/VoiceCountdown';
import { VoiceSendNowButton } from '../components/ACappella/VoiceHeldNotice';
import type { QuickChatVoice } from '../hooks/voice/useQuickChatVoice';
import type { Theme } from '../types';

const HEARING_LINE = 'Hearing you…';
/** How the waiting line says a message ends. */
const PAUSE_HINT = `Pause for ${humanizeDuration(QUICK_CHAT_SEND_COUNTDOWN_MS, { style: 'long' })} to send.`;

export function QuickChatVoiceLive({
	theme,
	voice,
	busy,
}: {
	theme: Theme;
	voice: QuickChatVoice;
	/** The agent is answering: its working line already says what is happening. */
	busy: boolean;
}) {
	const countdown = useHeldCountdown();
	const c = theme.colors;

	if (!voice.partialTranscript) {
		if (busy && !voice.hearing) return null;
		return (
			<div className="text-sm" style={{ color: c.textDim }} data-testid="quick-chat-voice-status">
				{voice.hearing ? (
					HEARING_LINE
				) : (
					<>
						{VOICE_HUD_STATE_DESCRIPTIONS[voice.visualState]}
						{voice.visualState === 'listening' && <> {PAUSE_HINT}</>}
					</>
				)}
			</div>
		);
	}

	return (
		<div className="flex justify-end" data-testid="quick-chat-voice-partial">
			<div
				className="max-w-[85%] flex flex-col gap-2 rounded-2xl px-4 py-2"
				style={{ border: `1px dashed ${countdown ? c.accent : c.border}` }}
			>
				<div className="whitespace-pre-wrap break-words italic" style={{ color: c.textDim }}>
					{voice.partialTranscript}
				</div>
				{countdown ? (
					<div className="flex flex-col gap-1.5" data-testid="quick-chat-voice-countdown">
						<VoiceCountdownBar
							settlesAt={countdown.settlesAt}
							color={c.accent}
							trackColor={c.border}
						/>
						<div className="flex items-center gap-2 text-2xs" style={{ color: c.textDim }}>
							<span className="flex-1">
								Sends in{' '}
								<span className="tabular-nums" style={{ color: c.textMain }}>
									{countdown.label}
								</span>
								{countdown.phrase ? (
									<>. Make a sound to wait, or say &ldquo;{countdown.phrase}&rdquo;.</>
								) : (
									<>. Make a sound to wait.</>
								)}
							</span>
							<VoiceSendNowButton theme={theme} />
						</div>
					</div>
				) : (
					voice.hearing && (
						<div className="text-2xs" style={{ color: c.textDim }}>
							{HEARING_LINE}
						</div>
					)
				)}
			</div>
		</div>
	);
}
