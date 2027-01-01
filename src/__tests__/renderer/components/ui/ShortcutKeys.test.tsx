/**
 * Tests for ShortcutKeys - a chord drawn as one cap per key.
 */

import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ShortcutKeys } from '../../../../renderer/components/ui/ShortcutKeys';
import { DEFAULT_SHORTCUTS } from '../../../../renderer/constants/shortcuts';
import * as platformUtils from '../../../../renderer/utils/platformUtils';
import { formatKey, formatShortcutKeys } from '../../../../renderer/utils/shortcutFormatter';
import { mockTheme } from '../../../helpers/mockTheme';

const KEYS = ['Meta', 'Shift', 'k'];

describe('ShortcutKeys', () => {
	it('draws each key of the chord as its own cap, in order', () => {
		const { container } = render(<ShortcutKeys theme={mockTheme} keys={KEYS} />);
		const caps = Array.from(container.querySelectorAll('kbd'));

		expect(caps.map((cap) => cap.textContent)).toEqual(KEYS.map((key) => formatKey(key)));
	});

	// A screen reader or a copied selection must not read "CtrlShiftK".
	it('keeps the keys apart in the text content', () => {
		const { container } = render(<ShortcutKeys theme={mockTheme} keys={KEYS} />);

		expect(container).toHaveTextContent(formatShortcutKeys(KEYS));
	});

	it('draws distinct Control and Windows keycaps for Crew HQ', () => {
		const keyboardPlatform = vi.spyOn(platformUtils, 'isMacOSKeyboard').mockReturnValue(false);
		try {
			const { container } = render(
				<ShortcutKeys theme={mockTheme} keys={DEFAULT_SHORTCUTS.openCrew.keys} />
			);

			expect(container).toHaveTextContent('Ctrl+Win+C');
		} finally {
			keyboardPlatform.mockRestore();
		}
	});

	it('renders nothing for an unbound action', () => {
		const { container } = render(<ShortcutKeys theme={mockTheme} keys={[]} />);

		expect(container).toBeEmptyDOMElement();
	});
});
