/**
 * The update marquee spells the version the way the board shows it, whatever
 * form the update check hands in.
 */

import { describe, expect, it } from 'vitest';
import { marqueeVersionLabel } from '../../../../renderer/components/UpdateMarquee/UpdateMarquee';

describe('marqueeVersionLabel', () => {
	it.each([
		['1.1.6', 'V 1.1.6'],
		['v1.1.6', 'V 1.1.6'],
		[' V1.2.0 ', 'V 1.2.0'],
		['1.1.4-rc', 'V 1.1.4-RC'],
	])('shows %s as %s', (version, label) => {
		expect(marqueeVersionLabel(version)).toBe(label);
	});
});
