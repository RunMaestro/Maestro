/**
 * The HUD line shown while a finished sentence is held before it is sent.
 *
 * Hold-until-send keeps a request for up to thirty seconds waiting for a send
 * phrase ("go maestro" unless it was changed). Without this line the HUD showed
 * the text and then nothing happened for half a minute, which is
 * indistinguishable from a session that heard you and ignored you. It says what
 * it is waiting for, counts down to the automatic send, and offers the send
 * itself as a button.
 */

import { Send } from 'lucide-react';

import type { Theme } from '../../types';
import { useHeldCountdown, VoiceCountdownBar } from './VoiceCountdown';

export function VoiceHeldNotice({ theme, onSend }: { theme: Theme; onSend?: () => void }) {
	const countdown = useHeldCountdown();
	if (!countdown) return null;
	const { phrase, label, settlesAt } = countdown;

	return (
		<div
			data-testid="voice-hud-held"
			className="flex flex-col gap-1 px-3 py-1.5 text-2xs border-b"
			style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
		>
			<div className="flex items-center gap-2">
				<span className="flex-1">
					{phrase ? <>Say &ldquo;{phrase}&rdquo; to send, or it sends in </> : <>Sends in </>}
					<span className="tabular-nums" style={{ color: theme.colors.textMain }}>
						{label}
					</span>
				</span>
				<VoiceSendNowButton theme={theme} onSend={onSend} />
			</div>
			<VoiceCountdownBar
				settlesAt={settlesAt}
				color={theme.colors.accent}
				trackColor={theme.colors.border}
			/>
		</div>
	);
}

/** Sends the held sentence now, without waiting out the countdown. */
export function VoiceSendNowButton({ theme, onSend }: { theme: Theme; onSend?: () => void }) {
	return (
		<button
			type="button"
			data-testid="voice-hud-send-now"
			onClick={() => {
				if (onSend) onSend();
				else void window.maestro.voice.endUtterance();
			}}
			className="shrink-0 flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs hover:opacity-80 focus:outline-none focus-visible:ring-2"
			style={{ borderColor: theme.colors.accent, color: theme.colors.textMain }}
		>
			<Send className="w-3 h-3" aria-hidden="true" />
			Send now
		</button>
	);
}
