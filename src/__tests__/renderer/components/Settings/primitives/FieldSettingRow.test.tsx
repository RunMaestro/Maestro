import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FieldSettingRow } from '../../../../../renderer/components/Settings/primitives/FieldSettingRow';
import { mockTheme } from '../../../../helpers/mockTheme';

describe('FieldSettingRow', () => {
	it('names the input by the row title, so the title is the only label the row needs', () => {
		const onChange = vi.fn();
		render(
			<FieldSettingRow
				theme={mockTheme}
				title="Daily budget"
				description="The most all agents may spend in a day."
				value="1"
				onChange={onChange}
			/>
		);

		const input = screen.getByLabelText('Daily budget');
		expect(input).toHaveValue('1');
		fireEvent.change(input, { target: { value: '2' } });
		expect(onChange).toHaveBeenCalledWith('2');
	});

	it('submits on Enter only while the value may be saved', () => {
		const onSubmit = vi.fn();
		const { rerender } = render(
			<FieldSettingRow
				theme={mockTheme}
				title="Timeout"
				value="50"
				onChange={vi.fn()}
				onSubmit={onSubmit}
				submitEnabled={false}
			/>
		);

		fireEvent.keyDown(screen.getByLabelText('Timeout'), { key: 'Enter' });
		expect(onSubmit).not.toHaveBeenCalled();

		rerender(
			<FieldSettingRow
				theme={mockTheme}
				title="Timeout"
				value="500"
				onChange={vi.fn()}
				onSubmit={onSubmit}
				submitEnabled
			/>
		);
		fireEvent.keyDown(screen.getByLabelText('Timeout'), { key: 'Enter' });
		expect(onSubmit).toHaveBeenCalledTimes(1);
	});

	it('reads title, description, warning, then the field with its actions and its error', () => {
		render(
			<FieldSettingRow
				theme={mockTheme}
				title="API key"
				description="Stored on this computer."
				warning={<p>The stored key is weak.</p>}
				value="bad key"
				onChange={vi.fn()}
				error="A key is one line with no spaces."
				actions={<button type="button">Save</button>}
				testId="key-field"
			/>
		);

		const order = [
			screen.getByText('API key'),
			screen.getByText('Stored on this computer.'),
			screen.getByText('The stored key is weak.'),
			screen.getByLabelText('API key'),
			screen.getByText('A key is one line with no spaces.'),
		];
		for (let index = 1; index < order.length; index += 1) {
			expect(
				order[index - 1].compareDocumentPosition(order[index]) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		}
		// The test id lands on the field's wrapper, where every FormInput caller already looks.
		const field = screen.getByTestId('key-field');
		expect(field.querySelector('input')).toBe(screen.getByLabelText('API key'));
		expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
	});
});
