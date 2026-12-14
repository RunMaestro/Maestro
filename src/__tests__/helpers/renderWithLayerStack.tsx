import React from 'react';
import { render, type RenderOptions } from '@testing-library/react';
import { LayerStackProvider } from '../../renderer/contexts/LayerStackContext';

/**
 * Render a React element wrapped in `LayerStackProvider`, with `rerender`
 * preserving the provider wrapper.
 */
export function renderWithLayerStack(
	ui: React.ReactElement,
	options?: Omit<RenderOptions, 'wrapper'>
) {
	const result = render(<LayerStackProvider>{ui}</LayerStackProvider>, options);
	return {
		...result,
		rerender: (newUi: React.ReactElement) =>
			result.rerender(<LayerStackProvider>{newUi}</LayerStackProvider>),
	};
}
