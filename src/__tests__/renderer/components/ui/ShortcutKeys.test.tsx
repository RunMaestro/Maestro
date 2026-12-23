/**
 * Tests for ShortcutKeys - a chord drawn as one cap per key.
 */

import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ShortcutKeys } from '../../../../renderer/components/ui/ShortcutKeys';
import { formatKey } from '../../../../renderer/utils/shortcutFormatter';
import { mockTheme } from '../../../helpers/mockTheme';

const KEYS = ['Meta', 'Shift', 'k'];

describe('ShortcutKeys', () => {
	it('draws each key of the chord as its own cap, in order', () => {
		const { container } = render(<ShortcutKeys theme={mockTheme} keys={KEYS} />);
		const caps = Array.from(container.querySelectorAll('kbd > kbd'));

		expect(caps.map((cap) => cap.textContent)).toEqual(KEYS.map((key) => formatKey(key)));
	});

	// A screen reader or a copied selection must not read "CtrlShiftK".
	it('keeps the keys apart in the text content', () => {
		const { container } = render(<ShortcutKeys theme={mockTheme} keys={KEYS} />);

		expect(container.textContent).toBe(KEYS.map((key) => formatKey(key)).join(' '));
	});

	it('renders nothing for an unbound action', () => {
		const { container } = render(<ShortcutKeys theme={mockTheme} keys={[]} />);

		expect(container).toBeEmptyDOMElement();
	});
});
