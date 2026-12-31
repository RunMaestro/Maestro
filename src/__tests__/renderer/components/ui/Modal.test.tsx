import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../../helpers/mockTheme';
import { getStatusForeground } from '../../../../shared/colorContrast';
import { Modal, ModalFooter } from '../../../../renderer/components/ui/Modal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

/** RTL `wrapper` form of the LayerStackProvider the other helpers nest inline. */
const LayerStackWrapper = ({ children }: { children: React.ReactNode }) => (
	<LayerStackProvider>{children}</LayerStackProvider>
);

function renderModal(overrides: Partial<React.ComponentProps<typeof Modal>> = {}) {
	const onClose = overrides.onClose ?? vi.fn();

	render(
		<LayerStackProvider>
			<Modal
				theme={mockTheme}
				title="Shared Modal"
				priority={123}
				onClose={onClose}
				resizeKey="shared-modal-test"
				testId="shared-modal-overlay"
				{...overrides}
			>
				<div>Modal body</div>
			</Modal>
		</LayerStackProvider>
	);

	return { onClose };
}

describe('Modal', () => {
	beforeEach(() => {
		useSettingsStore.setState({ modalSizes: {} });
		vi.mocked(window.maestro.settings.set).mockClear();
	});

	it('renders resize handles when resizable with a stable key', () => {
		renderModal();

		expect(screen.getByTestId('modal-resize-handle-se')).toBeInTheDocument();
		expect(
			document.querySelector('[data-modal-resize-key="shared-modal-test"]')
		).toBeInTheDocument();
	});

	it('does not enable resizing without an explicit resizeKey', () => {
		renderModal({ resizeKey: undefined, width: 450, maxHeight: '70vh' });

		expect(screen.queryByTestId('modal-resize-handle-se')).not.toBeInTheDocument();
		expect(document.querySelector('[data-modal-resize-key]')).not.toBeInTheDocument();

		const card = screen.getByText('Modal body').closest('[role="dialog"] > div');
		expect(card).toHaveStyle({ maxHeight: '70vh' });
		expect((card as HTMLElement).style.width).toContain('450px');
	});

	describe('fitContentHeight', () => {
		const cardOf = () =>
			document.querySelector('[data-modal-resize-key="shared-modal-test"]') as HTMLElement;

		it('lets the content set the height and holds the default height as the cap', () => {
			renderModal({ fitContentHeight: true, defaultSize: { width: 500, height: 400 } });

			const card = cardOf();
			expect(card.style.height).toBe('');
			expect(card.style.maxHeight).toBe('400px');
			expect(card.style.width).toBe('500px');
		});

		it('treats a saved height as the cap, never as a fixed height', () => {
			useSettingsStore.setState({
				modalSizes: { 'shared-modal-test': { width: 520, height: 450 } },
			});
			renderModal({ fitContentHeight: true, defaultSize: { width: 500, height: 400 } });

			const card = cardOf();
			expect(card.style.height).toBe('');
			expect(card.style.maxHeight).toBe('450px');
		});

		it('drags the cap from the height on screen and saves it', () => {
			renderModal({ fitContentHeight: true, defaultSize: { width: 500, height: 600 } });
			const card = cardOf();
			// The content is shorter than the cap.
			Object.defineProperty(card, 'offsetHeight', { configurable: true, value: 380 });

			fireEvent.mouseDown(screen.getByTestId('modal-resize-handle-s'), { clientX: 0, clientY: 0 });
			// A centered card moves both edges: 20px of pointer is 40px of height.
			fireEvent.mouseMove(document, { clientX: 0, clientY: -20 });

			expect(card.style.height).toBe('');
			expect(card.style.maxHeight).toBe('340px');

			fireEvent.mouseUp(document);
			// The click a browser synthesizes after the drag, which the drag swallows.
			fireEvent.click(document.body);
			expect(useSettingsStore.getState().modalSizes['shared-modal-test']).toEqual({
				width: 500,
				height: 340,
			});
		});

		it('keeps a fixed height without it', () => {
			renderModal({ defaultSize: { width: 500, height: 400 } });

			expect(cardOf().style.height).toBe('400px');
		});
	});

	it('keeps close button behavior unchanged', () => {
		const { onClose } = renderModal();

		fireEvent.click(screen.getByLabelText('Close modal'));

		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('hangs a frame around the card without taking the pointer from the handles or the X', () => {
		const { onClose } = renderModal({ frame: <div data-testid="test-frame" /> });

		const card = document.querySelector('[data-modal-resize-key="shared-modal-test"]')!;
		const frameHost = card.querySelector('[data-modal-frame]')!;
		expect(frameHost).toContainElement(screen.getByTestId('test-frame'));
		expect(frameHost).toHaveClass('pointer-events-none');
		// Painted first, so every resize handle sits above it.
		const handle = screen.getByTestId('modal-resize-handle-se');
		expect(
			frameHost.compareDocumentPosition(handle) & Node.DOCUMENT_POSITION_FOLLOWING
		).toBeTruthy();
		// The card must not clip the frame, and goes square-cornered behind it.
		expect(card).toHaveClass('overflow-visible');
		expect(card).not.toHaveClass('overflow-hidden');
		expect(card).not.toHaveClass('rounded-lg');

		fireEvent.click(screen.getByLabelText('Close modal'));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('keeps an unframed card rounded and clipped', () => {
		renderModal();

		const card = document.querySelector('[data-modal-resize-key="shared-modal-test"]')!;
		expect(card.querySelector('[data-modal-frame]')).toBeNull();
		expect(card).toHaveClass('rounded-lg');
		expect(card).toHaveClass('overflow-hidden');
	});

	it('draws the surface header with the ESC pill as its close control', () => {
		const { onClose } = renderModal({ headerVariant: 'surface' });

		expect(screen.queryByLabelText('Close modal')).not.toBeInTheDocument();
		expect(screen.getByRole('heading', { name: 'Shared Modal' })).toHaveClass('text-base');

		fireEvent.click(screen.getByRole('button', { name: 'Close (Esc)' }));

		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('keeps backdrop close behavior opt-in', () => {
		const { onClose } = renderModal({ closeOnBackdropClick: true });

		fireEvent.click(screen.getByText('Modal body'));
		expect(onClose).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('shared-modal-overlay'));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('routes Escape through LayerStack', async () => {
		const { onClose } = renderModal();

		fireEvent.keyDown(window, { key: 'Escape' });

		await waitFor(() => {
			expect(onClose).toHaveBeenCalledTimes(1);
		});
	});

	describe('focus management', () => {
		it('should focus initial focus ref when provided', async () => {
			const onClose = vi.fn();

			const TestComponent = () => {
				const inputRef = React.useRef<HTMLInputElement>(null);
				return (
					<Modal
						theme={mockTheme}
						title="Focus Test"
						priority={100}
						onClose={onClose}
						initialFocusRef={inputRef}
					>
						<input ref={inputRef} data-testid="focus-input" />
					</Modal>
				);
			};

			render(
				<LayerStackProvider>
					<TestComponent />
				</LayerStackProvider>
			);

			await waitFor(() => {
				expect(screen.getByTestId('focus-input')).toHaveFocus();
			});
		});

		it('should focus container when no initial focus ref is provided', async () => {
			const onClose = vi.fn();

			render(
				<LayerStackProvider>
					<Modal
						theme={mockTheme}
						title="Container Focus"
						priority={100}
						onClose={onClose}
						testId="modal-container"
					>
						<p>Content</p>
					</Modal>
				</LayerStackProvider>
			);

			await waitFor(() => {
				expect(screen.getByTestId('modal-container')).toHaveFocus();
			});
		});

		it('leaves focus the content took before the opening frame ran', () => {
			const frames: FrameRequestCallback[] = [];
			const raf = vi
				.spyOn(window, 'requestAnimationFrame')
				.mockImplementation((callback) => frames.push(callback));
			try {
				render(
					<LayerStackProvider>
						<Modal theme={mockTheme} title="Steps" priority={100} onClose={vi.fn()}>
							<h3 tabIndex={-1}>Next step</h3>
						</Modal>
					</LayerStackProvider>
				);
				const heading = screen.getByRole('heading', { name: 'Next step' });
				heading.focus();
				expect(frames.length).toBeGreaterThan(0);
				frames.forEach((frame) => frame(0));
				expect(heading).toHaveFocus();
			} finally {
				raf.mockRestore();
			}
		});
	});

	describe('layer options', () => {
		it('should pass layer options to useModalLayer', () => {
			const onClose = vi.fn();
			const onBeforeClose = vi.fn().mockResolvedValue(false);

			render(
				<LayerStackProvider>
					<Modal
						theme={mockTheme}
						title="Options Test"
						priority={100}
						onClose={onClose}
						layerOptions={{
							isDirty: true,
							onBeforeClose,
							focusTrap: 'lenient',
						}}
					>
						<p>Content</p>
					</Modal>
				</LayerStackProvider>
			);

			// Modal should render successfully with options
			expect(screen.getByRole('dialog')).toBeInTheDocument();
		});
	});

	it('applies a remembered size to the card', () => {
		useSettingsStore.setState({
			modalSizes: { 'shared-modal-test': { width: 700, height: 500 } },
		});
		renderModal();

		const card = screen.getByText('Modal body').closest('[role="dialog"] > div');
		expect(card).toHaveStyle({ width: '700px', height: '500px' });
	});

	describe('portal', () => {
		const renderInHost = (props: Partial<React.ComponentProps<typeof Modal>> = {}) =>
			render(
				<div data-testid="host">
					<Modal
						theme={mockTheme}
						title="Portaled"
						priority={100}
						onClose={vi.fn()}
						testId="portal-overlay"
						{...props}
					>
						<p>Content</p>
					</Modal>
				</div>,
				{ wrapper: LayerStackWrapper }
			);

		it('should render in place by default', () => {
			renderInHost();

			const host = screen.getByTestId('host');
			expect(host).toContainElement(screen.getByTestId('portal-overlay'));
		});

		it('should escape the host subtree when portal is set', () => {
			// The Main Panel wraps the session view in `isolate`, a stacking
			// context that traps the backdrop's z-index and lets the Left/Right
			// panels paint over it. jsdom has no layout engine, so assert the
			// overlay is NOT a descendant of its host rather than checking paint
			// order - toBeInTheDocument() would pass either way.
			renderInHost({ portal: true });

			const overlay = screen.getByTestId('portal-overlay');
			expect(screen.getByTestId('host')).not.toContainElement(overlay);
			expect(overlay.parentElement).toBe(document.body);
		});

		it('should still close on Escape through the layer stack when portaled', async () => {
			const onClose = vi.fn();
			renderInHost({ portal: true, onClose });

			// React context flows through portals, so useModalLayer registration
			// is unaffected by the DOM relocation.
			fireEvent.keyDown(document, { key: 'Escape' });

			await waitFor(() => expect(onClose).toHaveBeenCalled());
		});
	});

	describe('floating mode', () => {
		it('drops the backdrop and lets clicks through to the app behind it', () => {
			renderModal({
				floating: { position: { x: 40, y: 60 }, onMovePointerDown: vi.fn() },
			});

			const overlay = screen.getByTestId('shared-modal-overlay');
			// Click-through layer, no dimming, and not a modal to assistive tech:
			// the user is expected to keep working beside it.
			expect(overlay).toHaveClass('pointer-events-none');
			expect(overlay).not.toHaveClass('modal-overlay');
			expect(overlay).not.toHaveAttribute('aria-modal');

			const card = overlay.querySelector('[data-modal-resize-key]') as HTMLElement;
			expect(card).toHaveClass('pointer-events-auto');
			expect(card).toHaveStyle({ left: '40px', top: '60px' });
		});

		it('offers only the edges a top-left-pinned window can grow from', () => {
			renderModal({
				floating: { position: { x: 0, y: 0 }, onMovePointerDown: vi.fn() },
			});

			for (const direction of ['e', 'se', 's']) {
				expect(screen.getByTestId(`modal-resize-handle-${direction}`)).toBeInTheDocument();
			}
			// A north/west drag cannot be honored without also moving the window, so
			// those handles are not offered rather than silently acting like their
			// opposite edge.
			for (const direction of ['n', 'ne', 'w', 'nw', 'sw']) {
				expect(screen.queryByTestId(`modal-resize-handle-${direction}`)).not.toBeInTheDocument();
			}
		});

		it('makes the header a drag handle without eating its buttons', () => {
			const onMovePointerDown = vi.fn();
			const onClose = vi.fn();
			renderModal({ floating: { position: { x: 0, y: 0 }, onMovePointerDown }, onClose });

			const handle = screen.getByTestId('modal-float-handle');
			fireEvent.pointerDown(handle);
			expect(onMovePointerDown).toHaveBeenCalled();

			// The close button lives inside the drag handle and must still click.
			fireEvent.click(screen.getByRole('button', { name: 'Close modal' }));
			expect(onClose).toHaveBeenCalled();
		});

		it('still closes on Escape, so the passive layer keeps its way out', async () => {
			const onClose = vi.fn();
			renderModal({ floating: { position: { x: 0, y: 0 }, onMovePointerDown: vi.fn() }, onClose });

			fireEvent.keyDown(document, { key: 'Escape' });

			await waitFor(() => expect(onClose).toHaveBeenCalled());
		});

		it('keeps a docked modal blocking, so floating is opt-in', () => {
			renderModal();

			const overlay = screen.getByTestId('shared-modal-overlay');
			expect(overlay).toHaveClass('modal-overlay');
			expect(overlay).toHaveAttribute('aria-modal', 'true');
			expect(screen.queryByTestId('modal-float-handle')).not.toBeInTheDocument();
			expect(screen.getByTestId('modal-resize-handle-nw')).toBeInTheDocument();
		});
	});
	describe('ModalFooter type scale', () => {
		/**
		 * These buttons carried no size class, so they took the interface font
		 * size directly - at a 16px setting with a 1.2 zoom that is over 19px,
		 * which made a two-word button larger than the modal's own `text-sm`
		 * title and gave a routine confirmation the weight of a warning.
		 */
		function renderFooter(overrides: Partial<React.ComponentProps<typeof ModalFooter>> = {}) {
			render(
				<ModalFooter
					theme={mockTheme}
					onCancel={vi.fn()}
					onConfirm={vi.fn()}
					cancelLabel="Cancel"
					confirmLabel="Remove"
					{...overrides}
				/>
			);
		}

		it('sizes both buttons explicitly rather than inheriting', () => {
			renderFooter();

			for (const name of ['Cancel', 'Remove']) {
				expect(screen.getByRole('button', { name }).className).toContain('text-sm');
			}
		});

		it('does not render a button larger than the modal title', () => {
			// The title is `text-sm`; a control should not outweigh the heading
			// that names what it acts on.
			renderModal({
				title: 'Remove Queued Message?',
				footer: (
					<ModalFooter
						theme={mockTheme}
						onCancel={vi.fn()}
						onConfirm={vi.fn()}
						confirmLabel="Remove"
					/>
				),
			});

			const title = screen.getByText('Remove Queued Message?');
			const button = screen.getByRole('button', { name: 'Remove' });
			expect(title.className).toContain('text-sm');
			expect(button.className).toContain('text-sm');
		});

		it('keeps the destructive styling independent of the size', () => {
			// Shrinking the label must not quietly change what the button means.
			renderFooter({ destructive: true, confirmLabel: 'Remove' });
			const button = screen.getByRole('button', { name: 'Remove' });

			expect(button.className).toContain('text-sm');
			expect(button).toHaveStyle({
				backgroundColor: mockTheme.colors.error,
				color: getStatusForeground(mockTheme.colors, 'error'),
			});
		});

		it('tightens the vertical padding to match', () => {
			// Otherwise the box stays tall around smaller text and the button
			// looks loose rather than smaller.
			renderFooter();
			expect(screen.getByRole('button', { name: 'Remove' }).className).toContain('py-1.5');
		});
	});

	describe('ModalFooter ignoreHeldKeys', () => {
		/**
		 * A dialog that appears under the user's fingers (an approval queue) must
		 * not take an answer from a key held down before it mounted. A focused
		 * button turns Enter into a click on keypress and Space into a click on
		 * release, so a swallowed keydown must cancel its default too: the
		 * `false` from `fireEvent.keyDown` is that cancellation.
		 */
		function renderFooter(overrides: Partial<React.ComponentProps<typeof ModalFooter>> = {}) {
			const onCancel = vi.fn();
			const onConfirm = vi.fn();
			render(
				<ModalFooter
					theme={mockTheme}
					onCancel={onCancel}
					onConfirm={onConfirm}
					cancelLabel="Deny"
					confirmLabel="Allow"
					ignoreHeldKeys
					{...overrides}
				/>
			);
			return {
				onCancel,
				onConfirm,
				allow: screen.getByRole('button', { name: 'Allow' }),
				deny: screen.getByRole('button', { name: 'Deny' }),
			};
		}

		/** Dispatch a keydown the platform stamped at `timeStamp` (performance clock). */
		function keyDownStampedAt(target: HTMLElement, key: string, timeStamp: number): boolean {
			const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
			Object.defineProperty(event, 'timeStamp', { value: timeStamp });
			return target.dispatchEvent(event);
		}

		it('answers a fresh Enter once and cancels its default, so no click follows', () => {
			const { allow, onConfirm } = renderFooter();

			expect(fireEvent.keyDown(allow, { key: 'Enter' })).toBe(false);
			expect(onConfirm).toHaveBeenCalledTimes(1);
		});

		it('swallows an auto-repeat Enter on either button', () => {
			const { allow, deny, onConfirm, onCancel } = renderFooter();

			expect(fireEvent.keyDown(allow, { key: 'Enter', repeat: true })).toBe(false);
			expect(fireEvent.keyDown(deny, { key: 'Enter', repeat: true })).toBe(false);
			expect(onConfirm).not.toHaveBeenCalled();
			expect(onCancel).not.toHaveBeenCalled();
		});

		it('cancels an auto-repeat Space, so a held space bar never presses the button', () => {
			const { allow, onConfirm } = renderFooter();

			expect(fireEvent.keyDown(allow, { key: ' ', repeat: true })).toBe(false);
			expect(onConfirm).not.toHaveBeenCalled();
		});

		it('leaves a fresh Space to the button, which clicks on release', () => {
			const { allow } = renderFooter();

			expect(fireEvent.keyDown(allow, { key: ' ' })).toBe(true);
		});

		it('swallows an Enter the platform stamped before the footer mounted', () => {
			const { allow, onConfirm } = renderFooter();

			// Stamped at the time origin: pressed long before this footer existed,
			// even though the event reaches the button only now.
			expect(keyDownStampedAt(allow, 'Enter', 0)).toBe(false);
			expect(onConfirm).not.toHaveBeenCalled();
		});

		it('leaves other keys alone', () => {
			const { allow, onConfirm } = renderFooter();

			expect(fireEvent.keyDown(allow, { key: 'Tab', repeat: true })).toBe(true);
			expect(onConfirm).not.toHaveBeenCalled();
		});

		it('is off by default: a repeat Enter still confirms, as before', () => {
			const { allow, onConfirm } = renderFooter({ ignoreHeldKeys: undefined });

			expect(fireEvent.keyDown(allow, { key: 'Enter', repeat: true })).toBe(true);
			expect(onConfirm).toHaveBeenCalledTimes(1);
		});
	});

	describe('backdrop dismissal after interacting inside card', () => {
		it('closes on the first backdrop click after a click inside the modal card', () => {
			const onClose = vi.fn();
			render(
				<LayerStackProvider>
					<Modal
						theme={mockTheme}
						title="Detail Dialog"
						priority={100}
						onClose={onClose}
						closeOnBackdropClick
					>
						<button type="button">Inside Action</button>
					</Modal>
				</LayerStackProvider>
			);

			const insideButton = screen.getByRole('button', { name: 'Inside Action' });
			fireEvent.mouseDown(insideButton);
			fireEvent.click(insideButton);
			expect(onClose).not.toHaveBeenCalled();

			const backdrop = screen.getByRole('dialog');
			fireEvent.mouseDown(backdrop);
			fireEvent.click(backdrop);
			expect(onClose).toHaveBeenCalledTimes(1);
		});

		it('does not close when a drag starts inside the card and releases on the backdrop', () => {
			const onClose = vi.fn();
			render(
				<LayerStackProvider>
					<Modal
						theme={mockTheme}
						title="Detail Dialog"
						priority={100}
						onClose={onClose}
						closeOnBackdropClick
					>
						<div>Selectable text</div>
					</Modal>
				</LayerStackProvider>
			);

			fireEvent.mouseDown(screen.getByText('Selectable text'));
			fireEvent.click(screen.getByRole('dialog'));
			expect(onClose).not.toHaveBeenCalled();
		});
	});
});
