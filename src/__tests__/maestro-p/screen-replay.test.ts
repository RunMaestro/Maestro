/**
 * @file screen-replay.test.ts
 * @description Tests for src/maestro-p/screen-replay.ts - replaying a captured
 * TUI stream onto a screen grid so text a diffing renderer left standing (and
 * never re-sent) survives into the parse.
 */

import { describe, expect, it } from 'vitest';

import {
	capturedAlternateScreen,
	LIVE_SCREEN_MAX_ROWS,
	replayTerminalScreen,
	TerminalScreen,
} from '../../maestro-p/screen-replay';

describe('replayTerminalScreen', () => {
	it('renders plain text one row per line', () => {
		expect(replayTerminalScreen('one\r\ntwo\nthree\n')).toBe('one\ntwo\nthree');
	});

	it('keeps text a repaint jumped over instead of re-sending', () => {
		// Frame 1 paints the header; frame 2 rewrites only the changed tail and
		// the percentage. Stripping ANSI would read "Fable)18%" as a fragment.
		const raw = 'Current week (Opus)\r\n12% used' + '\x1b[1;15HFable)\x1b[K\x1b[2;1H18%';
		expect(replayTerminalScreen(raw)).toBe('Current week (Fable)\n18% used');
	});

	it('honors relative moves, column jumps, and erase in line', () => {
		const raw = 'abcdef\x1b[3D\x1b[KXY\r\n\x1b[4Cz\x1b[1A\x1b[1Gq';
		expect(replayTerminalScreen(raw)).toBe('qbcXY\n    z');
	});

	it('erases the display from the cursor down, and all of it', () => {
		expect(replayTerminalScreen('keep\r\ngone\r\ngone too\x1b[2;1H\x1b[J')).toBe('keep');
		expect(replayTerminalScreen('old\r\nrows\x1b[2J\x1b[Hnew')).toBe('new');
	});

	it('ignores styling, modes, and OSC strings', () => {
		const raw = '\x1b[?25l\x1b[1mbold\x1b[22m \x1b]0;title\x07\x1b[38;5;153mcolor\x1b[39m';
		expect(replayTerminalScreen(raw)).toBe('bold color');
	});

	it('restores a saved cursor position', () => {
		expect(replayTerminalScreen('ab\x1b7\r\nxyz\x1b8c')).toBe('abc\nxyz');
	});

	it('returns the alternate screen even after the TUI left it', () => {
		const raw = 'shell prompt\r\n\x1b[?1049h\x1b[HCurrent session\r\n23% used\x1b[?1049l';
		expect(replayTerminalScreen(raw)).toBe('Current session\n23% used');
	});
});

describe('TerminalScreen', () => {
	it('paints the same screen however the stream is cut into chunks', () => {
		const raw =
			'shell\r\n\x1b[?1049h\x1b[2J\x1b[H\x1b[38;5;153m❯\x1b[39m one\x1b]0;a title\x07\r\ntwo\x1b[1;3HONE\x1b[K';
		for (let size = 1; size <= raw.length; size += 1) {
			const screen = new TerminalScreen();
			for (let i = 0; i < raw.length; i += size) screen.write(raw.slice(i, i + size));
			expect(screen.text()).toBe(replayTerminalScreen(raw));
		}
	});

	it('reads the screen between chunks', () => {
		const screen = new TerminalScreen();
		screen.write('one');
		expect(screen.text()).toBe('one');
		screen.write('\r\x1b[Ktwo');
		expect(screen.text()).toBe('two');
	});

	it('shows the main screen again once the TUI left the alternate one, and keeps its last panel', () => {
		const screen = new TerminalScreen();
		screen.write('shell prompt\r\n\x1b[?1049h\x1b[Hthe panel');
		expect(screen.text()).toBe('the panel');
		screen.write('\x1b[?1049l');
		expect(screen.text()).toBe('shell prompt');
		expect(screen.panelText()).toBe('the panel');
	});

	it('drops the oldest rows of a long main-screen run and keeps painting in place', () => {
		const screen = new TerminalScreen();
		for (let i = 0; i <= LIVE_SCREEN_MAX_ROWS * 2; i += 1) screen.write(`row ${i}\r\n`);
		screen.write('\x1b[1A\r\x1b[Klast row');
		const rows = screen.text().split('\n');
		expect(rows.length).toBeLessThanOrEqual(LIVE_SCREEN_MAX_ROWS);
		expect(rows.slice(-2)).toEqual([`row ${LIVE_SCREEN_MAX_ROWS * 2 - 1}`, 'last row']);
	});
});

describe('capturedAlternateScreen', () => {
	it('is true only for a stream that switched into the alternate screen', () => {
		expect(capturedAlternateScreen('\x1b[?1049h\x1b[HCurrent session')).toBe(true);
		expect(capturedAlternateScreen('\x1b[1mCurrent session\x1b[0m\n23% used')).toBe(false);
	});
});
