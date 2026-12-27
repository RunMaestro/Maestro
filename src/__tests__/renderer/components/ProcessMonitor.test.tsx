/**
 * @fileoverview Tests for ProcessMonitor component
 * Tests: runtime formatting, totals, filter, sort and grouping, layer stack,
 * refresh, kill process confirmation, session navigation
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../renderer/utils/logger';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { ProcessMonitor } from '../../../renderer/components/ProcessMonitor';
import type { Session, Group, Theme } from '../../../renderer/types';

// Mock lucide-react icons
vi.mock('lucide-react', async (importOriginal) => ({
	...(await importOriginal<typeof import('lucide-react')>()),
	ChevronRight: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="chevron-right" className={className} style={style}>
			▶
		</span>
	),
	ChevronDown: (props: React.HTMLAttributes<HTMLSpanElement>) => (
		<span data-testid="chevron-down" {...props}>
			▼
		</span>
	),
	ChevronUp: (props: React.HTMLAttributes<HTMLSpanElement>) => (
		<span data-testid="chevron-up" {...props}>
			▲
		</span>
	),
	X: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="x-icon" className={className} style={style}>
			×
		</span>
	),
	Search: ({ className }: { className?: string }) => (
		<span data-testid="search-icon" className={className} />
	),
	Activity: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="activity-icon" className={className} style={style}>
			📊
		</span>
	),
	RefreshCw: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="refresh-icon" className={className} style={style}>
			🔄
		</span>
	),
	XCircle: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="x-circle-icon" className={className} style={style}>
			⊗
		</span>
	),
	ExternalLink: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="external-link-icon" className={className} style={style}>
			↗
		</span>
	),
	Tag: ({ className, style }: { className?: string; style?: React.CSSProperties }) => (
		<span data-testid="tag-icon" className={className} style={style}>
			🏷
		</span>
	),
}));

// Mock layer stack context
const mockRegisterLayer = vi.fn(() => 'layer-123');
const mockUnregisterLayer = vi.fn();
const mockUpdateLayerHandler = vi.fn();

vi.mock('../../../renderer/contexts/LayerStackContext', () => ({
	useLayerStack: () => ({
		registerLayer: mockRegisterLayer,
		unregisterLayer: mockUnregisterLayer,
		updateLayerHandler: mockUpdateLayerHandler,
	}),
}));

// Create test theme
const createTheme = (): Theme => ({
	id: 'test-dark',
	name: 'Test Dark',
	mode: 'dark',
	colors: {
		bgMain: '#1a1a2e',
		bgSidebar: '#16213e',
		bgActivity: '#0f3460',
		textMain: '#e8e8e8',
		textDim: '#888888',
		accent: '#7b2cbf',
		border: '#333355',
		success: '#22c55e',
		warning: '#f59e0b',
		error: '#ef4444',
		info: '#3b82f6',
		bgAccentHover: '#9333ea',
	},
});

// Create test sessions
const createSession = (overrides: Partial<Session> = {}): Session => ({
	id: 'session-1',
	name: 'Test Session',
	toolType: 'claude-code',
	state: 'idle',
	inputMode: 'ai',
	cwd: '/Users/test/project',
	projectRoot: '/Users/test/project',
	aiPid: 12345,
	terminalPid: 12346,
	aiLogs: [],
	shellLogs: [],
	isGitRepo: true,
	fileTree: [],
	fileExplorerExpanded: [],
	aiTabs: [
		{
			id: 'tab-1',
			name: 'Tab 1',
			logs: [],
			agentSessionId: 'abc12345-6789-0123-4567-890abcdef012',
			isStarred: false,
			state: 'idle',
		},
	],
	activeTabId: 'tab-1',
	...overrides,
});

// Create test group
const createGroup = (overrides: Partial<Group> = {}): Group => ({
	id: 'group-1',
	name: 'Test Group',
	emoji: '📁',
	isExpanded: true,
	...overrides,
});

// Create test active process
interface ActiveProcess {
	sessionId: string;
	toolType: string;
	pid: number;
	cwd: string;
	isTerminal: boolean;
	isBatchMode: boolean;
	startTime: number;
	isCueRun?: boolean;
	cueRunId?: string;
	cueSessionName?: string;
	cueSubscriptionName?: string;
	cueEventType?: string;
	childProcesses?: Array<{ pid: number; command: string }>;
	cpuPercent?: number;
	memoryBytes?: number;
}

const createActiveProcess = (overrides: Partial<ActiveProcess> = {}): ActiveProcess => ({
	sessionId: 'session-1-ai-tab-1',
	toolType: 'claude-code',
	pid: 12345,
	cwd: '/Users/test/project',
	isTerminal: false,
	isBatchMode: false,
	startTime: Date.now() - 60000, // 1 minute ago
	...overrides,
});

const createCueProcess = (overrides: Partial<ActiveProcess> = {}): ActiveProcess => ({
	sessionId: 'cue-run-test-uuid',
	toolType: 'claude-code',
	pid: 99999,
	cwd: '/Users/test/project',
	isTerminal: false,
	isBatchMode: false,
	startTime: Date.now() - 30000,
	isCueRun: true,
	cueRunId: 'test-uuid',
	cueSessionName: 'My Agent',
	cueSubscriptionName: 'heartbeat-check',
	cueEventType: 'time.heartbeat',
	...overrides,
});

describe('ProcessMonitor', () => {
	let theme: Theme;
	let onClose: ReturnType<typeof vi.fn>;
	let onNavigateToSession: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		theme = createTheme();
		onClose = vi.fn();
		onNavigateToSession = vi.fn();

		// Add getActiveProcesses mock to existing window.maestro.process
		(window.maestro.process as Record<string, unknown>).getActiveProcesses = vi
			.fn()
			.mockResolvedValue([]);

		// Reset existing kill mock
		vi.mocked(window.maestro.process.kill).mockReset().mockResolvedValue(undefined);

		// Add cue.stopRun mock
		if (!(window as any).maestro.cue) {
			(window as any).maestro.cue = {};
		}
		(window as any).maestro.cue.stopRun = vi.fn().mockResolvedValue(true);

		// Mock scrollIntoView
		Element.prototype.scrollIntoView = vi.fn();

		// Reset mocks
		mockRegisterLayer.mockClear();
		mockUnregisterLayer.mockClear();
		mockUpdateLayerHandler.mockClear();

		// jsdom in this environment doesn't provide a working Storage on
		// window.localStorage, so install a minimal in-memory mock that
		// satisfies the Storage methods the component uses.
		const store = new Map<string, string>();
		Object.defineProperty(window, 'localStorage', {
			configurable: true,
			writable: true,
			value: {
				getItem: vi.fn((key: string) => (store.has(key) ? store.get(key)! : null)),
				setItem: vi.fn((key: string, value: string) => {
					store.set(key, String(value));
				}),
				removeItem: vi.fn((key: string) => {
					store.delete(key);
				}),
				clear: vi.fn(() => {
					store.clear();
				}),
				key: vi.fn((index: number) => Array.from(store.keys())[index] ?? null),
				get length() {
					return store.size;
				},
			},
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.clearAllMocks();
	});

	// Helper to get mock functions
	const getActiveProcessesMock = () =>
		window.maestro.process.getActiveProcesses as ReturnType<typeof vi.fn>;
	const killMock = () => vi.mocked(window.maestro.process.kill);

	describe('formatRuntime helper', () => {
		// Test formatRuntime indirectly through process display
		it('should format seconds correctly', async () => {
			// Set a fixed time for this test
			const fixedTime = 1700000000000;
			vi.setSystemTime(fixedTime);

			const process = createActiveProcess({
				startTime: fixedTime - 30000, // 30 seconds ago
			});
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			await act(async () => {
				render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);
			});

			await waitFor(() => {
				expect(screen.queryByText('Loading processes...')).not.toBeInTheDocument();
			});

			// The table cell, not the Longest tile, which shows the same runtime here.
			expect(screen.getByRole('cell', { name: '30s' })).toBeInTheDocument();
		});

		it('should format minutes and seconds correctly', async () => {
			// Set a fixed time for this test to avoid flakiness
			const fixedTime = 1700000000000;
			vi.setSystemTime(fixedTime);

			const process = createActiveProcess({
				startTime: fixedTime - 125000, // 2 min 5 sec ago
			});
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			await act(async () => {
				render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);
			});

			await waitFor(() => {
				expect(screen.queryByText('Loading processes...')).not.toBeInTheDocument();
			});

			// Should display minutes format
			expect(screen.getByRole('cell', { name: '2m 5s' })).toBeInTheDocument();
		});

		it('should format hours and minutes correctly', async () => {
			// Set a fixed time for this test to avoid flakiness
			const fixedTime = 1700000000000;
			vi.setSystemTime(fixedTime);

			const process = createActiveProcess({
				startTime: fixedTime - (3600000 + 300000), // 1 hour 5 min ago
			});
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			await act(async () => {
				render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);
			});

			await waitFor(() => {
				expect(screen.queryByText('Loading processes...')).not.toBeInTheDocument();
			});

			// Should display hours format
			expect(screen.getByRole('cell', { name: '1h 5m' })).toBeInTheDocument();
		});

		it('should format days and hours correctly', async () => {
			// Set a fixed time for this test to avoid flakiness
			const fixedTime = 1700000000000;
			vi.setSystemTime(fixedTime);

			const process = createActiveProcess({
				startTime: fixedTime - (86400000 + 7200000), // 1 day 2 hours ago
			});
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			await act(async () => {
				render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);
			});

			await waitFor(() => {
				expect(screen.queryByText('Loading processes...')).not.toBeInTheDocument();
			});

			// Should display days format
			expect(screen.getByRole('cell', { name: '1d 2h' })).toBeInTheDocument();
		});
	});

	describe('Initial render', () => {
		it('should render loading state initially', () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			expect(screen.getByText('Loading processes...')).toBeInTheDocument();
		});

		it('should render with dialog role and aria attributes', () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			const dialog = screen.getByRole('dialog');
			expect(dialog).toHaveAttribute('aria-modal', 'true');
			expect(dialog).toHaveAttribute('aria-label', 'System Processes');
		});

		it('should render header with title', () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			expect(screen.getByText('System Processes')).toBeInTheDocument();
		});

		it('should display empty state when no processes', async () => {
			getActiveProcessesMock().mockResolvedValue([]);

			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('No running processes')).toBeInTheDocument();
			});
		});

		it('should ask for usage figures with the process list', () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			expect(getActiveProcessesMock()).toHaveBeenCalledWith({ includeUsage: true });
		});
	});

	describe('Totals, filter, sort and grouping', () => {
		const MB = 1024 * 1024;
		const sessions = [
			createSession({ groupId: 'group-1' }),
			createSession({ id: 'session-2', name: 'Other Agent' }),
		];
		const processes = [
			createActiveProcess({ cpuPercent: 10, memoryBytes: 100 * MB }),
			createActiveProcess({
				sessionId: 'session-2-ai-tab-1',
				toolType: 'codex',
				pid: 222,
				startTime: Date.now() - 5000,
				cpuPercent: 30.5,
				memoryBytes: 50 * MB,
			}),
		];

		const renderMonitor = async () => {
			getActiveProcessesMock().mockResolvedValue(processes);
			render(
				<ProcessMonitor
					theme={theme}
					sessions={sessions}
					groups={[createGroup()]}
					onClose={onClose}
					onNavigateToSession={onNavigateToSession}
				/>
			);
			await screen.findByText('Test Session');
		};
		/** The first cell of every body row, in drawn order. */
		const firstCells = () =>
			screen
				.getAllByRole('row')
				.slice(1)
				.map((row) => row.querySelector('td')?.textContent);

		it('should total CPU and memory across every process', async () => {
			await renderMonitor();

			const stats = screen.getByTestId('process-stats');
			expect(stats).toHaveTextContent('40.5%');
			expect(stats).toHaveTextContent('150.0 MB');
			expect(stats).toHaveTextContent('2 AI');
		});

		it('should list the busiest process first and sort by a clicked column', async () => {
			await renderMonitor();
			expect(firstCells()).toEqual(['Other Agent', 'Test Session']);

			fireEvent.click(screen.getByRole('button', { name: 'Uptime' }));
			expect(firstCells()).toEqual(['Test Session', 'Other Agent']);
		});

		it('should filter rows but keep the totals', async () => {
			await renderMonitor();

			fireEvent.change(screen.getByPlaceholderText('Filter by agent, tab, PID...'), {
				target: { value: 'codex' },
			});

			expect(firstCells()).toEqual(['Other Agent']);
			expect(screen.getByText('1 of 2')).toBeInTheDocument();
			expect(screen.getByTestId('process-stats')).toHaveTextContent('40.5%');
		});

		it('should clear the filter on Escape before closing', async () => {
			await renderMonitor();
			const input = screen.getByPlaceholderText('Filter by agent, tab, PID...');
			fireEvent.change(input, { target: { value: 'codex' } });

			const { onEscape } = (mockRegisterLayer.mock.calls as any)[0][0];
			const latestHandler = (mockUpdateLayerHandler.mock.calls as any).at(-1)?.[1] ?? onEscape;
			act(() => latestHandler());

			expect(input).toHaveValue('');
			expect(onClose).not.toHaveBeenCalled();
		});

		it('should group under foldable headings and remember the grouping', async () => {
			await renderMonitor();

			fireEvent.click(screen.getByTestId('process-grouping-group'));
			expect(firstCells()).toEqual([
				expect.stringContaining('Test Group'),
				'Test Session',
				expect.stringContaining('Ungrouped Agents'),
				'Other Agent',
			]);
			expect(window.localStorage.getItem('maestro.processMonitor.groupBy')).toBe('group');

			fireEvent.click(screen.getByText('Test Group'));
			expect(screen.queryByText('Test Session')).not.toBeInTheDocument();
			expect(screen.getByText('Other Agent')).toBeInTheDocument();
		});

		it('should open the selected process with the keyboard', async () => {
			await renderMonitor();
			const dialog = screen.getByRole('dialog');

			fireEvent.keyDown(dialog, { key: 'ArrowDown' });
			fireEvent.keyDown(dialog, { key: 'Enter' });

			expect(dialog).toHaveAttribute('aria-label', 'Process Details');
		});

		it('should jump to the tab a process runs in', async () => {
			await renderMonitor();

			const row = screen.getByText('Test Session').closest('tr') as HTMLElement;
			fireEvent.click(within(row).getByTitle('Jump to tab'));

			expect(onNavigateToSession).toHaveBeenCalledWith('session-1', 'tab-1', 'ai');
			expect(onClose).toHaveBeenCalled();
		});
	});

	describe('Layer stack integration', () => {
		it('should register layer on mount', () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			expect(mockRegisterLayer).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'modal',
					blocksLowerLayers: true,
					capturesFocus: true,
					focusTrap: 'strict',
					ariaLabel: 'System Processes',
				})
			);
		});

		it('should unregister layer on unmount', () => {
			const { unmount } = render(
				<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />
			);

			unmount();

			expect(mockUnregisterLayer).toHaveBeenCalledWith('layer-123');
		});

		it('should update handler when onClose changes', () => {
			const { rerender } = render(
				<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />
			);

			const newOnClose = vi.fn();
			rerender(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={newOnClose} />);

			const lastCall = mockUpdateLayerHandler.mock.calls.at(-1);
			expect(lastCall?.[0]).toBe('layer-123');
			const handler = lastCall?.[1] as (() => void) | undefined;
			expect(handler).toBeDefined();

			handler?.();
			expect(newOnClose).toHaveBeenCalled();
		});
	});

	describe('Close functionality', () => {
		it('should call onClose when X button is clicked', async () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			// Find the X button by its title
			const closeButton = screen.getByTitle('Close (Esc)');
			fireEvent.click(closeButton);

			expect(onClose).toHaveBeenCalled();
		});

		it('should call onClose when clicking backdrop', async () => {
			getActiveProcessesMock().mockResolvedValue([]);

			const { container } = render(
				<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />
			);

			// Click the backdrop (outer div)
			const backdrop = container.querySelector('.fixed.inset-0');
			fireEvent.click(backdrop!);

			expect(onClose).toHaveBeenCalled();
		});

		it('should NOT call onClose when clicking inside modal', async () => {
			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			// Click the dialog content
			const dialog = screen.getByRole('dialog');
			fireEvent.click(dialog);

			expect(onClose).not.toHaveBeenCalled();
		});
	});

	describe('Refresh functionality', () => {
		it('should refresh when clicking refresh button', async () => {
			getActiveProcessesMock().mockResolvedValue([]);

			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('No running processes')).toBeInTheDocument();
			});

			getActiveProcessesMock().mockClear();

			const refreshButton = screen.getByTitle('Refresh (R)');
			fireEvent.click(refreshButton);

			expect(getActiveProcessesMock()).toHaveBeenCalled();
		});

		it('should poll for updates every 2 seconds', async () => {
			getActiveProcessesMock().mockResolvedValue([]);

			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('No running processes')).toBeInTheDocument();
			});

			// Initial call
			expect(getActiveProcessesMock()).toHaveBeenCalledTimes(1);

			// Advance timer by 2 seconds
			await act(async () => {
				vi.advanceTimersByTime(2000);
			});

			expect(getActiveProcessesMock()).toHaveBeenCalledTimes(2);

			// Advance again
			await act(async () => {
				vi.advanceTimersByTime(2000);
			});

			expect(getActiveProcessesMock()).toHaveBeenCalledTimes(3);
		});

		it('should handle fetch error gracefully', async () => {
			const consoleError = vi.spyOn(logger, 'error').mockImplementation(() => {});
			getActiveProcessesMock().mockRejectedValue(new Error('Network error'));

			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(consoleError).toHaveBeenCalledWith(
					'Failed to fetch active processes:',
					undefined,
					expect.any(Error)
				);
			});

			consoleError.mockRestore();
		});
	});

	describe('Kill process', () => {
		it('should show kill confirmation when clicking kill button', async () => {
			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Hover over process to show kill button (simulated via click)
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			expect(screen.getByText('Kill Process?')).toBeInTheDocument();
			expect(
				screen.getByText(
					'This will forcefully terminate the process. Any unsaved work may be lost.'
				)
			).toBeInTheDocument();
		});

		it('should cancel kill when clicking Cancel', async () => {
			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			expect(screen.getByText('Kill Process?')).toBeInTheDocument();

			// Click Cancel
			fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

			await waitFor(() => {
				expect(screen.queryByText('Kill Process?')).not.toBeInTheDocument();
			});
		});

		it('should kill process when clicking Kill Process button', async () => {
			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			// Click Kill Process
			fireEvent.click(screen.getByText('Kill Process'));

			await waitFor(() => {
				expect(killMock()).toHaveBeenCalledWith('session-1-ai-tab-1');
			});
		});

		it('should close kill confirmation when clicking backdrop', async () => {
			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			const { container } = render(
				<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />
			);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			expect(screen.getByText('Kill Process?')).toBeInTheDocument();

			// Click backdrop (the fixed inset-0 element of the confirmation)
			const confirmBackdrop = container.querySelectorAll('.fixed.inset-0')[1];
			fireEvent.click(confirmBackdrop!);

			await waitFor(() => {
				expect(screen.queryByText('Kill Process?')).not.toBeInTheDocument();
			});
		});

		it('should kill process with Enter key in confirmation', async () => {
			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			// Find the confirmation dialog
			const confirmDialog = screen.getByText('Kill Process?').closest('div[tabindex="-1"]')!;
			fireEvent.keyDown(confirmDialog, { key: 'Enter' });

			await waitFor(() => {
				expect(killMock()).toHaveBeenCalledWith('session-1-ai-tab-1');
			});
		});

		it('should close confirmation with Escape key', async () => {
			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			expect(screen.getByText('Kill Process?')).toBeInTheDocument();

			// Escape is owned by the layer stack: KillConfirmDialog registers a
			// CONFIRM-priority layer (1000) that wins over PROCESS_MONITOR (550).
			// In the test the layer stack is mocked, so we drive Esc by finding
			// the kill dialog's registered onEscape and invoking it directly -
			// mirrors how a real Esc keypress reaches the topmost layer.
			const killLayer = mockRegisterLayer.mock.calls
				.map((call) => call[0] as { ariaLabel?: string; onEscape?: () => void })
				.find((layer) => layer.ariaLabel === 'Kill Process');
			expect(killLayer?.onEscape).toBeTypeOf('function');
			act(() => {
				killLayer?.onEscape?.();
			});

			await waitFor(() => {
				expect(screen.queryByText('Kill Process?')).not.toBeInTheDocument();
			});
		});

		it('should handle kill error gracefully', async () => {
			const consoleError = vi.spyOn(logger, 'error').mockImplementation(() => {});
			killMock().mockRejectedValue(new Error('Kill failed'));

			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			// Click Kill Process
			fireEvent.click(screen.getByText('Kill Process'));

			await waitFor(() => {
				expect(consoleError).toHaveBeenCalledWith(
					'Failed to kill process:',
					undefined,
					expect.any(Error)
				);
			});

			consoleError.mockRestore();
		});

		it('should show "Killing..." state during kill', async () => {
			let resolveKill: () => void;
			const killPromise = new Promise<void>((resolve) => {
				resolveKill = resolve;
			});
			killMock().mockReturnValue(killPromise);

			const process = createActiveProcess();
			getActiveProcessesMock().mockResolvedValue([process]);

			const session = createSession();
			render(<ProcessMonitor theme={theme} sessions={[session]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Show kill confirmation
			const killButtons = screen.getAllByTitle('Kill process');
			fireEvent.click(killButtons[0]);

			// Click Kill Process
			fireEvent.click(screen.getByText('Kill Process'));

			// Should show "Killing..." state
			await waitFor(() => {
				expect(screen.getByText('Killing...')).toBeInTheDocument();
			});

			// Resolve the kill promise
			resolveKill!();
		});
	});

	describe('Kill routing', () => {
		it('calls cue.stopRun for cue process kill instead of process.kill', async () => {
			const cueProc = createCueProcess({ cueRunId: 'run-to-kill' });
			getActiveProcessesMock().mockResolvedValue([cueProc] as any);

			render(<ProcessMonitor theme={theme} sessions={[]} groups={[]} onClose={onClose} />);

			await waitFor(() => {
				expect(screen.getByText('heartbeat-check')).toBeInTheDocument();
			});

			// Click kill button on the cue process
			const killButtons = await screen.findAllByTitle('Kill process');
			expect(killButtons.length).toBeGreaterThanOrEqual(1);
			fireEvent.click(killButtons[0]);

			// Confirm kill via "Kill Process" button
			await waitFor(() => {
				expect(screen.getByText('Kill Process?')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Kill Process'));

			await waitFor(() => {
				expect((window as any).maestro.cue.stopRun).toHaveBeenCalledWith('run-to-kill');
				expect(killMock()).not.toHaveBeenCalled();
			});
		});

		it('calls process.kill for regular process kill (not cue.stopRun)', async () => {
			const regularProc = createActiveProcess({ sessionId: 'session-1-ai-tab-1' });
			const session = createSession();
			getActiveProcessesMock().mockResolvedValue([regularProc] as any);

			render(
				<ProcessMonitor
					theme={theme}
					sessions={[session]}
					groups={[]}
					onClose={onClose}
					onNavigateToSession={onNavigateToSession}
				/>
			);

			await waitFor(() => {
				expect(screen.getByText('Tab 1')).toBeInTheDocument();
			});

			// Click kill button
			const killButtons = screen.getAllByTitle('Kill process');
			expect(killButtons.length).toBeGreaterThanOrEqual(1);
			fireEvent.click(killButtons[0]);

			// Confirm kill
			await waitFor(() => {
				expect(screen.getByText('Kill Process?')).toBeInTheDocument();
			});

			fireEvent.click(screen.getByText('Kill Process'));

			await waitFor(() => {
				expect(killMock()).toHaveBeenCalledWith('session-1-ai-tab-1');
				expect((window as any).maestro.cue.stopRun).not.toHaveBeenCalled();
			});
		});
	});
});
