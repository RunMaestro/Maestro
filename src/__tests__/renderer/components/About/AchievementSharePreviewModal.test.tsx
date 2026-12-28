/**
 * About's "Share Your Card" preview: the framed card shown whole, dots under it
 * to pick its painting, then Copy to Clipboard and Save as Image.
 *
 * Pinned: the image on screen is the PNG both buttons hand out (one draw per
 * painting, never a second rendering), the buttons wait for the draw, Copy
 * shows its success state, a failed draw offers Try Again, a dot or an arrow
 * key switches the painting (drawn on first view, kept after) and the choice
 * is remembered, and Escape and the X close back to whoever opened it.
 *
 * The arrow keys are pressed on elements INSIDE the modal, where focus really
 * is: Modal stops every keydown from bubbling out of it, so a key fired on
 * `window` alone passed here while the arrows did nothing in the app.
 */

import type { ReactElement } from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { Modal } from '../../../../renderer/components/ui/Modal';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';

const DATA_URL = 'data:image/png;base64,Q0FSRA==';
const MONTH = 30 * 24 * 60 * 60 * 1000;
const STORAGE_KEY = 'achievementShare.background';
const urlFor = (background: string) => `data:image/png;base64,${background}`;

const generate = vi.fn<(background?: string) => Promise<string>>();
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

function renderPreview(onClose = vi.fn(), onTop?: ReactElement) {
	renderWithLayerStack(
		<>
			<AchievementSharePreviewModal
				theme={mockTheme}
				onClose={onClose}
				autoRunStats={autoRunStats}
				globalStats={null}
				handsOnTimeMs={0}
			/>
			{onTop}
		</>
	);
	return onClose;
}

beforeEach(() => {
	vi.clearAllMocks();
	localStorage.clear();
	generate.mockResolvedValue(DATA_URL);
});

const imageSrc = async () =>
	(await screen.findByTestId('achievement-share-preview-image')).getAttribute('src');

describe('AchievementSharePreviewModal', () => {
	it('shows the drawn card whole, and copies and saves that exact PNG', async () => {
		renderPreview();

		const image = await screen.findByTestId('achievement-share-preview-image');
		expect(image.getAttribute('src')).toBe(DATA_URL);
		expect(generate).toHaveBeenCalledTimes(1);
		expect(generate).toHaveBeenCalledWith('grand-hall');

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

	it('switches the painting from a dot, draws each once, and copies the one shown', async () => {
		generate.mockImplementation(async (background) => urlFor(background ?? 'none'));
		renderPreview();
		expect(await imageSrc()).toBe(urlFor('grand-hall'));

		fireEvent.click(screen.getByTestId('achievement-share-background-spotlight'));
		await waitFor(async () => expect(await imageSrc()).toBe(urlFor('spotlight')));
		expect(screen.getByTestId('achievement-share-background-label').textContent).toBe('Spotlight');
		expect(
			screen.getByTestId('achievement-share-background-spotlight').getAttribute('aria-pressed')
		).toBe('true');
		expect(localStorage.getItem(STORAGE_KEY)).toBe('spotlight');

		fireEvent.click(screen.getByTestId('achievement-share-copy'));
		await waitFor(() =>
			expect(copyAchievementShareImage).toHaveBeenCalledWith(urlFor('spotlight'))
		);

		// Back to the first painting: shown from the kept draw, not drawn again.
		fireEvent.click(screen.getByTestId('achievement-share-background-grand-hall'));
		expect(await imageSrc()).toBe(urlFor('grand-hall'));
		expect(generate.mock.calls.map(([background]) => background)).toEqual([
			'grand-hall',
			'spotlight',
		]);
	});

	it('steps through the paintings with the arrow keys from wherever focus sits inside', async () => {
		generate.mockImplementation(async (background) => urlFor(background ?? 'none'));
		renderPreview();
		await imageSrc();

		// The dialog itself: Modal focuses it on open.
		fireEvent.keyDown(screen.getByRole('dialog', { name: 'Share Your Card' }), {
			key: 'ArrowLeft',
		});
		await waitFor(async () => expect(await imageSrc()).toBe(urlFor('art-deco')));

		// A dot, after the user clicked it.
		const dot = screen.getByTestId('achievement-share-background-art-deco');
		fireEvent.keyDown(dot, { key: 'ArrowRight' });
		await waitFor(async () => expect(await imageSrc()).toBe(urlFor('grand-hall')));

		// Copy and Save, after a copy or a save.
		fireEvent.keyDown(screen.getByTestId('achievement-share-copy'), { key: 'ArrowRight' });
		await waitFor(async () => expect(await imageSrc()).toBe(urlFor('velvet-curtain')));
		fireEvent.keyDown(screen.getByTestId('achievement-share-save'), { key: 'ArrowLeft' });
		await waitFor(async () => expect(await imageSrc()).toBe(urlFor('grand-hall')));

		// Nothing focused at all.
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		await waitFor(async () => expect(await imageSrc()).toBe(urlFor('velvet-curtain')));
		expect(localStorage.getItem(STORAGE_KEY)).toBe('velvet-curtain');
	});

	it('leaves the arrow keys alone while a layer is open on top of it', async () => {
		generate.mockImplementation(async (background) => urlFor(background ?? 'none'));
		renderPreview(
			vi.fn(),
			<Modal
				theme={mockTheme}
				title="On Top"
				priority={MODAL_PRIORITIES.ACHIEVEMENT_SHARE_PREVIEW + 1}
				onClose={vi.fn()}
			>
				<button type="button">Inside the top layer</button>
			</Modal>
		);
		await imageSrc();

		fireEvent.keyDown(screen.getByText('Inside the top layer'), { key: 'ArrowRight' });
		fireEvent.keyDown(screen.getByTestId('achievement-share-background-grand-hall'), {
			key: 'ArrowRight',
		});
		fireEvent.keyDown(window, { key: 'ArrowRight' });
		expect(screen.getByTestId('achievement-share-background-label').textContent).toBe('Grand Hall');
		expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
	});

	it('opens on the painting chosen last time', async () => {
		localStorage.setItem(STORAGE_KEY, 'constellation');
		renderPreview();
		await imageSrc();
		expect(generate).toHaveBeenCalledWith('constellation');
		expect(screen.getByTestId('achievement-share-background-label').textContent).toBe(
			'Constellation'
		);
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
