import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { RightPanel, RightPanelHandle } from '../../../renderer/components/RightPanel';
import {
	RIGHT_PANEL_PILL_FONT_SIZE,
	RIGHT_PANEL_TAB_FONT_SIZE,
	RIGHT_PANEL_TAB_LINE_HEIGHT,
} from '../../../renderer/constants/rightPanel';
import { createRef } from 'react';
import type { Session, Shortcut, BatchRunState } from '../../../renderer/types';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useFileExplorerStore } from '../../../renderer/stores/fileExplorerStore';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { WindowProvider } from '../../../renderer/contexts/WindowContext';
import type { WindowState } from '../../../shared/window-types';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { AutoRun } from '../../../renderer/components/AutoRun';
import { mockTheme } from '../../helpers/mockTheme';

/** Set the renderer URL so WindowProvider reads the desired `?windowId=` param. */
function setWindowUrl(search: string): void {
	window.history.replaceState({}, '', search || '/');
}

/** Build a full WindowState, overriding only the fields a test cares about. */
function makeWindowState(partial: Partial<WindowState> & Pick<WindowState, 'id'>): WindowState {
	return {
		x: 0,
		y: 0,
		width: 1200,
		height: 800,
		isMaximized: false,
		isFullScreen: false,
		sessionIds: [],
		activeSessionId: null,
		leftPanelCollapsed: false,
		rightPanelCollapsed: false,
		...partial,
	};
}

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: vi.fn(),
}));

// Mock child components
vi.mock('../../../renderer/components/FileExplorerPanel', () => ({
	FileExplorerPanel: vi.fn(({ session }) => (
		<div data-testid="file-explorer-panel">FileExplorerPanel: {session?.name}</div>
	)),
}));

vi.mock('../../../renderer/components/HistoryPanel', () => ({
	HistoryPanel: vi.fn((props) => <div data-testid="history-panel">HistoryPanel</div>),
}));

vi.mock('../../../renderer/components/AutoRun', () => ({
	AutoRun: vi.fn((props) => <div data-testid="auto-run">AutoRun</div>),
}));

// The expanded modal is exercised in its own test; here we only check what
// the Right Bar opens it with.
vi.mock('../../../renderer/components/AutoRun/AutoRunExpandedModal', () => ({
	AutoRunExpandedModal: vi.fn((props) => (
		<div data-testid="auto-run-expanded-modal">
			<span data-testid="expanded-run-book">{String(!!props.runBook)}</span>
			<button data-testid="expanded-close" onClick={props.onClose}>
				close
			</button>
		</div>
	)),
}));

vi.mock('../../../renderer/utils/shortcutFormatter', () => ({
	formatKey: (key: string) => key,
	formatShortcutKeys: vi.fn((keys) => keys.join('+')),
	isMacOS: vi.fn(() => false),
}));

vi.mock('../../../renderer/components/ConfirmModal', () => ({
	ConfirmModal: vi.fn(({ title, message, onConfirm, onClose, confirmLabel }) => (
		<div data-testid="confirm-modal">
			<span data-testid="confirm-modal-title">{title}</span>
			<span data-testid="confirm-modal-message">{message}</span>
			<button
				data-testid="confirm-modal-confirm"
				onClick={() => {
					onConfirm?.();
					onClose();
				}}
			>
				{confirmLabel || 'Confirm'}
			</button>
			<button data-testid="confirm-modal-cancel" onClick={onClose}>
				Cancel
			</button>
		</div>
	)),
}));

// Mock lucide-react
vi.mock('lucide-react', async (importOriginal) => ({
	...(await importOriginal()),
	PanelRightClose: () => <span data-testid="panel-right-close">Close</span>,
	PanelRightOpen: () => <span data-testid="panel-right-open">Open</span>,
	Loader2: ({ className }: { className?: string }) => (
		<span data-testid="loader" className={className}>
			Loading
		</span>
	),
	GitBranch: ({ className }: { className?: string }) => (
		<span data-testid="git-branch" className={className}>
			GitBranch
		</span>
	),
	Skull: ({ className }: { className?: string }) => (
		<span data-testid="skull" className={className}>
			Skull
		</span>
	),
	AlertTriangle: ({ className }: { className?: string }) => (
		<span data-testid="alert-triangle" className={className}>
			AlertTriangle
		</span>
	),
	Play: ({ className }: { className?: string }) => (
		<span data-testid="play" className={className}>
			Play
		</span>
	),
	XCircle: ({ className }: { className?: string }) => (
		<span data-testid="x-circle" className={className}>
			XCircle
		</span>
	),
	Square: ({ className }: { className?: string }) => (
		<span data-testid="square" className={className}>
			Square
		</span>
	),
	Brain: ({ className }: { className?: string }) => (
		<span data-testid="brain" className={className}>
			Brain
		</span>
	),
	ScrollText: ({ className }: { className?: string }) => (
		<span data-testid="scroll-text" className={className}>
			ScrollText
		</span>
	),
}));

describe('RightPanel', () => {
	const mockSession: Session = {
		id: 'session-1',
		name: 'Test Session',
		cwd: '/test/path',
		projectRoot: '/test/path',
		toolType: 'claude-code',
		state: 'idle',
		inputMode: 'ai',
		isGitRepo: true,
		aiPid: 1234,
		terminalPid: 5678,
		aiLogs: [],
		shellLogs: [],
		fileTree: [],
		fileExplorerExpanded: [],
		messageQueue: [],
		autoRunFolderPath: '/test/autorun',
		autoRunSelectedFile: 'test.md',
		autoRunMode: 'edit',
		autoRunCursorPosition: 0,
		autoRunEditScrollPos: 0,
		autoRunPreviewScrollPos: 0,
	};

	const mockShortcuts: Record<string, Shortcut> = {
		toggleRightPanel: {
			id: 'toggleRightPanel',
			name: 'Toggle Right Panel',
			keys: ['Cmd', 'B'],
			description: 'Toggle the right panel',
			category: 'Navigation',
		},
	};

	// Props that remain as actual props (domain-logic handlers + theme + batch state + refs).
	// State/store props are now read directly from Zustand stores inside RightPanel.
	const createDefaultProps = (overrides: Record<string, any> = {}) => ({
		theme: mockTheme,
		setActiveRightTab: vi.fn(),
		fileTreeContainerRef: { current: null } as React.RefObject<HTMLDivElement>,
		fileTreeFilterInputRef: { current: null } as React.RefObject<HTMLInputElement>,
		toggleFolder: vi.fn(),
		toggleFolderRecursive: vi.fn(),
		handleFileClick: vi.fn(),
		expandAllFolders: vi.fn(),
		collapseAllFolders: vi.fn(),
		updateSessionWorkingDirectory: vi.fn(),
		refreshFileTree: vi.fn(),
		cancelFileTreeLoad: vi.fn(),
		onAutoRefreshChange: vi.fn(),
		onShowFlash: vi.fn(),
		onAutoRunContentChange: vi.fn(),
		onAutoRunModeChange: vi.fn(),
		onAutoRunStateChange: vi.fn(),
		onAutoRunSelectDocument: vi.fn(),
		onAutoRunCreateDocument: vi.fn(),
		onAutoRunRefresh: vi.fn(),
		onAutoRunOpenSetup: vi.fn(),
		currentSessionBatchState: undefined as BatchRunState | undefined,
		onOpenBatchRunner: vi.fn(),
		onStopBatchRun: vi.fn(),
		onKillBatchRun: vi.fn(),
		onJumpToAgentSession: vi.fn(),
		onResumeSession: vi.fn(),
		onOpenSessionAsTab: vi.fn(),
		...overrides,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		vi.useFakeTimers();
		// Mock requestAnimationFrame
		vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
			cb(0);
			return 0;
		});

		// Initialize stores to default state for each test.
		// State props formerly passed as RightPanel props are now read from stores directly.
		useSessionStore.setState({ sessions: [mockSession], activeSessionId: 'session-1' });
		useUIStore.setState({ rightPanelOpen: true, activeRightTab: 'files', activeFocus: 'right' });
		useSettingsStore.setState({
			rightPanelWidth: 400,
			shortcuts: mockShortcuts,
			showHiddenFiles: false,
			autoRunDisabled: false,
		});
		useFileExplorerStore.setState({
			fileTreeFilter: '',
			fileTreeFilterOpen: false,
			flatFileList: [],
			selectedFileIndex: 0,
			lastGraphFocusFilePath: undefined,
		});
		useBatchStore.setState({
			documentList: ['doc1', 'doc2'],
			documentTree: [] as any,
			isLoadingDocuments: false,
			documentTaskCounts: undefined as any,
			batchRunStates: {},
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe('Tab label type scale', () => {
		/**
		 * The Files / History / Auto Run labels are rem-based and so grow with the
		 * interface font and the Cmd+= zoom, while the History entries beneath
		 * them are pinned at an absolute `text-[10px]` and never grow. At a 16px
		 * interface font with a 1.2 zoom the labels rendered near 14px against
		 * 10px content - a header shouting over its own list.
		 */
		function tabButton(name: RegExp): HTMLElement {
			const props = createDefaultProps();
			render(<RightPanel {...props} />);
			return screen.getByRole('button', { name });
		}

		it('sizes the labels as a heading', () => {
			expect(tabButton(/^History$/).style.fontSize).toBe(RIGHT_PANEL_TAB_FONT_SIZE);
		});

		it('stays close to the Left Bar section headers across the window', () => {
			// Those are `text-xs` (0.75rem) with uppercase + wide tracking, which
			// reads quieter than the tabs' mixed case at the same measured size.
			// A large gap here makes the two panels look like different systems.
			const tabRem = parseFloat(RIGHT_PANEL_TAB_FONT_SIZE);
			const leftHeaderRem = 0.75;
			expect(tabRem).toBeGreaterThan(leftHeaderRem);
			expect(tabRem / leftHeaderRem).toBeLessThan(1.15);
		});

		it('renders larger than the filter pills beneath it', () => {
			// These name which of three views you are in, so they are the panel's
			// heading. An earlier pass shared one constant with the pills, which
			// inverted the hierarchy and made the title read as a footnote.
			expect(parseFloat(RIGHT_PANEL_TAB_FONT_SIZE)).toBeGreaterThan(
				parseFloat(RIGHT_PANEL_PILL_FONT_SIZE)
			);
		});

		it('no longer relies on the text-xs class it outgrew', () => {
			// Leaving the class on would let it win over the inline size.
			expect(tabButton(/^History$/).className).not.toContain('text-xs');
		});

		it('states a line height, since dropping text-xs dropped its own', () => {
			expect(tabButton(/^History$/).style.lineHeight).toBe(RIGHT_PANEL_TAB_LINE_HEIGHT);
		});

		it('keeps the labels bold', () => {
			expect(tabButton(/^History$/).className).toContain('font-bold');
		});

		it('applies the same size to every tab', () => {
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			for (const name of [/^Files$/, /^History$/]) {
				expect(screen.getByRole('button', { name }).style.fontSize).toBe(RIGHT_PANEL_TAB_FONT_SIZE);
			}
		});

		it('stays in rem, so the labels still scale with Cmd+=', () => {
			// A pixel literal would freeze the chrome while everything around it
			// grew, which is the same class of bug in reverse.
			expect(RIGHT_PANEL_TAB_FONT_SIZE.endsWith('rem')).toBe(true);
		});
	});

	describe('Render conditions', () => {
		it('should return null when session is null', () => {
			useSessionStore.setState({ sessions: [], activeSessionId: null });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);
			expect(container.firstChild).toBeNull();
		});

		it('should render when session is provided', () => {
			const props = createDefaultProps();
			render(<RightPanel {...props} />);
			// The toggle button renders with the icon text as its accessible name
			expect(screen.getByLabelText(/collapse right panel/i)).toBeInTheDocument();
		});

		it('should hide content when panel is closed', () => {
			useUIStore.setState({ rightPanelOpen: false });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);
			const panel = container.firstChild as HTMLElement;
			expect(panel.style.width).toBe('0px');
			expect(panel.classList.contains('w-0')).toBe(true);
		});

		it('should show content when panel is open', () => {
			useUIStore.setState({ rightPanelOpen: true });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);
			const panel = container.firstChild as HTMLElement;
			expect(panel.style.width).toBe('400px');
		});
	});

	describe('Panel toggle', () => {
		it('should show PanelRightClose icon when open', () => {
			useUIStore.setState({ rightPanelOpen: true });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);
			expect(screen.getByTestId('panel-right-close')).toBeInTheDocument();
		});

		it('should show PanelRightOpen icon when closed', () => {
			useUIStore.setState({ rightPanelOpen: false });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);
			expect(screen.getByTestId('panel-right-open')).toBeInTheDocument();
		});

		it('should call setRightPanelOpen when toggle button clicked', () => {
			useUIStore.setState({ rightPanelOpen: true });
			const spy = vi.spyOn(useUIStore.getState(), 'setRightPanelOpen');
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			const toggleButton = screen.getByLabelText(/collapse right panel/i);
			fireEvent.click(toggleButton);

			expect(spy).toHaveBeenCalledWith(false);
		});

		it('should have correct tooltip with keyboard shortcut', () => {
			useUIStore.setState({ rightPanelOpen: true });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			const toggleButton = screen.getByLabelText(/collapse right panel/i);
			fireEvent.mouseEnter(toggleButton.parentElement!);

			const tooltip = screen.getByRole('tooltip');
			expect(tooltip).toHaveTextContent('Collapse Right Panel');
			// One cap per key, inside the chord's outer <kbd>.
			const caps = Array.from(tooltip.querySelectorAll('kbd kbd'), (cap) => cap.textContent);
			expect(caps).toEqual(['Cmd', 'B']);
		});
	});

	describe('Tab navigation', () => {
		it('should render all three tabs', () => {
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			expect(screen.getByRole('button', { name: 'Files' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'History' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'Auto Run' })).toBeInTheDocument();
		});

		it('should highlight active tab with accent color', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			const filesTab = screen.getByRole('button', { name: 'Files' });
			// Browser normalizes hex to rgb
			expect(filesTab.style.borderColor).toBe('rgb(189, 147, 249)');
		});

		it('should show transparent border for inactive tabs', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			const historyTab = screen.getByRole('button', { name: 'History' });
			expect(historyTab.style.borderColor).toBe('transparent');
		});

		it('should call setActiveRightTab when tab is clicked', () => {
			const setActiveRightTab = vi.fn();
			const props = createDefaultProps({ setActiveRightTab });
			render(<RightPanel {...props} />);

			fireEvent.click(screen.getByRole('button', { name: 'History' }));
			expect(setActiveRightTab).toHaveBeenCalledWith('history');

			fireEvent.click(screen.getByRole('button', { name: 'Auto Run' }));
			expect(setActiveRightTab).toHaveBeenCalledWith('autorun');

			fireEvent.click(screen.getByRole('button', { name: 'Files' }));
			expect(setActiveRightTab).toHaveBeenCalledWith('files');
		});

		it('should hide Auto Run tab when autoRunDisabled is true', () => {
			useSettingsStore.setState({ autoRunDisabled: true });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			expect(screen.getByRole('button', { name: 'Files' })).toBeInTheDocument();
			expect(screen.getByRole('button', { name: 'History' })).toBeInTheDocument();
			expect(screen.queryByRole('button', { name: 'Auto Run' })).not.toBeInTheDocument();
		});
	});

	describe('Tab content', () => {
		it('should show FileExplorerPanel when files tab is active', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			// FileExplorerPanel stays mounted (for auto-refresh timer) but is visible only on files tab
			const fileExplorer = screen.getByTestId('file-explorer-panel');
			expect(fileExplorer).toBeInTheDocument();
			expect(fileExplorer.closest('[data-tour="files-panel"]')).not.toHaveStyle({
				display: 'none',
			});
			expect(screen.queryByTestId('history-panel')).not.toBeInTheDocument();
			expect(screen.queryByTestId('auto-run')).not.toBeInTheDocument();
		});

		it('should show HistoryPanel when history tab is active', () => {
			useUIStore.setState({ activeRightTab: 'history' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			// FileExplorerPanel stays mounted but hidden (for auto-refresh timer persistence)
			const fileExplorer = screen.getByTestId('file-explorer-panel');
			expect(fileExplorer.closest('[data-tour="files-panel"]')).toHaveStyle({ display: 'none' });
			expect(screen.getByTestId('history-panel')).toBeInTheDocument();
			expect(screen.queryByTestId('auto-run')).not.toBeInTheDocument();
		});

		it('should show AutoRun when autorun tab is active', () => {
			useUIStore.setState({ activeRightTab: 'autorun' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			// FileExplorerPanel stays mounted but hidden (for auto-refresh timer persistence)
			const fileExplorer = screen.getByTestId('file-explorer-panel');
			expect(fileExplorer.closest('[data-tour="files-panel"]')).toHaveStyle({ display: 'none' });
			expect(screen.queryByTestId('history-panel')).not.toBeInTheDocument();
			expect(screen.getByTestId('auto-run')).toBeInTheDocument();
		});
	});

	describe('Auto Run shared draft vs disk changes', () => {
		const lastAutoRunProps = () => vi.mocked(AutoRun).mock.calls.at(-1)![0] as any;
		const setDisk = (content: string, version: number) =>
			act(() => {
				useSessionStore.setState({
					sessions: [{ ...mockSession, autoRunContent: content, autoRunContentVersion: version }],
				});
			});

		beforeEach(() => {
			useUIStore.setState({ activeRightTab: 'autorun' });
			useSessionStore.setState({
				sessions: [{ ...mockSession, autoRunContent: 'Saved.', autoRunContentVersion: 1 }],
			});
		});

		it('keeps text typed after a save when the save echoes back from disk', () => {
			render(<RightPanel {...createDefaultProps()} />);
			act(() => {
				lastAutoRunProps().onExternalLocalContentChange('Saved. Still typing');
			});

			// Watcher re-reads the file: it holds exactly the saved text
			setDisk('Saved.', 2);

			expect(lastAutoRunProps().externalLocalContent).toBe('Saved. Still typing');
			expect(lastAutoRunProps().externalSavedContent).toBe('Saved.');
			expect(notifyToast).not.toHaveBeenCalled();
		});

		it('keeps the draft and warns when the disk changes under unsaved edits', () => {
			render(<RightPanel {...createDefaultProps()} />);
			act(() => {
				lastAutoRunProps().onExternalLocalContentChange('Saved. My sentence.');
			});

			setDisk('Saved. Agent edit.', 2);

			expect(lastAutoRunProps().externalLocalContent).toBe('Saved. My sentence.');
			expect(lastAutoRunProps().externalSavedContent).toBe('Saved. Agent edit.');
			expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ color: 'orange' }));
		});

		it('adopts the disk version while a run drives the document', () => {
			const batchState = {
				isRunning: true,
				isStopping: false,
				documents: ['test.md'],
				lockedDocuments: ['test.md'],
				worktreeActive: false,
				currentDocumentIndex: 0,
				totalTasks: 1,
				completedTasks: 0,
				currentDocTasksTotal: 1,
				currentDocTasksCompleted: 0,
				totalTasksAcrossAllDocs: 1,
				completedTasksAcrossAllDocs: 0,
				loopEnabled: false,
				loopIteration: 0,
			} as unknown as BatchRunState;
			render(<RightPanel {...createDefaultProps({ currentSessionBatchState: batchState })} />);
			act(() => {
				lastAutoRunProps().onExternalLocalContentChange('Saved. Stale draft');
			});

			setDisk('- [x] Saved.', 2);

			expect(lastAutoRunProps().externalLocalContent).toBe('- [x] Saved.');
			expect(notifyToast).not.toHaveBeenCalled();
		});
	});

	describe('Focus management', () => {
		it('should call setActiveFocus when panel is clicked', () => {
			const spy = vi.spyOn(useUIStore.getState(), 'setActiveFocus');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			fireEvent.click(container.firstChild as Element);
			expect(spy).toHaveBeenCalledWith('right');
		});

		it('should call setActiveFocus when panel is focused', () => {
			const spy = vi.spyOn(useUIStore.getState(), 'setActiveFocus');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			fireEvent.focus(container.firstChild as Element);
			expect(spy).toHaveBeenCalledWith('right');
		});

		it('keeps Right Bar focus when blur relatedTarget is null but a child is still active', async () => {
			useUIStore.setState({ activeFocus: 'right' });
			const spy = vi.spyOn(useUIStore.getState(), 'setActiveFocus');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			const contentArea = container.querySelector('.overflow-y-auto') as HTMLElement;
			contentArea.focus();
			spy.mockClear();

			fireEvent.blur(panel, { relatedTarget: null });
			await act(async () => {
				await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			});

			expect(spy).not.toHaveBeenCalledWith('main');
			expect(useUIStore.getState().activeFocus).toBe('right');
		});

		it('hands focus to Main when blur really leaves the panel', async () => {
			useUIStore.setState({ activeFocus: 'right' });
			const outside = document.createElement('button');
			document.body.appendChild(outside);
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			panel.focus();
			fireEvent.blur(panel, { relatedTarget: outside });
			outside.focus();
			await act(async () => {
				await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
			});

			expect(useUIStore.getState().activeFocus).toBe('main');
			outside.remove();
		});

		it('should show focus ring when activeFocus is right', () => {
			useUIStore.setState({ activeFocus: 'right' });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			// Focus ring is applied via boxShadow inline style instead of ring-1/ring-inset classes
			expect(panel.style.boxShadow).toBeTruthy();
		});

		it('should not show focus ring when activeFocus is not right', () => {
			useUIStore.setState({ activeFocus: 'main' });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			expect(panel.classList.contains('ring-1')).toBe(false);
		});
	});

	describe('Resize handle', () => {
		it('should render resize handle when panel is open', () => {
			useUIStore.setState({ rightPanelOpen: true });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize');
			expect(resizeHandle).toBeInTheDocument();
		});

		it('should not render resize handle when panel is closed', () => {
			useUIStore.setState({ rightPanelOpen: false });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize');
			expect(resizeHandle).not.toBeInTheDocument();
		});

		it('should handle mouse down on resize handle', () => {
			useSettingsStore.setState({ rightPanelWidth: 400 });
			const spy = vi.spyOn(useSettingsStore.getState(), 'setRightPanelWidth');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize') as HTMLElement;

			// Start resize (pointer captured on the handle; move / up route to it)
			fireEvent.pointerDown(resizeHandle, { clientX: 500, pointerId: 1 });

			// Simulate pointer move (direct DOM update for performance, no state call yet)
			fireEvent.pointerMove(resizeHandle, { clientX: 450 }); // 50px to the left (makes panel wider since reversed)

			// State is only updated on pointer up for performance (avoids ~60 re-renders/sec)
			expect(spy).not.toHaveBeenCalled();

			// End resize - state is updated
			fireEvent.pointerUp(resizeHandle);
			expect(spy).toHaveBeenCalled();
		});

		it('should respect min/max width constraints during resize', () => {
			useSettingsStore.setState({ rightPanelWidth: 400 });
			const spy = vi.spyOn(useSettingsStore.getState(), 'setRightPanelWidth');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize') as HTMLElement;

			// Start resize
			fireEvent.pointerDown(resizeHandle, { clientX: 500, pointerId: 1 });

			// Try to make it very wide (delta = 500 - (-500) = 1000)
			fireEvent.pointerMove(resizeHandle, { clientX: -500 });

			// End resize - state is updated on pointer up
			fireEvent.pointerUp(resizeHandle);

			// Should be clamped to max 800
			const calls = spy.mock.calls;
			const lastCall = calls[calls.length - 1][0];
			expect(lastCall).toBeLessThanOrEqual(800);
		});

		it('should save width on mouse up', () => {
			useSettingsStore.setState({ rightPanelWidth: 400 });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const resizeHandle = container.querySelector('.cursor-col-resize') as HTMLElement;

			// Start resize
			fireEvent.pointerDown(resizeHandle, { clientX: 500, pointerId: 1 });

			// Move
			fireEvent.pointerMove(resizeHandle, { clientX: 450 });

			// End resize
			fireEvent.pointerUp(resizeHandle);

			// One write, by the store action (the resize hook no longer writes too).
			expect(
				vi
					.mocked(window.maestro.settings.set)
					.mock.calls.filter(([key]) => key === 'rightPanelWidth')
			).toEqual([['rightPanelWidth', expect.any(Number)]]);
		});
	});

	describe('Scroll position tracking', () => {
		it('should update session scroll position on scroll for files tab', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const spy = vi.spyOn(useSessionStore.getState(), 'setSessions');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;

			// Mock scrollTop
			Object.defineProperty(scrollContainer, 'scrollTop', { value: 150, writable: true });

			fireEvent.scroll(scrollContainer);

			expect(spy).toHaveBeenCalled();
		});

		it('should not update scroll position for non-files tabs', () => {
			useUIStore.setState({ activeRightTab: 'history' });
			const spy = vi.spyOn(useSessionStore.getState(), 'setSessions');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
			Object.defineProperty(scrollContainer, 'scrollTop', { value: 150, writable: true });

			fireEvent.scroll(scrollContainer);

			// setSessions should not be called for scroll tracking on non-files tabs
			expect(spy).not.toHaveBeenCalled();
		});
	});

	describe('Batch run progress', () => {
		it('should not show progress when currentSessionBatchState is undefined', () => {
			const props = createDefaultProps({ currentSessionBatchState: undefined });
			render(<RightPanel {...props} />);

			expect(screen.queryByText('Auto Run Active')).not.toBeInTheDocument();
		});

		it('should not show progress when batch run is not running', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: false,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.queryByText('Auto Run Active')).not.toBeInTheDocument();
		});

		it('should show progress when batch run is running', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByText('Auto Run Active')).toBeInTheDocument();
		});

		it('should show "Stopping" when isStopping is true', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByText('Stopping')).toBeInTheDocument();
			expect(screen.getByText(/waiting for current task/i)).toBeInTheDocument();
		});

		it('should show Kill pill when isStopping is true', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			const killButton = screen.getByTitle('Force kill the running process');
			expect(killButton).toBeInTheDocument();
			expect(killButton.textContent).toContain('Kill');
		});

		it('should not show Kill pill when not stopping', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.queryByTitle('Force kill the running process')).not.toBeInTheDocument();
		});

		it('should show Stop button when running and not stopping or error-paused', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(
				screen.getByTitle('Stop auto-run after the current task finishes')
			).toBeInTheDocument();
		});

		it('should hide Stop button when isStopping is true', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(
				screen.queryByTitle('Stop auto-run after the current task finishes')
			).not.toBeInTheDocument();
		});

		it('should call onStopBatchRun with session id when Stop button is clicked', () => {
			const onStopBatchRun = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState, onStopBatchRun });
			render(<RightPanel {...props} />);

			fireEvent.click(screen.getByTitle('Stop auto-run after the current task finishes'));
			expect(onStopBatchRun).toHaveBeenCalledWith('session-1');
		});

		it('should show confirmation modal when Kill pill is clicked', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Click the Kill pill
			fireEvent.click(screen.getByTitle('Force kill the running process'));

			// Confirmation modal should appear
			expect(screen.getByTestId('confirm-modal')).toBeInTheDocument();
			expect(screen.getByTestId('confirm-modal-title')).toHaveTextContent('Force Kill Process');
		});

		it('should call onKillBatchRun when kill is confirmed', () => {
			const onKillBatchRun = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState, onKillBatchRun });
			render(<RightPanel {...props} />);

			// Click Kill pill to open modal
			fireEvent.click(screen.getByTitle('Force kill the running process'));

			// Click confirm button in modal
			fireEvent.click(screen.getByTestId('confirm-modal-confirm'));

			expect(onKillBatchRun).toHaveBeenCalledWith('session-1');
		});

		it('should dismiss modal without killing when cancel is clicked', () => {
			const onKillBatchRun = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState, onKillBatchRun });
			render(<RightPanel {...props} />);

			// Click Kill pill to open modal
			fireEvent.click(screen.getByTitle('Force kill the running process'));
			expect(screen.getByTestId('confirm-modal')).toBeInTheDocument();

			// Click cancel
			fireEvent.click(screen.getByTestId('confirm-modal-cancel'));

			// Modal should be dismissed, kill should not be called
			expect(screen.queryByTestId('confirm-modal')).not.toBeInTheDocument();
			expect(onKillBatchRun).not.toHaveBeenCalled();
		});

		it('should show loop iteration indicator when loopEnabled', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: true,
				loopIteration: 2,
				maxLoops: 5,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// There may be multiple elements matching the text (header + bottom wrapper)
			// Text is split across multiple elements, so use a function matcher
			const matches = screen.getAllByText((_content, element) => {
				return element?.tagName === 'SPAN' && element?.textContent === 'Loop 3 of 5';
			});
			expect(matches.length).toBeGreaterThan(0);
		});

		it('should show infinity symbol when maxLoops is undefined', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: true,
				loopIteration: 2,
				maxLoops: undefined,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByText('Loop 3 of ∞')).toBeInTheDocument();
		});

		it('should show document progress for multi-document runs', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1', 'doc2', 'doc3'],
				currentDocumentIndex: 1,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 30,
				completedTasksAcrossAllDocs: 15,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Document name shown without .md extension (full path with .md is in tooltip)
			expect(screen.getByText(/Document 2\/3: doc2/)).toBeInTheDocument();
		});

		it('should not show document progress bar for single-document runs but should show document name', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Should not show "Document 1/1" format (multi-doc progress)
			expect(screen.queryByText(/Document 1\/1/)).not.toBeInTheDocument();
			// But should show the document name
			expect(screen.getByText('doc1.md')).toBeInTheDocument();
		});

		it('should show total tasks completed in the progress stat', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1', 'doc2'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 20,
				completedTasksAcrossAllDocs: 7,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('autorun-stat-progress-value')).toHaveTextContent('35%');
			expect(screen.getByTestId('autorun-stat-progress-sub')).toHaveTextContent('7 / 20 tasks');
			// Counts moved into the strip, so the old status line is gone.
			expect(screen.queryByText(/tasks completed/)).not.toBeInTheDocument();
		});

		it('should show the ETA from the pace of tasks done in this run', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1', 'doc2'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 6,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 6,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 6,
				initialCompletedTasks: 0,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now() - 60 * 60_000,
				// Paused clock (no lastActiveTimestamp): exactly 60 minutes of active time.
				accumulatedElapsedMs: 60 * 60_000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('autorun-stat-progress-value')).toHaveTextContent('60%');
			expect(screen.getByTestId('autorun-stat-elapsed-value')).toHaveTextContent('1h 0m');
			expect(screen.getByTestId('autorun-stat-elapsed-sub')).toHaveTextContent('≈ 10m 0s / task');
			expect(screen.getByTestId('autorun-stat-remaining-value')).toHaveTextContent('~40m');
			expect(screen.getByTestId('autorun-stat-remaining-sub')).toHaveTextContent(/^done ≈ /);
		});

		it('should hold the ETA until enough tasks have completed in this run', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				// Four of the five were checked before the run started.
				initialCompletedTasks: 4,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now() - 10 * 60_000,
				accumulatedElapsedMs: 10 * 60_000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('autorun-stat-remaining-value')).toHaveTextContent('-');
			expect(screen.getByTestId('autorun-stat-remaining-sub')).toHaveTextContent(
				'after 2 more tasks'
			);
		});

		describe('goal run stats', () => {
			const goalState = (overrides: Partial<BatchRunState> = {}): BatchRunState => ({
				isRunning: true,
				isStopping: false,
				documents: [],
				currentDocumentIndex: 0,
				totalTasks: 100,
				completedTasks: 42,
				currentDocTasksTotal: 0,
				currentDocTasksCompleted: 0,
				totalTasksAcrossAllDocs: 100,
				completedTasksAcrossAllDocs: 42,
				loopEnabled: false,
				loopIteration: 3,
				goalMode: true,
				goalProgress: 42,
				goalIteration: 3,
				goalLoops: {
					maxIterations: 10,
					lastDelta: 6,
					flatStreak: 0,
					flatLimit: 2,
					completedActiveMs: 3 * 46 * 60_000,
				},
				startTime: Date.now() - 150 * 60_000,
				accumulatedElapsedMs: 150 * 60_000,
				...overrides,
			});

			it('shows the loop in flight, the average loop time, and the last loop gain', () => {
				render(<RightPanel {...createDefaultProps({ currentSessionBatchState: goalState() })} />);

				expect(screen.getByTestId('autorun-stat-progress-value')).toHaveTextContent('42%');
				expect(screen.getByTestId('autorun-stat-progress-sub')).toHaveTextContent('loop 4 of 10');
				expect(screen.getByTestId('autorun-stat-elapsed-sub')).toHaveTextContent('≈ 46m 0s / loop');
				expect(screen.getByTestId('autorun-stat-remaining')).toHaveTextContent('Last loop');
				expect(screen.getByTestId('autorun-stat-remaining-value')).toHaveTextContent('+6%');
				expect(screen.getByTestId('autorun-stat-remaining-sub')).toHaveTextContent('stall 0 of 2');
			});

			it('falls back cleanly while the first loop is still running', () => {
				const state = goalState({
					goalIteration: 0,
					goalLoops: {
						maxIterations: null,
						lastDelta: null,
						flatStreak: 0,
						flatLimit: 2,
						completedActiveMs: 0,
					},
				});
				render(<RightPanel {...createDefaultProps({ currentSessionBatchState: state })} />);

				expect(screen.getByTestId('autorun-stat-progress-sub')).toHaveTextContent(/^loop 1$/);
				expect(screen.getByTestId('autorun-stat-elapsed-sub')).toHaveTextContent('active time');
				expect(screen.getByTestId('autorun-stat-remaining-value')).toHaveTextContent('-');
				expect(screen.getByTestId('autorun-stat-remaining-sub')).toHaveTextContent('after loop 1');
			});

			it('shows a dip and a growing flat streak', () => {
				const state = goalState({
					goalLoops: {
						maxIterations: null,
						lastDelta: -3,
						flatStreak: 1,
						flatLimit: 2,
						completedActiveMs: 60_000,
					},
				});
				render(<RightPanel {...createDefaultProps({ currentSessionBatchState: state })} />);

				expect(screen.getByTestId('autorun-stat-remaining-value')).toHaveTextContent('-3%');
				expect(screen.getByTestId('autorun-stat-remaining-sub')).toHaveTextContent('stall 1 of 2');
			});
		});

		it('should show single document task count when totalTasksAcrossAllDocs is 0', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 0,
				completedTasksAcrossAllDocs: 0,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('autorun-stat-progress-value')).toHaveTextContent('50%');
			expect(screen.getByTestId('autorun-stat-progress-sub')).toHaveTextContent('5 / 10 tasks');
		});

		it('should show loading spinner during batch run', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('loader')).toBeInTheDocument();
		});

		it('should show "Auto Run Paused" when errorPaused is true', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 9,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 9,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 9,
				loopEnabled: false,
				loopIteration: 0,
				errorPaused: true,
				error: {
					type: 'token_exhaustion',
					message: 'Prompt is too long',
					recoverable: true,
					timestamp: Date.now(),
					agentId: 'test',
				},
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByText('Auto Run Paused')).toBeInTheDocument();
			expect(screen.queryByText('Auto Run Active')).not.toBeInTheDocument();
			expect(screen.getByTestId('alert-triangle')).toBeInTheDocument();
			expect(screen.queryByTestId('loader')).not.toBeInTheDocument();
		});

		it('should show error message in status text when paused', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 9,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 9,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 9,
				loopEnabled: false,
				loopIteration: 0,
				errorPaused: true,
				error: {
					type: 'token_exhaustion',
					message: 'Prompt is too long',
					recoverable: true,
					timestamp: Date.now(),
					agentId: 'test',
				},
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.getByText('Prompt is too long')).toBeInTheDocument();
			expect(screen.queryByText(/tasks completed/)).not.toBeInTheDocument();
		});

		it('should switch to Auto Run tab when paused badge is clicked', () => {
			const setActiveRightTab = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 9,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 9,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 9,
				loopEnabled: false,
				loopIteration: 0,
				errorPaused: true,
				error: {
					type: 'token_exhaustion',
					message: 'Prompt is too long',
					recoverable: true,
					timestamp: Date.now(),
					agentId: 'test',
				},
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({ currentSessionBatchState, setActiveRightTab });
			render(<RightPanel {...props} />);

			fireEvent.click(screen.getByText('Auto Run Paused'));
			expect(setActiveRightTab).toHaveBeenCalledWith('autorun');
		});

		it('should show Resume and Abort buttons when error-paused with recoverable error', () => {
			const onResumeAfterError = vi.fn();
			const onAbortBatchOnError = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				errorPaused: true,
				error: {
					type: 'auth_expired',
					message: 'Authentication failed. Please run "claude login" to re-authenticate.',
					recoverable: true,
					timestamp: Date.now(),
					agentId: 'test',
				},
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({
				currentSessionBatchState,
				onResumeAfterError,
				onAbortBatchOnError,
			});
			render(<RightPanel {...props} />);

			const resumeButton = screen.getByTitle('Resume Auto Run after re-authenticating');
			expect(resumeButton).toBeInTheDocument();
			fireEvent.click(resumeButton);
			expect(onResumeAfterError).toHaveBeenCalledTimes(1);

			const abortButton = screen.getByTitle('Stop Auto Run completely');
			expect(abortButton).toBeInTheDocument();
			fireEvent.click(abortButton);
			expect(onAbortBatchOnError).toHaveBeenCalledTimes(1);
		});

		it('should hide Resume button when error is not recoverable', () => {
			const onResumeAfterError = vi.fn();
			const onAbortBatchOnError = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				errorPaused: true,
				error: {
					type: 'agent_crashed',
					message: 'Agent process exited unexpectedly',
					recoverable: false,
					timestamp: Date.now(),
					agentId: 'test',
				},
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({
				currentSessionBatchState,
				onResumeAfterError,
				onAbortBatchOnError,
			});
			render(<RightPanel {...props} />);

			expect(
				screen.queryByTitle('Resume Auto Run after re-authenticating')
			).not.toBeInTheDocument();
			expect(screen.getByTitle('Stop Auto Run completely')).toBeInTheDocument();
		});

		it('should not show Resume/Abort buttons when not error-paused', () => {
			const onResumeAfterError = vi.fn();
			const onAbortBatchOnError = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({
				currentSessionBatchState,
				onResumeAfterError,
				onAbortBatchOnError,
			});
			render(<RightPanel {...props} />);

			expect(
				screen.queryByTitle('Resume Auto Run after re-authenticating')
			).not.toBeInTheDocument();
			expect(screen.queryByTitle('Stop Auto Run completely')).not.toBeInTheDocument();
		});

		it('should show "View history" link when on autorun tab during batch run', () => {
			useUIStore.setState({ activeRightTab: 'autorun' });
			const setActiveRightTab = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState, setActiveRightTab });
			render(<RightPanel {...props} />);

			const link = screen.getByText('View History');
			expect(link).toBeInTheDocument();
			fireEvent.click(link);
			expect(setActiveRightTab).toHaveBeenCalledWith('history');
		});

		it('should show "View history" link when on files tab during batch run', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const setActiveRightTab = vi.fn();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState, setActiveRightTab });
			render(<RightPanel {...props} />);

			const link = screen.getByText('View History');
			expect(link).toBeInTheDocument();
			fireEvent.click(link);
			expect(setActiveRightTab).toHaveBeenCalledWith('history');
		});

		it('should not show "View history" link when on history tab during batch run', () => {
			useUIStore.setState({ activeRightTab: 'history' });
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			expect(screen.queryByText('View History')).not.toBeInTheDocument();
		});

		// Every control on the action row is whitespace-nowrap, so a non-wrapping
		// row overflowed the card and pushed Stop past its right border once the
		// Right Panel got narrow (issue #1333). jsdom has no layout engine, so
		// assert on the classes that let the row reflow instead.
		describe('Action row wrapping at narrow widths', () => {
			const runningState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: true,
				loopIteration: 0,
				maxLoops: 5,
			};

			const getControlsGroup = () =>
				screen.getByTitle('Stop auto-run after the current task finishes')
					.parentElement as HTMLElement;

			it('should let the action row wrap so controls stay inside the card', () => {
				const props = createDefaultProps({ currentSessionBatchState: runningState });
				render(<RightPanel {...props} />);

				const actionRow = getControlsGroup().parentElement as HTMLElement;
				expect(actionRow).toHaveClass('flex-wrap');
				// justify-end (not justify-between) so a wrapped controls line still
				// hugs the right edge instead of jumping to the left.
				expect(actionRow).toHaveClass('justify-end');
				expect(actionRow).not.toHaveClass('justify-between');
			});

			it('should push the follow-task toggle away from the controls with mr-auto', () => {
				const props = createDefaultProps({ currentSessionBatchState: runningState });
				render(<RightPanel {...props} />);

				const toggle = screen.getByText('Follow active task').closest('label') as HTMLElement;
				expect(toggle).toHaveClass('mr-auto');
			});

			it('should let the controls group wrap internally rather than overflow', () => {
				const props = createDefaultProps({ currentSessionBatchState: runningState });
				render(<RightPanel {...props} />);

				const controls = getControlsGroup();
				expect(controls).toHaveClass('flex-wrap');
				expect(controls).toHaveClass('justify-end');
				// shrink-0 would pin the group at its max-content width and re-introduce
				// the overflow the wrapping is meant to prevent.
				expect(controls).not.toHaveClass('shrink-0');
			});

			it('should keep controls right-aligned in goal mode where the toggle is hidden', () => {
				const props = createDefaultProps({
					currentSessionBatchState: { ...runningState, goalMode: true, goalProgress: 40 },
				});
				render(<RightPanel {...props} />);

				expect(screen.queryByText('Follow active task')).not.toBeInTheDocument();
				expect(getControlsGroup().parentElement).toHaveClass('justify-end');
			});
		});

		describe('Run Book', () => {
			const runState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['plan/01-setup', 'plan/02-build'],
				currentDocumentIndex: 1,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 4,
				currentDocTasksCompleted: 1,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};

			it('opens the expanded view in Run Book mode on the active run document', () => {
				const onAutoRunSelectDocument = vi.fn();
				const props = createDefaultProps({
					currentSessionBatchState: runState,
					onAutoRunSelectDocument,
				});
				render(<RightPanel {...props} />);

				expect(screen.queryByTestId('auto-run-expanded-modal')).not.toBeInTheDocument();
				fireEvent.click(screen.getByText('Run Book'));

				expect(screen.getByTestId('expanded-run-book')).toHaveTextContent('true');
				// The panel's selected document is not part of the run, so the
				// Run Book lands on the document the run is working.
				expect(onAutoRunSelectDocument).toHaveBeenCalledWith('plan/02-build');
			});

			it('keeps the selection when it is already one of the run documents', () => {
				useSessionStore.setState({
					sessions: [{ ...mockSession, autoRunSelectedFile: 'plan/01-setup' }],
				});
				const onAutoRunSelectDocument = vi.fn();
				const props = createDefaultProps({
					currentSessionBatchState: runState,
					onAutoRunSelectDocument,
				});
				render(<RightPanel {...props} />);

				fireEvent.click(screen.getByText('Run Book'));
				expect(onAutoRunSelectDocument).not.toHaveBeenCalled();
			});

			it('the expand shortcut opens the plain view, not the Run Book', () => {
				const ref = createRef<RightPanelHandle>();
				const props = createDefaultProps({ currentSessionBatchState: runState });
				render(<RightPanel {...props} ref={ref} />);

				fireEvent.click(screen.getByText('Run Book'));
				fireEvent.click(screen.getByTestId('expanded-close'));
				expect(screen.queryByTestId('auto-run-expanded-modal')).not.toBeInTheDocument();

				act(() => ref.current?.toggleAutoRunExpanded());
				expect(screen.getByTestId('expanded-run-book')).toHaveTextContent('false');
			});

			it('hides the Run Book button when Auto Run is disabled', () => {
				useSettingsStore.setState({ autoRunDisabled: true });
				const props = createDefaultProps({ currentSessionBatchState: runState });
				render(<RightPanel {...props} />);

				expect(screen.queryByText('Run Book')).not.toBeInTheDocument();
			});
		});
	});

	describe('Imperative handle', () => {
		it('should expose refreshHistoryPanel method', () => {
			const ref = createRef<RightPanelHandle>();
			const props = createDefaultProps();
			render(<RightPanel {...props} ref={ref} />);

			expect(ref.current).not.toBeNull();
			expect(typeof ref.current?.refreshHistoryPanel).toBe('function');
		});

		it('should expose focusAutoRun method', () => {
			const ref = createRef<RightPanelHandle>();
			const props = createDefaultProps();
			render(<RightPanel {...props} ref={ref} />);

			expect(ref.current).not.toBeNull();
			expect(typeof ref.current?.focusAutoRun).toBe('function');
		});

		it('should call refreshHistoryPanel without throwing', () => {
			const ref = createRef<RightPanelHandle>();
			const props = createDefaultProps();
			render(<RightPanel {...props} ref={ref} />);

			expect(() => ref.current?.refreshHistoryPanel()).not.toThrow();
		});

		it('should call focusAutoRun without throwing', () => {
			const ref = createRef<RightPanelHandle>();
			const props = createDefaultProps();
			render(<RightPanel {...props} ref={ref} />);

			expect(() => ref.current?.focusAutoRun()).not.toThrow();
		});

		it('should expose focusFileTree method', () => {
			const ref = createRef<RightPanelHandle>();
			const props = createDefaultProps();
			render(<RightPanel {...props} ref={ref} />);

			expect(typeof ref.current?.focusFileTree).toBe('function');
		});

		it('focusFileTree puts DOM focus on the file tree container', async () => {
			const ref = createRef<RightPanelHandle>();
			const fileTreeContainerRef = { current: null } as React.RefObject<HTMLDivElement>;
			const props = { ...createDefaultProps(), fileTreeContainerRef };
			render(<RightPanel {...props} ref={ref} />);

			const container = fileTreeContainerRef.current;
			expect(container).not.toBeNull();
			const focusSpy = vi.spyOn(container!, 'focus');

			act(() => {
				ref.current?.focusFileTree();
			});
			// The focus is deferred a frame so the panel is mounted first.
			await act(async () => {
				await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
			});

			expect(focusSpy).toHaveBeenCalled();
		});
	});

	describe('Focus effects', () => {
		it('should not focus history panel when tab is not history', () => {
			useUIStore.setState({ activeRightTab: 'files', rightPanelOpen: true, activeFocus: 'right' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			// requestAnimationFrame should not trigger focus for non-history tab
			// The history panel ref focus method shouldn't be called
			// This is implicit - if files tab is active, history panel isn't rendered
			expect(screen.queryByTestId('history-panel')).not.toBeInTheDocument();
		});

		it('should not focus autorun panel when tab is not autorun', () => {
			useUIStore.setState({ activeRightTab: 'files', rightPanelOpen: true, activeFocus: 'right' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			expect(screen.queryByTestId('auto-run')).not.toBeInTheDocument();
		});
	});

	describe('Content container click behavior', () => {
		it('should set active focus when content area is clicked', () => {
			const spy = vi.spyOn(useUIStore.getState(), 'setActiveFocus');
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const contentArea = container.querySelector('.overflow-y-auto') as HTMLElement;
			fireEvent.click(contentArea);

			expect(spy).toHaveBeenCalledWith('right');
		});

		it('should have content container with tabIndex -1 for programmatic focus', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const contentArea = container.querySelector('.overflow-y-auto') as HTMLElement;
			expect(contentArea.tabIndex).toBe(-1);
		});

		it('should render files content when files tab is active', () => {
			useUIStore.setState({ activeRightTab: 'files' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('file-explorer-panel')).toBeInTheDocument();
		});

		it('should render autorun content when autorun tab is active', () => {
			useUIStore.setState({ activeRightTab: 'autorun' });
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			expect(screen.getByTestId('auto-run')).toBeInTheDocument();
		});
	});

	describe('Styling', () => {
		it('should apply theme background color to panel', () => {
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			// Browser normalizes hex to rgb
			expect(panel.style.backgroundColor).toBe('rgb(33, 34, 44)');
		});

		it('should apply theme border color', () => {
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			// Browser normalizes hex to rgb
			expect(panel.style.borderColor).toBe('rgb(68, 71, 90)');
		});

		it('should apply theme accent color to focus ring', () => {
			useUIStore.setState({ activeFocus: 'right' });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			// Focus ring is applied via boxShadow using the theme accent color
			expect(panel.style.boxShadow).toContain('#bd93f9');
		});

		it('should apply correct width based on rightPanelWidth', () => {
			useSettingsStore.setState({ rightPanelWidth: 500 });
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			expect(panel.style.width).toBe('500px');
		});
	});

	describe('Edge cases', () => {
		it('should handle session with missing optional properties', () => {
			const sessionWithoutOptional: Session = {
				...mockSession,
				autoRunFolderPath: undefined,
				autoRunSelectedFile: undefined,
				autoRunMode: undefined,
				autoRunCursorPosition: undefined,
				autoRunEditScrollPos: undefined,
				autoRunPreviewScrollPos: undefined,
			};
			useSessionStore.setState({
				sessions: [sessionWithoutOptional],
				activeSessionId: 'session-1',
			});
			useUIStore.setState({ activeRightTab: 'autorun' });
			const props = createDefaultProps();

			expect(() => render(<RightPanel {...props} />)).not.toThrow();
		});

		it('should handle empty autoRunDocumentList', () => {
			useBatchStore.setState({ documentList: [] });
			useUIStore.setState({ activeRightTab: 'autorun' });
			const props = createDefaultProps();

			expect(() => render(<RightPanel {...props} />)).not.toThrow();
			expect(screen.getByTestId('auto-run')).toBeInTheDocument();
		});

		it('should handle undefined autoRunDocumentTree', () => {
			useBatchStore.setState({ documentTree: undefined as any });
			useUIStore.setState({ activeRightTab: 'autorun' });
			const props = createDefaultProps();

			expect(() => render(<RightPanel {...props} />)).not.toThrow();
		});

		it('should handle currentSessionBatchState with zero tasks', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 0,
				completedTasks: 0,
				currentDocTasksTotal: 0,
				currentDocTasksCompleted: 0,
				totalTasksAcrossAllDocs: 0,
				completedTasksAcrossAllDocs: 0,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });

			expect(() => render(<RightPanel {...props} />)).not.toThrow();
		});

		it('should handle special characters in document names', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc<script>', 'doc&name', 'doc"quote'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 30,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });

			expect(() => render(<RightPanel {...props} />)).not.toThrow();
		});

		it('should handle rapid tab switching', () => {
			const setActiveRightTab = vi.fn();
			const props = createDefaultProps({ setActiveRightTab });
			render(<RightPanel {...props} />);

			const historyTab = screen.getByRole('button', { name: 'History' });
			const filesTab = screen.getByRole('button', { name: 'Files' });
			const autoRunTab = screen.getByRole('button', { name: 'Auto Run' });

			// Rapid clicks
			for (let i = 0; i < 10; i++) {
				fireEvent.click(historyTab);
				fireEvent.click(filesTab);
				fireEvent.click(autoRunTab);
			}

			expect(setActiveRightTab).toHaveBeenCalledTimes(30);
		});
	});

	describe('Progress bar calculations', () => {
		it('should calculate correct progress percentage', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 20,
				completedTasksAcrossAllDocs: 10,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			const { container } = render(<RightPanel {...props} />);

			// Find the progress bar
			const progressBars = container.querySelectorAll('.h-1\\.5, .h-1');
			expect(progressBars.length).toBeGreaterThan(0);
		});

		it('should use error color when stopping', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: true,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			const { container } = render(<RightPanel {...props} />);

			// Find the progress bar inner div with error color (browser normalizes hex to rgb)
			const progressInner = container.querySelector('.h-1\\.5 > div') as HTMLElement;
			expect(progressInner?.style.backgroundColor).toBe('rgb(255, 85, 85)');
		});

		it('should use warning color when not stopping', () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
			};
			useBatchStore.setState({
				batchRunStates: { 'session-1': currentSessionBatchState },
			});
			const props = createDefaultProps({ currentSessionBatchState });
			const { container } = render(<RightPanel {...props} />);

			// Find the progress bar inner div with warning color (browser normalizes hex to rgb)
			const progressInner = container.querySelector('.h-1\\.5 > div') as HTMLElement;
			expect(progressInner?.style.backgroundColor).toBe('rgb(255, 184, 108)');
		});
	});

	describe('Accessibility', () => {
		it('should have tabIndex on main panel', () => {
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const panel = container.firstChild as HTMLElement;
			expect(panel.tabIndex).toBe(0);
		});

		it('should have tabIndex on content container', () => {
			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const contentContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
			expect(contentContainer.tabIndex).toBe(-1);
		});

		it('should have proper button roles for tabs', () => {
			const props = createDefaultProps();
			render(<RightPanel {...props} />);

			expect(screen.getAllByRole('button')).toHaveLength(4); // toggle + 3 tabs
		});
	});

	describe('Elapsed time calculation', () => {
		// Note: Elapsed time display uses wall clock time (Date.now() - startTime)
		// and is updated via an interval while the batch run is active.

		it('should clear elapsed time when batch run is not running', async () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: false,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now() - 5000,
				cumulativeTaskTimeMs: 5000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Elapsed time should not be displayed when not running
			expect(screen.queryByText(/\d+s/)).not.toBeInTheDocument();
		});

		it('should display elapsed seconds when batch run is running', async () => {
			// Set startTime to 5 seconds ago
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now() - 5000, // 5 seconds ago
				cumulativeTaskTimeMs: 5000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Should show "5s" based on wall clock time (startTime was 5 seconds ago)
			expect(screen.getByText('5s')).toBeInTheDocument();
		});

		it('should display elapsed minutes and seconds', async () => {
			// Set startTime to 2 minutes 5 seconds ago
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now() - 125000, // 2 minutes 5 seconds ago
				cumulativeTaskTimeMs: 125000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Should show format like "2m 5s"
			expect(screen.getByText('2m 5s')).toBeInTheDocument();
		});

		it('should display elapsed hours and minutes', async () => {
			// Set startTime to 1 hour 2 minutes 5 seconds ago
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now() - 3725000, // 1 hour, 2 minutes, 5 seconds ago
				cumulativeTaskTimeMs: 3725000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Should show format like "1h 2m"
			expect(screen.getByText('1h 2m')).toBeInTheDocument();
		});

		it('should update elapsed time when startTime changes', async () => {
			const now = Date.now();
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 5,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 5,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 5,
				loopEnabled: false,
				loopIteration: 0,
				startTime: now - 3000, // 3 seconds ago
				cumulativeTaskTimeMs: 3000,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			const { rerender } = render(<RightPanel {...props} />);

			// Initial render shows 3s
			expect(screen.getByText('3s')).toBeInTheDocument();

			// Update startTime to 6 seconds ago (simulating a new batch run or elapsed time update)
			const updatedBatchState = { ...currentSessionBatchState, startTime: now - 6000 };
			rerender(
				<RightPanel {...createDefaultProps({ currentSessionBatchState: updatedBatchState })} />
			);

			// Should now show 6s
			expect(screen.getByText('6s')).toBeInTheDocument();
		});

		it('should show 0s elapsed time when batch run just started', async () => {
			const currentSessionBatchState: BatchRunState = {
				isRunning: true,
				isStopping: false,
				documents: ['doc1'],
				currentDocumentIndex: 0,
				totalTasks: 10,
				completedTasks: 0,
				currentDocTasksTotal: 10,
				currentDocTasksCompleted: 0,
				totalTasksAcrossAllDocs: 10,
				completedTasksAcrossAllDocs: 0,
				loopEnabled: false,
				loopIteration: 0,
				startTime: Date.now(), // Just started
				cumulativeTaskTimeMs: 0,
			};
			const props = createDefaultProps({ currentSessionBatchState });
			render(<RightPanel {...props} />);

			// Should show 0s when just started (elapsed time is displayed even at 0)
			expect(screen.getByText('0s')).toBeInTheDocument();
		});
	});

	describe('Scroll position tracking with callback execution', () => {
		it('should execute setSessions callback to update fileExplorerScrollPos', () => {
			useUIStore.setState({ activeRightTab: 'files' });

			const setSessions = vi.fn((callback) => {
				// Execute the callback with a mock sessions array
				if (typeof callback === 'function') {
					const mockSessions = [
						{ id: 'session-1', name: 'Test Session' },
						{ id: 'other-session', name: 'Other Session' },
					];
					const result = callback(mockSessions);
					// Verify the callback transforms sessions correctly
					expect(result[0].fileExplorerScrollPos).toBe(250);
					expect(result[1].fileExplorerScrollPos).toBeUndefined();
				}
			});
			// Replace the store's setSessions with our mock so the component calls it
			vi.spyOn(useSessionStore.getState(), 'setSessions').mockImplementation(setSessions as any);

			const props = createDefaultProps();
			const { container } = render(<RightPanel {...props} />);

			const scrollContainer = container.querySelector('.overflow-y-auto') as HTMLElement;
			Object.defineProperty(scrollContainer, 'scrollTop', { value: 250, writable: true });

			fireEvent.scroll(scrollContainer);

			expect(setSessions).toHaveBeenCalled();
		});
	});

	describe('Multi-window scoping', () => {
		afterEach(() => {
			setWindowUrl('/');
		});

		const renderInWindow = (props: ReturnType<typeof createDefaultProps>) =>
			render(
				<WindowProvider>
					<RightPanel {...props} />
				</WindowProvider>
			);

		it('renders null when the active agent is owned by another window', () => {
			// Secondary window (?windowId set) that owns no agents - the store's active
			// agent (session-1) lives in the primary, so this window must show nothing
			// rather than a stale Files/History/Auto Run view.
			setWindowUrl('/?windowId=win-2');
			vi.mocked(window.maestro.windows.getState).mockResolvedValue(
				makeWindowState({ id: 'win-2', sessionIds: [], activeSessionId: null })
			);

			const { container } = renderInWindow(createDefaultProps());

			expect(container.firstChild).toBeNull();
		});

		it('renders normally in the primary window (catch-all owner)', () => {
			// Primary window (no ?windowId) is the catch-all owner of every agent no
			// secondary has claimed, so it surfaces session-1 exactly as today.
			setWindowUrl('/');
			vi.mocked(window.maestro.windows.getState).mockResolvedValue(
				makeWindowState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(window.maestro.windows.list).mockResolvedValue([]);

			renderInWindow(createDefaultProps());

			expect(screen.getByLabelText(/collapse right panel/i)).toBeInTheDocument();
		});
	});
});
