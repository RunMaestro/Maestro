import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, act, screen } from '@testing-library/react';
import {
	RightPanel,
	FILE_EXPLORER_SCROLL_DEBOUNCE_MS,
	type RightPanelHandle,
} from '../../../renderer/components/RightPanel';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { createMockTheme } from '../../helpers/mockTheme';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import type { BatchRunState, RightPanelTab } from '../../../renderer/types';

let fileExplorerRenderCount = 0;

vi.mock('../../../renderer/components/FileExplorerPanel', () => ({
	FileExplorerPanel: vi.fn(({ session }) => {
		fileExplorerRenderCount++;
		return <div data-testid="file-explorer-panel">{session?.name}</div>;
	}),
}));

vi.mock('../../../renderer/components/HistoryPanel', () => ({
	HistoryPanel: React.forwardRef((_props, ref) => {
		const list = React.useRef<HTMLDivElement>(null);
		React.useImperativeHandle(ref, () => ({ focus: () => list.current?.focus() }));
		return <div ref={list} tabIndex={-1} data-testid="history-panel" />;
	}),
}));

vi.mock('../../../renderer/components/AutoRun', () => ({
	AutoRun: vi.fn(() => <div data-testid="autorun-panel" />),
}));

vi.mock('../../../renderer/components/AutoRun/AutoRunExpandedModal', () => ({
	AutoRunExpandedModal: vi.fn(() => <div data-testid="autorun-modal" />),
}));

vi.mock('../../../renderer/components/plugins/PluginUiItemsSlot', () => ({
	PluginUiItemsSlot: () => null,
}));

function buildRightPanelProps(overrides: Record<string, unknown> = {}) {
	return {
		theme: createMockTheme(),
		setActiveRightTab: vi.fn(),
		fileTreeContainerRef: React.createRef<HTMLDivElement>(),
		fileTreeFilterInputRef: React.createRef<HTMLInputElement>(),
		toggleFolder: vi.fn(),
		toggleFolderRecursive: vi.fn(),
		handleFileClick: vi.fn(async () => {}),
		expandAllFolders: vi.fn(),
		collapseAllFolders: vi.fn(),
		updateSessionWorkingDirectory: vi.fn(async () => {}),
		refreshFileTree: vi.fn(async () => undefined),
		cancelFileTreeLoad: vi.fn(),
		onAutoRunContentChange: vi.fn(),
		onAutoRunModeChange: vi.fn(),
		onAutoRunStateChange: vi.fn(),
		onAutoRunSelectDocument: vi.fn(),
		onAutoRunCreateDocument: vi.fn(async () => true),
		onAutoRunRefresh: vi.fn(),
		onAutoRunOpenSetup: vi.fn(),
		...overrides,
	};
}

describe('RightPanel performance isolation', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		fileExplorerRenderCount = 0;
		useUIStore.setState({
			rightPanelOpen: true,
			activeRightTab: 'files',
			activeFocus: 'main',
		} as any);
		useSettingsStore.setState({
			rightPanelWidth: 320,
			autoRunDisabled: false,
		} as any);
		const s1 = createMockSession({ id: 'sess-1', name: 'Agent 1', fileExplorerScrollPos: 0 });
		const s2 = createMockSession({ id: 'sess-2', name: 'Agent 2', fileExplorerScrollPos: 0 });
		useSessionStore.setState({
			sessions: [s1, s2],
			activeSessionId: 'sess-1',
		} as any);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('keeps focus on the tab strip while arrows walk it, and gives it to the view on a click', async () => {
		const props = buildRightPanelProps({
			setActiveRightTab: (tab: RightPanelTab) => useUIStore.setState({ activeRightTab: tab }),
		});
		const panel = React.createRef<RightPanelHandle>();
		render(
			<LayerStackProvider>
				<RightPanel ref={panel} {...props} />
			</LayerStackProvider>
		);
		const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(100)));
		const [files, history, autorun] = screen.getAllByRole('tab');

		act(() => files.focus());
		fireEvent.keyDown(files, { key: 'ArrowRight' });
		await settle();
		expect(screen.getByTestId('history-panel')).toBeInTheDocument();
		expect(history).toHaveFocus();
		fireEvent.keyDown(history, { key: 'ArrowRight' });
		await settle();
		expect(autorun).toHaveFocus();
		fireEvent.keyDown(autorun, { key: 'ArrowLeft' });
		await settle();
		expect(history).toHaveFocus();

		fireEvent.mouseDown(history);
		fireEvent.click(history);
		await settle();
		expect(screen.getByTestId('history-panel')).toHaveFocus();

		// A jump shortcut to the tab that is already active asks for the focus by name.
		act(() => history.focus());
		act(() => panel.current?.focusView('history'));
		await settle();
		expect(screen.getByTestId('history-panel')).toHaveFocus();
	});

	it('gives the view the focus when a jump shortcut is a bare key pressed on the tab strip', async () => {
		const props = buildRightPanelProps();
		render(
			<LayerStackProvider>
				<RightPanel {...props} />
			</LayerStackProvider>
		);
		const files = screen.getAllByRole('tab')[0];
		act(() => files.focus());
		// The shortcut handler listens on the window, so the strip sees the key first.
		fireEvent.keyDown(files, { key: 'F6' });
		act(() => useUIStore.setState({ activeRightTab: 'history', activeFocus: 'right' }));
		await act(async () => void (await vi.advanceTimersByTimeAsync(100)));
		expect(screen.getByTestId('history-panel')).toHaveFocus();
	});

	it('drops a focus request for a view the user walked away from', async () => {
		const panel = React.createRef<RightPanelHandle>();
		const props = buildRightPanelProps({
			setActiveRightTab: (tab: RightPanelTab) => useUIStore.setState({ activeRightTab: tab }),
		});
		render(
			<LayerStackProvider>
				<RightPanel ref={panel} {...props} />
			</LayerStackProvider>
		);
		const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(100)));
		const [files, history] = screen.getAllByRole('tab');
		act(() => files.focus());

		// Asked for while the view is not mounted, as when its chunk is still loading.
		act(() => panel.current?.focusView('history'));
		await settle();
		fireEvent.keyDown(files, { key: 'ArrowRight' });
		await settle();
		expect(screen.getByTestId('history-panel')).toBeInTheDocument();
		expect(history).toHaveFocus();
	});

	it('shows the Subagents tab only while the active AI tab has one, and falls back to Files', async () => {
		const withSubagent = createMockAITab({
			id: 'tab-a',
			agentSessionId: 'prov-a',
			state: 'busy',
			logs: [
				{
					id: 'tool-1',
					source: 'tool',
					text: 'Agent',
					timestamp: 1,
					metadata: { toolState: { status: 'running', input: { description: 'find it' } } },
				},
			],
		});
		const plain = createMockAITab({ id: 'tab-b', agentSessionId: 'prov-b' });
		const show = (activeTabId: string) =>
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 'sess-1',
						toolType: 'claude-code',
						aiTabs: [withSubagent, plain],
						activeTabId,
					}),
				],
			});
		const setPlugin = (subagents: boolean) =>
			useSettingsStore.setState((state) => ({
				encoreFeatures: { ...state.encoreFeatures, subagents },
			}));
		const names = () => screen.getAllByRole('tab').map((tab) => tab.textContent);
		const always = ['Files', 'History', 'Auto Run'];

		show('tab-a');
		setPlugin(false);
		const props = buildRightPanelProps({
			setActiveRightTab: (tab: RightPanelTab) => useUIStore.setState({ activeRightTab: tab }),
		});
		render(
			<LayerStackProvider>
				<RightPanel {...props} />
			</LayerStackProvider>
		);
		expect(names()).toEqual(always);

		act(() => setPlugin(true));
		expect(names()).toEqual([...always, 'Subagents']);
		act(() => useUIStore.setState({ activeRightTab: 'subagents' }));
		await act(async () => void (await vi.dynamicImportSettled()));
		const row = screen.getByText('find it').closest('button')!;
		act(() => row.focus());

		act(() => show('tab-b'));
		expect(names()).toEqual(always);
		expect(useUIStore.getState().activeRightTab).toBe('files');
		// The focused row is gone: the focus stays in the Right Bar.
		expect(props.fileTreeContainerRef.current).toHaveFocus();
		act(() => setPlugin(false));
	});

	it('does not re-render RightPanel on streaming log/usage updates', () => {
		const props = buildRightPanelProps();
		render(
			<LayerStackProvider>
				<RightPanel {...props} />
			</LayerStackProvider>
		);
		const rendersAfterMount = fileExplorerRenderCount;

		act(() => {
			useSessionStore.getState().setSessions((prev) =>
				prev.map((s) =>
					s.id === 'sess-1'
						? {
								...s,
								contextUsage: 55,
								currentCycleBytes: 12345,
								currentCycleTokens: 999,
								aiTabs: s.aiTabs.map((t) => ({
									...t,
									logs: [
										...t.logs,
										{ id: 'log-1', timestamp: Date.now(), source: 'stdout' as const, text: 'hi' },
									],
								})),
							}
						: s
				)
			);
		});

		expect(fileExplorerRenderCount).toBe(rendersAfterMount);
	});

	it('debounces fileExplorerScrollPos commits by 300ms and flushes on session switch and unmount', () => {
		const props = buildRightPanelProps();
		const { unmount } = render(
			<LayerStackProvider>
				<RightPanel {...props} />
			</LayerStackProvider>
		);

		const scrollContainer = props.fileTreeContainerRef.current!;
		expect(scrollContainer).toBeTruthy();

		const setSessionsSpy = vi.spyOn(useSessionStore.getState(), 'setSessions');

		// Simulate rapid 60Hz scroll events
		for (let i = 1; i <= 10; i++) {
			scrollContainer.scrollTop = i * 25;
			fireEvent.scroll(scrollContainer);
		}
		expect(setSessionsSpy).not.toHaveBeenCalled();

		// Still buffered before 300ms
		act(() => {
			vi.advanceTimersByTime(FILE_EXPLORER_SCROLL_DEBOUNCE_MS - 1);
		});
		expect(setSessionsSpy).not.toHaveBeenCalled();

		// Commits once after 300ms idle
		act(() => {
			vi.advanceTimersByTime(1);
		});
		expect(setSessionsSpy).toHaveBeenCalledTimes(1);
		expect(useSessionStore.getState().sessions[0].fileExplorerScrollPos).toBe(250);

		// Scroll again and switch sessions immediately -> flushes old session's scroll pos
		scrollContainer.scrollTop = 480;
		fireEvent.scroll(scrollContainer);
		act(() => {
			useSessionStore.setState({ activeSessionId: 'sess-2' } as any);
		});
		expect(useSessionStore.getState().sessions[0].fileExplorerScrollPos).toBe(480);

		// Scroll on sess-2 and unmount -> flushes sess-2's scroll pos
		scrollContainer.scrollTop = 190;
		fireEvent.scroll(scrollContainer);
		unmount();
		expect(useSessionStore.getState().sessions[1].fileExplorerScrollPos).toBe(190);
	});

	it('flushes pending fileExplorerScrollPos in beforeunload capture phase before persistence snapshots', () => {
		const props = buildRightPanelProps();
		const { unmount } = render(
			<LayerStackProvider>
				<RightPanel {...props} />
			</LayerStackProvider>
		);

		const scrollContainer = props.fileTreeContainerRef.current!;
		scrollContainer.scrollTop = 640;
		fireEvent.scroll(scrollContainer);
		expect(useSessionStore.getState().sessions[0].fileExplorerScrollPos).toBe(0);

		// Simulate useDebouncedPersistence's bubble-phase beforeunload listener.
		let snapshottedScrollPos: number | undefined;
		const bubblePersistenceListener = () => {
			snapshottedScrollPos = useSessionStore.getState().sessions[0].fileExplorerScrollPos;
		};
		window.addEventListener('beforeunload', bubblePersistenceListener);
		try {
			act(() => {
				window.dispatchEvent(new Event('beforeunload'));
			});
			expect(snapshottedScrollPos).toBe(640);
		} finally {
			window.removeEventListener('beforeunload', bubblePersistenceListener);
			unmount();
		}
	});

	it('isolates the 1s Auto Run elapsed ticker from RightPanel renders, ticks across tabs, and pauses when collapsed', () => {
		useUIStore.setState({
			rightPanelOpen: true,
			activeRightTab: 'autorun',
			activeFocus: 'main',
		} as any);

		const batchState: BatchRunState = {
			isRunning: true,
			isStopping: false,
			documents: ['Phase 1'],
			currentDocumentIndex: 0,
			currentDocTasksTotal: 5,
			currentDocTasksCompleted: 1,
			totalTasksAcrossAllDocs: 5,
			completedTasksAcrossAllDocs: 1,
			initialCompletedTasks: 0,
			loopEnabled: false,
			loopIteration: 0,
			startTime: Date.now() - 5000,
			accumulatedElapsedMs: 0,
			lastActiveTimestamp: Date.now() - 5000,
		} as BatchRunState;

		const props = buildRightPanelProps({ currentSessionBatchState: batchState });
		render(
			<LayerStackProvider>
				<RightPanel {...props} />
			</LayerStackProvider>
		);

		const rendersAfterMount = fileExplorerRenderCount;

		// Advance 5 seconds: AutoRunElapsedBadge ticks, but RightPanel / FileExplorerPanel do NOT re-render
		act(() => {
			vi.advanceTimersByTime(5000);
		});
		expect(fileExplorerRenderCount).toBe(rendersAfterMount);

		// Switch to Files tab -> progress card is still visible below Files, so the 1s ticker stays active.
		act(() => {
			useUIStore.setState({ activeRightTab: 'files' } as any);
		});
		expect(vi.getTimerCount()).toBe(1);

		// Collapse the right panel -> interval pauses (no active 1s timers left for badge).
		act(() => {
			useUIStore.setState({ rightPanelOpen: false } as any);
		});
		expect(vi.getTimerCount()).toBe(0);
	});
});
