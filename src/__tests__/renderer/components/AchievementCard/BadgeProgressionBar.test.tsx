import { createRef } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { mockTheme } from './_fixtures';
import { BadgeProgressionBar } from '../../../../renderer/components/AchievementCard/components/BadgeProgressionBar';
import { BadgeHero } from '../../../../renderer/components/AchievementCard/components/BadgeHero';
import { CONDUCTOR_BADGES } from '../../../../renderer/constants/conductorBadges';

// The mock paints only Level 6, so the other levels exercise the silhouette fallback.
vi.mock('../../../../renderer/utils/conductorPortraits', () => ({
	getConductorPortraitSrc: (id: string | null | undefined) =>
		id === 'chief-conductor' ? '/portraits/chief-conductor.webp' : null,
}));

function renderBar(selectedBadge: number | null = null, currentLevel = 6) {
	const onToggleBadge = vi.fn();
	render(
		<BadgeProgressionBar
			theme={mockTheme}
			allBadges={CONDUCTOR_BADGES}
			currentLevel={currentLevel}
			selectedBadge={selectedBadge}
			badgeContainerRef={createRef<HTMLDivElement>()}
			onToggleBadge={onToggleBadge}
		/>
	);
	return { onToggleBadge };
}

const shownLevel = () => screen.queryByTestId('badge-tooltip')?.getAttribute('data-level') ?? null;

describe('BadgeProgressionBar level card', () => {
	it('previews a level on hover and drops the preview on leave', () => {
		renderBar();
		expect(shownLevel()).toBeNull();

		fireEvent.mouseEnter(screen.getByTestId('badge-segment-3'));
		expect(shownLevel()).toBe('3');

		fireEvent.mouseLeave(screen.getByTestId('badge-segment-3'));
		expect(shownLevel()).toBeNull();
	});

	it('lets a hover show over the pinned level, then returns to the pin', () => {
		const { onToggleBadge } = renderBar(2);
		expect(shownLevel()).toBe('2');

		fireEvent.mouseEnter(screen.getByTestId('badge-segment-9'));
		expect(shownLevel()).toBe('9');
		fireEvent.mouseLeave(screen.getByTestId('badge-segment-9'));
		expect(shownLevel()).toBe('2');

		fireEvent.click(screen.getByTestId('badge-segment-9'));
		expect(onToggleBadge).toHaveBeenCalledWith(9);
	});

	it("shows a reached level's painting in full color", () => {
		renderBar(6);
		const portrait = within(screen.getByTestId('badge-tooltip')).getByTestId('conductor-portrait');

		expect(portrait).toHaveAttribute('data-portrait', 'painting');
		expect(portrait).not.toHaveAttribute('data-locked');
		expect(within(portrait).getByRole('img')).toHaveAttribute(
			'src',
			'/portraits/chief-conductor.webp'
		);
	});

	it('dims a locked level and falls back to the silhouette while it has no painting', () => {
		renderBar(11);
		const card = screen.getByTestId('badge-tooltip');
		const portrait = within(card).getByTestId('conductor-portrait');

		expect(portrait).toHaveAttribute('data-locked', 'true');
		expect(portrait).toHaveAttribute('data-portrait', 'silhouette');
		expect(portrait.style.filter).toContain('grayscale');
		expect(within(card).getByText('Locked')).toBeInTheDocument();
	});

	it('falls back to the silhouette when a painting fails to load', () => {
		renderBar(6);
		const portrait = within(screen.getByTestId('badge-tooltip')).getByTestId('conductor-portrait');

		fireEvent.error(within(portrait).getByRole('img'));

		expect(portrait).toHaveAttribute('data-portrait', 'silhouette');
	});
});

describe('BadgeHero portrait', () => {
	it("fills the circle with the current level's painting", () => {
		render(<BadgeHero currentBadge={CONDUCTOR_BADGES[5]} currentLevel={6} theme={mockTheme} />);

		expect(screen.getByTestId('conductor-portrait')).toHaveAttribute('data-portrait', 'painting');
		expect(screen.getByTestId('badge-hero-level')).toHaveTextContent('6');
	});

	it('keeps the faded silhouette at level 0', () => {
		render(<BadgeHero currentBadge={null} currentLevel={0} theme={mockTheme} />);

		const portrait = screen.getByTestId('conductor-portrait');
		expect(portrait).toHaveAttribute('data-portrait', 'silhouette');
		expect(within(portrait).getByRole('img')).toHaveStyle({ opacity: '0.3' });
		expect(screen.queryByTestId('badge-hero-level')).toBeNull();
	});
});
