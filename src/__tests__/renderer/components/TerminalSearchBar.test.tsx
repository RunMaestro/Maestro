import { describe, expect, it, vi } from 'vitest';
import { TerminalSearchBar } from '../../../renderer/components/TerminalSearchBar';
import { MODAL_PRIORITIES } from '../../../renderer/constants/modalPriorities';
import { createLayerProbe, pressEscape } from '../../helpers/layerProbe';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

function setup() {
	const probe = createLayerProbe();
	const ui = (isOpen: boolean, onClose: () => void) => (
		<>
			<probe.Probe />
			<TerminalSearchBar
				theme={mockTheme}
				isOpen={isOpen}
				onClose={onClose}
				onSearch={() => true}
				onSearchNext={() => true}
				onSearchPrevious={() => true}
			/>
		</>
	);
	return { probe, ui };
}

describe('TerminalSearchBar layer', () => {
	it('registers a non-blocking overlay only while it is open', () => {
		const { probe, ui } = setup();
		const view = renderWithLayerStack(ui(false, vi.fn()));
		expect(probe.layers()).toEqual([]);

		view.rerender(ui(true, vi.fn()));
		expect(probe.layers()).toEqual([
			expect.objectContaining({
				type: 'overlay',
				priority: MODAL_PRIORITIES.SLASH_AUTOCOMPLETE,
				blocksLowerLayers: false,
				capturesFocus: false,
				blocksAppShortcuts: true,
				focusTrap: 'none',
				allowClickOutside: true,
			}),
		]);

		view.rerender(ui(false, vi.fn()));
		expect(probe.layers()).toEqual([]);
	});

	it('closes on Escape with the newest onClose, and does nothing once closed', () => {
		const { ui } = setup();
		const first = vi.fn();
		const newest = vi.fn();
		const view = renderWithLayerStack(ui(true, first));
		view.rerender(ui(true, newest));

		pressEscape();
		expect(first).not.toHaveBeenCalled();
		expect(newest).toHaveBeenCalledTimes(1);

		view.rerender(ui(false, newest));
		pressEscape();
		expect(newest).toHaveBeenCalledTimes(1);
	});
});
