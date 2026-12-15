/**
 * About Maestro spends its spare height on the medallion first, then on the
 * open timeline, and leaves the rest to the hall. The answer must not depend
 * on which layout was on screen when the window was measured, or the card
 * would flip between two layouts for ever.
 */

import { describe, expect, it } from 'vitest';
import {
	ABOUT_COMPACT_LAYOUT,
	ABOUT_LAYOUT_SLACK,
	ABOUT_MEDALLION_MAX,
	ABOUT_MEDALLION_MIN,
	aboutHeroMinHeight,
	planAboutLayout,
	type AboutLayout,
} from '../../../../renderer/components/About/aboutLayout';

/** The stack under the hall with the smallest medallion and the timeline shut. */
const COMPACT_STACK = 560;
const TIMELINE = 104;
const MEDALLION_RANGE = ABOUT_MEDALLION_MAX - ABOUT_MEDALLION_MIN;

/** The stack's height as the browser would lay it out under `layout`. */
function stackUnder(layout: AboutLayout): number {
	return (
		COMPACT_STACK +
		(layout.medallion - ABOUT_MEDALLION_MIN) / 2 +
		(layout.timelineOpen ? TIMELINE : 0)
	);
}

/** A body with `spare` px past the compact content. */
function bodyWith(spare: number): number {
	return aboutHeroMinHeight(ABOUT_MEDALLION_MIN) + COMPACT_STACK + spare;
}

function plan(spare: number, current: AboutLayout = ABOUT_COMPACT_LAYOUT): AboutLayout {
	return planAboutLayout({
		bodyHeight: bodyWith(spare),
		stackHeight: stackUnder(current),
		current,
		timelineHeight: TIMELINE,
	});
}

describe('planAboutLayout', () => {
	it('keeps the layout it has until the window is measured', () => {
		const current = { medallion: 120, timelineOpen: true };

		expect(
			planAboutLayout({ bodyHeight: 0, stackHeight: 0, current, timelineHeight: TIMELINE })
		).toBe(current);
	});

	it.each([-200, 0, ABOUT_LAYOUT_SLACK])('stays compact with %ipx to spare', (spare) => {
		expect(plan(spare)).toEqual(ABOUT_COMPACT_LAYOUT);
	});

	it('grows the medallion by what is spare past the slack, in whole steps', () => {
		expect(plan(ABOUT_LAYOUT_SLACK + 41)).toEqual({
			medallion: ABOUT_MEDALLION_MIN + 40,
			timelineOpen: false,
		});
	});

	it('takes the medallion to its largest before it opens the timeline', () => {
		const almost = ABOUT_LAYOUT_SLACK + MEDALLION_RANGE + TIMELINE - 1;

		expect(plan(almost)).toEqual({ medallion: ABOUT_MEDALLION_MAX, timelineOpen: false });
		expect(plan(almost + 1)).toEqual({ medallion: ABOUT_MEDALLION_MAX, timelineOpen: true });
	});

	it('never opens a timeline that does not exist', () => {
		expect(
			planAboutLayout({
				bodyHeight: bodyWith(2000),
				stackHeight: COMPACT_STACK,
				current: ABOUT_COMPACT_LAYOUT,
				timelineHeight: 0,
			})
		).toEqual({ medallion: ABOUT_MEDALLION_MAX, timelineOpen: false });
	});

	it.each([-50, 30, 57, 100, 150, 190, 208, 260, 900])(
		'settles in one step with %ipx to spare',
		(spare) => {
			const first = plan(spare);

			// Measured again under the layout it chose, the window gives the same answer.
			expect(plan(spare, first)).toEqual(first);
		}
	);

	it('holds a layout that still fits when the slack is gone, and drops it once it does not', () => {
		const open = { medallion: ABOUT_MEDALLION_MAX, timelineOpen: true };
		const justFits = MEDALLION_RANGE + TIMELINE;

		expect(plan(justFits, open)).toEqual(open);
		expect(plan(justFits - 1, open)).toEqual({
			medallion: ABOUT_MEDALLION_MAX,
			timelineOpen: false,
		});
		expect(plan(MEDALLION_RANGE - 1, open)).toEqual({
			medallion: ABOUT_MEDALLION_MAX - 4,
			timelineOpen: false,
		});
	});

	it('does not shrink the medallion for a timeline the user opened by hand', () => {
		// Room for the largest medallion, not for the timeline: the user opens it anyway.
		const spare = ABOUT_LAYOUT_SLACK + MEDALLION_RANGE;
		const byHand = { medallion: ABOUT_MEDALLION_MAX, timelineOpen: true };

		expect(plan(spare, byHand).medallion).toBe(ABOUT_MEDALLION_MAX);
	});
});

describe('aboutHeroMinHeight', () => {
	it('gives the hall half of what the medallion grows by (the stack takes the other half)', () => {
		expect(aboutHeroMinHeight(ABOUT_MEDALLION_MAX) - aboutHeroMinHeight(ABOUT_MEDALLION_MIN)).toBe(
			MEDALLION_RANGE / 2
		);
	});
});
