/**
 * @file FilterableSelect.test.tsx
 * @description The filterable dropdown inside a layered modal: with
 * `layerPriority`, Escape closes the open menu and leaves the modal up; a
 * second Escape then reaches the modal.
 */

import { useRef, useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { FilterableSelect } from '../../../../renderer/components/ui/FilterableSelect';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useModalLayer } from '../../../../renderer/hooks/ui/useModalLayer';
import { mockTheme } from '../../../helpers/mockTheme';

const options = [
	{ value: 'a1', label: 'Maestro' },
	{ value: 'a2', label: 'Docs', hint: 'file is on this Mac' },
];

function Host({ onModalEscape }: { onModalEscape: () => void }) {
	const containerRef = useRef<HTMLDivElement>(null);
	useModalLayer(100, 'Host modal', onModalEscape, { containerRef });
	const [value, setValue] = useState<string | null>('a1');
	return (
		<div ref={containerRef}>
			<FilterableSelect
				theme={mockTheme}
				options={options}
				value={value}
				onChange={setValue}
				ariaLabel="Agent"
				testId="picker"
				layerPriority={101}
			/>
		</div>
	);
}

describe('FilterableSelect', () => {
	it('closes its menu on Escape without closing the modal it sits in', () => {
		const onModalEscape = vi.fn();
		render(
			<LayerStackProvider>
				<Host onModalEscape={onModalEscape} />
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('picker'));
		expect(screen.getByTestId('picker-menu')).toBeInTheDocument();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(screen.queryByTestId('picker-menu')).not.toBeInTheDocument();
		expect(onModalEscape).not.toHaveBeenCalled();

		fireEvent.keyDown(window, { key: 'Escape' });
		expect(onModalEscape).toHaveBeenCalledTimes(1);
	});

	it('shows an option hint and picks on click', () => {
		render(
			<LayerStackProvider>
				<Host onModalEscape={vi.fn()} />
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByTestId('picker'));
		expect(screen.getByText('file is on this Mac')).toBeInTheDocument();
		fireEvent.click(screen.getByText('Docs'));

		expect(screen.getByTestId('picker').textContent).toContain('Docs');
	});
});
