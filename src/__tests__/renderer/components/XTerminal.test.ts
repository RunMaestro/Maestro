/**
 * Tests for XTerminal.tsx - mapThemeToXterm and evaluateCustomKeyEvent pure functions.
 *
 * mapThemeToXterm converts a Maestro Theme into an xterm.js ITheme,
 * falling back to mode-appropriate ANSI palettes when the theme lacks
 * individual ANSI color fields.
 *
 * evaluateCustomKeyEvent determines whether xterm should handle a key
 * or pass it through to Maestro's shortcut handler.
 */

import { describe, it, expect } from 'vitest';
import {
	mapThemeToXterm,
	evaluateCustomKeyEvent,
	buildTerminalSearchDecorations,
} from '../../../renderer/components/XTerminal';
import { terminalMinimumContrast } from '../../../renderer/utils/ansiContrast';
import type { Theme } from '../../../shared/theme-types';
import { createMockTheme } from '../../helpers/mockTheme';

function makeTheme(overrides: Partial<Theme['colors']> = {}, mode: Theme['mode'] = 'dark'): Theme {
	return createMockTheme({
		id: 'test',
		name: 'Test',
		mode,
		colors: overrides,
	});
}

describe('mapThemeToXterm', () => {
	it('maps background, foreground, and cursor from theme colors', () => {
		const theme = makeTheme({ bgMain: '#1e1e1e', textMain: '#d4d4d4', accent: '#569cd6' });
		const result = mapThemeToXterm(theme);
		expect(result.background).toBe('#1e1e1e');
		expect(result.foreground).toBe('#d4d4d4');
		expect(result.cursor).toBe('#569cd6');
		expect(result.cursorAccent).toBe('#1e1e1e');
	});

	it('uses theme selectionBackground when selection color is provided', () => {
		const theme = makeTheme({ selection: '#3a3d41', accentDim: '#264f78' });
		const result = mapThemeToXterm(theme);
		expect(result.selectionBackground).toBe('#3a3d41');
	});

	it('falls back to accentDim for selectionBackground when selection is not set', () => {
		const theme = makeTheme({ accentDim: '#264f78' });
		// selection field not set
		const result = mapThemeToXterm(theme);
		expect(result.selectionBackground).toBe('#264f78');
	});

	it('uses provided ANSI colors when available on the theme', () => {
		const theme = makeTheme({
			ansiRed: '#ff0000',
			ansiGreen: '#00ff00',
			ansiBlue: '#0000ff',
		});
		const result = mapThemeToXterm(theme);
		expect(result.red).toBe('#ff0000');
		expect(result.green).toBe('#00ff00');
		expect(result.blue).toBe('#0000ff');
	});

	it('falls back to dark ANSI defaults when mode is dark and ANSI fields are absent', () => {
		const theme = makeTheme({}, 'dark');
		const result = mapThemeToXterm(theme);
		// One Dark-inspired dark defaults
		expect(result.red).toBe('#ff5555');
		expect(result.green).toBe('#50fa7b');
		expect(result.cyan).toBe('#8be9fd');
	});

	it('falls back to light ANSI defaults when mode is light and ANSI fields are absent', () => {
		const theme = makeTheme({}, 'light');
		const result = mapThemeToXterm(theme);
		// GitHub-inspired light defaults
		expect(result.red).toBe('#d73a49');
		expect(result.green).toBe('#22863a');
		expect(result.cyan).toBe('#0077aa');
	});

	it('mixes provided and default ANSI colors (provided takes precedence)', () => {
		const theme = makeTheme({ ansiRed: '#cc0000' }, 'dark');
		const result = mapThemeToXterm(theme);
		expect(result.red).toBe('#cc0000');
		// Other colors fall back to dark defaults
		expect(result.green).toBe('#50fa7b');
	});

	it('includes all 16 ANSI color fields in the output', () => {
		const theme = makeTheme();
		const result = mapThemeToXterm(theme);
		const fields = [
			'black',
			'red',
			'green',
			'yellow',
			'blue',
			'magenta',
			'cyan',
			'white',
			'brightBlack',
			'brightRed',
			'brightGreen',
			'brightYellow',
			'brightBlue',
			'brightMagenta',
			'brightCyan',
			'brightWhite',
		];
		for (const field of fields) {
			expect(result).toHaveProperty(field);
			expect(typeof (result as Record<string, unknown>)[field]).toBe('string');
		}
	});
});

// ============================================================================
// evaluateCustomKeyEvent tests
// ============================================================================

function makeKeyEvent(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
	return {
		key: '',
		code: '',
		type: 'keydown',
		ctrlKey: false,
		shiftKey: false,
		metaKey: false,
		altKey: false,
		...overrides,
	} as KeyboardEvent;
}

describe('mapThemeToXterm overview ruler', () => {
	it('hides the ruler border so the scrollbar looks unchanged when nothing is found', () => {
		expect(mapThemeToXterm(makeTheme()).overviewRulerBorder).toBe('transparent');
	});
});

describe('buildTerminalSearchDecorations', () => {
	it('paints hits in warning and the current hit in accent, on the text and the ruler', () => {
		const decorations = buildTerminalSearchDecorations(
			makeTheme({ warning: '#f1fa8c', accent: '#bd93f9' } as Partial<Theme['colors']>)
		);
		expect(decorations).toEqual({
			matchBackground: '#f1fa8c',
			activeMatchBackground: '#bd93f9',
			matchOverviewRuler: '#f1fa8c',
			activeMatchColorOverviewRuler: '#bd93f9',
		});
	});

	it('normalizes colors xterm needs as #RRGGBB', () => {
		const decorations = buildTerminalSearchDecorations(
			makeTheme({ warning: '#fa0', accent: 'rgb(255, 0, 128)' } as Partial<Theme['colors']>)
		);
		expect(decorations.matchBackground).toBe('#ffaa00');
		expect(decorations.activeMatchBackground).toBe('#ff0080');
	});

	it('drops a background it cannot express as hex but keeps the ruler tick', () => {
		const decorations = buildTerminalSearchDecorations(
			makeTheme({ warning: 'not-a-color', accent: '#bd93f9' } as Partial<Theme['colors']>)
		);
		expect(decorations.matchBackground).toBeUndefined();
		expect(decorations.matchOverviewRuler).toBe('not-a-color');
	});
});

describe('evaluateCustomKeyEvent', () => {
	it('returns "handle" for Escape keydown (xterm sends \\x1b via onData)', () => {
		const e = makeKeyEvent({ key: 'Escape', type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "handle" for Escape keyup', () => {
		const e = makeKeyEvent({ key: 'Escape', type: 'keyup' });
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "passthrough" for Meta (Cmd) combos', () => {
		const e = makeKeyEvent({ key: 'k', metaKey: true });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('returns "passthrough" for Ctrl+Shift combos', () => {
		const e = makeKeyEvent({ key: 'A', ctrlKey: true, shiftKey: true });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('returns "passthrough" for Ctrl+Shift+` (new terminal tab)', () => {
		const e = makeKeyEvent({ ctrlKey: true, shiftKey: true, code: 'Backquote' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('returns "passthrough" for Alt combos (non-navigation)', () => {
		const e = makeKeyEvent({ key: 'q', altKey: true });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	// Terminal navigation: Option+Arrow → word jump
	it('returns write action with ESC b for Option+Left (word back)', () => {
		const e = makeKeyEvent({ key: 'ArrowLeft', altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'write', data: '\x1bb' });
	});

	it('returns write action with ESC f for Option+Right (word forward)', () => {
		const e = makeKeyEvent({ key: 'ArrowRight', altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'write', data: '\x1bf' });
	});

	it('returns write action with ESC DEL for Option+Backspace (kill word)', () => {
		const e = makeKeyEvent({ key: 'Backspace', altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'write', data: '\x1b\x7f' });
	});

	// Terminal navigation: Cmd+Arrow → line jump
	it('returns write action with Ctrl-A for Cmd+Left (beginning of line)', () => {
		const e = makeKeyEvent({ key: 'ArrowLeft', metaKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'write', data: '\x01' });
	});

	it('returns write action with Ctrl-E for Cmd+Right (end of line)', () => {
		const e = makeKeyEvent({ key: 'ArrowRight', metaKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'write', data: '\x05' });
	});

	// Navigation keys on keyup should not fire (only keydown)
	it('returns passthrough for Option+Arrow on keyup', () => {
		const e = makeKeyEvent({ key: 'ArrowLeft', altKey: true, type: 'keyup' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('returns passthrough for Cmd+Arrow on keyup', () => {
		const e = makeKeyEvent({ key: 'ArrowLeft', metaKey: true, type: 'keyup' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	// Scrollback navigation: Option+Up/Down → scroll one line
	it('returns scroll action (-1) for Option+Up', () => {
		const e = makeKeyEvent({ key: 'ArrowUp', altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'scroll', amount: -1 });
	});

	it('returns scroll action (1) for Option+Down', () => {
		const e = makeKeyEvent({ key: 'ArrowDown', altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'scroll', amount: 1 });
	});

	// Scrollback navigation: Cmd+Up/Down → jump to top/bottom
	it('returns scroll action (top) for Cmd+Up', () => {
		const e = makeKeyEvent({ key: 'ArrowUp', metaKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'scroll', amount: 'top' });
	});

	it('returns scroll action (bottom) for Cmd+Down', () => {
		const e = makeKeyEvent({ key: 'ArrowDown', metaKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toEqual({ action: 'scroll', amount: 'bottom' });
	});

	it('does not scroll on keyup for Option+Up', () => {
		const e = makeKeyEvent({ key: 'ArrowUp', altKey: true, type: 'keyup' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('does not treat Alt+Meta+Up as scroll (lets app shortcut through)', () => {
		const e = makeKeyEvent({ key: 'ArrowUp', altKey: true, metaKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('returns "handle" for regular character keys', () => {
		const e = makeKeyEvent({ key: 'a' });
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "handle" for Enter', () => {
		const e = makeKeyEvent({ key: 'Enter' });
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "handle" for Ctrl+C (terminal interrupt)', () => {
		const e = makeKeyEvent({ key: 'c', ctrlKey: true });
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "passthrough" for Alt+Meta combos (e.g., Alt+Cmd+J for terminal cycling)', () => {
		const e = makeKeyEvent({ key: 'j', altKey: true, metaKey: true });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('does not treat Alt+Meta+Arrow as terminal navigation', () => {
		const e = makeKeyEvent({ key: 'ArrowLeft', altKey: true, metaKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	// macOS German layout Option-composed characters must reach xterm
	it.each([
		{ label: 'Option+7 -> |', key: '|', code: 'Digit7', shiftKey: false },
		{ label: 'Option+L -> @', key: '@', code: 'KeyL', shiftKey: false },
		{ label: 'Option+5 -> [', key: '[', code: 'Digit5', shiftKey: false },
		{ label: 'Option+6 -> ]', key: ']', code: 'Digit6', shiftKey: false },
		{ label: 'Option+8 -> {', key: '{', code: 'Digit8', shiftKey: false },
		{ label: 'Option+9 -> }', key: '}', code: 'Digit9', shiftKey: false },
		{ label: 'Option+Shift+7 -> \\', key: '\\', code: 'Digit7', shiftKey: true },
	])('returns "handle" for macOS German $label', ({ key, code, shiftKey }) => {
		const e = makeKeyEvent({ key, code, altKey: true, shiftKey, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	// Bound Maestro Alt/Option shortcuts still pass through on US and non-US layouts
	it.each([
		{ label: 'Option+Q (openCue)', key: 'œ', code: 'KeyQ' },
		{ label: 'Option+U (filterUnreadAgents)', key: '¨', code: 'KeyU' },
		{ label: 'Option+N (newFileTab)', key: '˜', code: 'KeyN' },
		{ label: 'Option+[ (paneCyclePrev)', key: '“', code: 'BracketLeft' },
		{ label: 'Option+] (paneCycleNext)', key: '‘', code: 'BracketRight' },
	])('returns "passthrough" for bound Maestro shortcut $label', ({ key, code }) => {
		const e = makeKeyEvent({ key, code, altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('respects custom/rebound shortcuts list for Alt combos', () => {
		const e = makeKeyEvent({ key: 'œ', code: 'KeyQ', altKey: true, type: 'keydown' });
		expect(evaluateCustomKeyEvent(e, [])).toBe('handle');
		expect(
			evaluateCustomKeyEvent(makeKeyEvent({ key: '˚', code: 'KeyK', altKey: true }), [
				{ id: 'custom', label: 'Custom', keys: ['Alt', 'k'] },
			])
		).toBe('passthrough');
	});

	// Windows / Linux AltGr composed characters must reach xterm
	it('returns "handle" for Windows AltGr+Q (@)', () => {
		const e = makeKeyEvent({
			key: '@',
			code: 'KeyQ',
			ctrlKey: true,
			altKey: true,
			getModifierState: (mod: string) => mod === 'AltGraph',
		});
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "handle" for Windows AltGr+Shift level-4 compose', () => {
		const e = makeKeyEvent({
			key: '°',
			code: 'Digit7',
			ctrlKey: true,
			altKey: true,
			shiftKey: true,
			getModifierState: (mod: string) => mod === 'AltGraph',
		});
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "handle" for Linux AltGr+Q (@)', () => {
		const e = makeKeyEvent({
			key: '@',
			code: 'KeyQ',
			ctrlKey: false,
			altKey: false,
			getModifierState: (mod: string) => mod === 'AltGraph',
		});
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "passthrough" for Windows Ctrl+Alt+G (newGroupChat) without AltGraph', () => {
		const e = makeKeyEvent({
			key: 'g',
			code: 'KeyG',
			ctrlKey: true,
			altKey: true,
			getModifierState: () => false,
		});
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	// FIXED_SHORTCUTS: jumpToSession (Ctrl+Alt+1..0 on Windows/Linux, Opt+Cmd+1..0 on macOS)
	it.each([
		{ label: 'Ctrl+Alt+1 (slot 1)', key: '1', code: 'Digit1' },
		{ label: 'Ctrl+Alt+0 (slot 10)', key: '0', code: 'Digit0' },
	])('returns "passthrough" for Windows/Linux $label without AltGraph', ({ key, code }) => {
		const e = makeKeyEvent({
			key,
			code,
			ctrlKey: true,
			altKey: true,
			getModifierState: () => false,
		});
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});

	it('returns "handle" for AltGr+digit producing a character (e.g. AltGr+7 -> {)', () => {
		const e = makeKeyEvent({
			key: '{',
			code: 'Digit7',
			ctrlKey: true,
			altKey: true,
			getModifierState: (mod: string) => mod === 'AltGraph',
		});
		expect(evaluateCustomKeyEvent(e)).toBe('handle');
	});

	it('returns "passthrough" for macOS Opt+Cmd+1 (jumpToSession)', () => {
		const e = makeKeyEvent({
			key: '¡',
			code: 'Digit1',
			metaKey: true,
			altKey: true,
		});
		expect(evaluateCustomKeyEvent(e)).toBe('passthrough');
	});
});

describe('terminalMinimumContrast', () => {
	it('keeps white-on-black output readable on a light theme, and leaves dark themes alone', () => {
		expect(terminalMinimumContrast({ ...makeTheme(), mode: 'light' })).toBe(3);
		expect(terminalMinimumContrast({ ...makeTheme(), mode: 'dark' })).toBe(1);
		expect(terminalMinimumContrast({ ...makeTheme(), mode: 'vibe' })).toBe(1);
	});
});
