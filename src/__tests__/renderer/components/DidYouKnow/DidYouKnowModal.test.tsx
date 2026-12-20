/**
 * @vitest-environment jsdom
 */

/**
 * Did You Know pages with a swipe on a phone or tablet: swipe left for the next
 * tip, right for the previous one, the same steps as the arrow buttons. Its way
 * out (an X, plus Escape) and its way to stop ("Don't show this again") are
 * plain buttons in both the framed gallery and the reading card. The gallery
 * carries no counter, no Esc hint, and no button that opens another surface.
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
	])('the %s header has an X that closes, with no Esc hint or tip counter', (_, reading) => {
		rotation.forceReading = reading;
		const { onClose, dialog } = renderModal();
		const close = screen.getByRole('button', { name: 'Close' });
		// A phone hides every `data-shortcut-hint`: the X must never be one.
		expect(close.closest('[data-shortcut-hint]')).toBeNull();
		expect(screen.queryByText('to close')).toBeNull();
		expect(dialog.querySelector('[data-shortcut-keys="Escape"]')).toBeNull();
		expect(screen.queryByText(/^\d+ of \d+$/)).toBeNull();

		fireEvent.click(close);
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('offers no button that opens another surface or turns a feature on', () => {
		renderModal();
		expect(screen.queryByRole('button', { name: /^(Open|Turn on) / })).toBeNull();
	});

	it('puts Read more and the arrows right after "Don\'t show this again" in the gallery', () => {
		const { dialog } = renderModal();
		const footer = dialog.querySelector('footer');
		const labels = Array.from(footer?.querySelectorAll('button') ?? []).map(
			(button) => button.getAttribute('aria-label') ?? button.textContent
		);
		const docs = labels.includes('Read more') ? ['Read more'] : [];
		expect(labels.slice(0, docs.length + 3)).toEqual([
			"Don't show this again",
			...docs,
			'Previous tip',
			'Next tip',
		]);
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
