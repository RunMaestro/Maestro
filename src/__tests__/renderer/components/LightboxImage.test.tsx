/**
 * Tests for LightboxImage: a pan must never close the lightbox.
 *
 * The owning lightbox root closes on click. A pan that ends on the image, the
 * toolbar, or the backdrop is delivered as a click to that root, so the stage
 * has to swallow it. A press that stays put must still reach the root.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import { LightboxImage } from '../../../renderer/components/ui/LightboxImage';

vi.mock('lucide-react', () => ({
	Maximize: () => <svg />,
	ZoomIn: () => <svg />,
	ZoomOut: () => <svg />,
}));

vi.mock('../../../renderer/hooks/ui/useIsTopLayer', () => ({
	useIsTopLayer: () => true,
}));

function renderLightbox() {
	const onClose = vi.fn();
	const utils = render(
		<div onClick={onClose} data-testid="root">
			<LightboxImage src="a.png" alt="A" layerPriority={1} />
		</div>
	);
	const img = utils.getByAltText('A');
	const stage = utils.getByTestId('lightbox-stage');
	const zoomIn = utils.getByLabelText('Zoom in');
	return { ...utils, onClose, img, stage, zoomIn, root: utils.getByTestId('root') };
}

function zoomInOnce(zoomIn: HTMLElement) {
	fireEvent.click(zoomIn);
}

describe('LightboxImage click handling', () => {
	it('closes on a stationary backdrop click when zoomed', () => {
		const { stage, zoomIn, onClose } = renderLightbox();
		zoomInOnce(zoomIn);
		fireEvent.mouseDown(stage, { clientX: 100, clientY: 100 });
		fireEvent.mouseUp(window, { clientX: 100, clientY: 100 });
		fireEvent.click(stage, { clientX: 100, clientY: 100 });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('swallows the click a pan leaves on the root when the release is off the image', () => {
		const { stage, zoomIn, root, onClose } = renderLightbox();
		zoomInOnce(zoomIn);
		fireEvent.mouseDown(stage, { clientX: 100, clientY: 100 });
		fireEvent.mouseMove(window, { clientX: 160, clientY: 100 });
		fireEvent.mouseUp(window, { clientX: 160, clientY: 100 });
		// The browser delivers the click to the common ancestor, the root.
		fireEvent.click(root, { clientX: 160, clientY: 100 });
		expect(onClose).not.toHaveBeenCalled();
	});

	it('tracks movement through the whole press, not only the endpoints', () => {
		const { stage, zoomIn, root, onClose } = renderLightbox();
		zoomInOnce(zoomIn);
		fireEvent.mouseDown(stage, { clientX: 100, clientY: 100 });
		fireEvent.mouseMove(window, { clientX: 200, clientY: 100 });
		fireEvent.mouseMove(window, { clientX: 101, clientY: 100 });
		fireEvent.mouseUp(window, { clientX: 101, clientY: 100 });
		fireEvent.click(root, { clientX: 101, clientY: 100 });
		expect(onClose).not.toHaveBeenCalled();
	});

	it('keeps the pan through a secondary-button press and release', () => {
		const { stage, zoomIn, root, onClose } = renderLightbox();
		zoomInOnce(zoomIn);
		fireEvent.mouseDown(stage, { button: 0, clientX: 100, clientY: 100 });
		fireEvent.mouseMove(window, { clientX: 160, clientY: 100 });
		fireEvent.mouseDown(stage, { button: 2, clientX: 160, clientY: 100 });
		fireEvent.mouseUp(window, { button: 2, clientX: 160, clientY: 100 });
		fireEvent.mouseUp(window, { button: 0, clientX: 160, clientY: 100 });
		fireEvent.click(root, { clientX: 160, clientY: 100 });
		expect(onClose).not.toHaveBeenCalled();
	});

	it('drops the suppression when no click follows the release', async () => {
		vi.useFakeTimers();
		try {
			const { stage, zoomIn, root, onClose } = renderLightbox();
			zoomInOnce(zoomIn);
			fireEvent.mouseDown(stage, { clientX: 100, clientY: 100 });
			fireEvent.mouseMove(window, { clientX: 160, clientY: 100 });
			fireEvent.mouseUp(window, { clientX: 160, clientY: 100 });
			await act(async () => {
				vi.runOnlyPendingTimers();
			});
			fireEvent.click(root, { clientX: 100, clientY: 100 });
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});
