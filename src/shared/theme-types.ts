/**
 * Shared theme type definitions for Maestro
 *
 * This file contains theme types used across:
 * - Main process (Electron)
 * - Renderer process (Desktop React app)
 * - Web interface (Mobile and Desktop web builds)
 *
 * Keep this file dependency-free to ensure it can be imported anywhere.
 */

/**
 * Available theme identifiers
 */
export type ThemeId =
	| 'dracula'
	| 'monokai'
	| 'github-light'
	| 'solarized-light'
	| 'solarized-dark'
	| 'nord'
	| 'tokyo-night'
	| 'one-light'
	| 'gruvbox-light'
	| 'catppuccin-mocha'
	| 'gruvbox-dark'
	| 'olive-nights'
	| 'indigo-blue'
	| 'maesbro'
	| 'catppuccin-latte'
	| 'ayu-light'
	| 'pedurple'
	| 'maestros-choice'
	| 'maestro-hall'
	| 'dre-synth'
	| 'winamp'
	| 'custom';

/**
 * Theme mode indicating the overall brightness/style
 */
export type ThemeMode = 'light' | 'dark' | 'vibe';

/**
 * Color palette for a theme
 * Each color serves a specific purpose in the UI
 */
export interface ThemeColors {
	/** Main background color for primary content areas */
	bgMain: string;
	/** Sidebar background color */
	bgSidebar: string;
	/** Background for interactive/activity elements */
	bgActivity: string;
	/**
	 * Background for the draggable window title bar (the top strip that holds
	 * the traffic-light buttons and the centered agent title). Optional: when
	 * unset the title bar renders transparent and shows `bgMain` behind it,
	 * which is the historical behavior. Built-in themes set it explicitly to
	 * their `bgMain` so existing themes look unchanged.
	 */
	bgTitleBar?: string;
	/** Border color for dividers and outlines */
	border: string;
	/** Primary text color */
	textMain: string;
	/** Dimmed/secondary text color */
	textDim: string;
	/** Accent color for highlights and interactive elements */
	accent: string;
	/** Dimmed accent (typically with alpha transparency) */
	accentDim: string;
	/** Text color for accent contexts */
	accentText: string;
	/** Text color for use ON accent backgrounds (contrasting color) */
	accentForeground: string;
	/**
	 * Background tint for a cross-agent (@mention) response bubble - a subtle
	 * wash of the theme accent that flags "this reply came from another agent."
	 * Optional: when unset the renderer derives a subtle accent tint via
	 * color-mix, so every theme (custom included) gets a correct tint for free.
	 */
	crossAgentBubbleBg?: string;
	/** Border color for a cross-agent response bubble. Optional; derived from the accent when unset. */
	crossAgentBubbleBorder?: string;
	/**
	 * `@file` / `@agent` mention-chip tokens. Chips appear frequently in dense
	 * input, so these are deliberately subtle: `Bg` a faint tint a touch off the
	 * input background, `Border` a slightly higher-contrast edge, `Text`
	 * contrast-safe against `Bg`. All optional - when unset the renderer derives
	 * them from the accent/border/text tokens via `getMentionChipColors`, so
	 * every theme (custom included) gets legible chips for free.
	 */
	mentionChipBg?: string;
	mentionChipBorder?: string;
	mentionChipText?: string;
	/** Success state color (green tones) */
	success: string;
	/** Warning state color (yellow/orange tones) */
	warning: string;
	/** Error state color (red tones) */
	error: string;
	/**
	 * Text color for use ON success backgrounds. Optional: when unset it is
	 * derived via `getStatusForeground` so every theme clears WCAG AA contrast.
	 * Published as `--success-fg` by `useThemeStyles`.
	 */
	successForeground?: string;
	/**
	 * Text color for use ON warning backgrounds. Optional: derived via
	 * `getStatusForeground` when unset. Published as `--warning-fg`.
	 */
	warningForeground?: string;
	/**
	 * Text color for use ON error backgrounds. Optional: derived via
	 * `getStatusForeground` when unset. Published as `--error-fg`.
	 */
	errorForeground?: string;

	/**
	 * Background for a row or control under the pointer. Optional: when unset
	 * it is DERIVED from the palette (a slight blend of `textMain` into
	 * `bgMain`), so a theme only declares it when the derived wash is wrong for
	 * it. Published as `--bg-hover` by `useThemeStyles`.
	 */
	bgHover?: string;
	/**
	 * Accent for an accent-filled control under the pointer. Optional: derived
	 * by brightening `accent` on dark themes and darkening it on light ones.
	 * Published as `--accent-hover`.
	 */
	accentHover?: string;
	/**
	 * Fill for something floating above the app (a popover, a menu, a hover
	 * card). Optional: derived one step past `bgActivity` toward `textMain`, so
	 * it differs from every base surface (see `getElevatedSurfaceColors` in
	 * `src/renderer/utils/elevatedSurface.ts`). Published as `--surface-elevated`.
	 */
	surfaceElevated?: string;

	/**
	 * ANSI 16-color palette for terminal emulation.
	 * Optional - XTerminal uses theme-appropriate defaults if not provided.
	 */
	ansiBlack?: string;
	ansiRed?: string;
	ansiGreen?: string;
	ansiYellow?: string;
	ansiBlue?: string;
	ansiMagenta?: string;
	ansiCyan?: string;
	ansiWhite?: string;
	ansiBrightBlack?: string;
	ansiBrightRed?: string;
	ansiBrightGreen?: string;
	ansiBrightYellow?: string;
	ansiBrightBlue?: string;
	ansiBrightMagenta?: string;
	ansiBrightCyan?: string;
	ansiBrightWhite?: string;
	/** Selection background color for terminal text selection */
	selection?: string;
}

/**
 * Complete theme definition
 */
export interface Theme {
	/** Unique identifier for the theme */
	id: ThemeId;
	/** Human-readable display name */
	name: string;
	/** Theme mode (light, dark, or vibe) */
	mode: ThemeMode;
	/** Color palette */
	colors: ThemeColors;
}

/**
 * Type guard to check if a string is a valid ThemeId
 */
export function isValidThemeId(id: string): id is ThemeId {
	const validIds: ThemeId[] = [
		'dracula',
		'monokai',
		'github-light',
		'solarized-light',
		'solarized-dark',
		'nord',
		'tokyo-night',
		'one-light',
		'gruvbox-light',
		'catppuccin-mocha',
		'gruvbox-dark',
		'olive-nights',
		'indigo-blue',
		'maesbro',
		'catppuccin-latte',
		'ayu-light',
		'pedurple',
		'maestros-choice',
		'maestro-hall',
		'dre-synth',
		'winamp',
		'custom',
	];
	return validIds.includes(id as ThemeId);
}

/**
 * Themes that shipped once and no longer exist, mapped to what replaces them.
 *
 * A theme id outlives the theme: it is on disk in `activeThemeId` and
 * `customThemeBaseId` for every user who picked it, and it comes back into the
 * app on the next launch. Nothing downstream is defensive about that - the
 * renderer does a bare `THEMES[activeThemeId]` lookup - so a retired id that is
 * merely deleted resolves to `undefined` and the whole UI renders unstyled.
 * Keep the entry here forever; the mapping is what makes the removal safe.
 */
export const RETIRED_THEME_IDS: Record<string, ThemeId> = {
	// Removed 2026-09-07. An homage to a company that no longer exists.
	inquest: 'dracula',
};

/**
 * Normalize a stored theme id to one that exists right now.
 *
 * Use this at every point a theme id enters the app from disk or the wire.
 * Retired ids resolve to their replacement, anything else unrecognized falls
 * back rather than propagating a broken lookup.
 */
export function resolveThemeId(id: unknown, fallback: ThemeId = 'dracula'): ThemeId {
	if (typeof id !== 'string') return fallback;
	if (isValidThemeId(id)) return id;
	return RETIRED_THEME_IDS[id] ?? fallback;
}
