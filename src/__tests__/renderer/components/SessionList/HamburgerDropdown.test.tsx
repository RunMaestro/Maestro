/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { HamburgerDropdown } from '../../../../renderer/components/SessionList/HamburgerDropdown';
import { mockTheme } from '../../../helpers/mockTheme';

function renderMenu(isPhone: boolean) {
	const onClose = vi.fn();
	render(
		// The Left Bar is a transformed drawer on a phone, which traps fixed children.
		<div data-testid="drawer">
			<HamburgerDropdown theme={mockTheme} isPhone={isPhone} onClose={onClose}>
				<button>New Agent</button>
			</HamburgerDropdown>
		</div>
	);
	return onClose;
}

describe('HamburgerDropdown', () => {
	it('on a phone, escapes the drawer into a sheet that the X closes', () => {
		const onClose = renderMenu(true);
		const sheet = screen.getByRole('dialog', { name: 'Menu' });

		expect(screen.getByTestId('drawer')).not.toContainElement(sheet);
		expect(within(sheet).getByRole('button', { name: 'New Agent' })).toBeInTheDocument();

		fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
		expect(onClose).toHaveBeenCalledOnce();
	});

	it('on a phone, closes on the first tap outside the sheet, but not on a tap inside it', () => {
		const onClose = renderMenu(true);
		const sheet = screen.getByRole('dialog', { name: 'Menu' });

		fireEvent.click(within(sheet).getByRole('button', { name: 'New Agent' }));
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.click(sheet.parentElement!);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it('on desktop, stays anchored in the Left Bar', () => {
		renderMenu(false);

		expect(screen.queryByRole('dialog')).toBeNull();
		expect(screen.getByTestId('drawer')).toContainElement(
			screen.getByRole('button', { name: 'New Agent' })
		);
	});
});
