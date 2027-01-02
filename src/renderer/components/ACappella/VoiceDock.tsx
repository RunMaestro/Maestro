/**
 * The voice dock: A Cappella's always-there controls at the foot of the Left Bar.
 *
 * Expanded Left Bar, two pieces:
 *   - `VoiceDockButton`, a square microphone in the footer beside New Agent,
 *     the same shape as the unread bell on the other side. Off: one press starts
 *     the Operator (a Conductor session that drives Maestro and routes work).
 *     On: it carries the live state glyph and the same press ends the session.
 *     While a larger voice surface (the panel below, or the HUD) is on screen it
 *     is a still microphone with no hover card: that surface already says it all.
 *   - `VoiceDock`, a small panel above the footer that exists only while a
 *     session runs, laid out around one centred microphone: the level halo that
 *     swells with your voice (the proof you are heard; your words are captioned
 *     only when asked), the state and what the session is bound to, the
 *     Tab / Agent / Conductor switch, and two corner controls - voice settings and
 *     expand, which brings up the full HUD (the desktop floating widget). The
 *     centre microphone shuts or reopens the floor and keeps the session. An idle
 *     Left Bar spends no room on voice.
 *
 * Collapsed rail: `VoiceDock collapsed` is the glyph toggle plus the HUD control,
 * above the expand button. That is not a nicety: a microphone is not like audio
 * playback - silence is not evidence that it stopped - so the control that says
 * "the floor is open" must be visible in every Left Bar layout. A session opened
 * in another window is that window's, and is drawn in neither piece here.
 */

import { Fragment, memo, useCallback, type ReactNode } from 'react';
import { ChevronUp, Maximize2, Mic, MicOff, Minus, Settings } from 'lucide-react';
import { isVoiceSessionActive } from '../../../shared/acappella/session-state';
import { voiceHudStateLabel, withLiveMark } from '../../../shared/acappella/hud-state';
import { VOICE_LISTEN_MODE_LABELS } from '../../../shared/acappella/listen-mode';
import { VOICE_MODE_LABELS, voiceScopeMode } from '../../../shared/acappella/voice-mode';
import { VOICE_CONDUCTOR_HOTKEY_ID } from '../../../shared/global-hotkeys';
import { selectACappellaEnabled, useSettingsStore } from '../../stores/settingsStore';
import {
	selectVoiceVisualState,
	stopVoiceSession,
	useVoiceSessionStore,
} from '../../stores/voiceSessionStore';
import { useVoiceUiStore } from '../../stores/voiceUiStore';
import { useModalStore } from '../../stores/modalStore';
import { closeVoiceMic, openVoiceMic } from '../../services/voiceListening';
import type { Shortcut, Theme } from '../../types';
import { HoverTooltip } from '../ui/HoverTooltip';
import { shortcutSuffix } from '../ui/ShortcutHint';
import { useOwnsVoiceSession } from './useOwnsVoiceSession';
import { useVoiceScope, useVoiceSentNotice, useVoiceWorkingElsewhere } from './useVoiceScope';
import { VOICE_STATE_GLYPHS, VoiceIndicator } from './VoiceIndicator';
import { CountdownRing } from '../ui/CountdownBar';
import { Spinner } from '../ui/Spinner';
import { VoiceLevelHalo } from './VoiceLevelHalo';
import { VoiceModeSwitch } from './VoiceModeSwitch';

/** The Settings entry voice's own settings open on (Plugins > A Cappella). */
const VOICE_SETTINGS_TARGET = { tab: 'encore', settingId: 'encore-a-cappella' } as const;

/** Wide enough for an agent and tab name on one line; longer ones wrap. */
const TOOLTIP_MAX_WIDTH = 320;

/** What both dock pieces read and do; one source so they cannot disagree. */
function useVoiceDockModel(theme: Theme, shortcuts?: Record<string, Shortcut>) {
	const enabled = useSettingsStore(selectACappellaEnabled);
	const state = useVoiceSessionStore((s) => s.state);
	const sessionVisualState = useVoiceSessionStore(selectVoiceVisualState);
	const micMuted = useVoiceSessionStore((s) => s.micMuted);
	const wakeWait = useVoiceSessionStore((s) => s.wakeWait);
	const dictating = useVoiceSessionStore((s) => s.dictating);
	const liveMode = useVoiceSessionStore((s) => s.liveMode);
	const setDismissed = useVoiceSessionStore((s) => s.setDismissed);
	const minimized = useVoiceUiStore((s) => s.minimized);
	const setMinimized = useVoiceUiStore((s) => s.setMinimized);
	const dockCollapsed = useVoiceUiStore((s) => s.dockCollapsed);
	const setDockCollapsed = useVoiceUiStore((s) => s.setDockCollapsed);
	const listenMode = useVoiceUiStore((s) => s.listenMode);
	const mode = useVoiceSessionStore((s) => voiceScopeMode(s.scope));
	const scope = useVoiceScope(theme);
	const sentNotice = useVoiceSentNotice();
	const workingElsewhere = useVoiceWorkingElsewhere(theme, scope.agentSessionId);
	const ownsSession = useOwnsVoiceSession();
	const active = isVoiceSessionActive(state);

	const toggleSession = useCallback(() => {
		if (active && (!minimized || dockCollapsed)) {
			setMinimized(true);
			return;
		}
		if (active) {
			void stopVoiceSession().catch(() => undefined);
			return;
		}
		// The front door is the Operator. Through the mic queue, so a press made
		// while another start is settling lands after it, and in the user's
		// listen mode, so push-to-talk never opens hot.
		setDismissed(false);
		void openVoiceMic({ scope: { kind: 'conductor' }, honorListenMode: true });
	}, [active, minimized, dockCollapsed, setMinimized, setDismissed]);

	const hudOpen = active && !minimized;
	const toggleHud = useCallback(() => {
		setDismissed(false);
		setMinimized(hudOpen);
	}, [hudOpen, setDismissed, setMinimized]);

	// The user's own switch, never the busy hold: an agent at work must not turn
	// the click that means "mute" into "open".
	const micOn = active && !micMuted;
	const toggleMic = useCallback(() => {
		if (micOn) void closeVoiceMic({ send: false });
		else void openVoiceMic({ hold: false });
	}, [micOn]);
	const openSettings = useCallback(() => {
		useModalStore.getState().openModal('settings', VOICE_SETTINGS_TARGET);
	}, []);

	const visualState = active ? sessionVisualState : null;
	// A shut push-to-talk microphone is only a button that is not held.
	const muted = active && micMuted && listenMode !== 'push-to-talk';
	// Dictating, or asleep in Wake word mode: what speech is for, not "Listening".
	const stateLabel = !visualState
		? 'Off'
		: withLiveMark(voiceHudStateLabel(visualState, { wakeWait, dictating }), liveMode);
	const hotkey = shortcutSuffix(shortcuts?.[VOICE_CONDUCTOR_HOTKEY_ID]?.keys);

	// What the mode is bound to, unless its own name already says it (Conductor).
	const modeLabel = VOICE_MODE_LABELS[mode];
	const boundTo = [scope.label, mode === 'tab' ? scope.tabLabel : null]
		.filter((name) => name && name !== modeLabel)
		.join(' / ');
	const facts: ReadonlyArray<readonly [name: string, value: string]> = [
		['Mode', boundTo ? `${modeLabel} (${boundTo})` : modeLabel],
		['Listen mode', VOICE_LISTEN_MODE_LABELS[listenMode]],
		...(workingElsewhere ? [['Working', workingElsewhere.label] as const] : []),
		...(muted ? [['Microphone', 'Muted'] as const] : []),
	];
	const toggleHint =
		!minimized || dockCollapsed ? 'Click to show voice controls' : 'Click to turn voice off';

	return {
		sentNotice,
		// The panel is one line, so in Tab mode it names the tab: that is what gets the words.
		target: { label: (mode === 'tab' && scope.tabLabel) || scope.label, color: scope.color },
		visible: enabled && (!active || ownsSession),
		active,
		micOn,
		muted,
		visualState,
		stateLabel,
		scope,
		workingElsewhere,
		hudOpen,
		dockCollapsed,
		minimizeDock: () => setDockCollapsed(true),
		toggleSession,
		toggleHud,
		toggleMic,
		openSettings,
		facts,
		toggleHint,
		toggleTitle: active
			? `A Cappella: ${stateLabel}. ${facts.map(([name, value]) => `${name}: ${value}.`).join(' ')} ${toggleHint}.`
			: `A Cappella: talk to Maestro${hotkey}`,
		hudTitle: hudOpen ? 'Hide the full voice panel' : 'Expand to the full voice panel',
		micTitle: micOn ? 'Shut the microphone (the session stays open)' : 'Open the microphone',
	};
}

type VoiceDockModel = ReturnType<typeof useVoiceDockModel>;

/**
 * The on/off microphone's hover card. With the panel minimized this glyph is all
 * there is of a live session, so the card answers what the panel would: who the
 * next sentence goes to, and whether it needs the wake word first.
 */
function DockToggleTooltip({
	theme,
	model,
	quiet,
	children,
}: {
	theme: Theme;
	model: VoiceDockModel;
	/** A larger voice surface is on screen, so this card would only repeat it. */
	quiet: boolean;
	children: ReactNode;
}) {
	const label = model.active ? (
		<div data-testid="voice-dock-tooltip" className="py-0.5 leading-snug">
			<div className="font-semibold">A Cappella: {model.stateLabel}</div>
			<dl className="grid grid-cols-[auto_1fr] gap-x-3 my-1">
				{model.facts.map(([name, value]) => (
					<Fragment key={name}>
						<dt style={{ color: theme.colors.textDim }}>{name}</dt>
						<dd className="min-w-0">{value}</dd>
					</Fragment>
				))}
			</dl>
			<div style={{ color: theme.colors.textDim }}>{model.toggleHint}</div>
		</div>
	) : (
		model.toggleTitle
	);
	return (
		<HoverTooltip
			theme={theme}
			label={label}
			maxWidth={TOOLTIP_MAX_WIDTH}
			suppressed={quiet}
			triggerClassName="inline-flex shrink-0"
		>
			{children}
		</HoverTooltip>
	);
}

/**
 * The state glyph, haloed by the live input level while the microphone is open.
 * A mute stays visible while the glyph shows an agent thinking or speaking.
 */
function DockGlyph({ theme, model, size }: { theme: Theme; model: VoiceDockModel; size: number }) {
	if (!model.visualState) return <Mic className="w-4 h-4" />;
	return (
		<>
			<VoiceLevelHalo theme={theme} live={model.visualState === 'listening'} size={size}>
				<VoiceIndicator theme={theme} state={model.visualState} size={size} />
			</VoiceLevelHalo>
			{model.muted && model.visualState !== 'paused' && (
				<span
					data-testid="voice-dock-muted"
					className="absolute bottom-0.5 right-0.5 flex items-center justify-center w-5 h-5 rounded-full border"
					style={{
						backgroundColor: theme.colors.bgSidebar,
						borderColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					<MicOff className="w-3 h-3" />
				</span>
			)}
		</>
	);
}

/** The microphone at rest, beside a larger voice surface that shows the rest. */
function StillDockGlyph({ theme, model }: { theme: Theme; model: VoiceDockModel }) {
	const Glyph = model.muted ? MicOff : Mic;
	return (
		<Glyph
			data-testid="voice-dock-still"
			className="w-4 h-4"
			style={{ color: model.muted ? undefined : theme.colors.accent }}
		/>
	);
}

/**
 * The send countdown around a dock control: while a finished sentence waits to
 * be sent, a ring drains to the moment it goes, and refills when a sound holds
 * it (`VoiceCountdown.tsx`). Reads only the deadline, so it never ticks.
 */
function HeldSendRing({ theme }: { theme: Theme }) {
	const settlesAt = useVoiceSessionStore((s) => s.heldUtterance?.settlesAt);
	if (settlesAt === undefined) return null;
	return <CountdownRing endsAt={settlesAt} theme={theme} />;
}

/**
 * The footer's glyph: a bare outline icon like every other icon in that row,
 * never a filled disc, and ringed only by the send countdown. The state shows
 * in the glyph and its colour, and the level rings swell around it while the
 * microphone is open.
 */
function OutlineDockGlyph({ theme, model }: { theme: Theme; model: VoiceDockModel }) {
	const state = model.visualState;
	if (!state) return <Mic className="w-4 h-4" />;
	const color =
		state === 'error'
			? theme.colors.error
			: state === 'paused' || state === 'idle-armed'
				? undefined
				: theme.colors.accent;
	const Glyph = VOICE_STATE_GLYPHS[state];
	return (
		<VoiceLevelHalo theme={theme} live={state === 'listening'} size={24}>
			{state === 'thinking' ? (
				<Spinner size={16} color={color} decorative />
			) : (
				<Glyph className="w-4 h-4" style={{ color }} />
			)}
		</VoiceLevelHalo>
	);
}

interface VoiceDockButtonProps {
	theme: Theme;
	shortcuts?: Record<string, Shortcut>;
}

/**
 * The footer microphone of the expanded Left Bar: the on/off switch for voice,
 * sized and shaped like the unread bell so the footer reads as one row.
 */
export const VoiceDockButton = memo(function VoiceDockButton({
	theme,
	shortcuts,
}: VoiceDockButtonProps) {
	const model = useVoiceDockModel(theme, shortcuts);
	if (!model.visible) return null;
	const quiet = model.active && (model.hudOpen || !model.dockCollapsed);
	return (
		<DockToggleTooltip theme={theme} model={model} quiet={quiet}>
			<button
				type="button"
				data-testid="voice-dock-button"
				onClick={model.toggleSession}
				className="relative flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 hover:bg-white/5"
				style={{ color: model.active ? theme.colors.textMain : theme.colors.textDim }}
				aria-label={model.toggleTitle}
				aria-pressed={model.active}
			>
				{quiet ? (
					<StillDockGlyph theme={theme} model={model} />
				) : (
					<>
						<OutlineDockGlyph theme={theme} model={model} />
						<HeldSendRing theme={theme} />
					</>
				)}
			</button>
		</DockToggleTooltip>
	);
});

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
	const model = useVoiceDockModel(theme, shortcuts);
	const { active, hudOpen, target, stateLabel, toggleHud, hudTitle, workingElsewhere } = model;

	if (!model.visible) return null;

	if (collapsed) {
		return (
			<div data-testid="voice-dock" className="flex flex-col items-center gap-1 py-1 shrink-0">
				<DockToggleTooltip theme={theme} model={model} quiet={hudOpen}>
					<button
						type="button"
						data-testid="voice-dock-toggle"
						onClick={model.toggleSession}
						className="relative flex items-center justify-center w-8 h-8 rounded-full border transition-colors hover:bg-white/5"
						style={{
							borderColor: active ? theme.colors.accent : theme.colors.border,
							color: theme.colors.textDim,
						}}
						aria-label={model.toggleTitle}
						aria-pressed={active}
					>
						{hudOpen ? (
							<StillDockGlyph theme={theme} model={model} />
						) : (
							<>
								<DockGlyph theme={theme} model={model} size={18} />
								<HeldSendRing theme={theme} />
							</>
						)}
					</button>
				</DockToggleTooltip>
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

	// Expanded: idle voice lives entirely in the footer's `VoiceDockButton`.
	if (!active || hudOpen || model.dockCollapsed) return null;
	const cornerButton =
		'absolute top-1.5 flex items-center justify-center w-6 h-6 rounded transition-colors hover:bg-white/10';
	return (
		<div data-testid="voice-dock" className="px-2 pt-2 shrink-0">
			<div
				className="relative flex flex-col items-center gap-2 px-2 pt-3 pb-2 rounded-lg border"
				style={{ borderColor: theme.colors.accent, backgroundColor: theme.colors.bgActivity }}
			>
				<button
					type="button"
					data-testid="voice-dock-settings"
					onClick={model.openSettings}
					className={`${cornerButton} left-1.5`}
					style={{ color: theme.colors.textDim }}
					title="Voice settings"
					aria-label="Voice settings"
				>
					<Settings className="w-3.5 h-3.5" />
				</button>
				<button
					type="button"
					data-testid="voice-dock-expand"
					onClick={toggleHud}
					className={`${cornerButton} right-1.5`}
					style={{ color: theme.colors.textDim }}
					title={hudTitle}
					aria-label={hudTitle}
					aria-expanded={hudOpen}
				>
					<Maximize2 className="w-3.5 h-3.5" />
				</button>

				<button
					type="button"
					data-testid="voice-dock-minimize"
					onClick={model.minimizeDock}
					className={`${cornerButton} right-8`}
					style={{ color: theme.colors.textDim }}
					title="Minimize voice controls"
					aria-label="Minimize voice controls"
				>
					<Minus className="w-3.5 h-3.5" />
				</button>

				{/* Room for the halo: its outer ring reaches ~1.85x the glyph. */}
				<button
					type="button"
					data-testid="voice-dock-mic"
					onClick={model.toggleMic}
					className="relative flex items-center justify-center w-16 h-16 rounded-full"
					title={model.micTitle}
					aria-label={model.micTitle}
					aria-pressed={model.micOn}
				>
					<DockGlyph theme={theme} model={model} size={36} />
					<HeldSendRing theme={theme} />
				</button>
				<div
					data-testid="voice-dock-status"
					className="w-full text-center text-xs leading-tight truncate"
					title={`A Cappella: ${stateLabel} (${(workingElsewhere ?? target).label})`}
				>
					<span className="font-bold" style={{ color: theme.colors.textMain }}>
						{stateLabel}
					</span>
					<span style={{ color: theme.colors.textDim }}>{' · '}</span>
					<span style={{ color: (workingElsewhere ?? target).color }}>
						{(workingElsewhere ?? target).label}
					</span>
				</div>
				{/* Another agent has the last request: the next one still goes here. */}
				{workingElsewhere && (
					<div
						data-testid="voice-dock-next"
						className="w-full text-center text-2xs leading-tight truncate"
						style={{ color: theme.colors.textDim }}
						title={`What you say next goes to ${target.label}`}
					>
						Next: <span style={{ color: target.color }}>{target.label}</span>
					</div>
				)}
				{model.sentNotice && (
					<div
						role="status"
						data-testid="voice-dock-sent"
						className="w-full text-center text-2xs leading-tight truncate"
						style={{ color: theme.colors.success }}
					>
						{model.sentNotice}
					</div>
				)}
				<div className="w-full">
					<VoiceModeSwitch theme={theme} framed={false} testId="voice-dock-mode" />
				</div>
			</div>
		</div>
	);
});
