/**
 * Tests for ConfirmModal component
 *
 * Tests the core behavior of the confirmation dialog:
 * - Rendering with message and buttons
 * - Button click handlers (Cancel, Confirm, Close)
 * - Focus management
 * - Layer stack integration
 * - Accessibility
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ConfirmModal } from '../../../renderer/components/ConfirmModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import type { Theme } from '../../../renderer/types';

// Mock lucide-react
vi.mock('lucide-react', () => ({
	X: () => <svg data-testid="x-icon" />,
	AlertTriangle: () => <svg data-testid="alert-triangle-icon" />,
	Trash2: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="trash2-icon" className={className} style={style} />
	),
}));

// Create a test theme
const testTheme: Theme = {
	id: 'test-theme',
	name: 'Test Theme',
	mode: 'dark',
	colors: {
		bgMain: '#1e1e1e',
		bgSidebar: '#252526',
		bgActivity: '#333333',
		textMain: '#d4d4d4',
		textDim: '#808080',
		accent: '#007acc',
		border: '#404040',
		error: '#f14c4c',
		warning: '#cca700',
		success: '#89d185',
		info: '#3794ff',
		textInverse: '#000000',
	},
};

// Helper to render with LayerStackProvider
const renderWithLayerStack = (ui: React.ReactElement) => {
	return render(<LayerStackProvider>{ui}</LayerStackProvider>);
};

describe('ConfirmModal', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe('rendering', () => {
		it('renders with message and buttons', () => {
			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Are you sure?"
					onConfirm={vi.fn()}
					onClose={vi.fn()}
				/>
			);

			expect(screen.getByText('Are you sure?')).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Confirm' })).toBeInTheDocument();
		});

		it('renders header with title and close button', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			expect(screen.getByRole('heading', { name: 'Confirm' })).toBeInTheDocument();
			expect(screen.getByTestId('x-icon')).toBeInTheDocument();
		});

		it('renders trash icon in header', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			expect(screen.getByTestId('trash2-icon')).toBeInTheDocument();
		});

		it('has correct ARIA attributes', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={null} onClose={vi.fn()} />
			);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog).toHaveAttribute('aria-label', 'Confirm');
		});
	});

	describe('focus management', () => {
		it('focuses confirm button on mount', async () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			await waitFor(() => {
				expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Confirm' }));
			});
		});

		it('focuses the cancel button on mount when initialFocus is cancel', async () => {
			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Test"
					onConfirm={vi.fn()}
					onClose={vi.fn()}
					initialFocus="cancel"
				/>
			);

			await waitFor(() => {
				expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
			});
		});

		it('takes focus in the mount commit when ignoreHeldKeys is set', () => {
			// No frame where focus sits behind the dialog: checked without waitFor.
			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Test"
					onConfirm={vi.fn()}
					onClose={vi.fn()}
					initialFocus="cancel"
					ignoreHeldKeys
				/>
			);

			expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel' }));
		});
	});

	describe('opt-in props', () => {
		it('labels the cancel button with cancelLabel', () => {
			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Test"
					onConfirm={vi.fn()}
					onClose={vi.fn()}
					confirmLabel="Allow"
					cancelLabel="Deny"
				/>
			);

			expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
		});

		it('renders children under the message', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Run this?" onConfirm={vi.fn()} onClose={vi.fn()}>
					<pre data-testid="extra">document.title</pre>
				</ConfirmModal>
			);

			const message = screen.getByText('Run this?');
			const extra = screen.getByTestId('extra');
			expect(extra).toHaveTextContent('document.title');
			expect(
				message.compareDocumentPosition(extra) & Node.DOCUMENT_POSITION_FOLLOWING
			).toBeTruthy();
		});

		it('sizes the dialog with width, 450 by default', () => {
			const { unmount } = renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Wide" onConfirm={vi.fn()} onClose={vi.fn()} />
			);
			const card = () => screen.getByText('Wide').closest('[role="dialog"] > div') as HTMLElement;
			expect(card().style.width).toContain('450px');
			unmount();

			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Wide"
					onConfirm={vi.fn()}
					onClose={vi.fn()}
					width={640}
				/>
			);
			expect(card().style.width).toContain('640px');
		});

		it('ignores a held Enter on Confirm with ignoreHeldKeys, and only then', () => {
			const onConfirm = vi.fn();
			const { unmount } = renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Test"
					onConfirm={onConfirm}
					onClose={vi.fn()}
					ignoreHeldKeys
				/>
			);

			fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm' }), {
				key: 'Enter',
				repeat: true,
			});
			expect(onConfirm).not.toHaveBeenCalled();
			fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm' }), { key: 'Enter' });
			expect(onConfirm).toHaveBeenCalledTimes(1);
			unmount();

			// Default callers keep the old behavior.
			const onConfirmDefault = vi.fn();
			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message="Test"
					onConfirm={onConfirmDefault}
					onClose={vi.fn()}
				/>
			);
			fireEvent.keyDown(screen.getByRole('button', { name: 'Confirm' }), {
				key: 'Enter',
				repeat: true,
			});
			expect(onConfirmDefault).toHaveBeenCalledTimes(1);
		});
	});

	describe('button handlers', () => {
		it('calls onClose when X button is clicked', () => {
			const onClose = vi.fn();
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={onClose} />
			);

			const closeButton = screen.getByTestId('x-icon').closest('button');
			fireEvent.click(closeButton!);
			expect(onClose).toHaveBeenCalledTimes(1);
		});

		it('calls onClose when Cancel is clicked', () => {
			const onClose = vi.fn();
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={onClose} />
			);

			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			expect(onClose).toHaveBeenCalledTimes(1);
		});

		it('calls onConfirm then onClose when Confirm is clicked', () => {
			const callOrder: string[] = [];
			const onClose = vi.fn(() => callOrder.push('close'));
			const onConfirm = vi.fn(() => callOrder.push('confirm'));

			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={onConfirm} onClose={onClose} />
			);

			fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
			expect(callOrder).toEqual(['confirm', 'close']);
		});

		it('only calls onClose when onConfirm is null', () => {
			const onClose = vi.fn();

			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={null} onClose={onClose} />
			);

			fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
			expect(onClose).toHaveBeenCalledTimes(1);
		});

		it('Cancel does not call onConfirm', () => {
			const onConfirm = vi.fn();
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={onConfirm} onClose={vi.fn()} />
			);

			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
			expect(onConfirm).not.toHaveBeenCalled();
		});
	});

	describe('keyboard interaction', () => {
		it('stops propagation of keydown events', () => {
			const parentHandler = vi.fn();

			render(
				<div onKeyDown={parentHandler}>
					<LayerStackProvider>
						<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
					</LayerStackProvider>
				</div>
			);

			fireEvent.keyDown(screen.getByRole('dialog'), { key: 'a' });
			expect(parentHandler).not.toHaveBeenCalled();
		});
	});

	describe('alternative (a third outcome)', () => {
		const renderWithAlternative = (overrides: { onSelect?: () => void } = {}) => {
			const handlers = {
				onConfirm: vi.fn(),
				onClose: vi.fn(),
				onSelect: overrides.onSelect ?? vi.fn(),
			};
			renderWithLayerStack(
				<ConfirmModal
					theme={testTheme}
					message={
						<>
							You changed <strong>Model</strong>.
						</>
					}
					confirmLabel="Publish"
					onConfirm={handlers.onConfirm}
					onClose={handlers.onClose}
					alternative={{ label: 'New agents only', onSelect: handlers.onSelect }}
				/>
			);
			return handlers;
		};

		it('draws it between Cancel and the confirm button', () => {
			renderWithAlternative();

			const labels = screen.getAllByRole('button').map((button) => button.textContent);
			expect(labels.slice(-3)).toEqual(['Cancel', 'New agents only', 'Publish']);
			// The message takes markup, not only text.
			expect(screen.getByText('Model').tagName).toBe('STRONG');
		});

		it('gives it the focus, so Enter picks the safe outcome', async () => {
			renderWithAlternative();

			await waitFor(() => {
				expect(document.activeElement).toBe(
					screen.getByRole('button', { name: 'New agents only' })
				);
			});
		});

		it('runs it and closes, without confirming', () => {
			const { onConfirm, onClose, onSelect } = renderWithAlternative();

			fireEvent.click(screen.getByRole('button', { name: 'New agents only' }));

			expect(onSelect).toHaveBeenCalledTimes(1);
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(onConfirm).not.toHaveBeenCalled();
		});
	});

	describe('layer stack integration', () => {
		it('registers and unregisters without errors', () => {
			const { unmount } = renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			expect(screen.getByRole('dialog')).toBeInTheDocument();
			expect(() => unmount()).not.toThrow();
		});
	});

	describe('accessibility', () => {
		it('has tabIndex on dialog for focus', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			expect(screen.getByRole('dialog')).toHaveAttribute('tabIndex', '-1');
		});

		it('has semantic button elements', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			expect(screen.getAllByRole('button')).toHaveLength(3); // X, Cancel, Confirm
		});

		it('has heading for modal title', () => {
			renderWithLayerStack(
				<ConfirmModal theme={testTheme} message="Test" onConfirm={vi.fn()} onClose={vi.fn()} />
			);

			expect(screen.getByRole('heading', { name: 'Confirm' })).toBeInTheDocument();
		});
	});
});
