/**
 * Tests for FilterableSelect - the dropdown that picks one option from a list
 * the user narrows by typing.
 *
 * What it must get right: the filter takes focus and narrows by fuzzy match,
 * the keys it handles never reach the host (a card that submits on Enter or
 * closes on Escape), and focus lands where the close came from.
 */

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import {
	FilterableSelect,
	type FilterableSelectOption,
} from '../../../../renderer/components/ui/FilterableSelect';
import { mockTheme } from '../../../helpers/mockTheme';

const OPTIONS: FilterableSelectOption[] = [
	{ value: 'a', label: 'Fix header', hint: 'active' },
	{ value: 'b', label: 'Pricing page', hint: 'busy' },
	{ value: 'c', label: 'Footer links' },
];

function setup(props: Partial<React.ComponentProps<typeof FilterableSelect>> = {}) {
	const onChange = vi.fn();
	const hostKeyDown = vi.fn();
	render(
		<div onKeyDown={hostKeyDown}>
			<FilterableSelect
				theme={mockTheme}
				options={OPTIONS}
				value="a"
				onChange={onChange}
				prefix="To"
				ariaLabel="Target tab"
				testId="select"
				{...props}
			/>
			<button type="button">elsewhere</button>
		</div>
	);
	const trigger = screen.getByTestId('select') as HTMLButtonElement;
	const open = () => {
		fireEvent.click(trigger);
		const menu = screen.getByTestId('select-menu');
		return { menu, input: within(menu).getByRole('textbox') as HTMLInputElement };
	};
	const rows = () => screen.getAllByTestId('select-option').map((row) => row.textContent);
	return { onChange, hostKeyDown, trigger, open, rows };
}

describe('FilterableSelect', () => {
	it('shows the prefix and the chosen label, or the empty label for an unknown value', () => {
		const { trigger } = setup();
		expect(trigger.textContent).toBe('To:Fix header');
		expect(trigger.getAttribute('aria-label')).toBe('Target tab: Fix header');
	});

	it('shows the empty label when no option has the value', () => {
		setup({ value: 'gone', emptyLabel: 'Choose a tab' });
		expect(screen.getByTestId('select').textContent).toBe('To:Choose a tab');
	});

	it('opens with every option, the filter focused, and the chosen one marked', () => {
		const { open, rows } = setup();
		const { menu, input } = open();

		expect(document.activeElement).toBe(input);
		expect(rows()).toEqual(['Fix headeractive', 'Pricing pagebusy', 'Footer links']);
		expect(within(menu).getAllByRole('option')[0].getAttribute('aria-selected')).toBe('true');
	});

	it('narrows by fuzzy match, best first, and says when nothing matches', () => {
		const { open, rows } = setup();
		const { menu, input } = open();

		fireEvent.change(input, { target: { value: 'fl' } });
		expect(rows()).toEqual(['Footer links']);
		expect(within(menu).getByText('1 of 3')).toBeTruthy();

		fireEvent.change(input, { target: { value: 'qqq' } });
		expect(within(menu).getByText('No matches')).toBeTruthy();
	});

	it('picks with the arrows and Enter, keeps the keys from the host, and refocuses the trigger', () => {
		const { open, onChange, hostKeyDown, trigger } = setup();
		const { input } = open();

		fireEvent.keyDown(input, { key: 'ArrowDown' });
		fireEvent.keyDown(input, { key: 'Enter' });

		expect(onChange).toHaveBeenCalledWith('b');
		expect(hostKeyDown).not.toHaveBeenCalled();
		expect(screen.queryByTestId('select-menu')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it('leaves Enter, Escape, and the arrows to an IME while it composes without reaching the host', () => {
		const { open, onChange, hostKeyDown } = setup();
		const { input } = open();

		fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
		fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
		fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
		fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
		fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });

		expect(onChange).not.toHaveBeenCalled();
		expect(hostKeyDown).not.toHaveBeenCalled();
		expect(screen.getByTestId('select-menu')).toBeTruthy();
		expect(document.activeElement).toBe(input);

		// Once the composition ends, Enter picks the highlighted (unmoved) option.
		fireEvent.keyDown(input, { key: 'ArrowDown' });
		fireEvent.keyDown(input, { key: 'Enter' });
		expect(onChange).toHaveBeenCalledWith('b');
	});

	it('does not report a pick of the option already chosen', () => {
		const { open, onChange } = setup();
		open();

		fireEvent.click(screen.getAllByTestId('select-option')[0]);

		expect(onChange).not.toHaveBeenCalled();
		expect(screen.queryByTestId('select-menu')).toBeNull();
	});

	it('hands focus to focusOnClose instead of the trigger', () => {
		const focusOnClose = vi.fn();
		const { open, trigger } = setup({ focusOnClose });
		const { input } = open();

		fireEvent.keyDown(input, { key: 'Enter' });

		expect(focusOnClose).toHaveBeenCalledTimes(1);
		expect(document.activeElement).not.toBe(trigger);
	});

	it('Escape clears the filter first, then closes without reaching the host', () => {
		const { open, hostKeyDown, onChange } = setup();
		const { input } = open();
		fireEvent.change(input, { target: { value: 'foot' } });

		fireEvent.keyDown(input, { key: 'Escape' });
		expect(input.value).toBe('');
		expect(screen.getByTestId('select-menu')).toBeTruthy();

		fireEvent.keyDown(input, { key: 'Escape' });
		expect(screen.queryByTestId('select-menu')).toBeNull();
		expect(hostKeyDown).not.toHaveBeenCalled();
		expect(onChange).not.toHaveBeenCalled();
	});

	it('Tab closes the menu back onto the trigger', () => {
		const { open, trigger } = setup();
		const { input } = open();

		fireEvent.keyDown(input, { key: 'Tab' });

		expect(screen.queryByTestId('select-menu')).toBeNull();
		expect(document.activeElement).toBe(trigger);
	});

	it('a click elsewhere closes it and leaves focus where the click put it', async () => {
		const { open, onChange } = setup();
		open();
		// The outside-click listener attaches a tick after opening.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		const elsewhere = screen.getByText('elsewhere');
		elsewhere.focus();

		fireEvent.click(elsewhere);

		expect(screen.queryByTestId('select-menu')).toBeNull();
		expect(document.activeElement).toBe(elsewhere);
		expect(onChange).not.toHaveBeenCalled();
	});

	it('the trigger toggles the menu and does nothing while disabled', () => {
		const { trigger } = setup();
		fireEvent.click(trigger);
		expect(screen.getByTestId('select-menu')).toBeTruthy();
		fireEvent.click(trigger);
		expect(screen.queryByTestId('select-menu')).toBeNull();
	});

	it('does not open while disabled', () => {
		setup({ disabled: true });
		fireEvent.click(screen.getByTestId('select'));
		expect(screen.queryByTestId('select-menu')).toBeNull();
	});
});
