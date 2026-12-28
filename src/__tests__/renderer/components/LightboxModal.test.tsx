import { act, fireEvent } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LightboxModal } from '../../../renderer/components/LightboxModal';
import { MODAL_PRIORITIES } from '../../../renderer/constants/modalPriorities';
import { createLayerProbe, pressEscape } from '../../helpers/layerProbe';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const IMAGES = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'];

function setup() {
	const probe = createLayerProbe();
	const onNavigate = vi.fn();
	const ui = (onClose: () => void, open = true) => (
		<>
			<probe.Probe />
			{open && (
				<LightboxModal
					image={IMAGES[0]}
					stagedImages={IMAGES}
					onClose={onClose}
					onNavigate={onNavigate}
					theme={mockTheme}
				/>
			)}
		</>
	);
	return { probe, onNavigate, ui };
}

describe('LightboxModal layer', () => {
	it('registers one blocking overlay while it is open', () => {
		const { probe, ui } = setup();
		const view = renderWithLayerStack(ui(vi.fn()));

		expect(probe.layers()).toEqual([
			{
				type: 'overlay',
				priority: MODAL_PRIORITIES.LIGHTBOX,
				blocksLowerLayers: true,
				capturesFocus: true,
				blocksAppShortcuts: true,
				focusTrap: 'none',
				ariaLabel: 'Image Lightbox',
				allowClickOutside: true,
			},
		]);

		view.rerender(ui(vi.fn(), false));
		expect(probe.layers()).toEqual([]);
	});

	it('closes on Escape with the newest onClose', () => {
		const { ui } = setup();
		const first = vi.fn();
		const newest = vi.fn();
		const view = renderWithLayerStack(ui(first));
		view.rerender(ui(newest));

		pressEscape();

		expect(first).not.toHaveBeenCalled();
		expect(newest).toHaveBeenCalledTimes(1);
	});

	it('leaves its keys alone while another layer is on top, and takes them back after', () => {
		const { probe, onNavigate, ui } = setup();
		renderWithLayerStack(ui(vi.fn()));
		const pressRight = () => fireEvent.keyDown(window, { key: 'ArrowRight' });

		pressRight();
		expect(onNavigate).toHaveBeenCalledTimes(1);
		expect(onNavigate).toHaveBeenLastCalledWith(IMAGES[1]);

		let above = '';
		act(() => {
			above = probe.stack().registerLayer({
				type: 'modal',
				priority: MODAL_PRIORITIES.IMAGE_ANNOTATOR,
				blocksLowerLayers: true,
				capturesFocus: true,
				focusTrap: 'strict',
				onEscape: vi.fn(),
			});
		});
		pressRight();
		expect(onNavigate).toHaveBeenCalledTimes(1);

		act(() => probe.stack().unregisterLayer(above));
		pressRight();
		expect(onNavigate).toHaveBeenCalledTimes(2);
	});

	it('leaves a key alone when the covering layer has registered but not rendered yet', () => {
		const { probe, onNavigate, ui } = setup();
		renderWithLayerStack(ui(vi.fn()));

		act(() => {
			probe.stack().registerLayer({
				type: 'modal',
				priority: MODAL_PRIORITIES.IMAGE_ANNOTATOR,
				blocksLowerLayers: true,
				capturesFocus: true,
				focusTrap: 'strict',
				onEscape: vi.fn(),
			});
			window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
		});

		expect(onNavigate).not.toHaveBeenCalled();
	});
});
