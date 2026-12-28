/**
 * The shared celebration shell: the Opening Night playbill is opt-in (the
 * Standing Ovation keeps its plain card), a playbill card takes the gilt edge
 * unless the caller sets one, and Enter / Escape bring the curtain down once.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	CelebrationOverlay,
	GILT_CARD_SHADOW,
} from '../../../../renderer/components/ui/CelebrationOverlay';
import { THEATRE_COLORS } from '../../../../renderer/utils/theatrePalette';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('canvas-confetti', () => ({ default: vi.fn() }));
vi.mock('../../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

function card(): HTMLElement {
	return screen.getByRole('dialog').firstElementChild as HTMLElement;
}

describe('CelebrationOverlay', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('draws no playbill and keeps the theme accent edge by default', () => {
		render(
			<CelebrationOverlay theme={mockTheme} priority={1} layerName="Plain" onClose={vi.fn()}>
				<p>body</p>
			</CelebrationOverlay>
		);

		expect(screen.queryByTestId('playbill-header')).toBeNull();
		expect(card().style.border).toContain('2px solid');
		expect(card().style.boxShadow).not.toBe(GILT_CARD_SHADOW);
	});

	it('dresses the card as an Opening Night playbill when asked', () => {
		render(
			<CelebrationOverlay
				theme={mockTheme}
				priority={1}
				layerName="Playbill"
				onClose={vi.fn()}
				playbill={{ subtitle: 'Your first Auto Run', note: 'A standing ovation' }}
			>
				<p>body</p>
			</CelebrationOverlay>
		);

		const header = screen.getByTestId('playbill-header');
		expect(header).toHaveTextContent('OPENING NIGHT');
		expect(screen.getByTestId('playbill-subtitle')).toHaveTextContent('Your first Auto Run');
		expect(screen.getByTestId('playbill-note')).toHaveTextContent('A standing ovation');
		// The bill sits above the caller's content.
		expect(
			header.compareDocumentPosition(screen.getByText('body')) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		const gilt = document.createElement('div');
		gilt.style.borderColor = THEATRE_COLORS.gold;
		expect(card().style.border).toContain(gilt.style.borderColor);
	});

	it('lets a caller override the playbill edge', () => {
		render(
			<CelebrationOverlay
				theme={mockTheme}
				priority={1}
				layerName="Playbill"
				borderColor="#123456"
				onClose={vi.fn()}
				playbill={{ subtitle: 'x' }}
			>
				<p>body</p>
			</CelebrationOverlay>
		);

		expect(card().style.border).toContain('rgb(18, 52, 86)');
	});

	it.each(['Enter', 'Escape'])('closes once on %s after the close delay', (key) => {
		vi.useFakeTimers();
		const onClose = vi.fn();
		render(
			<CelebrationOverlay
				theme={mockTheme}
				priority={1}
				layerName="Keys"
				closeDelayMs={500}
				onClose={onClose}
			>
				<p>body</p>
			</CelebrationOverlay>
		);

		fireEvent.keyDown(window, { key });
		fireEvent.keyDown(window, { key });
		act(() => {
			vi.advanceTimersByTime(499);
		});
		expect(onClose).not.toHaveBeenCalled();
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
