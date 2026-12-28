import { afterEach, describe, expect, it } from 'vitest';
import { createMockTheme } from '../../../helpers/mockTheme';
import {
	galleryTone,
	resolveTipArt,
	TIP_ART,
	TIP_ART_LIGHT,
} from '../../../../renderer/components/DidYouKnow/TipArtwork';

describe('Did You Know gallery tone', () => {
	afterEach(() => {
		delete TIP_ART_LIGHT['auto-run'];
	});

	it('picks the ivory gallery for a light theme only', () => {
		expect(galleryTone(createMockTheme({ mode: 'light' }))).toBe('light');
		expect(galleryTone(createMockTheme({ mode: 'dark' }))).toBe('dark');
		expect(galleryTone(createMockTheme({ mode: 'vibe' }))).toBe('dark');
	});

	it('shows the light painting in a light theme and the dark one otherwise', () => {
		TIP_ART_LIGHT['auto-run'] = 'auto-run-light.webp';
		expect(resolveTipArt('auto-run', 'light')).toBe('auto-run-light.webp');
		expect(resolveTipArt('auto-run', 'dark')).toBe(TIP_ART['auto-run']);
	});

	it('falls back to the dark painting when a tip has no light one', () => {
		expect(resolveTipArt('auto-run', 'light')).toBe(TIP_ART['auto-run']);
		expect(resolveTipArt('no-such-tip', 'light')).toBeUndefined();
		expect(resolveTipArt('toString', 'light')).toBeUndefined();
	});
});
