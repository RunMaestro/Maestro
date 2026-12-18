/**
 * @vitest-environment jsdom
 */

/**
 * Did You Know pages with a swipe on a phone or tablet: swipe left for the next
 * tip, right for the previous one, the same steps as the arrow buttons. Its way
 * out (an X plus an "esc to close" hint) and its way to stop ("Don't show this
 * again") are plain buttons in both the framed gallery and the reading card.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { DidYouKnowModal } from '../../../../renderer/components/DidYouKnow/DidYouKnowModal';
import { resetStore } from '../../../helpers/resetStores';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';
import { swipeHorizontally } from '../../../helpers/touchSwipe';

// Reading mode needs a browser tab on an active agent; force it instead, and
// keep every other part of the rotation real.
const rotation = vi.hoisted(() => ({ forceReading: false }));
vi.mock(
	'../../../../renderer/components/DidYouKnow/useDidYouKnowRotation',
	async (importOriginal) => {
		const actual =
			await importOriginal<
				typeof import('../../../../renderer/components/DidYouKnow/useDidYouKnowRotation')
			>();
		return {
			...actual,
			useDidYouKnowRotation: (...args: Parameters<typeof actual.useDidYouKnowRotation>) => {
				const result = actual.useDidYouKnowRotation(...args);
				return rotation.forceReading ? { ...result, isReading: true } : result;
			},
		};
	}
);

function renderModal(onClose = vi.fn()) {
	renderWithLayerStack(<DidYouKnowModal theme={mockTheme} isOpen onClose={onClose} />);
	return {
		onClose,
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

describe('DidYouKnowModal close and stop controls', () => {
	beforeEach(() => {
		resetStore(useSettingsStore);
		rotation.forceReading = false;
	});
	afterEach(() => {
		rotation.forceReading = false;
	});

	it.each([
		['gallery', false],
		['reading', true],
	])('the %s header has an X that closes, beside an Esc hint only a phone drops', (_, reading) => {
		rotation.forceReading = reading;
		const { onClose } = renderModal();
		const close = screen.getByRole('button', { name: 'Close' });
		// A phone hides every `data-shortcut-hint`: the X must never be one.
		expect(close.closest('[data-shortcut-hint]')).toBeNull();
		const hint = screen.getByText('to close');
		expect(hint.closest('[data-shortcut-hint]')).not.toBeNull();
		expect(hint.querySelector('[data-shortcut-keys="Escape"]')).not.toBeNull();

		fireEvent.click(close);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('closes on Escape through the layer stack', () => {
		const { onClose } = renderModal();
		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it.each([
		['gallery', false],
		['reading', true],
	])(
		'offers "Don\'t show this again" in the %s view, which turns tips off and closes',
		(_, reading) => {
			rotation.forceReading = reading;
			useSettingsStore.setState({ didYouKnowEnabled: true });
			const { onClose } = renderModal();

			fireEvent.click(screen.getByRole('button', { name: "Don't show this again" }));
			expect(useSettingsStore.getState().didYouKnowEnabled).toBe(false);
			expect(onClose).toHaveBeenCalledTimes(1);
		}
	);
});
