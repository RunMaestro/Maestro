import { fireEvent, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { QuickActionRow } from '../../../../renderer/components/QuickActionsModal/components/QuickActionRow';
import { THEMES } from '../../../../renderer/constants/themes';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../../shared/colorContrast';

it('keeps command descriptions and shortcut keys readable through hover and keyboard selection', () => {
	const props = {
		action: {
			id: 'preview',
			label: 'Preview',
			subtext: 'Open preview',
			action: vi.fn(),
			shortcut: { id: 'preview', label: 'Preview', keys: ['Meta', 'p'] },
		},
		showNumber: true,
		numberBadge: 1,
		now: 0,
		selectedItemRef: null,
		onClick: vi.fn(),
	};
	const { getByText, getByRole, rerender } = render(
		<QuickActionRow {...props} theme={THEMES.dracula} isSelected={false} />
	);
	const row = getByRole('button');
	const description = getByText(props.action.subtext);
	const key = getByText('P', { selector: 'kbd' });

	for (const theme of Object.values(THEMES)) {
		rerender(<QuickActionRow {...props} theme={theme} isSelected={false} />);
		for (const state of ['idle', 'hover', 'selected']) {
			if (state === 'hover') fireEvent.mouseEnter(row);
			if (state === 'selected') rerender(<QuickActionRow {...props} theme={theme} isSelected />);
			const surface =
				state === 'idle' ? theme.colors.bgActivity : getComputedStyle(row).backgroundColor;
			for (const [element, background] of [
				[description, surface],
				[key, getComputedStyle(key).backgroundColor],
			] as const) {
				const fg = cssColorToHex(getComputedStyle(element).color);
				const bg = cssColorToHex(background);
				const context = `${theme.id} ${state} ${element.textContent}`;
				if (!fg || !bg) throw new Error(`Expected opaque colors for ${context}`);
				expect(contrastRatio(fg, bg), context).toBeGreaterThanOrEqual(AA_CONTRAST);
			}
		}
		fireEvent.mouseLeave(row);
	}
});
