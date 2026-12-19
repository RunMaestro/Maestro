/**
 * The share card's painting list: what the preview's dots and
 * `maestro-cli achievement-card --background` both read.
 *
 * Pinned: a number counts from 1 (as the dots do), a name matches the id or
 * the label in any case or spacing, and anything else names no painting.
 */

import { describe, expect, it } from 'vitest';
import {
	ACHIEVEMENT_CARD_BACKGROUNDS,
	DEFAULT_ACHIEVEMENT_CARD_BACKGROUND,
	describeAchievementCardBackgrounds,
	isAchievementCardBackgroundId,
	resolveAchievementCardBackground,
} from '../../shared/achievementCardBackgrounds';

describe('resolveAchievementCardBackground', () => {
	it('takes a number counted from 1', () => {
		expect(resolveAchievementCardBackground('1')).toBe(ACHIEVEMENT_CARD_BACKGROUNDS[0].id);
		expect(resolveAchievementCardBackground(' 5 ')).toBe(ACHIEVEMENT_CARD_BACKGROUNDS[4].id);
		expect(resolveAchievementCardBackground('0')).toBeNull();
		expect(resolveAchievementCardBackground('6')).toBeNull();
	});

	it('takes the id or the label, in any case or spacing', () => {
		expect(resolveAchievementCardBackground('velvet-curtain')).toBe('velvet-curtain');
		expect(resolveAchievementCardBackground('Velvet Curtain')).toBe('velvet-curtain');
		expect(resolveAchievementCardBackground('ART_DECO')).toBe('art-deco');
	});

	it('names no painting for anything else', () => {
		expect(resolveAchievementCardBackground('')).toBeNull();
		expect(resolveAchievementCardBackground('mural')).toBeNull();
		expect(resolveAchievementCardBackground('1.5')).toBeNull();
	});
});

describe('the painting list', () => {
	it('defaults to the first painting and recognises only listed ids', () => {
		expect(DEFAULT_ACHIEVEMENT_CARD_BACKGROUND).toBe(ACHIEVEMENT_CARD_BACKGROUNDS[0].id);
		expect(isAchievementCardBackgroundId('spotlight')).toBe(true);
		expect(isAchievementCardBackgroundId('Spotlight')).toBe(false);
		expect(isAchievementCardBackgroundId(undefined)).toBe(false);
	});

	it('describes each painting by number, id and label', () => {
		expect(describeAchievementCardBackgrounds()[0]).toBe(
			`1 ${ACHIEVEMENT_CARD_BACKGROUNDS[0].id} (${ACHIEVEMENT_CARD_BACKGROUNDS[0].label})`
		);
	});
});
