/**
 * Each patron painting is wired to its own file: a swapped import would paint
 * the wrong patron on an empty state or a celebration, with nothing failing.
 */

import { describe, expect, it } from 'vitest';
import { PATRON_ART } from '../../../renderer/constants/patronArt';

describe('PATRON_ART', () => {
	it.each(Object.entries(PATRON_ART))('%s points at patrons/%s.webp', (name, src) => {
		expect(src).toMatch(new RegExp(`patrons/${name}\\.webp$`));
	});

	it('includes the keyboard patron for the Keyboard Mastery celebration', () => {
		expect(PATRON_ART.keyboard).toBeTruthy();
	});
});
