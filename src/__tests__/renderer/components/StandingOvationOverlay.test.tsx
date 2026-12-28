/**
 * The Standing Ovation names the level from the badge itself (the top rank is
 * "Titan of the Baton", never the retired "Immortal Maestro"), shows the
 * level's portrait in front of the house, and plays the applause only when
 * the user turned it on, fading it out when the overlay goes away.
 */

import { fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { StandingOvationOverlay } from '../../../renderer/components/StandingOvationOverlay';
import { CONDUCTOR_BADGES } from '../../../renderer/constants/conductorBadges';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

vi.mock('canvas-confetti', () => ({ default: vi.fn() }));

const stopApplause = vi.fn();
const playApplause = vi.fn(() => stopApplause);
vi.mock('../../../renderer/services/levelUpApplause', () => ({
	playLevelUpApplause: () => playApplause(),
}));

const HOUR = 60 * 60 * 1000;

function renderOvation(level: number, props: { playApplause?: boolean } = {}) {
	const badge = CONDUCTOR_BADGES[level - 1];
	return renderWithLayerStack(
		<StandingOvationOverlay
			theme={mockTheme}
			themeMode="dark"
			badge={badge}
			cumulativeTimeMs={badge.requiredTimeMs + HOUR}
			recordTimeMs={2 * HOUR}
			onClose={vi.fn()}
			disableConfetti
			{...props}
		/>
	);
}

describe('StandingOvationOverlay', () => {
	afterEach(() => {
		playApplause.mockClear();
		stopApplause.mockClear();
	});

	it('crowns the top level as Titan of the Baton', () => {
		renderOvation(CONDUCTOR_BADGES.length);

		expect(screen.getByTestId('standing-ovation-badge-name')).toHaveTextContent(
			'Titan of the Baton'
		);
		expect(screen.getByTestId('standing-ovation-level')).toHaveTextContent(
			`Level ${CONDUCTOR_BADGES.length} of ${CONDUCTOR_BADGES.length}`
		);
		expect(document.body.textContent).not.toContain('Immortal Maestro');
	});

	it("shows the new level's portrait in front of the house", () => {
		renderOvation(7);

		const portrait = screen.getByTestId('standing-ovation-portrait');
		expect(portrait.querySelector('[data-testid="conductor-portrait"]')).not.toBeNull();
		expect(screen.getByTestId('standing-ovation-scene')).toBeInTheDocument();
		expect(screen.getByTestId('standing-ovation-badge-name')).toHaveTextContent(
			CONDUCTOR_BADGES[6].name
		);
	});

	it('stays silent unless applause is turned on', () => {
		renderOvation(3);
		expect(playApplause).not.toHaveBeenCalled();
	});

	it('plays the applause once when turned on and fades it out on close', () => {
		const { unmount } = renderOvation(3, { playApplause: true });
		expect(playApplause).toHaveBeenCalledTimes(1);
		expect(stopApplause).not.toHaveBeenCalled();

		unmount();
		expect(stopApplause).toHaveBeenCalledTimes(1);
	});

	it('opens the swag shop without closing the ovation', () => {
		const onClose = vi.fn();
		renderWithLayerStack(
			<StandingOvationOverlay
				theme={mockTheme}
				themeMode="dark"
				badge={CONDUCTOR_BADGES[2]}
				cumulativeTimeMs={CONDUCTOR_BADGES[2].requiredTimeMs + HOUR}
				onClose={onClose}
				disableConfetti
			/>
		);

		fireEvent.click(screen.getByLabelText('Swag shop'));

		expect(window.maestro.shell.openExternal).toHaveBeenCalledWith(
			expect.stringContaining('https://runmaestro.ai/swag/')
		);
		expect(onClose).not.toHaveBeenCalled();
	});

	it('swaps the secondary action labels to their short forms instead of wrapping', () => {
		// A narrow card under a wide font: every label row "wants" 10px per
		// character but has only 120px, so the full labels would wrap.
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

		renderWithLayerStack(
			<StandingOvationOverlay
				theme={mockTheme}
				themeMode="dark"
				badge={CONDUCTOR_BADGES[2]}
				cumulativeTimeMs={CONDUCTOR_BADGES[2].requiredTimeMs + HOUR}
				onClose={vi.fn()}
				onOpenLeaderboardRegistration={vi.fn()}
				disableConfetti
			/>
		);

		const actions = screen.getByTestId('standing-ovation-actions');
		expect(actions).toContainElement(screen.getByText('Leaderboard'));
		expect(actions).toContainElement(screen.getByText('Share'));
		expect(screen.queryByText('Join Global Leaderboard')).not.toBeInTheDocument();
		expect(screen.queryByText('Share Achievement')).not.toBeInTheDocument();
	});
});
