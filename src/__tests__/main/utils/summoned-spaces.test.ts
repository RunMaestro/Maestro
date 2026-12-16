/**
 * Summoned spaces tests.
 *
 * A floating window starts on ordinary desktops only, and full-screen
 * visibility is on for a summoned show alone: on while the show runs, off
 * before the user can enter another full-screen app (macOS carries a
 * full-screen-auxiliary window into a full-screen app the user enters). The
 * process type is never transformed (that hides the Dock and the main window).
 */

import { describe, it, expect, vi } from 'vitest';
import { followSpacesWhenSummoned } from '../../../main/utils/summoned-spaces';

class MockWindow {
	destroyed = false;
	setVisibleOnAllWorkspaces = vi.fn();
	isDestroyed = () => this.destroyed;
}

function follow(win: MockWindow) {
	return followSpacesWhenSummoned(win as unknown as Electron.BrowserWindow);
}

/** The full-screen flag of the window's most recent space change. */
function joinsFullScreen(win: MockWindow): boolean {
	const calls = win.setVisibleOnAllWorkspaces.mock.calls;
	const [visible, opts] = calls[calls.length - 1];
	expect(visible).toBe(true);
	expect(opts.skipTransformProcessType).toBe(true);
	return opts.visibleOnFullScreen;
}

describe('followSpacesWhenSummoned', () => {
	it('starts on ordinary desktops only', () => {
		const win = new MockWindow();
		follow(win);
		expect(joinsFullScreen(win)).toBe(false);
	});

	it('joins full-screen spaces while the show runs, and leaves them right after', () => {
		const win = new MockWindow();
		const spaces = follow(win);
		let duringShow: boolean | null = null;

		spaces.summon(() => {
			duringShow = joinsFullScreen(win);
		});

		expect(duringShow).toBe(true);
		expect(joinsFullScreen(win)).toBe(false);
	});

	it('leaves full-screen spaces even when the show throws', () => {
		const win = new MockWindow();
		const spaces = follow(win);

		expect(() =>
			spaces.summon(() => {
				throw new Error('show failed');
			})
		).toThrow('show failed');
		expect(joinsFullScreen(win)).toBe(false);
	});

	it('leaves a destroyed window alone', () => {
		const win = new MockWindow();
		const spaces = follow(win);
		win.destroyed = true;
		const calls = win.setVisibleOnAllWorkspaces.mock.calls.length;

		const show = vi.fn();
		spaces.summon(show);
		expect(show).toHaveBeenCalledTimes(1);
		expect(win.setVisibleOnAllWorkspaces.mock.calls.length).toBe(calls);
	});
});
