import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextMenu } from '../../../../renderer/components/ui/ContextMenu';
import { mockTheme } from '../../../helpers/mockTheme';

const menu = (focusOnOpen: boolean, onDismiss = vi.fn()) => (
	<ContextMenu x={10} y={10} theme={mockTheme} onDismiss={onDismiss} focusOnOpen={focusOnOpen}>
		<button type="button">Rename</button>
		<button type="button" disabled>
			Archive
		</button>
		<button type="button">Promote</button>
	</ContextMenu>
);

describe('ContextMenu opened from the keyboard', () => {
	const pageKeys = vi.fn();

	afterEach(() => {
		window.removeEventListener('keydown', pageKeys);
		pageKeys.mockClear();
	});

	it('walks the enabled rows without the page seeing the keys, then returns focus', () => {
		window.addEventListener('keydown', pageKeys);
		const list = document.body.appendChild(document.createElement('button'));
		list.focus();
		const { unmount } = render(menu(true));
		expect(screen.getByText('Rename')).toHaveFocus();

		fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
		expect(screen.getByText('Promote')).toHaveFocus();
		fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
		expect(screen.getByText('Rename')).toHaveFocus();
		expect(pageKeys).not.toHaveBeenCalled();

		unmount();
		expect(list).toHaveFocus();
		list.remove();
	});

	it('leaves focus alone when opened with the pointer', () => {
		render(menu(false));
		expect(document.body).toHaveFocus();
	});
});
