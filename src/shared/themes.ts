/**
 * Shared theme definitions for Maestro
 *
 * This file contains the canonical theme definitions used across:
 * - Main process (Electron / Web server)
 * - Renderer process (Desktop React app)
 * - Web interface (Mobile and Desktop web builds)
 *
 * IMPORTANT: This is the single source of truth for theme colors.
 * Do NOT duplicate theme definitions elsewhere.
 *
 * DOWNSTREAM CONTRACT: RunMaestro.ai generates its theme picker from this file.
 * The website checks out RunMaestro/Maestro in CI (and on a daily cron) and fails
 * its build if its generated palette drifts from this one. Renaming this file,
 * moving the THEMES export, or changing its shape will turn that repo red without
 * any signal here, so treat the export surface as public API. The website layers
 * on one extra token (accentSecondary) that has no counterpart in ThemeColors;
 * it is deliberately website-only and must NOT be added here.
 */

import type { Theme, ThemeId, ThemeColors } from './theme-types';

// ============================================================================
// ANSI 16-color palettes for terminal emulation
// Shared palette objects are spread into each theme's colors.
// ============================================================================

type AnsiPalette = Pick<
	ThemeColors,
	| 'ansiBlack'
	| 'ansiRed'
	| 'ansiGreen'
	| 'ansiYellow'
	| 'ansiBlue'
	| 'ansiMagenta'
	| 'ansiCyan'
	| 'ansiWhite'
	| 'ansiBrightBlack'
	| 'ansiBrightRed'
	| 'ansiBrightGreen'
	| 'ansiBrightYellow'
	| 'ansiBrightBlue'
	| 'ansiBrightMagenta'
	| 'ansiBrightCyan'
	| 'ansiBrightWhite'
	| 'selection'
>;

/** Official Dracula terminal palette */
const draculaAnsi: AnsiPalette = {
	ansiBlack: '#21222c',
	ansiRed: '#ff5555',
	ansiGreen: '#50fa7b',
	ansiYellow: '#f1fa8c',
	ansiBlue: '#6272a4',
	ansiMagenta: '#ff79c6',
	ansiCyan: '#8be9fd',
	ansiWhite: '#f8f8f2',
	ansiBrightBlack: '#6272a4',
	ansiBrightRed: '#ff6e6e',
	ansiBrightGreen: '#69ff94',
	ansiBrightYellow: '#ffffa5',
	ansiBrightBlue: '#d6acff',
	ansiBrightMagenta: '#ff92df',
	ansiBrightCyan: '#a4ffff',
	ansiBrightWhite: '#ffffff',
	selection: 'rgba(189, 147, 249, 0.3)',
};

/** Monokai Pro terminal palette */
const monokaiAnsi: AnsiPalette = {
	ansiBlack: '#272822',
	ansiRed: '#f92672',
	ansiGreen: '#a6e22e',
	ansiYellow: '#f4bf75',
	ansiBlue: '#66d9e8',
	ansiMagenta: '#ae81ff',
	ansiCyan: '#a1efe4',
	ansiWhite: '#f8f8f2',
	ansiBrightBlack: '#75715e',
	ansiBrightRed: '#f92672',
	ansiBrightGreen: '#a6e22e',
	ansiBrightYellow: '#f4bf75',
	ansiBrightBlue: '#66d9e8',
	ansiBrightMagenta: '#ae81ff',
	ansiBrightCyan: '#a1efe4',
	ansiBrightWhite: '#f9f8f5',
	selection: 'rgba(253, 151, 31, 0.3)',
};

/** Official Nord terminal palette */
const nordAnsi: AnsiPalette = {
	ansiBlack: '#3b4252',
	ansiRed: '#bf616a',
	ansiGreen: '#a3be8c',
	ansiYellow: '#ebcb8b',
	ansiBlue: '#81a1c1',
	ansiMagenta: '#b48ead',
	ansiCyan: '#88c0d0',
	ansiWhite: '#e5e9f0',
	ansiBrightBlack: '#4c566a',
	ansiBrightRed: '#bf616a',
	ansiBrightGreen: '#a3be8c',
	ansiBrightYellow: '#ebcb8b',
	ansiBrightBlue: '#81a1c1',
	ansiBrightMagenta: '#b48ead',
	ansiBrightCyan: '#8fbcbb',
	ansiBrightWhite: '#eceff4',
	selection: 'rgba(136, 192, 208, 0.3)',
};

/** Official Tokyo Night terminal palette */
const tokyoNightAnsi: AnsiPalette = {
	ansiBlack: '#15161e',
	ansiRed: '#f7768e',
	ansiGreen: '#9ece6a',
	ansiYellow: '#e0af68',
	ansiBlue: '#7aa2f7',
	ansiMagenta: '#bb9af7',
	ansiCyan: '#7dcfff',
	ansiWhite: '#a9b1d6',
	ansiBrightBlack: '#414868',
	ansiBrightRed: '#f7768e',
	ansiBrightGreen: '#9ece6a',
	ansiBrightYellow: '#e0af68',
	ansiBrightBlue: '#7aa2f7',
	ansiBrightMagenta: '#bb9af7',
	ansiBrightCyan: '#7dcfff',
	ansiBrightWhite: '#c0caf5',
	selection: 'rgba(122, 162, 247, 0.3)',
};

/** Official Catppuccin Mocha terminal palette */
const catppuccinMochaAnsi: AnsiPalette = {
	ansiBlack: '#45475a',
	ansiRed: '#f38ba8',
	ansiGreen: '#a6e3a1',
	ansiYellow: '#f9e2af',
	ansiBlue: '#89b4fa',
	ansiMagenta: '#f5c2e7',
	ansiCyan: '#94e2d5',
	ansiWhite: '#bac2de',
	ansiBrightBlack: '#585b70',
	ansiBrightRed: '#f38ba8',
	ansiBrightGreen: '#a6e3a1',
	ansiBrightYellow: '#f9e2af',
	ansiBrightBlue: '#89b4fa',
	ansiBrightMagenta: '#f5c2e7',
	ansiBrightCyan: '#94e2d5',
	ansiBrightWhite: '#a6adc8',
	selection: 'rgba(148, 226, 213, 0.3)',
};

/** Official Gruvbox Dark terminal palette */
const gruvboxDarkAnsi: AnsiPalette = {
	ansiBlack: '#282828',
	ansiRed: '#cc241d',
	ansiGreen: '#98971a',
	ansiYellow: '#d79921',
	ansiBlue: '#458588',
	ansiMagenta: '#b16286',
	ansiCyan: '#689d6a',
	ansiWhite: '#a89984',
	ansiBrightBlack: '#928374',
	ansiBrightRed: '#fb4934',
	ansiBrightGreen: '#b8bb26',
	ansiBrightYellow: '#fabd2f',
	ansiBrightBlue: '#83a598',
	ansiBrightMagenta: '#d3869b',
	ansiBrightCyan: '#8ec07c',
	ansiBrightWhite: '#ebdbb2',
	selection: 'rgba(131, 165, 152, 0.3)',
};

/** GitHub Light terminal palette (derived from GitHub's color system) */
const githubLightAnsi: AnsiPalette = {
	ansiBlack: '#24292e',
	ansiRed: '#d73a49',
	ansiGreen: '#22863a',
	ansiYellow: '#b08800',
	ansiBlue: '#0366d6',
	ansiMagenta: '#6f42c1',
	ansiCyan: '#0077aa',
	ansiWhite: '#6a737d',
	ansiBrightBlack: '#586069',
	ansiBrightRed: '#cb2431',
	ansiBrightGreen: '#28a745',
	ansiBrightYellow: '#dbab09',
	ansiBrightBlue: '#2188ff',
	ansiBrightMagenta: '#8a63d2',
	ansiBrightCyan: '#0599af',
	ansiBrightWhite: '#2f363d',
	selection: 'rgba(9, 105, 218, 0.2)',
};

/** Official Solarized Light terminal palette */
const solarizedLightAnsi: AnsiPalette = {
	ansiBlack: '#073642',
	ansiRed: '#dc322f',
	ansiGreen: '#859900',
	ansiYellow: '#b58900',
	ansiBlue: '#268bd2',
	ansiMagenta: '#d33682',
	ansiCyan: '#2aa198',
	ansiWhite: '#eee8d5',
	ansiBrightBlack: '#002b36',
	ansiBrightRed: '#cb4b16',
	ansiBrightGreen: '#586e75',
	ansiBrightYellow: '#657b83',
	ansiBrightBlue: '#839496',
	ansiBrightMagenta: '#6c71c4',
	ansiBrightCyan: '#93a1a1',
	ansiBrightWhite: '#fdf6e3',
	selection: 'rgba(42, 161, 152, 0.2)',
};

/** Atom One Light terminal palette */
const oneLightAnsi: AnsiPalette = {
	ansiBlack: '#383a42',
	ansiRed: '#e45649',
	ansiGreen: '#50a14f',
	ansiYellow: '#c18401',
	ansiBlue: '#0184bc',
	ansiMagenta: '#a626a4',
	ansiCyan: '#0997b3',
	ansiWhite: '#fafafa',
	ansiBrightBlack: '#4f525e',
	ansiBrightRed: '#e45649',
	ansiBrightGreen: '#50a14f',
	ansiBrightYellow: '#c18401',
	ansiBrightBlue: '#0184bc',
	ansiBrightMagenta: '#a626a4',
	ansiBrightCyan: '#0997b3',
	ansiBrightWhite: '#ffffff',
	selection: 'rgba(166, 38, 164, 0.2)',
};

/** Official Gruvbox Light terminal palette */
const gruvboxLightAnsi: AnsiPalette = {
	ansiBlack: '#fbf1c7',
	ansiRed: '#cc241d',
	ansiGreen: '#98971a',
	ansiYellow: '#d79921',
	ansiBlue: '#458588',
	ansiMagenta: '#b16286',
	ansiCyan: '#689d6a',
	ansiWhite: '#7c6f64',
	ansiBrightBlack: '#928374',
	ansiBrightRed: '#9d0006',
	ansiBrightGreen: '#79740e',
	ansiBrightYellow: '#b57614',
	ansiBrightBlue: '#076678',
	ansiBrightMagenta: '#8f3f71',
	ansiBrightCyan: '#427b58',
	ansiBrightWhite: '#3c3836',
	selection: 'rgba(69, 133, 136, 0.2)',
};

/** Official Catppuccin Latte terminal palette */
const catppuccinLatteAnsi: AnsiPalette = {
	ansiBlack: '#5c5f77',
	ansiRed: '#d20f39',
	ansiGreen: '#40a02b',
	ansiYellow: '#df8e1d',
	ansiBlue: '#1e66f5',
	ansiMagenta: '#ea76cb',
	ansiCyan: '#179299',
	ansiWhite: '#acb0be',
	ansiBrightBlack: '#6c6f85',
	ansiBrightRed: '#d20f39',
	ansiBrightGreen: '#40a02b',
	ansiBrightYellow: '#df8e1d',
	ansiBrightBlue: '#1e66f5',
	ansiBrightMagenta: '#ea76cb',
	ansiBrightCyan: '#179299',
	ansiBrightWhite: '#bcc0cc',
	selection: 'rgba(136, 57, 239, 0.2)',
};

/** Ayu Light terminal palette (derived from Ayu color system) */
const ayuLightAnsi: AnsiPalette = {
	ansiBlack: '#5c6166',
	ansiRed: '#f07171',
	ansiGreen: '#86b300',
	ansiYellow: '#f2ae49',
	ansiBlue: '#399ee6',
	ansiMagenta: '#a37acc',
	ansiCyan: '#4cbf99',
	ansiWhite: '#8a9199',
	ansiBrightBlack: '#828c99',
	ansiBrightRed: '#ff7383',
	ansiBrightGreen: '#99c600',
	ansiBrightYellow: '#ffb454',
	ansiBrightBlue: '#56b8f5',
	ansiBrightMagenta: '#bb8dde',
	ansiBrightCyan: '#5fd1ac',
	ansiBrightWhite: '#959fa8',
	selection: 'rgba(85, 180, 212, 0.2)',
};

/**
 * Pedurple (vibe) - neutral ANSI palette, purple only in the magenta slots.
 *
 * The original palette tinted EVERY slot purple, which is why terminal output
 * read as one wash of violet and the brand color had nothing to pop against.
 * Purple is the accent here, not the medium: the greens, yellows, blues, and
 * greys are ordinary, so `#9146ff` is the loudest thing on the screen.
 */
const pedurpleAnsi: AnsiPalette = {
	ansiBlack: '#1f1f26',
	ansiRed: '#ff5c6a',
	ansiGreen: '#3ecf8e',
	ansiYellow: '#f5b642',
	ansiBlue: '#7c9cff',
	ansiMagenta: '#9146ff',
	ansiCyan: '#4fd1e0',
	ansiWhite: '#dedce6',
	ansiBrightBlack: '#5a5868',
	ansiBrightRed: '#ff7a86',
	ansiBrightGreen: '#6fe3aa',
	ansiBrightYellow: '#ffc966',
	ansiBrightBlue: '#9db6ff',
	ansiBrightMagenta: '#b07cff',
	ansiBrightCyan: '#7fe0ec',
	ansiBrightWhite: '#f7f6fa',
	selection: 'rgba(145, 70, 255, 0.30)',
};

/** Maestro's Choice (vibe) - gold/dark ANSI palette */
const maestrosChoiceAnsi: AnsiPalette = {
	ansiBlack: '#1a1a24',
	ansiRed: '#e05070',
	ansiGreen: '#66d9a0',
	ansiYellow: '#f4c430',
	ansiBlue: '#5f9ea0',
	ansiMagenta: '#b48ead',
	ansiCyan: '#66d9a0',
	ansiWhite: '#a8a0a0',
	ansiBrightBlack: '#3a3a5a',
	ansiBrightRed: '#f06080',
	ansiBrightGreen: '#80e9b4',
	ansiBrightYellow: '#ffd54f',
	ansiBrightBlue: '#79c8c8',
	ansiBrightMagenta: '#c8a4c4',
	ansiBrightCyan: '#80e9b4',
	ansiBrightWhite: '#fff8e8',
	selection: 'rgba(244, 196, 48, 0.3)',
};

/**
 * Maestro Hall (vibe) - the house palette: velvet, gilt and footlights.
 *
 * Gold is the yellow slot and purple carries magenta and blue, so the theatre
 * colors come through in a terminal. Red stays a clear rose and green a clear
 * mint, so an error or a pass never reads as part of the decor.
 */
const maestroHallAnsi: AnsiPalette = {
	ansiBlack: '#1b0f27',
	ansiRed: '#ff5a7a',
	ansiGreen: '#6fd39e',
	ansiYellow: '#d8ac4a',
	ansiBlue: '#8f7cff',
	ansiMagenta: '#b26bff',
	ansiCyan: '#6cc9c9',
	ansiWhite: '#d9ccb6',
	ansiBrightBlack: '#5e4a6e',
	ansiBrightRed: '#ff7f96',
	ansiBrightGreen: '#94e4b9',
	ansiBrightYellow: '#ecc66a',
	ansiBrightBlue: '#b0a3ff',
	ansiBrightMagenta: '#cd9bff',
	ansiBrightCyan: '#94dede',
	ansiBrightWhite: '#f5ead6',
	selection: 'rgba(178, 107, 255, 0.32)',
};

/** Dre Synth (vibe) - cyberpunk/neon ANSI palette */
const dreSynthAnsi: AnsiPalette = {
	ansiBlack: '#0d0221',
	ansiRed: '#ff2a6d',
	ansiGreen: '#00ffcc',
	ansiYellow: '#f5e642',
	ansiBlue: '#0550ff',
	ansiMagenta: '#d300c5',
	ansiCyan: '#00d4ff',
	ansiWhite: '#60e0d0',
	ansiBrightBlack: '#150530',
	ansiBrightRed: '#ff5588',
	ansiBrightGreen: '#40ffdd',
	ansiBrightYellow: '#fff870',
	ansiBrightBlue: '#5588ff',
	ansiBrightMagenta: '#ff44ee',
	ansiBrightCyan: '#40eeff',
	ansiBrightWhite: '#f0e6ff',
	selection: 'rgba(0, 255, 204, 0.3)',
};

/** Winamp (vibe) - retro media player ANSI palette */
const winampAnsi: AnsiPalette = {
	ansiBlack: '#1a1a1a',
	ansiRed: '#ff5555',
	ansiGreen: '#00e000',
	ansiYellow: '#ffff00',
	ansiBlue: '#4a4a4a',
	ansiMagenta: '#ff8924',
	ansiCyan: '#8a8a62',
	ansiWhite: '#cccccc',
	ansiBrightBlack: '#3a3a3a',
	ansiBrightRed: '#ff6666',
	ansiBrightGreen: '#33ff33',
	ansiBrightYellow: '#ffff55',
	ansiBrightBlue: '#666666',
	ansiBrightMagenta: '#ffaa55',
	ansiBrightCyan: '#aaaa77',
	ansiBrightWhite: '#ffffff',
	selection: 'rgba(255, 137, 36, 0.3)',
};

/** Maesbro (vibe) - warm espresso ANSI palette */
const maesbroAnsi: AnsiPalette = {
	ansiBlack: '#573b30',
	ansiRed: '#f0705f',
	ansiGreen: '#8bcb7a',
	ansiYellow: '#f2c25a',
	ansiBlue: '#7fb0e0',
	ansiMagenta: '#d49bd0',
	ansiCyan: '#6cc7c0',
	ansiWhite: '#f3e6da',
	ansiBrightBlack: '#bca394',
	ansiBrightRed: '#f79486',
	ansiBrightGreen: '#a8db98',
	ansiBrightYellow: '#f7d47f',
	ansiBrightBlue: '#9fc6ee',
	ansiBrightMagenta: '#e3b4df',
	ansiBrightCyan: '#8fd9d2',
	ansiBrightWhite: '#fff6ec',
	selection: 'rgba(238, 139, 94, 0.28)',
};

export const THEMES: Record<ThemeId, Theme> = {
	// Dark themes
	dracula: {
		id: 'dracula',
		name: 'Dracula',
		mode: 'dark',
		colors: {
			bgMain: '#282a36',
			bgTitleBar: '#282a36',
			bgSidebar: '#21222c',
			bgActivity: '#343746',
			border: '#44475a',
			textMain: '#f8f8f2',
			textDim: '#6272a4',
			accent: '#bd93f9',
			accentDim: 'rgba(189, 147, 249, 0.2)',
			accentText: '#ff79c6',
			accentForeground: '#282a36',
			success: '#50fa7b',
			warning: '#ffb86c',
			error: '#ff5555',
			...draculaAnsi,
		},
	},
	monokai: {
		id: 'monokai',
		name: 'Monokai',
		mode: 'dark',
		colors: {
			bgMain: '#272822',
			bgTitleBar: '#272822',
			bgSidebar: '#1e1f1c',
			bgActivity: '#3e3d32',
			border: '#49483e',
			textMain: '#f8f8f2',
			textDim: '#8f908a',
			accent: '#fd971f',
			accentDim: 'rgba(253, 151, 31, 0.2)',
			accentText: '#fdbf6f',
			accentForeground: '#1e1f1c',
			success: '#a6e22e',
			warning: '#e6db74',
			error: '#f92672',
			...monokaiAnsi,
		},
	},
	nord: {
		id: 'nord',
		name: 'Nord',
		mode: 'dark',
		colors: {
			bgMain: '#2e3440',
			bgTitleBar: '#2e3440',
			bgSidebar: '#3b4252',
			bgActivity: '#434c5e',
			border: '#4c566a',
			textMain: '#eceff4',
			textDim: '#d8dee9',
			accent: '#88c0d0',
			accentDim: 'rgba(136, 192, 208, 0.2)',
			accentText: '#8fbcbb',
			accentForeground: '#2e3440',
			success: '#a3be8c',
			warning: '#ebcb8b',
			error: '#bf616a',
			...nordAnsi,
		},
	},
	'tokyo-night': {
		id: 'tokyo-night',
		name: 'Tokyo Night',
		mode: 'dark',
		colors: {
			bgMain: '#1a1b26',
			bgTitleBar: '#1a1b26',
			bgSidebar: '#16161e',
			bgActivity: '#24283b',
			border: '#414868',
			textMain: '#c0caf5',
			textDim: '#9aa5ce',
			accent: '#7aa2f7',
			accentDim: 'rgba(122, 162, 247, 0.2)',
			accentText: '#7dcfff',
			accentForeground: '#1a1b26',
			success: '#9ece6a',
			warning: '#e0af68',
			error: '#f7768e',
			...tokyoNightAnsi,
		},
	},
	'catppuccin-mocha': {
		id: 'catppuccin-mocha',
		name: 'Catppuccin Mocha',
		mode: 'dark',
		colors: {
			bgMain: '#1e1e2e',
			bgTitleBar: '#1e1e2e',
			bgSidebar: '#181825',
			bgActivity: '#313244',
			border: '#45475a',
			textMain: '#cdd6f4',
			textDim: '#a6adc8',
			accent: '#94e2d5',
			accentDim: 'rgba(148, 226, 213, 0.2)',
			accentText: '#f5e0dc',
			accentForeground: '#1e1e2e',
			success: '#a6e3a1',
			warning: '#fab387',
			error: '#f38ba8',
			...catppuccinMochaAnsi,
		},
	},
	'gruvbox-dark': {
		id: 'gruvbox-dark',
		name: 'Gruvbox Dark',
		mode: 'dark',
		colors: {
			bgMain: '#282828',
			bgTitleBar: '#282828',
			bgSidebar: '#1d2021',
			bgActivity: '#3c3836',
			border: '#504945',
			textMain: '#ebdbb2',
			textDim: '#a89984',
			accent: '#83a598',
			accentDim: 'rgba(131, 165, 152, 0.2)',
			accentText: '#8ec07c',
			accentForeground: '#1d2021',
			success: '#b8bb26',
			warning: '#fabd2f',
			error: '#fb4934',
			...gruvboxDarkAnsi,
		},
	},
	'solarized-dark': {
		id: 'solarized-dark',
		name: 'Solarized Dark',
		mode: 'dark',
		colors: {
			bgMain: '#002b36',
			bgTitleBar: '#002b36',
			bgSidebar: '#073642',
			bgActivity: '#0a4050',
			border: '#2f4f56',
			textMain: '#93a1a1',
			textDim: '#657b83',
			accent: '#268bd2',
			accentDim: 'rgba(38, 139, 210, 0.2)',
			accentText: '#5fddd5',
			accentForeground: '#002b36',
			success: '#859900',
			warning: '#b58900',
			error: '#dc322f',
		},
	},
	'olive-nights': {
		id: 'olive-nights',
		name: 'Olive Nights',
		mode: 'dark',
		colors: {
			bgMain: '#0a0b0a',
			bgTitleBar: '#0a0b0a',
			bgSidebar: '#0a0a0a',
			bgActivity: '#111311',
			border: '#0f0f0f',
			textMain: '#f2ebc0',
			textDim: '#cec8ba',
			accent: '#5b675b',
			accentDim: 'rgba(31, 43, 31, 1)',
			accentText: '#ffffff',
			accentForeground: '#fcfcfc',
			success: '#bed78e',
			warning: '#d0a795',
			error: '#ff5555',
		},
	},
	'indigo-blue': {
		id: 'indigo-blue',
		name: 'Indigo Blue',
		mode: 'dark',
		colors: {
			bgMain: '#010204',
			bgTitleBar: '#010204',
			bgSidebar: '#020203',
			bgActivity: '#030507',
			border: '#06070a',
			textMain: '#f2ebc0',
			textDim: '#c7c2b3',
			accent: '#1f2f63',
			accentDim: 'rgba(14, 22, 46, 1)',
			accentText: '#a9b8df',
			accentForeground: '#ffffff',
			success: '#a5b0ca',
			warning: '#d0a795',
			error: '#ff5555',
		},
	},
	// Light themes
	'github-light': {
		id: 'github-light',
		name: 'GitHub',
		mode: 'light',
		colors: {
			bgMain: '#ffffff',
			bgTitleBar: '#ffffff',
			bgSidebar: '#f6f8fa',
			bgActivity: '#eff2f5',
			border: '#d0d7de',
			textMain: '#24292f',
			textDim: '#57606a',
			accent: '#0969da',
			accentDim: 'rgba(9, 105, 218, 0.1)',
			accentText: '#0969da',
			accentForeground: '#ffffff',
			success: '#1a7f37',
			warning: '#9a6700',
			error: '#cf222e',
			...githubLightAnsi,
		},
	},
	'solarized-light': {
		id: 'solarized-light',
		name: 'Solarized',
		mode: 'light',
		colors: {
			bgMain: '#fdf6e3',
			bgTitleBar: '#fdf6e3',
			bgSidebar: '#eee8d5',
			bgActivity: '#e6dfc8',
			border: '#d3cbb7',
			// Solarized base02. The previous #5f737b sat at 4.61:1, which left dimmed
			// secondary text below the 3:1 floor no matter how light the dimming.
			textMain: '#073642',
			textDim: '#606969',
			accent: '#207c76',
			accentDim: 'rgba(32, 124, 118, 0.1)',
			accentText: '#207c76',
			accentForeground: '#fdf6e3',
			success: '#687700',
			warning: '#8d6a00',
			error: '#d3302d',
			...solarizedLightAnsi,
		},
	},
	'one-light': {
		id: 'one-light',
		name: 'One Light',
		mode: 'light',
		colors: {
			bgMain: '#fafafa',
			bgTitleBar: '#fafafa',
			bgSidebar: '#eaeaeb',
			bgActivity: '#dbdbdc',
			border: '#c8c8c9',
			textMain: '#383a42',
			textDim: '#666873',
			accent: '#a626a4',
			accentDim: 'rgba(166, 38, 164, 0.1)',
			accentText: '#0079ad',
			accentForeground: '#ffffff',
			success: '#3f803f',
			warning: '#996800',
			error: '#c4493e',
			...oneLightAnsi,
		},
	},
	'gruvbox-light': {
		id: 'gruvbox-light',
		name: 'Gruvbox Light',
		mode: 'light',
		colors: {
			bgMain: '#fbf1c7',
			bgTitleBar: '#fbf1c7',
			bgSidebar: '#ebdbb2',
			bgActivity: '#d5c4a1',
			border: '#bdae93',
			textMain: '#3c3836',
			textDim: '#695d55',
			accent: '#3d7578',
			accentDim: 'rgba(61, 117, 120, 0.1)',
			accentText: '#076678',
			accentForeground: '#fbf1c7',
			success: '#707013',
			warning: '#8e6515',
			error: '#cc241d',
			...gruvboxLightAnsi,
		},
	},
	'catppuccin-latte': {
		id: 'catppuccin-latte',
		name: 'Catppuccin Latte',
		mode: 'light',
		colors: {
			bgMain: '#eff1f5',
			bgTitleBar: '#eff1f5',
			bgSidebar: '#e6e9ef',
			bgActivity: '#dce0e8',
			border: '#acb0be',
			textMain: '#4c4f69',
			textDim: '#65667c',
			accent: '#8839ef',
			accentDim: 'rgba(136, 57, 239, 0.12)',
			accentText: '#a0508b',
			accentForeground: '#ffffff',
			success: '#317c21',
			warning: '#b94908',
			error: '#d20f39',
			...catppuccinLatteAnsi,
		},
	},
	'ayu-light': {
		id: 'ayu-light',
		name: 'Ayu Light',
		mode: 'light',
		colors: {
			bgMain: '#fafafa',
			bgTitleBar: '#fafafa',
			bgSidebar: '#f3f4f5',
			bgActivity: '#e7e8e9',
			border: '#d9d9d9',
			textMain: '#5c6166',
			textDim: '#686f79',
			accent: '#3a7a90',
			accentDim: 'rgba(58, 122, 144, 0.1)',
			accentText: '#2b77ae',
			accentForeground: '#1a1a1a',
			success: '#5d7c00',
			warning: '#946a2c',
			error: '#b45555',
			...ayuLightAnsi,
		},
	},
	// Vibe themes
	pedurple: {
		id: 'pedurple',
		name: 'Pedurple',
		mode: 'vibe',
		// Slate base, true-Pedurple accent. `#9146FF` IS the Pedurple color, and
		// the theme that carried the name never used it: the accent was hot pink
		// and every surface was purple-tinted, so the brand hue had nowhere to
		// land. The surfaces are neutral grey now and `bgActivity` is the one
		// place a purple hint survives, on the card fill where it reads as depth
		// rather than as a wash.
		colors: {
			bgMain: '#1f1f26',
			bgTitleBar: '#1a1a20',
			bgSidebar: '#1a1a20',
			bgActivity: '#2b2735',
			border: '#3a3a46',
			textMain: '#f4f3f7',
			textDim: '#a09dab',
			accent: '#9146ff',
			accentDim: 'rgba(145, 70, 255, 0.22)',
			accentText: '#b07cff',
			accentForeground: '#ffffff',
			success: '#3ecf8e',
			warning: '#f5b642',
			error: '#ff5c6a',
			...pedurpleAnsi,
		},
	},
	'maestros-choice': {
		id: 'maestros-choice',
		name: "Maestro's Choice",
		mode: 'vibe',
		colors: {
			bgMain: '#1a1a24',
			bgTitleBar: '#1a1a24',
			bgSidebar: '#141420',
			bgActivity: '#24243a',
			border: '#3a3a5a',
			textMain: '#fff8e8',
			textDim: '#a8a0a0',
			accent: '#f4c430',
			accentDim: 'rgba(244, 196, 48, 0.25)',
			accentText: '#ffd54f',
			accentForeground: '#1a1a24',
			success: '#66d9a0',
			warning: '#f4c430',
			error: '#e05070',
			...maestrosChoiceAnsi,
		},
	},
	// The house palette of the theatre pieces (the gilt frame, the portraits,
	// the curtains): deep velvet surfaces, a gilt border, cream text, gold for
	// the accent and purple as the second voice (selection, the cross-agent
	// bubble, mention chips). Pedurple is slate with a purple accent and
	// Maestro's Choice is midnight blue with gold; this one is purple through
	// to the walls. Contrast is pinned in themes.test.ts.
	'maestro-hall': {
		id: 'maestro-hall',
		name: 'Maestro Hall',
		mode: 'vibe',
		colors: {
			bgMain: '#1b0f27',
			bgTitleBar: '#150b1f',
			bgSidebar: '#150b1f',
			bgActivity: '#2c1744',
			border: '#6a5130',
			textMain: '#f5ead6',
			textDim: '#b9a68e',
			accent: '#d8ac4a',
			accentDim: 'rgba(216, 172, 74, 0.22)',
			accentText: '#ecc66a',
			accentForeground: '#1b0f27',
			crossAgentBubbleBg: 'rgba(178, 107, 255, 0.12)',
			crossAgentBubbleBorder: 'rgba(178, 107, 255, 0.45)',
			mentionChipBg: '#33194f',
			mentionChipBorder: '#5b3a85',
			mentionChipText: '#e3cdff',
			success: '#6fd39e',
			warning: '#ff7f45',
			error: '#ff5a7a',
			...maestroHallAnsi,
		},
	},
	'dre-synth': {
		id: 'dre-synth',
		name: 'Dre Synth',
		mode: 'vibe',
		colors: {
			bgMain: '#0d0221',
			bgTitleBar: '#0d0221',
			bgSidebar: '#0a0118',
			bgActivity: '#150530',
			border: '#00d4aa',
			textMain: '#f0e6ff',
			textDim: '#60e0d0',
			accent: '#00ffcc',
			accentDim: 'rgba(0, 255, 204, 0.25)',
			accentText: '#40ffdd',
			accentForeground: '#0d0221',
			success: '#00ffcc',
			warning: '#ff2a6d',
			error: '#ff2a6d',
			...dreSynthAnsi,
		},
	},
	winamp: {
		id: 'winamp',
		name: 'Winamp',
		mode: 'vibe',
		colors: {
			bgMain: '#232323',
			bgTitleBar: '#232323',
			bgSidebar: '#1a1a1a',
			bgActivity: '#3a3a3a',
			border: '#4a4a4a',
			textMain: '#00e000',
			textDim: '#8a8a62',
			accent: '#ff8924',
			accentDim: 'rgba(255, 137, 36, 0.2)',
			accentText: '#ffff00',
			accentForeground: '#1a1a1a',
			success: '#00e000',
			warning: '#ff8924',
			error: '#ff5555',
			...winampAnsi,
		},
	},
	maesbro: {
		id: 'maesbro',
		name: 'Maesbro',
		mode: 'vibe',
		colors: {
			bgMain: '#33221c',
			bgTitleBar: '#2a1b16',
			bgSidebar: '#2a1b16',
			bgActivity: '#402b23',
			border: '#573b30',
			textMain: '#f3e6da',
			textDim: '#bca394',
			accent: '#ee8b5e',
			accentDim: 'rgba(238, 139, 94, 0.18)',
			accentText: '#ee8b5e',
			accentForeground: '#33221c',
			success: '#8fcc7a',
			warning: '#f5be55',
			error: '#f46a6a',
			...maesbroAnsi,
		},
	},
	// Custom theme - user-configurable, defaults to Dracula
	custom: {
		id: 'custom',
		name: 'Custom',
		mode: 'dark',
		colors: {
			bgMain: '#282a36',
			bgTitleBar: '#282a36',
			bgSidebar: '#21222c',
			bgActivity: '#343746',
			border: '#44475a',
			textMain: '#f8f8f2',
			textDim: '#6272a4',
			accent: '#bd93f9',
			accentDim: 'rgba(189, 147, 249, 0.2)',
			accentText: '#ff79c6',
			accentForeground: '#282a36',
			success: '#50fa7b',
			warning: '#ffb86c',
			error: '#ff5555',
			...draculaAnsi,
		},
	},
};

// Default custom theme colors (Dracula-based)
export const DEFAULT_CUSTOM_THEME_COLORS = THEMES.dracula.colors;

/**
 * Get a theme by its ID
 * Returns null if the theme ID is not found
 */
export function getThemeById(themeId: string): Theme | null {
	return THEMES[themeId as ThemeId] || null;
}

// Re-export types for convenience
export type { Theme, ThemeId, ThemeColors, ThemeMode } from './theme-types';
