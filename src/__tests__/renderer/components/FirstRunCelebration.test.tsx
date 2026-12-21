/**
 * The first Auto Run's Opening Night playbill: the run printed on the ticket,
 * the standing-ovation note past 15 minutes only, Take a Bow and Enter close
 * it, and the gilt Leaderboard button only for a user who has not joined.
 */

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { FirstRunCelebration } from '../../../renderer/components/FirstRunCelebration';
import { mockTheme } from '../../helpers/mockTheme';

vi.mock('canvas-confetti', () => ({ default: vi.fn() }));
vi.mock('../../../renderer/hooks/ui/useModalLayer', () => ({ useModalLayer: vi.fn() }));

const FIVE_MINUTES = 5 * 60 * 1000;
const TWENTY_MINUTES = 20 * 60 * 1000;

function renderCelebration(props: Partial<Parameters<typeof FirstRunCelebration>[0]> = {}) {
	const onClose = vi.fn();
	render(
		<FirstRunCelebration
			theme={mockTheme}
			elapsedTimeMs={FIVE_MINUTES}
			completedTasks={3}
			totalTasks={5}
			onClose={onClose}
			disableConfetti
			{...props}
		/>
	);
	return { onClose };
}

describe('FirstRunCelebration', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('bills the first Auto Run and prints the run on the ticket', () => {
		renderCelebration();

		expect(screen.getByTestId('playbill-header')).toHaveTextContent('OPENING NIGHT');
		expect(screen.getByTestId('playbill-subtitle')).toHaveTextContent('Your first Auto Run');
		expect(screen.getByTestId('first-run-running-time')).toHaveTextContent('5 minutes');
		expect(screen.getByTestId('first-run-acts')).toHaveTextContent('3 of 5');
		expect(screen.getByText('A well-tuned Auto Run can play for hours, even days.')).toBeTruthy();
		expect(screen.getByText('Next on the programme')).toBeTruthy();
		expect(screen.getAllByRole('listitem')).toHaveLength(3);
	});

	it('adds the standing-ovation note only past 15 minutes', () => {
		renderCelebration();
		expect(screen.queryByTestId('playbill-note')).toBeNull();
	});

	it('shows the standing-ovation note for a long first run', () => {
		renderCelebration({ elapsedTimeMs: TWENTY_MINUTES });
		expect(screen.getByTestId('playbill-note')).toHaveTextContent('over 15 minutes');
	});

	it('closes after the bow', () => {
		const { onClose } = renderCelebration();

		fireEvent.click(screen.getByRole('button', { name: 'Take a Bow' }));
		expect(screen.getByRole('button', { name: 'Bravo!' })).toBeDisabled();
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('closes on Enter', () => {
		const { onClose } = renderCelebration();

		fireEvent.keyDown(window, { key: 'Enter' });
		act(() => {
			vi.advanceTimersByTime(1000);
		});
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('offers the Leaderboard to an unregistered user and opens it after the curtain', () => {
		const onOpenLeaderboardRegistration = vi.fn();
		const { onClose } = renderCelebration({ onOpenLeaderboardRegistration });

		fireEvent.click(screen.getByRole('button', { name: 'Join Global Leaderboard' }));
		act(() => {
			vi.advanceTimersByTime(1100);
		});
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onOpenLeaderboardRegistration).toHaveBeenCalledTimes(1);
	});

	it('hides the Leaderboard button from a registered user', () => {
		renderCelebration({ onOpenLeaderboardRegistration: vi.fn(), isLeaderboardRegistered: true });
		expect(screen.queryByRole('button', { name: 'Join Global Leaderboard' })).toBeNull();
	});

	it('shortens the Leaderboard button label instead of wrapping it', () => {
		// A narrow card under a wide font: the label row "wants" 10px per
		// character but has only 120px, so the full label would wrap.
		const scrollWidth = vi
			.spyOn(HTMLElement.prototype, 'scrollWidth', 'get')
			.mockImplementation(function (this: HTMLElement) {
				return this.hasAttribute('data-label-fits') ? (this.textContent ?? '').length * 10 : 0;
			});
		const clientWidth = vi
			.spyOn(HTMLElement.prototype, 'clientWidth', 'get')
			.mockImplementation(function (this: HTMLElement) {
				return this.hasAttribute('data-label-fits') ? 120 : 0;
			});
		onTestFinished(() => {
			scrollWidth.mockRestore();
			clientWidth.mockRestore();
		});

		renderCelebration({ onOpenLeaderboardRegistration: vi.fn() });

		expect(screen.getByRole('button', { name: 'Leaderboard' })).toBeInTheDocument();
		expect(screen.queryByText('Join Global Leaderboard')).toBeNull();
	});
});
