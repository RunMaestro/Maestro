/**
 * The About card's default size fills the window's height once the gilt
 * frame hangs at full weight above and below it, and keeps its fixed width.
 * Modal still clamps the result, so a saved size or a short window wins.
 */

import { describe, expect, it } from 'vitest';
import {
	ABOUT_FRAME_MARGIN,
	ABOUT_FRAME_THICKNESS,
	ABOUT_WIDTH,
	aboutDefaultSize,
} from '../../../../renderer/components/About/aboutSize';
import { resolveModalSize } from '../../../../renderer/utils/modalSizing';

const ABOUT_MIN_SIZE = { width: 480, height: 440 };

describe('aboutDefaultSize', () => {
	it.each([640, 900, 1117])('leaves exactly a full-weight frame above and below at %ipx', (h) => {
		const size = aboutDefaultSize({ width: 1440, height: h });

		expect(size.width).toBe(ABOUT_WIDTH);
		expect((h - size.height) / 2).toBe(ABOUT_FRAME_THICKNESS + ABOUT_FRAME_MARGIN);
	});

	it('is taller than the old fixed 768px card on a 900px window', () => {
		const viewport = { width: 1440, height: 900 };
		const size = resolveModalSize({
			defaultSize: aboutDefaultSize(viewport),
			minSize: ABOUT_MIN_SIZE,
			viewport,
		});

		expect(size.height).toBeGreaterThan(768);
		expect(size.height).toBeLessThanOrEqual(900 - 2 * ABOUT_FRAME_THICKNESS);
	});

	it('lets a size the user saved win over the default', () => {
		const viewport = { width: 1440, height: 900 };
		const size = resolveModalSize({
			savedSize: { width: 700, height: 600 },
			defaultSize: aboutDefaultSize(viewport),
			minSize: ABOUT_MIN_SIZE,
			viewport,
		});

		expect(size).toEqual({ width: 700, height: 600 });
	});

	it('never goes under the card minimum on a short window (the frame thins instead)', () => {
		const viewport = { width: 1440, height: 520 };
		const size = resolveModalSize({
			defaultSize: aboutDefaultSize(viewport),
			minSize: ABOUT_MIN_SIZE,
			viewport,
		});

		expect(size.height).toBe(ABOUT_MIN_SIZE.height);
	});
});
