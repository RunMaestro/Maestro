import { asThinkingMode, type ThinkingMode } from './types';

/** The settings a new AI tab copies, as stored: either may be missing or legacy. */
export interface NewTabDefaultSettings {
	defaultSaveToHistory?: unknown;
	defaultShowThinking?: unknown;
}

/** The per-tab fields every new AI tab must start with. */
export interface NewTabDefaults {
	saveToHistory: boolean;
	showThinking: ThinkingMode;
}

/**
 * The per-tab fields a new AI tab takes from the user's settings.
 *
 * Both must be written onto the tab: the composer and the synopsis gate read a
 * missing `saveToHistory` as OFF, so a tab literal that omits it silently
 * ignores the user's default. History is on unless the user turned it off, and
 * `defaultShowThinking` may still hold the boolean older builds stored.
 */
export function resolveNewTabDefaults(settings: NewTabDefaultSettings): NewTabDefaults {
	const { defaultSaveToHistory, defaultShowThinking } = settings;
	return {
		saveToHistory: defaultSaveToHistory !== false,
		showThinking:
			asThinkingMode(defaultShowThinking) ?? (defaultShowThinking === true ? 'on' : 'off'),
	};
}
