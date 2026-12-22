import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { SegmentedControl } from '../../../../renderer/components/ui/SegmentedControl';
import { mockTheme } from '../../../helpers/mockTheme';

const options = [
	{ value: 'a', label: 'A' },
	{ value: 'b', label: 'B', disabled: true },
	{ value: 'c', label: 'C' },
] as const;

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
