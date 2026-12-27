/**
 * A refusal must not look like a failure, a success or the token line, in any
 * theme Maestro ships.
 */

import { describe, expect, it } from 'vitest';
import { refusalColor } from '../../../../renderer/components/UsageDashboard/refusalColors';
import {
	AA_LARGE_CONTRAST,
	colorDistance,
	contrastRatio,
	cssColorToHex,
} from '../../../../shared/colorContrast';
import { THEMES } from '../../../../shared/themes';

/** Closer than this, two series in one chart are hard to tell apart. */
const MIN_DISTANCE = 15;

describe('refusalColor', () => {
	it.each(Object.values(THEMES).map((theme) => [theme.id, theme] as const))(
		'%s: apart from Failed, Completed and the accent, and readable',
		(_id, theme) => {
			const color = refusalColor(theme);
			for (const role of ['error', 'success', 'accent'] as const) {
				const other = cssColorToHex(theme.colors[role]);
				if (other) expect(colorDistance(color, other)).toBeGreaterThan(MIN_DISTANCE);
			}
			expect(contrastRatio(color, theme.colors.bgMain)).toBeGreaterThan(AA_LARGE_CONTRAST);
		}
	);
});
