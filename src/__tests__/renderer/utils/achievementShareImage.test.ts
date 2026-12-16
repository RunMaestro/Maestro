/**
 * Tests for renderer/utils/achievementShareImage.ts: the pieces of the share
 * card that are not canvas pixels.
 *
 * Pinned: one fetch per remote image across draws, a failed fetch is retried
 * by the next draw instead of reusing the null, prewarm starts exactly the
 * fetches the card draws, and Save as Image offers the level in the file name.
 */

import { describe, expect, it, vi } from 'vitest';
import {
	GITHUB_LOGO_URL,
	achievementShareFileName,
	createRemoteImageLoader,
	githubAvatarUrl,
	prewarmAchievementShareImages,
} from '../../../renderer/utils/achievementShareImage';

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
