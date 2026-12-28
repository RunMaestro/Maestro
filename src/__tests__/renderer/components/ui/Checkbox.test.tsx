import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { Checkbox } from '../../../../renderer/components/ui/Checkbox';
import { mockTheme } from '../../../helpers/mockTheme';

describe('Checkbox', () => {
	it('reports the new boolean, not the event, through a label', () => {
		const onChange = vi.fn();
		render(
			<label>
				<Checkbox theme={mockTheme} checked={false} onChange={onChange} />
				Include
			</label>
		);
		fireEvent.click(screen.getByLabelText('Include'));
		expect(onChange).toHaveBeenCalledWith(true);
	});

	it('shows the mixed state as a DOM indeterminate, and clears it once checked', () => {
		const { rerender } = render(
			<Checkbox
				theme={mockTheme}
				checked={false}
				indeterminate
				onChange={vi.fn()}
				aria-label="All"
			/>
		);
		const box = screen.getByRole('checkbox', { name: 'All' }) as HTMLInputElement;
		expect(box.indeterminate).toBe(true);
		expect(box).not.toBeChecked();

		rerender(
			<Checkbox theme={mockTheme} checked indeterminate onChange={vi.fn()} aria-label="All" />
		);
		expect(box.indeterminate).toBe(false);
		expect(box).toBeChecked();
	});

	it('forwards its ref to the native input', () => {
		const ref = { current: null as HTMLInputElement | null };
		render(
			<Checkbox ref={ref} theme={mockTheme} checked={false} onChange={vi.fn()} aria-label="Ref" />
		);
		expect(ref.current).toBe(screen.getByRole('checkbox', { name: 'Ref' }));
	});

	it('passes disabled to the native input so the browser blocks it', () => {
		render(
			<Checkbox theme={mockTheme} checked={false} disabled onChange={vi.fn()} aria-label="Off" />
		);
		expect(screen.getByRole('checkbox', { name: 'Off' })).toBeDisabled();
	});
});
