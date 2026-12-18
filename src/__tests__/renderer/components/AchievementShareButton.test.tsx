/**
 * The compact share popover (Usage Dashboard header, the Playground's card),
 * and where it no longer appears (About's theatre card, which has the framed
 * preview instead).
 *
 * Pinned: Copy and Save each draw through the shared generator and hand that
 * drawing to the shared actions; a failed draw is reported, not swallowed.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../helpers/mockTheme';

const DATA_URL = 'data:image/png;base64,Q0FSRA==';

const generate = vi.fn<() => Promise<string>>();
const prewarm = vi.fn();
vi.mock('../../../renderer/hooks/ui/useAchievementShareImage', () => ({
	useAchievementShareImage: () => ({ generate, prewarm }),
}));

const copyAchievementShareImage = vi.fn(async (_dataUrl: string) => true);
const saveAchievementShareImage = vi.fn(async (_dataUrl: string, _name: string) => 'saved');
const reportShareImageFailure = vi.fn();
vi.mock('../../../renderer/services/achievementShare', () => ({
	copyAchievementShareImage: (dataUrl: string) => copyAchievementShareImage(dataUrl),
	saveAchievementShareImage: (dataUrl: string, name: string) =>
		saveAchievementShareImage(dataUrl, name),
	reportShareImageFailure: (...args: unknown[]) => reportShareImageFailure(...args),
}));

import { AchievementShareButton } from '../../../renderer/components/AchievementShareButton';
import { AchievementCardHeader } from '../../../renderer/components/AchievementCard/components/AchievementCardHeader';
import type { AutoRunStats } from '../../../renderer/types';

const autoRunStats = {
	cumulativeTimeMs: 0,
	cueTimeMs: 0,
	longestRunMs: 0,
	longestRunTimestamp: 0,
	totalRuns: 0,
	currentBadgeLevel: 0,
	lastBadgeUnlockLevel: 0,
	lastAcknowledgedBadgeLevel: 0,
	badgeHistory: [],
} as AutoRunStats;

beforeEach(() => {
	vi.clearAllMocks();
	generate.mockResolvedValue(DATA_URL);
});

function openMenu() {
	render(<AchievementShareButton theme={mockTheme} autoRunStats={autoRunStats} />);
	fireEvent.click(screen.getByTestId('achievement-share-button'));
}

describe('AchievementShareButton', () => {
	it('prewarms the remote images when the menu opens', () => {
		openMenu();
		expect(prewarm).toHaveBeenCalled();
	});

	it('copies the card the shared generator drew', async () => {
		openMenu();
		fireEvent.click(screen.getByText('Copy to Clipboard'));
		await waitFor(() => expect(copyAchievementShareImage).toHaveBeenCalledWith(DATA_URL));
		expect(await screen.findByText('Copied!')).toBeTruthy();
	});

	it('saves the drawn card under the level file name and closes the menu', async () => {
		openMenu();
		fireEvent.click(screen.getByText('Save as Image'));
		await waitFor(() =>
			expect(saveAchievementShareImage).toHaveBeenCalledWith(
				DATA_URL,
				'maestro-achievement-level-0.png'
			)
		);
		await waitFor(() => expect(screen.queryByText('Save as Image')).toBeNull());
	});

	it('reports a failed draw instead of copying nothing', async () => {
		generate.mockRejectedValueOnce(new Error('canvas lost'));
		openMenu();
		fireEvent.click(screen.getByText('Copy to Clipboard'));
		await waitFor(() =>
			expect(reportShareImageFailure).toHaveBeenCalledWith(expect.any(Error), 'copy')
		);
		expect(copyAchievementShareImage).not.toHaveBeenCalled();
	});
});

describe('AchievementCardHeader', () => {
	it('keeps the share icon on the standard card and drops it from the theatre card', () => {
		const { unmount } = render(
			<AchievementCardHeader theme={mockTheme} autoRunStats={autoRunStats} />
		);
		expect(screen.getByTestId('achievement-share-button')).toBeTruthy();
		unmount();

		render(
			<AchievementCardHeader theme={mockTheme} autoRunStats={autoRunStats} variant="theatre" />
		);
		expect(screen.queryByTestId('achievement-share-button')).toBeNull();
	});
});
