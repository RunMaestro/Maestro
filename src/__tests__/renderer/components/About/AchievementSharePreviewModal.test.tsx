/**
 * About's "Share Your Card" preview: the card shown whole in the gilt frame,
 * with Copy to Clipboard and Save as Image under it.
 *
 * Pinned: the image on screen is the PNG both buttons hand out (one draw,
 * never a second rendering), the buttons wait for the draw, Copy shows its
 * success state, a failed draw offers Try Again, and Escape and the X close
 * back to whoever opened it.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

const DATA_URL = 'data:image/png;base64,Q0FSRA==';
const MONTH = 30 * 24 * 60 * 60 * 1000;

const generate = vi.fn<() => Promise<string>>();
vi.mock('../../../../renderer/hooks/ui/useAchievementShareImage', () => ({
	useAchievementShareImage: () => ({ generate, prewarm: vi.fn() }),
}));

const copyAchievementShareImage = vi.fn(async (_dataUrl: string) => true);
const saveAchievementShareImage = vi.fn(async (_dataUrl: string, _name: string) => 'saved');
const reportShareImageFailure = vi.fn();
vi.mock('../../../../renderer/services/achievementShare', () => ({
	copyAchievementShareImage: (dataUrl: string) => copyAchievementShareImage(dataUrl),
	saveAchievementShareImage: (dataUrl: string, name: string) =>
		saveAchievementShareImage(dataUrl, name),
	reportShareImageFailure: (...args: unknown[]) => reportShareImageFailure(...args),
}));

import { AchievementSharePreviewModal } from '../../../../renderer/components/About/AchievementSharePreviewModal';
import type { AutoRunStats } from '../../../../renderer/types';

const autoRunStats = {
	cumulativeTimeMs: 6 * MONTH + 1,
	cueTimeMs: 0,
	longestRunMs: 0,
	longestRunTimestamp: 0,
	totalRuns: 3,
	currentBadgeLevel: 8,
	lastBadgeUnlockLevel: 8,
	lastAcknowledgedBadgeLevel: 8,
	badgeHistory: [],
} as AutoRunStats;

function renderPreview(onClose = vi.fn()) {
	renderWithLayerStack(
		<AchievementSharePreviewModal
			theme={mockTheme}
			onClose={onClose}
			autoRunStats={autoRunStats}
			globalStats={null}
			handsOnTimeMs={0}
		/>
	);
	return onClose;
}

beforeEach(() => {
	vi.clearAllMocks();
	generate.mockResolvedValue(DATA_URL);
});

describe('AchievementSharePreviewModal', () => {
	it('shows the drawn card whole, and copies and saves that exact PNG', async () => {
		renderPreview();

		const image = await screen.findByTestId('achievement-share-preview-image');
		expect(image.getAttribute('src')).toBe(DATA_URL);
		expect(generate).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByTestId('achievement-share-copy'));
		await waitFor(() => expect(copyAchievementShareImage).toHaveBeenCalledWith(DATA_URL));
		expect(await screen.findByText('Copied!')).toBeTruthy();

		fireEvent.click(screen.getByTestId('achievement-share-save'));
		await waitFor(() =>
			expect(saveAchievementShareImage).toHaveBeenCalledWith(
				DATA_URL,
				'maestro-achievement-level-8.png'
			)
		);
		expect(generate).toHaveBeenCalledTimes(1);
	});

	it('keeps Copy and Save off until the card is drawn', async () => {
		let finish!: (dataUrl: string) => void;
		generate.mockReturnValue(new Promise((resolve) => (finish = resolve)));
		renderPreview();

		expect(screen.getByText('Drawing your card...')).toBeTruthy();
		expect((screen.getByTestId('achievement-share-copy') as HTMLButtonElement).disabled).toBe(true);
		expect((screen.getByTestId('achievement-share-save') as HTMLButtonElement).disabled).toBe(true);

		finish(DATA_URL);
		await screen.findByTestId('achievement-share-preview-image');
		expect((screen.getByTestId('achievement-share-copy') as HTMLButtonElement).disabled).toBe(
			false
		);
	});

	it('reports a failed draw and draws again on Try Again', async () => {
		generate.mockRejectedValueOnce(new Error('canvas lost'));
		renderPreview();

		fireEvent.click(await screen.findByTestId('achievement-share-preview-retry'));
		expect(reportShareImageFailure).toHaveBeenCalledWith(expect.any(Error), 'preview');
		await screen.findByTestId('achievement-share-preview-image');
		expect(generate).toHaveBeenCalledTimes(2);
	});

	it('closes on Escape and on the X', async () => {
		const onClose = renderPreview();
		await screen.findByTestId('achievement-share-preview-image');

		fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

		fireEvent.click(screen.getByLabelText('Close modal'));
		expect(onClose).toHaveBeenCalledTimes(2);
	});
});
