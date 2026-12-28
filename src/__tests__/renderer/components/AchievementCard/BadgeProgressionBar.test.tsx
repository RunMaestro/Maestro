import { createRef } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { level5Stats, mockTheme } from './_fixtures';
import { BadgeProgressionBar } from '../../../../renderer/components/AchievementCard/components/BadgeProgressionBar';
import { BadgeHero } from '../../../../renderer/components/AchievementCard/components/BadgeHero';
import { BadgeHistoryTimeline } from '../../../../renderer/components/AchievementCard/components/BadgeHistoryTimeline';
import {
	formatBadgeHistoryDate,
	getBadgeHistoryRows,
	theatreTimelineHeight,
	theatreTimelinePanelHeight,
	THEATRE_TIMELINE_GAP,
} from '../../../../renderer/components/AchievementCard/utils/badgeHistory';
import { CONDUCTOR_BADGES } from '../../../../renderer/constants/conductorBadges';
import type { AchievementCardVariant } from '../../../../renderer/components/AchievementCard/types';

// The mock paints only Level 6 (plus level 0's empty orchestra), so the other levels exercise the silhouette fallback.
vi.mock('../../../../renderer/utils/conductorPortraits', () => ({
	getConductorPortraitSrc: (id: string | null | undefined) =>
		id === 'chief-conductor' ? '/portraits/chief-conductor.webp' : null,
	getNoBadgePortraitSrc: () => '/portraits/empty-orchestra.webp',
}));

function renderBar(
	selectedBadge: number | null = null,
	currentLevel = 6,
	variant: AchievementCardVariant = 'standard'
) {
	const onToggleBadge = vi.fn();
	render(
		<BadgeProgressionBar
			theme={mockTheme}
			allBadges={CONDUCTOR_BADGES}
			currentLevel={currentLevel}
			selectedBadge={selectedBadge}
			badgeContainerRef={createRef<HTMLDivElement>()}
			onToggleBadge={onToggleBadge}
			variant={variant}
		/>
	);
	return { onToggleBadge };
}

const shownLevel = () => screen.queryByTestId('badge-tooltip')?.getAttribute('data-level') ?? null;

describe('BadgeProgressionBar level card', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});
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

	it.each([0, 6, 11])(
		'reserves every level at current level %s, exposing only the selected content',
		(currentLevel) => {
			renderBar(2, currentLevel, 'theatre');
			const card = screen.getByTestId('badge-tooltip');
			const stack = card.parentElement!;
			expect(stack.children).toHaveLength(CONDUCTOR_BADGES.length);
			for (const [index, candidate] of Array.from(stack.children).entries()) {
				expect(candidate).toHaveStyle({ gridArea: '1 / 1' });
				expect(candidate).toHaveTextContent(CONDUCTOR_BADGES[index].description);
				expect(candidate).toHaveTextContent(CONDUCTOR_BADGES[index].flavorText);
				if (candidate !== card) {
					expect(candidate).toHaveAttribute('aria-hidden', 'true');
					expect(candidate).not.toBeVisible();
				}
			}
			expect(within(stack).getAllByRole('button')).toHaveLength(1);
			const flavor = within(card).getByText(`"${CONDUCTOR_BADGES[1].flavorText}"`);
			if (currentLevel >= 2) {
				expect(flavor).toBeVisible();
				expect(within(card).getByText('Unlocked')).toBeVisible();
			} else {
				expect(flavor).not.toBeVisible();
				expect(within(card).getByText('Locked')).toBeVisible();
			}
			fireEvent.mouseEnter(screen.getByTestId('badge-segment-11'));
			expect(screen.getByTestId('badge-tooltip').parentElement).toBe(stack);
			expect(shownLevel()).toBe('11');
		}
	);

	it('limits the card to available space and recalculates on resize', () => {
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
			this: HTMLElement
		) {
			return {
				top: 100,
				bottom: 110,
				left: 0,
				right: 460,
				width: 460,
				height: 10,
				x: 0,
				y: 100,
				toJSON() {},
			} as DOMRect;
		});
		vi.stubGlobal('innerHeight', 200);
		vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(240);
		renderBar(2, 6, 'theatre');
		const stack = screen.getByTestId('badge-tooltip').parentElement!;
		expect(stack).toHaveStyle({ maxHeight: '84px' });
		vi.stubGlobal('innerHeight', 500);
		fireEvent.resize(window);
		expect(stack).toHaveStyle({ maxHeight: '374px' });
		expect(stack).toHaveClass('top-full');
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

	it('paints the empty orchestra at full strength at level 0', () => {
		render(<BadgeHero currentBadge={null} currentLevel={0} theme={mockTheme} />);

		const portrait = screen.getByTestId('conductor-portrait');
		expect(portrait).toHaveAttribute('data-portrait', 'painting');
		const painting = within(portrait).getByRole('img');
		expect(painting).toHaveAttribute('src', '/portraits/empty-orchestra.webp');
		expect(painting).toHaveAttribute('alt', 'No badge yet: an empty orchestra');
		expect(painting.style.opacity).toBe('');
		expect(screen.queryByTestId('badge-hero-level')).toBeNull();
	});

	it('falls back to the faded silhouette at level 0 when the painting fails to load', () => {
		render(<BadgeHero currentBadge={null} currentLevel={0} theme={mockTheme} />);

		const portrait = screen.getByTestId('conductor-portrait');
		fireEvent.error(within(portrait).getByRole('img'));

		expect(portrait).toHaveAttribute('data-portrait', 'silhouette');
		expect(within(portrait).getByRole('img')).toHaveStyle({ opacity: '0.3' });
	});
});

describe('BadgeProgressionBar theatre variant', () => {
	it('draws one bulb per level, lit up to the current level', () => {
		renderBar(null, 4, 'theatre');

		const lit = CONDUCTOR_BADGES.map((badge) =>
			screen.getByTestId(`badge-segment-${badge.level}`).getAttribute('data-lit')
		);
		expect(lit).toEqual(CONDUCTOR_BADGES.map((badge) => String(badge.level <= 4)));
	});

	it('keeps the hover preview and the click toggle on a bulb', () => {
		const { onToggleBadge } = renderBar(null, 4, 'theatre');

		fireEvent.mouseEnter(screen.getByTestId('badge-segment-8'));
		expect(shownLevel()).toBe('8');
		fireEvent.mouseLeave(screen.getByTestId('badge-segment-8'));
		expect(shownLevel()).toBeNull();

		fireEvent.click(screen.getByTestId('badge-segment-8'));
		expect(onToggleBadge).toHaveBeenCalledWith(8);
	});
});

describe('BadgeHero theatre variant', () => {
	it('names the level being conducted under the painting', () => {
		render(
			<BadgeHero
				currentBadge={CONDUCTOR_BADGES[5]}
				currentLevel={6}
				theme={mockTheme}
				variant="theatre"
			/>
		);

		expect(screen.getByTestId('conductor-portrait')).toHaveAttribute('data-portrait', 'painting');
		expect(screen.getByTestId('badge-hero-level')).toHaveTextContent('Level 6 of 11');
		expect(screen.getByText(CONDUCTOR_BADGES[5].name)).toBeInTheDocument();
	});

	it('hangs half of the medallion above the card, at the size it is given', () => {
		render(
			<BadgeHero
				currentBadge={CONDUCTOR_BADGES[5]}
				currentLevel={6}
				theme={mockTheme}
				variant="theatre"
				portraitSize={168}
			/>
		);

		expect(screen.getByTestId('badge-hero-medallion')).toHaveStyle({
			width: '168px',
			height: '168px',
			marginTop: '-84px',
		});
	});

	it('shows No Badge Yet at level 0', () => {
		render(<BadgeHero currentBadge={null} currentLevel={0} theme={mockTheme} variant="theatre" />);

		expect(screen.getByText('No Badge Yet')).toBeInTheDocument();
		expect(screen.getByText('Level 0 of 11')).toBeInTheDocument();
		expect(screen.queryByTestId('badge-hero-level')).toBeNull();
		expect(screen.getByAltText('No badge yet: an empty orchestra')).toBeInTheDocument();
	});
});

describe('BadgeHistoryTimeline', () => {
	const history = level5Stats.badgeHistory;

	it('opens and closes on its own when no owner holds its state', () => {
		render(<BadgeHistoryTimeline theme={mockTheme} badgeHistory={history} currentBadgeLevel={5} />);
		const toggle = screen.getByTestId('badge-timeline-toggle');

		expect(screen.queryByTestId('badge-timeline')).toBeNull();
		fireEvent.click(toggle);
		expect(
			within(screen.getByTestId('badge-timeline')).getByText('Apprentice')
		).toBeInTheDocument();
		fireEvent.click(toggle);
		expect(screen.queryByTestId('badge-timeline')).toBeNull();
	});

	it('follows its owner, and hands a click back instead of acting on it', () => {
		const onToggle = vi.fn();
		const { rerender } = render(
			<BadgeHistoryTimeline
				theme={mockTheme}
				badgeHistory={history}
				currentBadgeLevel={5}
				open
				onToggle={onToggle}
			/>
		);

		expect(screen.getByTestId('badge-timeline')).toBeInTheDocument();
		fireEvent.click(screen.getByTestId('badge-timeline-toggle'));
		expect(onToggle).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('badge-timeline')).toBeInTheDocument();

		rerender(
			<BadgeHistoryTimeline
				theme={mockTheme}
				badgeHistory={history}
				currentBadgeLevel={5}
				open={false}
				onToggle={onToggle}
			/>
		);
		expect(screen.queryByTestId('badge-timeline')).toBeNull();
	});

	it('prints the theatre panel at the height About was told it would take', () => {
		render(
			<BadgeHistoryTimeline
				theme={mockTheme}
				badgeHistory={history}
				currentBadgeLevel={5}
				variant="theatre"
				open
			/>
		);

		// Five levels: three rows in the first column, two in the second.
		const panel = screen.getByTestId('badge-timeline');
		const height = theatreTimelinePanelHeight(history!.length);
		expect(panel).toHaveStyle({ height: `${height}px`, marginTop: `${THEATRE_TIMELINE_GAP}px` });
		expect(panel.style.gridTemplateRows).toBe('repeat(3, 20px)');
		expect(theatreTimelineHeight(history, 5)).toBe(height + THEATRE_TIMELINE_GAP);
	});

	it('gives a level a sync skipped its own row, bounded by the next recorded unlock', () => {
		const level4At = new Date(2026, 9, 25).getTime();
		const level8At = new Date(2026, 10, 15).getTime();
		const rows = getBadgeHistoryRows(
			[
				{ level: 8, unlockedAt: level8At },
				{ level: 4, unlockedAt: level4At },
			],
			9
		);

		expect(rows.map((row) => row.level)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		const by4 = `by ${formatBadgeHistoryDate(level4At)}`;
		const by8 = `by ${formatBadgeHistoryDate(level8At)}`;
		expect(rows.map((row) => row.dateLabel)).toEqual([
			by4,
			by4,
			by4,
			formatBadgeHistoryDate(level4At),
			by8,
			by8,
			by8,
			formatBadgeHistoryDate(level8At),
			'Date unknown',
		]);
	});

	it('adds no height when there is no timeline to open', () => {
		expect(theatreTimelineHeight([{ level: 1, unlockedAt: 1 }], 1)).toBe(0);
		expect(theatreTimelineHeight(undefined, 0)).toBe(0);
	});
});
