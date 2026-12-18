/**
 * The A Cappella UI preferences: what the HUD remembers between runs.
 *
 * Persisted under `ui` inside the same `acappella` settings blob everything else
 * in this feature uses, for the reason given in `useVoiceControls.ts`: A
 * Cappella's configuration is ONE object, and splitting a boolean across
 * `settingsMetadata`, `defaults.ts`, and the settings store would mean four
 * files to keep in step for a value only this feature reads.
 *
 * Pure and shared because the Settings panel writes these, the HUD reads them,
 * and the tests need to widen a half-written blob without a DOM.
 */

import { SWITCHABLE_VOICE_MODES, type SwitchableVoiceMode } from './voice-mode';
import { DEFAULT_VOICE_LISTEN_MODE, asVoiceListenMode, type VoiceListenMode } from './listen-mode';

/** Where the user dragged the HUD, in viewport pixels from the top-left. */
export interface VoiceHudPosition {
	top: number;
	left: number;
}

/**
 * What minimizing does when the user is not the one asking.
 *
 *   - `manual` - the HUD only collapses when the minimize button is pressed.
 *   - `auto-idle` - it also collapses on its own once a turn finishes and the
 *     session goes quiet, and expands again the moment there is something to
 *     show.
 *
 * Never a third option that closes the session: minimize and close are
 * different actions and the whole point of the pair is that one of them does not
 * touch the microphone.
 */
export type VoiceHudMinimizeBehavior = 'manual' | 'auto-idle';

/**
 * Live captions: the words floating over the workspace while you talk and while
 * A Cappella talks back, so a glance confirms what was heard and what is being
 * said without opening the HUD.
 */
export const VOICE_CAPTION_POSITIONS = ['top', 'center', 'bottom'] as const;
export type VoiceCaptionPosition = (typeof VOICE_CAPTION_POSITIONS)[number];

export const VOICE_CAPTION_SIZES = ['small', 'medium', 'large', 'huge'] as const;
export type VoiceCaptionSize = (typeof VOICE_CAPTION_SIZES)[number];

export const VOICE_CAPTION_FONTS = ['interface', 'mono', 'serif'] as const;
export type VoiceCaptionFont = (typeof VOICE_CAPTION_FONTS)[number];

/** Backdrop opacity: 0 is text on the workspace, 1 a solid panel. */
export const MIN_CAPTION_OPACITY = 0;
export const MAX_CAPTION_OPACITY = 1;
export const DEFAULT_CAPTION_OPACITY = 0.7;

function oneOf<T extends string>(values: readonly T[], value: unknown, fallback: T): T {
	return values.includes(value as T) ? (value as T) : fallback;
}

/** A stored caption opacity, clamped into range; anything unreadable is the default. */
export function clampCaptionOpacity(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_CAPTION_OPACITY;
	return Math.min(MAX_CAPTION_OPACITY, Math.max(MIN_CAPTION_OPACITY, value));
}

export interface VoiceUiPrefs {
	/** Whether the live transcript panel is open. Off by default. */
	transcriptVisible: boolean;
	/** Remembered HUD position, or null for the default bottom-right placement. */
	hudPosition: VoiceHudPosition | null;
	minimizeBehavior: VoiceHudMinimizeBehavior;
	/**
	 * Hands-free or push-to-talk, as last chosen with the HUD's hand button.
	 *
	 * Remembered because it is a habit, not a per-conversation choice: someone who
	 * talks in a shared room wants push-to-talk every time, and re-picking it on
	 * every session is a microphone that opens hot before they can.
	 */
	listenMode: VoiceListenMode;
	/** Pause capture while the addressed conversation is working. */
	holdWhileBusy: boolean;
	/**
	 * Mode used by an agent composer's microphone. Explicit scopes stay explicit.
	 * Conductor by default: the Operator, which drives Maestro and routes work.
	 */
	defaultMode: SwitchableVoiceMode;
	/** Whether live captions float over the workspace during a session. */
	captionsEnabled: boolean;
	/**
	 * Whether the captions also show what the USER is saying. Off by default:
	 * the level halo around the microphone is the proof that you are being
	 * heard, and a running echo of your own words across the screen is noise
	 * for someone firing off commands. A Cappella's own replies still caption.
	 */
	captionsShowYou: boolean;
	captionsPosition: VoiceCaptionPosition;
	captionsSize: VoiceCaptionSize;
	captionsFont: VoiceCaptionFont;
	/** Backdrop opacity, {@link MIN_CAPTION_OPACITY} to {@link MAX_CAPTION_OPACITY}. */
	captionsOpacity: number;
}

export const DEFAULT_VOICE_UI_PREFS: VoiceUiPrefs = {
	// Off by default: the HUD is meant to be something you are happy to leave on
	// screen all day, and a scrolling transcript is not that. It is one click
	// away and it remembers the answer.
	transcriptVisible: false,
	hudPosition: null,
	minimizeBehavior: 'manual',
	listenMode: DEFAULT_VOICE_LISTEN_MODE,
	holdWhileBusy: true,
	// The Operator is the front door: one voice that moves around Maestro and
	// sends work where it belongs. Agent and Tab mode are opt-in narrowings.
	defaultMode: 'conductor',
	captionsEnabled: true,
	captionsShowYou: false,
	captionsPosition: 'center',
	captionsSize: 'large',
	captionsFont: 'interface',
	captionsOpacity: DEFAULT_CAPTION_OPACITY,
};

/** A position is only usable if both numbers are real. Half a position is none. */
export function readVoiceHudPosition(value: unknown): VoiceHudPosition | null {
	if (typeof value !== 'object' || value === null) return null;
	const { top, left } = value as Record<string, unknown>;
	if (typeof top !== 'number' || !Number.isFinite(top)) return null;
	if (typeof left !== 'number' || !Number.isFinite(left)) return null;
	return { top, left };
}

/** Widen a stored `ui` object into a complete prefs object. */
export function readVoiceUiPrefs(stored: Record<string, unknown> | undefined): VoiceUiPrefs {
	const raw = stored ?? {};
	return {
		transcriptVisible: raw.transcriptVisible === true,
		hudPosition: readVoiceHudPosition(raw.hudPosition),
		minimizeBehavior: raw.minimizeBehavior === 'auto-idle' ? 'auto-idle' : 'manual',
		listenMode: asVoiceListenMode(raw.listenMode),
		holdWhileBusy: raw.holdWhileBusy !== false,
		defaultMode: oneOf(SWITCHABLE_VOICE_MODES, raw.defaultMode, DEFAULT_VOICE_UI_PREFS.defaultMode),
		captionsEnabled: raw.captionsEnabled !== false,
		captionsShowYou: raw.captionsShowYou === true,
		captionsPosition: oneOf(
			VOICE_CAPTION_POSITIONS,
			raw.captionsPosition,
			DEFAULT_VOICE_UI_PREFS.captionsPosition
		),
		captionsSize: oneOf(VOICE_CAPTION_SIZES, raw.captionsSize, DEFAULT_VOICE_UI_PREFS.captionsSize),
		captionsFont: oneOf(VOICE_CAPTION_FONTS, raw.captionsFont, DEFAULT_VOICE_UI_PREFS.captionsFont),
		captionsOpacity: clampCaptionOpacity(raw.captionsOpacity),
	};
}

// ---------------------------------------------------------------------------
// Placement
// ---------------------------------------------------------------------------

/** Gap from the viewport edge for the default placement. */
export const VOICE_HUD_EDGE_MARGIN = 16;

export interface VoiceHudSize {
	width: number;
	height: number;
}

export interface VoiceHudViewport {
	width: number;
	height: number;
}

/**
 * Pull a position back on screen.
 *
 * Two things make this necessary rather than decorative: a position saved on a
 * second monitor that is no longer attached, and a window the user just made
 * smaller. Either one leaves the HUD entirely outside the viewport, and a
 * floating widget with a live microphone that cannot be seen is the exact
 * failure the close button exists to prevent.
 */
export function clampVoiceHudPosition(
	position: VoiceHudPosition,
	size: VoiceHudSize,
	viewport: VoiceHudViewport
): VoiceHudPosition {
	return {
		left: Math.round(
			Math.min(Math.max(position.left, 0), Math.max(0, viewport.width - size.width))
		),
		top: Math.round(
			Math.min(Math.max(position.top, 0), Math.max(0, viewport.height - size.height))
		),
	};
}

/** Opening placement: bottom-right, inset by the edge margin. */
export function defaultVoiceHudPosition(
	size: VoiceHudSize,
	viewport: VoiceHudViewport
): VoiceHudPosition {
	return clampVoiceHudPosition(
		{
			left: viewport.width - size.width - VOICE_HUD_EDGE_MARGIN,
			top: viewport.height - size.height - VOICE_HUD_EDGE_MARGIN,
		},
		size,
		viewport
	);
}
