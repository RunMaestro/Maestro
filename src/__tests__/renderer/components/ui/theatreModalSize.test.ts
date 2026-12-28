/**
 * A theatre card's default height CAP is the window's height less the gilt
 * frame at full weight above and below it, at the card's own width. The card
 * fits its content under that cap (Modal `fitContentHeight`). Modal still
 * clamps the cap, so a saved size or a short window wins.
 */

import { describe, expect, it } from 'vitest';
import {
	THEATRE_FRAME_MARGIN,
	THEATRE_FRAME_THICKNESS,
	theatreModalDefaultSize,
} from '../../../../renderer/components/ui/theatreModalSize';
import { ABOUT_WIDTH } from '../../../../renderer/components/About/aboutSize';
import { resolveModalSize } from '../../../../renderer/utils/modalSizing';

const ABOUT_MIN_SIZE = { width: 480, height: 440 };

describe('theatreModalDefaultSize', () => {
	it.each([640, 900, 1117])('leaves exactly a full-weight frame above and below at %ipx', (h) => {
		const size = theatreModalDefaultSize({ width: 1440, height: h }, ABOUT_WIDTH);

		expect(size.width).toBe(ABOUT_WIDTH);
		expect((h - size.height) / 2).toBe(THEATRE_FRAME_THICKNESS + THEATRE_FRAME_MARGIN);
	});

	it('keeps the width each card asks for', () => {
		expect(theatreModalDefaultSize({ width: 1440, height: 900 }, 480).width).toBe(480);
	});

	it('caps the About card above the old fixed 768px on a 900px window', () => {
		const viewport = { width: 1440, height: 900 };
		const size = resolveModalSize({
			defaultSize: theatreModalDefaultSize(viewport, ABOUT_WIDTH),
			minSize: ABOUT_MIN_SIZE,
			viewport,
		});

		expect(size.height).toBeGreaterThan(768);
		expect(size.height).toBeLessThanOrEqual(900 - 2 * THEATRE_FRAME_THICKNESS);
	});

	it('lets a size the user saved replace the default cap', () => {
		const viewport = { width: 1440, height: 900 };
		const size = resolveModalSize({
			savedSize: { width: 700, height: 600 },
			defaultSize: theatreModalDefaultSize(viewport, ABOUT_WIDTH),
			minSize: ABOUT_MIN_SIZE,
			viewport,
		});

		expect(size).toEqual({ width: 700, height: 600 });
	});

	it('never goes under the card minimum on a short window (the frame thins instead)', () => {
		const viewport = { width: 1440, height: 520 };
		const size = resolveModalSize({
			defaultSize: theatreModalDefaultSize(viewport, ABOUT_WIDTH),
			minSize: ABOUT_MIN_SIZE,
			viewport,
		});

		expect(size.height).toBe(ABOUT_MIN_SIZE.height);
	});
});
