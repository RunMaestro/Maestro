import { describe, it, expect } from 'vitest';
import { shouldShowAppTitleStrip } from '../../../renderer/utils/appTitleStrip';

const desktop = { isMobileLandscape: false, useNativeTitleBar: false, isWebDesktop: false };

describe('shouldShowAppTitleStrip', () => {
	it('keeps the strip on a narrow desktop window', () => {
		// The strip is the window's only drag region and the room the macOS traffic
		// lights sit in, so the width of the window has no say in it.
		const narrow = { ...desktop, isMdDownViewport: true };
		expect(shouldShowAppTitleStrip(narrow)).toBe(true);
	});

	it('draws no strip where the OS or the browser already has a title bar', () => {
		expect(shouldShowAppTitleStrip({ ...desktop, useNativeTitleBar: true })).toBe(false);
		expect(shouldShowAppTitleStrip({ ...desktop, isWebDesktop: true })).toBe(false);
	});
});
