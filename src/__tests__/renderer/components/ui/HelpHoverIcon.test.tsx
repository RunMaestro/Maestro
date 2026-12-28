/**
 * @file HelpHoverIcon.test.tsx
 * @description Tests for the `?` icon that holds a surface's "how this works"
 * text in a tooltip instead of a permanent line of layout.
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { HelpHoverIcon } from '../../../../renderer/components/ui/HelpHoverIcon';
import { mockTheme } from '../../../helpers/mockTheme';

const HELP = 'Drag to reorder. Items run one at a time per agent.';

function renderIcon() {
	render(<HelpHoverIcon theme={mockTheme} label={HELP} ariaLabel="How this works" />);
	return screen.getByRole('button', { name: 'How this works' });
}

describe('HelpHoverIcon', () => {
	it('renders no help text until the icon is hovered', () => {
		const button = renderIcon();
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

		fireEvent.mouseEnter(button.parentElement!);
		expect(screen.getByRole('tooltip')).toHaveTextContent(HELP);

		fireEvent.mouseLeave(button.parentElement!);
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
	});

	it('opens for a keyboard user who tabs onto the icon, and describes the button', () => {
		const button = renderIcon();

		fireEvent.focus(button);
		const tip = screen.getByRole('tooltip');
		expect(tip).toHaveTextContent(HELP);
		expect(button).toHaveAttribute('aria-describedby', tip.id);

		fireEvent.blur(button);
		expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
	});

	it('wraps long help text instead of drawing one long line', () => {
		const button = renderIcon();
		fireEvent.mouseEnter(button.parentElement!);
		expect(screen.getByRole('tooltip').className).not.toContain('whitespace-nowrap');
	});

	it('keeps a click on the icon from reaching the row or header beneath it', () => {
		const onRowClick = vi.fn();
		render(
			<div onClick={onRowClick}>
				<HelpHoverIcon theme={mockTheme} label={HELP} ariaLabel="How this works" />
			</div>
		);
		fireEvent.click(screen.getByRole('button', { name: 'How this works' }));
		expect(onRowClick).not.toHaveBeenCalled();
	});
});
