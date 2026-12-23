import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { SegmentedControl } from '../../../../renderer/components/ui/SegmentedControl';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../../shared/colorContrast';
import { THEMES } from '../../../../shared/themes';
import { mockTheme } from '../../../helpers/mockTheme';

const options = [
	{ value: 'a', label: 'A' },
	{ value: 'b', label: 'B', disabled: true },
	{ value: 'c', label: 'C' },
] as const;

it('keeps the selected label readable across palettes and when switching between bars and pills', () => {
	const props = { options, onChange: vi.fn(), ariaLabel: 'Pick' };
	const { rerender } = render(<SegmentedControl {...props} value="a" theme={THEMES.dracula} />);
	for (const theme of Object.values(THEMES)) {
		for (const appearance of ['bar', 'pills'] as const) {
			rerender(<SegmentedControl {...props} value="c" theme={theme} appearance={appearance} />);
			const selected = screen.getByRole('radio', { checked: true });
			const style = getComputedStyle(selected);
			const text = cssColorToHex(style.color);
			const fill = cssColorToHex(style.backgroundColor);
			const context = `${theme.id} ${appearance}`;
			if (!text || !fill) throw new Error(`Selection depends on its parent in ${context}`);
			if (appearance === 'pills') expect(fill).toBe(cssColorToHex(theme.colors.accent));
			expect(contrastRatio(text, fill), context).toBeGreaterThanOrEqual(AA_CONTRAST);
		}
	}
});

describe('SegmentedControl disabled option', () => {
	it('cannot be clicked and is stepped over by the arrow keys', () => {
		const onChange = vi.fn();
		render(
			<SegmentedControl
				value="a"
				onChange={onChange}
				options={options}
				theme={mockTheme}
				ariaLabel="Pick"
				testId="seg"
			/>
		);
		expect(screen.getByTestId('seg-b')).toBeDisabled();
		fireEvent.click(screen.getByTestId('seg-b'));
		expect(onChange).not.toHaveBeenCalled();

		fireEvent.keyDown(screen.getByTestId('seg'), { key: 'ArrowRight' });
		expect(onChange).toHaveBeenLastCalledWith('c');
		fireEvent.keyDown(screen.getByTestId('seg'), { key: 'ArrowLeft' });
		expect(onChange).toHaveBeenLastCalledWith('c');
	});
});

describe('SegmentedControl as tabs', () => {
	it('is a tab strip that says which tab is showing', () => {
		render(
			<SegmentedControl
				value="c"
				onChange={vi.fn()}
				options={options}
				theme={mockTheme}
				ariaLabel="Sections"
				asTabs
			/>
		);
		expect(screen.getByRole('tablist', { name: 'Sections' })).toBeInTheDocument();
		expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('C');
		expect(screen.queryByRole('radio')).toBeNull();
	});
});
