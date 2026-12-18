/**
 * Tests for renderer/utils/achievementShareImage.ts: the pieces of the share
 * card that are not canvas pixels.
 *
 * Pinned: one fetch per remote image across draws, a failed fetch is retried
 * by the next draw instead of reusing the null, prewarm starts exactly the
 * fetches the card draws, Save as Image offers the level in the file name,
 * the painting fills the card without distortion, the frame adds its rails to
 * the card's size, and the remembered painting falls back to the default when
 * nothing valid is stored.
 */

import { describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('../../../renderer/utils/safeLocalStorage', () => ({
	safeStorageGet: () => stored.value,
	safeStorageSet: vi.fn(),
}));

import {
	ACHIEVEMENT_SHARE_FRAME_THICKNESS,
	GITHUB_LOGO_URL,
	achievementShareFileName,
	achievementShareImageSize,
	coverCrop,
	createRemoteImageLoader,
	githubAvatarUrl,
	prewarmAchievementShareImages,
	readRememberedAchievementCardBackground,
} from '../../../renderer/utils/achievementShareImage';
import { DEFAULT_ACHIEVEMENT_CARD_BACKGROUND } from '../../../shared/achievementCardBackgrounds';

const MONTH = 30 * 24 * 60 * 60 * 1000;

describe('createRemoteImageLoader', () => {
	it('shares one fetch per URL across draws', async () => {
		const img = {} as HTMLImageElement;
		const fetchImage = vi.fn(async () => img);
		const load = createRemoteImageLoader(fetchImage);

		const [a, b] = await Promise.all([load('https://x/a.png'), load('https://x/a.png')]);
		await load('https://x/a.png');

		expect(a).toBe(img);
		expect(b).toBe(img);
		expect(fetchImage).toHaveBeenCalledTimes(1);
	});

	it('drops a failed load so the next draw fetches again', async () => {
		const img = {} as HTMLImageElement;
		const fetchImage = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(img);
		const load = createRemoteImageLoader(fetchImage);

		expect(await load('https://x/avatar.png')).toBeNull();
		expect(await load('https://x/avatar.png')).toBe(img);
		expect(fetchImage).toHaveBeenCalledTimes(2);
	});
});

describe('prewarmAchievementShareImages', () => {
	it('starts the GitHub logo, and the avatar only for a registered GitHub user', () => {
		const load = vi.fn(async () => null);
		prewarmAchievementShareImages(load, null);
		expect(load.mock.calls).toEqual([[GITHUB_LOGO_URL]]);

		load.mockClear();
		prewarmAchievementShareImages(load, { githubUsername: 'octocat' } as never);
		expect(load.mock.calls).toEqual([[GITHUB_LOGO_URL], [githubAvatarUrl('octocat')]]);
	});
});

describe('achievementShareFileName', () => {
	it('names the conductor level, and level 0 before the first badge', () => {
		expect(achievementShareFileName({ cumulativeTimeMs: 0 })).toBe(
			'maestro-achievement-level-0.png'
		);
		expect(achievementShareFileName({ cumulativeTimeMs: 6 * MONTH + 1 })).toBe(
			'maestro-achievement-level-8.png'
		);
	});
});

describe('coverCrop', () => {
	it('crops a square painting to a wide card from its centre, keeping its proportions', () => {
		const crop = coverCrop(1000, 1000, 680, 600);
		expect(crop.sw).toBeCloseTo(1000, 6);
		expect(crop.sh).toBeCloseTo((1000 * 600) / 680, 6);
		expect(crop.sx).toBeCloseTo(0, 6);
		expect(crop.sy).toBeCloseTo((1000 - crop.sh) / 2, 6);
		expect(crop.sw / crop.sh).toBeCloseTo(680 / 600, 6);
	});

	it('crops a wide painting to a tall card from its centre', () => {
		const crop = coverCrop(2000, 1000, 500, 1000);
		expect(crop.sh).toBe(1000);
		expect(crop.sw).toBe(500);
		expect(crop.sx).toBe(750);
	});
});

describe('achievementShareImageSize', () => {
	it('adds the gilt frame around the 600 px card, taller with social handles', () => {
		const side = (ACHIEVEMENT_SHARE_FRAME_THICKNESS * 4) / 3;
		expect(achievementShareImageSize(false)).toEqual({
			width: 600 + 2 * side,
			height: 540 + 2 * ACHIEVEMENT_SHARE_FRAME_THICKNESS,
		});
		expect(achievementShareImageSize(true).height).toBe(
			580 + 2 * ACHIEVEMENT_SHARE_FRAME_THICKNESS
		);
	});
});

describe('readRememberedAchievementCardBackground', () => {
	it('reads the painting chosen in the preview, and the default for nothing or a stale value', () => {
		stored.value = 'spotlight';
		expect(readRememberedAchievementCardBackground()).toBe('spotlight');
		stored.value = 'painting-from-an-older-build';
		expect(readRememberedAchievementCardBackground()).toBe(DEFAULT_ACHIEVEMENT_CARD_BACKGROUND);
		stored.value = null;
		expect(readRememberedAchievementCardBackground()).toBe(DEFAULT_ACHIEVEMENT_CARD_BACKGROUND);
	});
});
