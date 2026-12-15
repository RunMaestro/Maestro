/**
 * The voice dock: A Cappella's one always-there control, at the foot of the
 * Left Bar, just above the sidebar collapse button.
 *
 * It is the whole voice surface for everyday use. Off: one press starts the
 * Operator (a Conductor session that drives Maestro and routes work). On: a live
 * state glyph, what the session is bound to, and the same press ends it. The
 * full HUD, with its mode switch, transcript and typed input, is behind the
 * expand control, and a session never opens it on its own unless something is
 * wrong (see `VoiceHud.tsx`).
 *
 * It stays on the collapsed rail too, as a glyph above the expand button. That
 * is not a nicety: a microphone is not like audio playback - silence is not
 * evidence that it stopped - so the one control that says "the floor is open"
 * must be visible in every Left Bar layout. A session opened in another window
 * is that window's, and is not drawn here.
 */

import { memo, useCallback } from 'react';
import { ChevronUp, Maximize2, Mic } from 'lucide-react';
import { isVoiceSessionActive } from '../../../shared/acappella/session-state';
import { VOICE_HUD_STATE_LABELS, voiceHudVisualState } from '../../../shared/acappella/hud-state';
import { wakeWaitLabel } from '../../../shared/acappella/listen-mode';
import { VOICE_CONDUCTOR_HOTKEY_ID } from '../../../shared/global-hotkeys';
import { selectACappellaEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useVoiceSessionStore } from '../../stores/voiceSessionStore';
import { useVoiceUiStore } from '../../stores/voiceUiStore';
import { openVoiceMic } from '../../services/voiceListening';
import type { Shortcut, Theme } from '../../types';
import { shortcutSuffix } from '../ui/ShortcutHint';
import { useOwnsVoiceSession } from './useOwnsVoiceSession';
import { useVoiceScope } from './useVoiceScope';
import { VoiceIndicator } from './VoiceIndicator';

interface VoiceDockProps {
	theme: Theme;
	/** The 64px rail: glyph-only, stacked. */
	collapsed?: boolean;
	shortcuts?: Record<string, Shortcut>;
}

export const VoiceDock = memo(function VoiceDock({
	theme,
	collapsed = false,
	shortcuts,
}: VoiceDockProps) {
	const enabled = useSettingsStore(selectACappellaEnabled);
	const state = useVoiceSessionStore((s) => s.state);
	const listenPaused = useVoiceSessionStore((s) => s.listenPaused);
	const wakeWait = useVoiceSessionStore((s) => s.wakeWait);
	const setDismissed = useVoiceSessionStore((s) => s.setDismissed);
	const minimized = useVoiceUiStore((s) => s.minimized);
	const setMinimized = useVoiceUiStore((s) => s.setMinimized);
	const scope = useVoiceScope(theme);
	const ownsSession = useOwnsVoiceSession();
	const active = isVoiceSessionActive(state);

	const toggleSession = useCallback(() => {
		if (active) {
			void window.maestro.voice.stop().catch(() => undefined);
			return;
		}
		// The front door is the Operator. Through the mic queue, so a press made
		// while another start is settling lands after it, and in the user's
		// listen mode, so push-to-talk never opens hot.
		setDismissed(false);
		void openVoiceMic({ scope: { kind: 'conductor' }, honorListenMode: true });
	}, [active, setDismissed]);

	const hudOpen = active && !minimized;
	const toggleHud = useCallback(() => {
		setDismissed(false);
		setMinimized(hudOpen);
	}, [hudOpen, setDismissed, setMinimized]);

	if (!enabled || (active && !ownsSession)) return null;

	const visualState = active ? voiceHudVisualState(state, listenPaused) : null;
	// Asleep in Wake word mode: the phrase to say, not "Listening".
	const stateLabel = !visualState
		? 'Off'
		: wakeWait && visualState === 'listening'
			? wakeWaitLabel(wakeWait)
			: VOICE_HUD_STATE_LABELS[visualState];
	const hotkey = shortcutSuffix(shortcuts?.[VOICE_CONDUCTOR_HOTKEY_ID]?.keys);
	const toggleTitle = active
		? `A Cappella: ${stateLabel} (${scope.label}). Click to turn voice off.`
		: `Talk to Maestro${hotkey}`;
	const hudTitle = hudOpen ? 'Hide the voice panel' : 'Show the voice panel';

	const glyph = visualState ? (
		<VoiceIndicator theme={theme} state={visualState} size={collapsed ? 18 : 16} />
	) : (
		<Mic className="w-4 h-4" style={{ color: theme.colors.textDim }} />
	);

	if (collapsed) {
		return (
			<div data-testid="voice-dock" className="flex flex-col items-center gap-1 py-1 shrink-0">
				<button
					type="button"
					data-testid="voice-dock-toggle"
					onClick={toggleSession}
					className="flex items-center justify-center w-8 h-8 rounded-full border transition-colors hover:bg-white/5"
					style={{ borderColor: active ? theme.colors.accent : theme.colors.border }}
					title={toggleTitle}
					aria-label={toggleTitle}
					aria-pressed={active}
				>
					{glyph}
				</button>
				{active && (
					<button
						type="button"
						data-testid="voice-dock-expand"
						onClick={toggleHud}
						className="flex items-center justify-center w-6 h-4 rounded transition-colors hover:bg-white/5"
						title={hudTitle}
						aria-label={hudTitle}
						aria-expanded={hudOpen}
					>
						<ChevronUp
							className={`w-3 h-3 transition-transform ${hudOpen ? 'rotate-180' : ''}`}
							style={{ color: theme.colors.textDim }}
						/>
					</button>
				)}
			</div>
		);
	}

	return (
		<div
			data-testid="voice-dock"
			className="px-2 pt-2 flex items-center gap-2 shrink-0"
			style={{ color: theme.colors.textMain }}
		>
			<button
				type="button"
				data-testid="voice-dock-toggle"
				onClick={toggleSession}
				className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 rounded border text-left transition-colors hover:bg-white/5"
				style={{ borderColor: active ? theme.colors.accent : theme.colors.border }}
				title={toggleTitle}
				aria-label={toggleTitle}
				aria-pressed={active}
			>
				<span className="shrink-0 flex items-center justify-center w-5 h-5">{glyph}</span>
				<span className="min-w-0 flex flex-col leading-tight">
					<span className="text-xs font-bold truncate">A Cappella</span>
					<span
						className="text-2xs truncate"
						style={{ color: active ? scope.color : theme.colors.textDim }}
					>
						{active ? `${stateLabel} · ${scope.label}` : `Click to talk${hotkey}`}
					</span>
				</span>
			</button>
			{active && (
				<button
					type="button"
					data-testid="voice-dock-expand"
					onClick={toggleHud}
					className="flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 hover:bg-white/5"
					style={{
						backgroundColor: hudOpen ? theme.colors.accent : undefined,
						color: hudOpen ? theme.colors.accentForeground : theme.colors.textDim,
					}}
					title={hudTitle}
					aria-label={hudTitle}
					aria-expanded={hudOpen}
				>
					<Maximize2 className="w-4 h-4" />
				</button>
			)}
		</div>
	);
});
