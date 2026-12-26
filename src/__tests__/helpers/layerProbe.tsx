import { fireEvent } from '@testing-library/react';
import { useLayerStack } from '../../renderer/contexts/LayerStackContext';
import type { LayerStackAPI } from '../../renderer/hooks/ui/useLayerStack';
import type { Layer } from '../../renderer/types/layer';

/**
 * Reads the layer stack from outside the tree. Render `<probe.Probe />` inside
 * the same `LayerStackProvider` as the surface under test.
 */
export function createLayerProbe() {
	let stack: LayerStackAPI | null = null;
	const api = () => {
		if (!stack) throw new Error('Render <probe.Probe /> inside LayerStackProvider first');
		return stack;
	};
	return {
		Probe: () => {
			stack = useLayerStack();
			return null;
		},
		stack: api,
		/** Each open layer without the values that differ on every run. */
		layers: () =>
			api()
				.getLayers()
				.map((layer: Layer) => {
					const {
						id: _id,
						onEscape: _onEscape,
						focusOrigin: _focusOrigin,
						...rest
					} = layer as Layer & Record<string, unknown>;
					// An omitted flag means `true` to the stack, so both spellings compare equal.
					return { blocksAppShortcuts: true, ...rest };
				}),
	};
}

/** Escape the way the user presses it: on whatever has focus. */
export function pressEscape() {
	fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
}
