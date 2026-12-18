/**
 * @vitest-environment jsdom
 */

/**
 * Did You Know pages with a swipe on a phone or tablet: swipe left for the next
 * tip, right for the previous one, the same steps as the arrow buttons.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen } from '@testing-library/react';
import { DidYouKnowModal } from '../../../../renderer/components/DidYouKnow/DidYouKnowModal';
import { resetStore } from '../../../helpers/resetStores';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { swipeHorizontally } from '../../../helpers/touchSwipe';

function renderModal() {
	renderWithLayerStack(<DidYouKnowModal theme={mockTheme} isOpen onClose={vi.fn()} />);
	return {
		dialog: screen.getByRole('dialog', { name: 'Did You Know' }),
		previous: () => screen.getByRole('button', { name: 'Previous tip' }) as HTMLButtonElement,
	};
}

describe('DidYouKnowModal swipe navigation', () => {
	beforeEach(() => {
		resetStore(useSettingsStore);
	});

	it('swipes left to the next tip and right back to the one before it', () => {
		const { dialog, previous } = renderModal();
		expect(previous().disabled).toBe(true);

		swipeHorizontally(dialog, 'left');
		expect(previous().disabled).toBe(false);

		swipeHorizontally(dialog, 'right');
		expect(previous().disabled).toBe(true);
	});

	it('does nothing on a swipe right from the first tip', () => {
		const { dialog, previous } = renderModal();
		swipeHorizontally(dialog, 'right');
		expect(previous().disabled).toBe(true);
		swipeHorizontally(dialog, 'left');
		expect(previous().disabled).toBe(false);
	});
});
