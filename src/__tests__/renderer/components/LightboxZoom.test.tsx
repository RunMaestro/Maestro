/**
 * Zoom inside the two image lightboxes (#2103): the thumbnails that open them
 * show a zoom-in cursor, but the image inside could not be enlarged.
 */

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, createEvent } from '@testing-library/react';
import { LightboxModal } from '../../../renderer/components/LightboxModal';
import { AutoRunLightbox } from '../../../renderer/components/AutoRun/AutoRunLightbox';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { createMockTheme } from '../../helpers/mockTheme';

const theme = createMockTheme();

function chatLightbox(onClose: () => void, image = 'a.png') {
	return (
		<LayerStackProvider>
			<LightboxModal
				image={image}
				stagedImages={['a.png', 'b.png']}
				onClose={onClose}
				onNavigate={vi.fn()}
				onDelete={vi.fn()}
				theme={theme}
			/>
		</LayerStackProvider>
	);
}

function autoRunLightbox(onClose: () => void, image: string | null = 'a.png') {
	return (
		<LayerStackProvider>
			<AutoRunLightbox
				theme={theme}
				attachmentsList={['a.png', 'b.png']}
				attachmentPreviews={
					new Map([
						['a.png', 'data:image/png;base64,a'],
						['b.png', 'data:image/png;base64,b'],
					])
				}
				lightboxFilename={image}
				lightboxExternalUrl={null}
				onClose={onClose}
				onNavigate={vi.fn()}
				onDelete={vi.fn()}
			/>
		</LayerStackProvider>
	);
}

const transform = () => screen.getByRole('img').parentElement!.style.transform;
const FITTED = 'translate(0px, 0px) scale(1)';

describe.each([
	['LightboxModal', chatLightbox],
	['AutoRunLightbox', autoRunLightbox],
])('%s zoom', (_name, lightbox) => {
	it('enlarges the image on a trackpad pinch and keeps it from the page zoom', () => {
		render(lightbox(vi.fn()));
		const img = screen.getByRole('img');
		const pinch = createEvent.wheel(img, { deltaY: -50, ctrlKey: true });
		fireEvent(img, pinch);
		expect(transform()).toContain('scale(1.5)');
		expect(pinch.defaultPrevented).toBe(true);
	});

	it('zooms with the buttons without closing', () => {
		const onClose = vi.fn();
		render(lightbox(onClose));
		fireEvent.click(screen.getByLabelText('Zoom in'));
		expect(transform()).toContain('scale(1.25)');
		fireEvent.click(screen.getByLabelText('Fit to window'));
		expect(transform()).toBe(FITTED);
		expect(onClose).not.toHaveBeenCalled();
	});

	it('zooms with the bare keys, but not while the delete confirmation is on top', () => {
		render(lightbox(vi.fn()));
		fireEvent.keyDown(window, { key: '+' });
		expect(transform()).toContain('scale(1.25)');
		fireEvent.click(screen.getByTitle(/^Delete image/));
		fireEvent.keyDown(window, { key: '+' });
		expect(transform()).toContain('scale(1.25)');
	});

	it('pans a zoomed image, and the click that ends the drag does not close it', () => {
		const onClose = vi.fn();
		render(lightbox(onClose));
		fireEvent.click(screen.getByLabelText('Zoom in'));
		const stage = screen.getByTestId('lightbox-stage');
		fireEvent.mouseDown(screen.getByRole('img'), { button: 0, clientX: 100, clientY: 100 });
		fireEvent.mouseMove(window, { clientX: 160, clientY: 130 });
		fireEvent.mouseUp(window, { clientX: 160, clientY: 130 });
		fireEvent.click(stage, { clientX: 160, clientY: 130 });
		expect(transform()).toContain('translate(60px, 30px)');
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.mouseDown(stage, { button: 0, clientX: 5, clientY: 5 });
		fireEvent.mouseUp(window, { clientX: 5, clientY: 5 });
		fireEvent.click(stage, { clientX: 5, clientY: 5 });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('returns to the fitted size on the next image', () => {
		const { rerender } = render(lightbox(vi.fn()));
		fireEvent.click(screen.getByLabelText('Zoom in'));
		rerender(lightbox(vi.fn(), 'b.png'));
		expect(transform()).toBe(FITTED);
	});
});

it('AutoRunLightbox zooms on a pinch when it was mounted closed', () => {
	const { rerender } = render(autoRunLightbox(vi.fn(), null));
	rerender(autoRunLightbox(vi.fn()));
	fireEvent.wheel(screen.getByRole('img'), { deltaY: -50, ctrlKey: true });
	expect(transform()).toContain('scale(1.5)');
});
