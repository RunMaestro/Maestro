/**
 * Tests for sidePanelsFit: the arithmetic that decides whether both side
 * panels may be open as columns.
 */

import { describe, it, expect } from 'vitest';
import { sidePanelsFit, MAIN_PANEL_MIN_WIDTH } from '../../../renderer/utils/sidePanelFit';
import { RIGHT_PANEL_MIN_WIDTH } from '../../../renderer/constants/rightPanel';

describe('sidePanelsFit', () => {
	const floor = MAIN_PANEL_MIN_WIDTH + RIGHT_PANEL_MIN_WIDTH;

	it('fits an iPad mini on its side with the default Left Bar', () => {
		expect(sidePanelsFit({ viewportWidth: 1133, leftWidth: 256 })).toBe(true);
	});

	it('does not fit an upright iPad Air or Pro 11, where the Right Bar ran off screen', () => {
		expect(sidePanelsFit({ viewportWidth: 820, leftWidth: 256 })).toBe(false);
		expect(sidePanelsFit({ viewportWidth: 834, leftWidth: 256 })).toBe(false);
	});

	it('stops fitting once the Left Bar is dragged wide enough', () => {
		expect(sidePanelsFit({ viewportWidth: 1133, leftWidth: 1133 - floor })).toBe(true);
		expect(sidePanelsFit({ viewportWidth: 1133, leftWidth: 1133 - floor + 1 })).toBe(false);
	});
});
