/**
 * The Keyboard Mastery level-up playbill: the level billed under the marquee
 * and printed on the ticket beside the keyboard patron, who is up next (or
 * the top of the bill), and the bow or Enter closing it once.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	KeyboardMasteryCelebration,
	keyboardBilling,
} from '../../../renderer/components/KeyboardMasteryCelebration';
import { PATRON_ART } from '../../../renderer/constants/patronArt';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('canvas-confetti', () => ({ default: vi.fn() }));
vi.mock('../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

function renderLevel(level: number) {
	const onClose = vi.fn();
	render(
		<KeyboardMasteryCelebration theme={mockTheme} level={level} onClose={onClose} disableConfetti />
	);
	return { onClose };
}

describe('keyboardBilling', () => {
	it('prefixes a level name with Keyboard once', () => {
		expect(keyboardBilling('Student')).toBe('Keyboard Student');
		expect(keyboardBilling('Keyboard Maestro')).toBe('Keyboard Maestro');
	});
});

describe('KeyboardMasteryCelebration', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('bills the level and prints it on the ticket beside the keyboard patron', () => {
		renderLevel(1);

		expect(screen.getByTestId('playbill-header')).toHaveTextContent('OPENING NIGHT');
		expect(screen.getByTestId('playbill-subtitle')).toHaveTextContent('Keyboard Student');
		expect(screen.getByTestId('keyboard-mastery-level')).toHaveTextContent('2');
		expect(screen.getByTestId('keyboard-mastery-next')).toHaveTextContent('Performer');
		expect(screen.getByTestId('keyboard-mastery-patron').getAttribute('src')).toBe(
			PATRON_ART.keyboard
		);
		expect(screen.getByText('Keep using shortcuts to reach Performer!')).toBeTruthy();
	});

	it('puts the top level at the top of the bill', () => {
		renderLevel(4);

		expect(screen.getByTestId('playbill-subtitle')).toHaveTextContent('Keyboard Maestro');
		expect(screen.getByTestId('keyboard-mastery-next')).toHaveTextContent('Top of the bill');
		expect(screen.getByText("You've mastered all keyboard shortcuts!")).toBeTruthy();
	});

	it('closes once after the bow', () => {
		const { onClose } = renderLevel(2);

		fireEvent.click(screen.getByRole('button', { name: 'Take a Bow' }));
		fireEvent.keyDown(window, { key: 'Enter' });
		act(() => {
			vi.advanceTimersByTime(800);
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('closes on Escape', () => {
		const { onClose } = renderLevel(0);

		fireEvent.keyDown(window, { key: 'Escape' });
		act(() => {
			vi.advanceTimersByTime(800);
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
