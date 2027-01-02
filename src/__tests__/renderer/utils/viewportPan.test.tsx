import { describe, expect, it } from 'vitest';
import {
	VIEWPORT_TOP_PROPERTY,
	installStandaloneStatusBarInset,
} from '../../../renderer/utils/standaloneStatusBar';

/** The page as iOS leaves it: `offsetTop` is the pan, reported by a viewport `scroll`. */
function fakeWindow() {
	const viewport = Object.assign(new EventTarget(), { height: 700, offsetTop: 0, scale: 1 });
	const win = Object.assign(new EventTarget(), {
		document,
		navigator: {},
		screen: { height: 874 },
		innerHeight: 700,
		innerWidth: 402,
		visualViewport: viewport,
	});
	return { win: win as unknown as Window, viewport };
}
const published = () => document.documentElement.style.getPropertyValue(VIEWPORT_TOP_PROPERTY);

describe('the iOS pan full-screen phone modals follow', () => {
	it('follows the pan and returns to 0 when the keyboard closes', () => {
		const { win, viewport } = fakeWindow();
		const dispose = installStandaloneStatusBarInset(win);
		expect(published()).toBe('0px');
		viewport.offsetTop = 329.6;
		viewport.dispatchEvent(new Event('scroll'));
		expect(published()).toBe('330px');
		viewport.offsetTop = 0;
		viewport.dispatchEvent(new Event('resize'));
		expect(published()).toBe('0px');
		dispose();
		viewport.offsetTop = 50;
		viewport.dispatchEvent(new Event('scroll'));
		expect(published()).toBe('0px');
	});

	it('ignores the pan of a pinch zoom', () => {
		const { win, viewport } = fakeWindow();
		viewport.scale = 2;
		viewport.offsetTop = 120;
		const dispose = installStandaloneStatusBarInset(win);
		expect(published()).toBe('0px');
		dispose();
	});
});
