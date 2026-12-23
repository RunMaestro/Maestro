/**
 * @file AutoRunExpandedModal.test.tsx
 * @description Tests for the AutoRunExpandedModal component - an expanded fullscreen modal for Auto Run editing
 *
 * The AutoRunExpandedModal:
 * - Opens as a fullscreen modal with the Auto Run component embedded
 * - Has Edit/Preview mode controls in the header
 * - Has Save/Revert buttons when content is dirty
 * - Has Run/Stop buttons for batch processing
 * - Closes via Escape key, backdrop click, or close buttons
 * - Syncs with the embedded AutoRun component for content and dirty state
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { AutoRunExpandedModal } from '../../../renderer/components/AutoRun/AutoRunExpandedModal';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import type { Theme, BatchRunState, SessionState, Shortcut } from '../../../renderer/types';
import { formatShortcutKeys } from '../../../renderer/utils/shortcutFormatter';

import { createMockTheme } from '../../helpers/mockTheme';
import { chordText } from '../../helpers/shortcutChord';

// Mock createPortal to render in same container
// CodeMirror cannot lay itself out in jsdom, so the Auto Run source editor is
// swapped for the shared textarea double (it still implements the editor handle).
vi.mock('../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});

vi.mock('react-dom', async () => {
	const actual = await vi.importActual('react-dom');
	return {
		...actual,
		createPortal: (node: React.ReactNode) => node,
	};
});

// Mock Lucide icons
vi.mock('lucide-react', () => ({
	X: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="x-icon" className={className} style={style} />
	),
	Minimize2: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="minimize2-icon" className={className} style={style} />
	),
	Eye: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="eye-icon" className={className} style={style} />
	),
	Edit: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="edit-icon" className={className} style={style} />
	),
	Play: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="play-icon" className={className} style={style} />
	),
	Square: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="square-icon" className={className} style={style} />
	),
	Loader2: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="loader2-icon" className={className} style={style} />
	),
	Image: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="image-icon" className={className} style={style} />
	),
	Save: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="save-icon" className={className} style={style} />
	),
	RotateCcw: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="rotate-ccw-icon" className={className} style={style} />
	),
	LayoutGrid: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="layout-grid-icon" className={className} style={style} />
	),
	ChevronDown: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="chevron-down-icon" className={className} style={style} />
	),
	ChevronRight: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="chevron-right-icon" className={className} style={style} />
	),
	RefreshCw: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="refresh-cw-icon" className={className} style={style} />
	),
	FolderOpen: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="folder-open-icon" className={className} style={style} />
	),
	Plus: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="plus-icon" className={className} style={style} />
	),
	Folder: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<svg data-testid="folder-icon" className={className} style={style} />
	),
}));

// Track AutoRun ref methods
let autoRunRefMethods: {
	focus: ReturnType<typeof vi.fn>;
	switchMode: ReturnType<typeof vi.fn>;
	isDirty: ReturnType<typeof vi.fn>;
	save: ReturnType<typeof vi.fn>;
	revert: ReturnType<typeof vi.fn>;
};

// Mock AutoRun component
vi.mock('../../../renderer/components/AutoRun/AutoRun', () => ({
	AutoRun: React.forwardRef((props: any, ref: any) => {
		// Expose ref methods
		React.useImperativeHandle(ref, () => autoRunRefMethods);
		return (
			<div data-testid="autorun-component">
				<span data-testid="autorun-mode">{props.mode}</span>
				<span data-testid="autorun-content">{props.content}</span>
				<span data-testid="autorun-hidetopcontrols">{String(props.hideTopControls)}</span>
				<span data-testid="autorun-showlinenumbers">{String(props.showLineNumbers)}</span>
				<span data-testid="autorun-documentlist">{(props.documentList ?? []).join(',')}</span>
				<span data-testid="autorun-has-documenttree">{String(!!props.documentTree)}</span>
				<span data-testid="autorun-autofollow">{String(props.autoFollowEnabled)}</span>
				<textarea
					data-testid="autorun-textarea"
					value={props.content}
					onChange={(e) => props.onContentChange(e.target.value)}
				/>
			</div>
		);
	}),
}));

// Mock shortcut formatter
vi.mock('../../../renderer/utils/shortcutFormatter', () => ({
	formatKey: (key: string) => key,
	formatShortcutKeys: vi.fn((keys: string[]) => {
		const keyMap: Record<string, string> = {
			Meta: 'Ctrl',
			Alt: 'Alt',
			Shift: 'Shift',
			Control: 'Ctrl',
		};
		return keys.map((k: string) => keyMap[k] || (k.length === 1 ? k.toUpperCase() : k)).join('+');
	}),
	isMacOS: vi.fn(() => false),
}));

// Default props for AutoRunExpandedModal
const createDefaultProps = (
	overrides: Partial<React.ComponentProps<typeof AutoRunExpandedModal>> = {}
) => ({
	theme: createMockTheme(),
	onClose: vi.fn(),
	sessionId: 'test-session-1',
	folderPath: '/test/folder',
	selectedFile: 'test-doc',
	documentList: ['test-doc', 'another-doc'],
	content: '# Test Content\n\nSome markdown content.',
	onContentChange: vi.fn(),
	mode: 'edit' as const,
	onModeChange: vi.fn(),
	onOpenSetup: vi.fn(),
	onRefresh: vi.fn(),
	onSelectDocument: vi.fn(),
	onCreateDocument: vi.fn().mockResolvedValue(true),
	...overrides,
});

// Helper to render with LayerStackProvider
const renderWithProvider = (ui: React.ReactElement) => {
	return render(<LayerStackProvider>{ui}</LayerStackProvider>);
};

describe('AutoRunExpandedModal', () => {
	beforeEach(() => {
		// Reset AutoRun ref methods
		autoRunRefMethods = {
			focus: vi.fn(),
			switchMode: vi.fn(),
			isDirty: vi.fn().mockReturnValue(false),
			save: vi.fn().mockResolvedValue(undefined),
			revert: vi.fn(),
		};
		vi.useFakeTimers({ shouldAdvanceTime: true });
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
	});

	describe('Basic Rendering', () => {
		it('should render modal with Auto Run title', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByText('Auto Run')).toBeInTheDocument();
		});

		it('should render the embedded AutoRun component', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByTestId('autorun-component')).toBeInTheDocument();
		});

		it('should pass hideTopControls=true to AutoRun', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByTestId('autorun-hidetopcontrols')).toHaveTextContent('true');
		});

		it('should pass showLineNumbers=true to AutoRun (the expanded view has room for a gutter)', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByTestId('autorun-showlinenumbers')).toHaveTextContent('true');
		});

		it('should render Edit button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByRole('button', { name: /edit/i })).toBeInTheDocument();
			expect(screen.getByTestId('edit-icon')).toBeInTheDocument();
		});

		it('should render Preview button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByRole('button', { name: /preview/i })).toBeInTheDocument();
			expect(screen.getByTestId('eye-icon')).toBeInTheDocument();
		});

		// NOTE: Image upload button is currently disabled in the component (wrapped in `false &&`)
		// This test is skipped until the feature is re-enabled
		it.skip('should render image upload button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByTitle(/add image/i)).toBeInTheDocument();
			expect(screen.getByTestId('image-icon')).toBeInTheDocument();
		});

		it('should render Run button when not running batch', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByRole('button', { name: /run/i })).toBeInTheDocument();
			expect(screen.getByTestId('play-icon')).toBeInTheDocument();
		});

		it('should render Collapse button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByRole('button', { name: /collapse/i })).toBeInTheDocument();
			expect(screen.getByTestId('minimize2-icon')).toBeInTheDocument();
		});

		it('should render close button with X icon', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByTitle('Close (Esc)')).toBeInTheDocument();
			expect(screen.getByTestId('x-icon')).toBeInTheDocument();
		});
	});

	describe('Mode Controls', () => {
		it('should show Edit button as selected when mode is edit', () => {
			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Find the Edit button by its title (not the image button)
			const editButton = screen.getByTitle('Edit document');
			expect(editButton).toHaveClass('font-medium');
		});

		it('should show Preview button as selected when mode is preview', () => {
			const props = createDefaultProps({ mode: 'preview' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const previewButton = screen.getByRole('button', { name: /preview/i });
			expect(previewButton).toHaveClass('font-medium');
		});

		it('should call AutoRun switchMode when Edit button is clicked', () => {
			const props = createDefaultProps({ mode: 'preview' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Find the Edit button by its title (not the image button)
			const editButton = screen.getByTitle('Edit document');
			fireEvent.click(editButton);

			expect(autoRunRefMethods.switchMode).toHaveBeenCalledWith('edit');
		});

		it('should call AutoRun switchMode when Preview button is clicked', () => {
			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const previewButton = screen.getByRole('button', { name: /preview/i });
			fireEvent.click(previewButton);

			expect(autoRunRefMethods.switchMode).toHaveBeenCalledWith('preview');
		});

		it('should fall back to onModeChange if switchMode is not available', () => {
			// Remove switchMode from ref
			autoRunRefMethods.switchMode = undefined as any;

			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const previewButton = screen.getByRole('button', { name: /preview/i });
			fireEvent.click(previewButton);

			expect(props.onModeChange).toHaveBeenCalledWith('preview');
		});
	});

	describe('Batch Run State', () => {
		it('should show Stop button when batch run is active', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument();
			expect(screen.getByTestId('square-icon')).toBeInTheDocument();
		});

		it('should show Stopping button when stopping batch run', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: true } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByRole('button', { name: /stopping/i })).toBeInTheDocument();
			expect(screen.getByTestId('loader2-icon')).toBeInTheDocument();
		});

		it('should disable Stop button when stopping', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: true } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const stopButton = screen.getByRole('button', { name: /stopping/i });
			expect(stopButton).toBeDisabled();
		});

		it('should call onStopBatchRun when Stop button is clicked', () => {
			const onStopBatchRun = vi.fn();
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
				onStopBatchRun,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const stopButton = screen.getByRole('button', { name: /stop/i });
			fireEvent.click(stopButton);

			expect(onStopBatchRun).toHaveBeenCalled();
		});

		it('should call onOpenBatchRunner when Run button is clicked', () => {
			const onOpenBatchRunner = vi.fn();
			const props = createDefaultProps({ onOpenBatchRunner });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const runButton = screen.getByRole('button', { name: /run/i });
			fireEvent.click(runButton);

			expect(onOpenBatchRunner).toHaveBeenCalled();
		});

		it('should disable Run button when agent is busy', () => {
			const props = createDefaultProps({
				sessionState: 'busy' as SessionState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const runButton = screen.getByRole('button', { name: /run/i });
			expect(runButton).toBeDisabled();
		});

		it('should disable Run button when agent is connecting', () => {
			const props = createDefaultProps({
				sessionState: 'connecting' as SessionState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const runButton = screen.getByRole('button', { name: /run/i });
			expect(runButton).toBeDisabled();
		});
	});

	describe('Locked State (During Batch Run)', () => {
		it('should disable Edit button when locked', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Find the Edit button by title (it shows "Editing disabled while Auto Run active" when locked)
			const editButton = screen.getByTitle('Editing disabled while Auto Run active');
			expect(editButton).toBeDisabled();
		});

		it('should show Edit button as disabled style when locked', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Find the Edit button by title
			const editButton = screen.getByTitle('Editing disabled while Auto Run active');
			expect(editButton).toHaveClass('opacity-50', 'cursor-not-allowed');
		});

		// NOTE: Image upload button is currently disabled in the component (wrapped in `false &&`)
		// This test is skipped until the feature is re-enabled
		it.skip('should disable image upload button when locked', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const imageButton = screen.getByTitle(/editing disabled while auto run active/i);
			expect(imageButton).toBeDisabled();
		});

		it('should show Preview as selected when locked', () => {
			const props = createDefaultProps({
				mode: 'edit',
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const previewButton = screen.getByRole('button', { name: /preview/i });
			expect(previewButton).toHaveClass('font-medium');
		});

		// A paused run is alive but idle: it is waiting on the user to fix an
		// agent error or answer a MAESTRO:HITL gate, and answering usually means
		// editing the document. `errorPaused` reaches the modal through the store,
		// not the prop chain, so the state has to be seeded there.
		describe('Paused run', () => {
			const renderPaused = (
				overrides: Partial<React.ComponentProps<typeof AutoRunExpandedModal>> = {}
			) => {
				const props = createDefaultProps({
					batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
					...overrides,
				});
				useBatchStore.setState({
					batchRunStates: {
						[props.sessionId]: {
							isRunning: true,
							isStopping: false,
							errorPaused: true,
						} as BatchRunState,
					},
				});
				renderWithProvider(<AutoRunExpandedModal {...props} />);
				return props;
			};

			afterEach(() => {
				useBatchStore.setState({ batchRunStates: {} });
			});

			it('should re-enable the Edit button while paused', () => {
				renderPaused();

				expect(screen.queryByTitle('Editing disabled while Auto Run active')).toBeNull();
				expect(screen.getByTitle('Edit document')).toBeEnabled();
			});

			it('should still offer Stop while paused - a paused run is stoppable', () => {
				renderPaused();

				expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument();
				expect(screen.queryByRole('button', { name: /^run$/i })).toBeNull();
			});
		});
	});

	describe('Dirty State and Save/Revert', () => {
		it('should not show Save/Revert buttons when not dirty', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(false);

			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			expect(screen.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
			expect(screen.queryByRole('button', { name: /revert/i })).not.toBeInTheDocument();
		});

		it('should show Save/Revert buttons when dirty', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(true);

			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			expect(screen.getByRole('button', { name: /save/i })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: /revert/i })).toBeInTheDocument();
		});

		it('should call AutoRun save when Save button is clicked', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(true);

			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			const saveButton = screen.getByRole('button', { name: /save/i });
			fireEvent.click(saveButton);

			expect(autoRunRefMethods.save).toHaveBeenCalled();
		});

		it('should call AutoRun revert when Revert button is clicked', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(true);

			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			const revertButton = screen.getByRole('button', { name: /revert/i });
			fireEvent.click(revertButton);

			expect(autoRunRefMethods.revert).toHaveBeenCalled();
		});

		it('should show Save/Revert in preview mode when dirty', async () => {
			// Save/Revert is mode-agnostic so users editing in the source pane
			// can still confirm a save from the preview pane without flipping back.
			autoRunRefMethods.isDirty.mockReturnValue(true);

			const props = createDefaultProps({ mode: 'preview' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			expect(screen.getByRole('button', { name: /save/i })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: /revert/i })).toBeInTheDocument();
		});

		it('should not show Save/Revert when locked even if dirty', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(true);

			const props = createDefaultProps({
				mode: 'edit',
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			expect(screen.queryByRole('button', { name: /save/i })).not.toBeInTheDocument();
		});

		it('should save before opening batch runner if dirty', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(true);
			const onOpenBatchRunner = vi.fn();

			const props = createDefaultProps({ mode: 'edit', onOpenBatchRunner });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			// Click Run button
			const runButton = screen.getByRole('button', { name: /run/i });
			fireEvent.click(runButton);

			expect(autoRunRefMethods.save).toHaveBeenCalled();
			expect(onOpenBatchRunner).toHaveBeenCalled();
		});
	});

	describe('Close Functionality', () => {
		it('should call onClose when close button is clicked', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const closeButton = screen.getByTitle('Close (Esc)');
			fireEvent.click(closeButton);

			expect(props.onClose).toHaveBeenCalled();
		});

		it('should call onClose when Collapse button is clicked', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const collapseButton = screen.getByRole('button', { name: /collapse/i });
			fireEvent.click(collapseButton);

			expect(props.onClose).toHaveBeenCalled();
		});

		it('should call onClose when backdrop is clicked', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Click on the backdrop (outer div)
			const backdrop = container.querySelector('.fixed.inset-0');
			if (backdrop) {
				fireEvent.click(backdrop);
			}

			expect(props.onClose).toHaveBeenCalled();
		});

		it('should not call onClose when modal content is clicked', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Click on the AutoRun component
			const autoRunComponent = screen.getByTestId('autorun-component');
			fireEvent.click(autoRunComponent);

			expect(props.onClose).not.toHaveBeenCalled();
		});
	});

	describe('Layer Stack Integration', () => {
		it('should close when Escape key is pressed', async () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Simulate Escape key (handled by layer stack)
			fireEvent.keyDown(document, { key: 'Escape' });

			await waitFor(() => {
				expect(props.onClose).toHaveBeenCalled();
			});
		});
	});

	describe('Focus Management', () => {
		it('should focus AutoRun component on mount', async () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance past the focus timeout (50ms)
			await act(async () => {
				vi.advanceTimersByTime(100);
			});

			expect(autoRunRefMethods.focus).toHaveBeenCalled();
		});
	});

	describe('Keyboard Shortcuts Display', () => {
		it('should show keyboard shortcut in Collapse button title when provided', () => {
			const shortcuts: Record<string, Shortcut> = {
				toggleAutoRunExpanded: {
					id: 'toggleAutoRunExpanded',
					name: 'Auto Run Expanded Preview',
					keys: ['Meta', 'Shift', 'e'],
				},
			};

			const props = createDefaultProps({ shortcuts });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const collapseButton = screen.getByRole('button', { name: /collapse/i });
			expect(collapseButton).toHaveAttribute(
				'title',
				`Collapse (${formatShortcutKeys(['Meta', 'Shift', 'e'])})`
			);
		});

		it('should show default Esc shortcut in Collapse button when no shortcut provided', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const collapseButton = screen.getByRole('button', { name: /collapse/i });
			expect(collapseButton).toHaveAttribute('title', 'Collapse (Esc)');
		});
	});

	describe('Theme Colors', () => {
		it('should apply theme background color to modal', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const modal = container.querySelector('.rounded-xl.border.shadow-2xl');
			expect(modal).toHaveStyle({
				backgroundColor: props.theme.colors.bgSidebar,
				borderColor: props.theme.colors.border,
			});
		});

		it('should apply theme text color to title', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const title = screen.getByText('Auto Run');
			expect(title).toHaveStyle({ color: props.theme.colors.textMain });
		});

		it('should apply theme accent color to Run button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const runButton = screen.getByRole('button', { name: /run/i });
			expect(runButton).toHaveStyle({
				color: props.theme.colors.accent,
			});
		});

		it('should apply theme error color to Stop button', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const stopButton = screen.getByRole('button', { name: /stop/i });
			expect(stopButton).toHaveStyle({
				backgroundColor: props.theme.colors.error,
			});
		});
	});

	describe('Modal Structure', () => {
		it('should have fixed positioning with z-100', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const overlay = container.querySelector('.fixed.inset-0');
			expect(overlay).toHaveClass('z-[100]');
		});

		it('should have semi-transparent backdrop', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const overlay = container.querySelector('.fixed.inset-0');
			expect(overlay).toHaveStyle({ backgroundColor: 'rgba(0,0,0,0.7)' });
		});

		it('should render a resizable modal shell', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const modal = container.querySelector('[data-modal-resize-key="auto-run-expanded"]');
			expect(modal).toBeInTheDocument();
		});

		it('should clamp the resizable shell to the modal viewport ceiling', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const modal = container.querySelector('[data-modal-resize-key="auto-run-expanded"]');
			expect(modal).toHaveStyle({ maxWidth: '90vw', maxHeight: '90vh' });
		});

		it('should have rounded corners and border', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const modal = container.querySelector('.rounded-xl.border.shadow-2xl');
			expect(modal).toBeInTheDocument();
		});
	});

	// NOTE: Image upload button is currently disabled in the component (wrapped in `false &&`)
	// These tests are skipped until the feature is re-enabled
	describe.skip('Image Upload Button', () => {
		it('should be enabled in edit mode', () => {
			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const imageButton = screen.getByTitle(/add image/i);
			expect(imageButton).not.toBeDisabled();
		});

		it('should be disabled in preview mode', () => {
			const props = createDefaultProps({ mode: 'preview' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const imageButton = screen.getByTitle(/switch to edit mode/i);
			expect(imageButton).toBeDisabled();
		});

		it('should have ghosted style in preview mode', () => {
			const props = createDefaultProps({ mode: 'preview' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const imageButton = screen.getByTitle(/switch to edit mode/i);
			expect(imageButton).toHaveClass('opacity-30', 'cursor-not-allowed');
		});

		it('should have file input for image selection', () => {
			const props = createDefaultProps();
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			const fileInput = container.querySelector('input[type="file"]');
			expect(fileInput).toBeInTheDocument();
			expect(fileInput).toHaveAttribute('accept', 'image/*');
		});
	});

	describe('Dirty State Polling', () => {
		it('should poll isDirty every 100ms', async () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance time to trigger multiple polls
			await act(async () => {
				vi.advanceTimersByTime(500);
			});

			// isDirty should be called multiple times (approximately 5 times for 500ms at 100ms intervals)
			expect(autoRunRefMethods.isDirty).toHaveBeenCalledTimes(5);
		});

		it('should stop polling when unmounted', async () => {
			const props = createDefaultProps();
			const { unmount } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance time to trigger some polls
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			const callCountBeforeUnmount = autoRunRefMethods.isDirty.mock.calls.length;

			unmount();

			// Advance more time
			await act(async () => {
				vi.advanceTimersByTime(500);
			});

			// Call count should not have increased after unmount
			expect(autoRunRefMethods.isDirty.mock.calls.length).toBe(callCountBeforeUnmount);
		});
	});

	describe('Accessibility', () => {
		it('should have accessible Edit button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const editButton = screen.getByRole('button', { name: /edit/i });
			expect(editButton).toHaveAttribute('title');
		});

		it('should have accessible Preview button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const previewButton = screen.getByRole('button', { name: /preview/i });
			expect(previewButton).toHaveAttribute('title', 'Preview document');
		});

		it('should have accessible Run button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const runButton = screen.getByRole('button', { name: /run/i });
			expect(runButton).toHaveAttribute('title');
		});

		it('should have accessible close button', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const closeButton = screen.getByTitle('Close (Esc)');
			expect(closeButton.tagName).toBe('BUTTON');
		});
	});

	describe('Edge Cases', () => {
		it('should handle undefined batchRunState', () => {
			const props = createDefaultProps({ batchRunState: undefined });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Should render Run button
			expect(screen.getByRole('button', { name: /run/i })).toBeInTheDocument();
		});

		it('should handle undefined sessionState', () => {
			const props = createDefaultProps({ sessionState: undefined });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Run button should be enabled
			const runButton = screen.getByRole('button', { name: /run/i });
			expect(runButton).not.toBeDisabled();
		});

		it('should handle undefined shortcuts', () => {
			const props = createDefaultProps({ shortcuts: undefined });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const collapseButton = screen.getByRole('button', { name: /collapse/i });
			expect(collapseButton).toHaveAttribute('title', 'Collapse (Esc)');
		});

		it('should handle undefined onOpenBatchRunner', () => {
			const props = createDefaultProps({ onOpenBatchRunner: undefined });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Run button should still render
			const runButton = screen.getByRole('button', { name: /run/i });
			expect(runButton).toBeInTheDocument();

			// Clicking should not throw
			expect(() => fireEvent.click(runButton)).not.toThrow();
		});

		it('should handle undefined onStopBatchRun', () => {
			const props = createDefaultProps({
				batchRunState: { isRunning: true, isStopping: false } as BatchRunState,
				onStopBatchRun: undefined,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const stopButton = screen.getByRole('button', { name: /stop/i });
			expect(() => fireEvent.click(stopButton)).not.toThrow();
		});
	});

	describe('Save Button Keyboard Shortcut Hint', () => {
		it('should show Ctrl+S shortcut on Save button hover', async () => {
			autoRunRefMethods.isDirty.mockReturnValue(true);

			const props = createDefaultProps({ mode: 'edit' });
			const { container } = renderWithProvider(<AutoRunExpandedModal {...props} />);

			// Advance timer to trigger dirty state poll
			await act(async () => {
				vi.advanceTimersByTime(200);
			});

			// Find the shortcut hint element
			const shortcutHint = container.querySelector('span.opacity-0.group-hover\\:opacity-100');
			expect(shortcutHint).toBeInTheDocument();
			expect(shortcutHint).toHaveTextContent(chordText(['Meta', 's']));
		});
	});
	describe('Cmd+E is claimed by the modal', () => {
		/**
		 * The bug: a second, fully mounted AutoRun lives in the right panel behind
		 * this modal. The component's own React onKeyDown only fires when focus is
		 * inside its subtree, so whenever focus was elsewhere (the body after a
		 * nested dialog closed, a toolbar button) Cmd+E sailed past both AutoRuns
		 * and reached the global handler, which toggled the main panel's markdown
		 * mode. The modal looked like it ignored its own shortcut while something
		 * changed behind it.
		 */
		function pressCmdE(target: EventTarget = document.body, init: KeyboardEventInit = {}) {
			const event = new KeyboardEvent('keydown', {
				key: 'e',
				metaKey: true,
				bubbles: true,
				cancelable: true,
				...init,
			});
			const preventDefault = vi.spyOn(event, 'preventDefault');
			const stopPropagation = vi.spyOn(event, 'stopPropagation');
			act(() => {
				target.dispatchEvent(event);
			});
			return { event, preventDefault, stopPropagation };
		}

		it('toggles the modal from edit to preview', () => {
			const props = createDefaultProps({ mode: 'edit' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			pressCmdE();

			expect(autoRunRefMethods.switchMode).toHaveBeenCalledWith('preview');
		});

		it('toggles back from preview to edit', () => {
			const props = createDefaultProps({ mode: 'preview' });
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			pressCmdE();

			expect(autoRunRefMethods.switchMode).toHaveBeenCalledWith('edit');
		});

		it('handles the key even when focus is on the body', () => {
			// This is the exact condition the old focus-scoped handler missed.
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);
			(document.activeElement as HTMLElement | null)?.blur();

			pressCmdE(document.body);

			expect(autoRunRefMethods.switchMode).toHaveBeenCalled();
		});

		it('stops the event so nothing behind the modal sees it', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const { preventDefault, stopPropagation } = pressCmdE();

			expect(preventDefault).toHaveBeenCalled();
			expect(stopPropagation).toHaveBeenCalled();
		});

		it('still swallows the key while locked, without toggling', () => {
			// Editing is disabled during a run, but letting the key through would
			// toggle the panel behind us - which is the leak being closed.
			const props = createDefaultProps({
				batchRunState: { isRunning: true } as BatchRunState,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const { preventDefault, stopPropagation } = pressCmdE();

			expect(autoRunRefMethods.switchMode).not.toHaveBeenCalled();
			expect(preventDefault).toHaveBeenCalled();
			expect(stopPropagation).toHaveBeenCalled();
		});

		it('leaves Cmd+Shift+E alone - that is a different shortcut', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const { stopPropagation } = pressCmdE(document.body, { shiftKey: true });

			expect(autoRunRefMethods.switchMode).not.toHaveBeenCalled();
			expect(stopPropagation).not.toHaveBeenCalled();
		});

		it('leaves Alt+Cmd+E alone - that is the image annotator', () => {
			const props = createDefaultProps();
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			const { stopPropagation } = pressCmdE(document.body, { altKey: true });

			expect(autoRunRefMethods.switchMode).not.toHaveBeenCalled();
			expect(stopPropagation).not.toHaveBeenCalled();
		});

		it('releases the key once the modal unmounts', () => {
			// A listener that outlived the modal would break Cmd+E everywhere else.
			const props = createDefaultProps();
			const { unmount } = renderWithProvider(<AutoRunExpandedModal {...props} />);
			unmount();

			const { stopPropagation } = pressCmdE();

			expect(autoRunRefMethods.switchMode).not.toHaveBeenCalled();
			expect(stopPropagation).not.toHaveBeenCalled();
		});
	});

	describe('Run Book', () => {
		const runState = (overrides: Partial<BatchRunState> = {}): BatchRunState =>
			({
				isRunning: true,
				isStopping: false,
				documents: ['plan/01-setup', 'plan/02-build', 'plan/01-setup'],
				currentDocumentIndex: 1,
				currentDocTasksTotal: 4,
				currentDocTasksCompleted: 1,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 3,
				totalTasks: 10,
				completedTasks: 3,
				startTime: Date.now() - 60_000,
				...overrides,
			}) as BatchRunState;
		const runBook = (overrides = {}) => ({
			elapsedMs: 60_000,
			errorPaused: false,
			onAutoFollowChange: vi.fn(),
			...overrides,
		});

		it('titles the view Run Book and scopes the picker to the run documents, once each, in run order', () => {
			const props = createDefaultProps({
				documentList: ['other', 'plan/01-setup', 'plan/02-build'],
				documentTree: [{ name: 'plan', type: 'folder', path: 'plan', children: [] }],
				batchRunState: runState(),
				runBook: runBook(),
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByText('Run Book')).toBeInTheDocument();
			expect(screen.queryByText('Auto Run')).not.toBeInTheDocument();
			expect(screen.getByTestId('autorun-documentlist')).toHaveTextContent(
				'plan/01-setup,plan/02-build'
			);
			expect(screen.getByTestId('autorun-has-documenttree')).toHaveTextContent('false');
		});

		it('shows the run progress, the active document, and drives the follow toggle', () => {
			const onAutoFollowChange = vi.fn();
			const props = createDefaultProps({
				batchRunState: runState(),
				runBook: runBook({ onAutoFollowChange }),
				autoFollowEnabled: false,
				onOpenMarketplace: vi.fn(),
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByText('Progress')).toBeInTheDocument();
			expect(screen.getByText(/Document 2\/3: plan\/02-build/)).toBeInTheDocument();
			// The Run Book is about the run; Playbook Exchange stays in the plain view.
			expect(screen.queryByText('Playbook Exchange')).not.toBeInTheDocument();

			const toggle = screen.getByLabelText('Follow active task') as HTMLInputElement;
			expect(toggle.checked).toBe(false);
			fireEvent.click(toggle);
			expect(onAutoFollowChange).toHaveBeenCalledWith(true);
		});

		it('passes the follow state through to the embedded Auto Run', () => {
			const props = createDefaultProps({
				batchRunState: runState(),
				runBook: runBook(),
				autoFollowEnabled: true,
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByTestId('autorun-autofollow')).toHaveTextContent('true');
			expect((screen.getByLabelText('Follow active task') as HTMLInputElement).checked).toBe(true);
		});

		it('hides the follow toggle for a goal run', () => {
			const props = createDefaultProps({
				batchRunState: runState({ goalMode: true }),
				runBook: runBook(),
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.queryByLabelText('Follow active task')).not.toBeInTheDocument();
		});

		it('without runBook keeps the full document list, tree, and no progress strip', () => {
			const props = createDefaultProps({
				documentList: ['other', 'plan/01-setup'],
				documentTree: [{ name: 'plan', type: 'folder', path: 'plan', children: [] }],
				batchRunState: runState(),
			});
			renderWithProvider(<AutoRunExpandedModal {...props} />);

			expect(screen.getByText('Auto Run')).toBeInTheDocument();
			expect(screen.getByTestId('autorun-documentlist')).toHaveTextContent('other,plan/01-setup');
			expect(screen.getByTestId('autorun-has-documenttree')).toHaveTextContent('true');
			expect(screen.queryByLabelText('Follow active task')).not.toBeInTheDocument();
		});
	});
});
