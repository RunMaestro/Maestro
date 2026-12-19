import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, waitFor, cleanup } from '@testing-library/react';
import { forwardRef, useEffect, useImperativeHandle } from 'react';
import type { PaneRect, TerminalTab } from '../../../renderer/types';
import { THEMES } from '../../../renderer/constants/themes';
import { createMockSession } from '../../helpers/mockSession';

const { spawnPtyMock, xtermMountMock, writeTerminal, notifyToast } = vi.hoisted(() => ({
	spawnPtyMock: vi.fn(async () => {}),
	xtermMountMock: vi.fn(),
	writeTerminal: vi.fn(),
	notifyToast: vi.fn(),
}));

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast,
}));

vi.mock('../../../renderer/services/terminalSpawn', () => ({
	spawnPtyForTab: spawnPtyMock,
}));

vi.mock('../../../renderer/components/XTerminal', () => ({
	XTerminal: forwardRef(function MockXTerminal(
		props: { sessionId: string; onReady?: (id: string) => void },
		ref
	) {
		useImperativeHandle(ref, () => ({
			write: writeTerminal,
			clear: vi.fn(),
			focus: vi.fn(),
			refresh: vi.fn(),
			syncSize: vi.fn(),
			getSize: () => ({ cols: 80, rows: 24 }),
			search: () => false,
			searchNext: () => false,
			searchPrevious: () => false,
			clearSearch: vi.fn(),
			getBuffer: () => '',
		}));
		useEffect(() => {
			xtermMountMock(props.sessionId);
			props.onReady?.(props.sessionId);
		}, [props.sessionId]);
		return <div data-testid={`mock-xterm-${props.sessionId}`} />;
	}),
}));

import {
	TerminalView,
	pickTerminalViewSessionSlice,
} from '../../../renderer/components/TerminalView';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';

function makeTab(overrides: Partial<TerminalTab> = {}): TerminalTab {
	return {
		id: 'tab-1',
		name: null,
		shellType: 'zsh',
		pid: 0,
		cwd: '/repo',
		createdAt: 1,
		state: 'idle',
		ptyInitialized: false,
		...overrides,
	};
}

function makeSlice(tabs: TerminalTab[]) {
	return pickTerminalViewSessionSlice(
		createMockSession({
			id: 'sess-1',
			inputMode: 'ai',
			terminalTabs: tabs,
			activeTerminalTabId: tabs[0]?.id ?? null,
		})
	);
}

describe('TerminalView desktop AI-mode XTerminal & PTY deferral', () => {
	const theme = THEMES.dracula;

	beforeEach(() => {
		spawnPtyMock.mockClear();
		xtermMountMock.mockClear();
	});

	afterEach(() => {
		cleanup();
	});

	it('defers mounting XTerminal and spawning PTY when hidden in AI mode on desktop', async () => {
		const slice = makeSlice([makeTab()]);
		const { queryByTestId } = render(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={false}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		// Give microtasks/effects a tick to flush
		await new Promise((r) => setTimeout(r, 20));
		expect(queryByTestId('mock-xterm-sess-1-terminal-tab-1')).toBeNull();
		expect(xtermMountMock).not.toHaveBeenCalled();
		expect(spawnPtyMock).not.toHaveBeenCalled();
	});

	it('mounts XTerminal and spawns PTY immediately when switched to visible', async () => {
		const slice = makeSlice([makeTab()]);
		const { rerender, findByTestId } = render(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={false}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		expect(xtermMountMock).not.toHaveBeenCalled();
		expect(spawnPtyMock).not.toHaveBeenCalled();

		rerender(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={true}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		await findByTestId('mock-xterm-sess-1-terminal-tab-1');
		await waitFor(() => {
			expect(spawnPtyMock).toHaveBeenCalledWith(
				expect.objectContaining({ tab: expect.objectContaining({ id: 'tab-1' }) })
			);
		});
	});

	it('mounts and spawns immediately when hidden if the tab carries a startupCommand', async () => {
		const slice = makeSlice([makeTab({ startupCommand: 'npm run dev' })]);
		const { findByTestId } = render(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={false}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		await findByTestId('mock-xterm-sess-1-terminal-tab-1');
		await waitFor(() => {
			expect(spawnPtyMock).toHaveBeenCalledWith(
				expect.objectContaining({ tab: expect.objectContaining({ id: 'tab-1' }) })
			);
		});
	});

	it('mounts and spawns immediately when hidden if the tab is tiled in paneRects', async () => {
		const slice = makeSlice([makeTab()]);
		const paneRects = new Map<string, PaneRect>([
			['tab-1', { top: 0, left: 0, width: 600, height: 400 }],
		]);
		const { findByTestId } = render(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={false}
					paneRects={paneRects}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		await findByTestId('mock-xterm-sess-1-terminal-tab-1');
		await waitFor(() => {
			expect(spawnPtyMock).toHaveBeenCalledWith(
				expect.objectContaining({ tab: expect.objectContaining({ id: 'tab-1' }) })
			);
		});
	});

	it('keeps a completed one-shot terminal readable without reporting a startup failure', () => {
		vi.useFakeTimers();
		try {
			const tab = makeTab({ keepOpenOnExit: true, ptyInitialized: true, createdAt: Date.now() });
			const props = {
				theme,
				fontFamily: 'monospace',
				isVisible: true,
				onTabStateChange: vi.fn(),
				onTabPidChange: vi.fn(),
			};
			const view = (value: TerminalTab) => (
				<LayerStackProvider>
					<TerminalView {...props} session={makeSlice([value])} />
				</LayerStackProvider>
			);
			const { rerender } = render(view(tab));

			rerender(view({ ...tab, state: 'exited', exitCode: 0 }));
			act(() => vi.advanceTimersByTime(250));

			expect(writeTerminal).toHaveBeenCalledWith(
				expect.stringContaining('process exited (code 0)')
			);
			expect(notifyToast).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps XTerminal mounted when hidden if ptyInitialized is already true', async () => {
		const slice = makeSlice([makeTab({ ptyInitialized: true, pid: 1234 })]);
		const { findByTestId } = render(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={false}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		await findByTestId('mock-xterm-sess-1-terminal-tab-1');
		expect(spawnPtyMock).not.toHaveBeenCalled();
	});

	it('keeps XTerminal mounted if user switches away mid-startup before ptyInitialized flips true', async () => {
		const slice = makeSlice([makeTab({ ptyInitialized: false, pid: 0 })]);
		const { rerender, findByTestId, queryByTestId } = render(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={true}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		await findByTestId('mock-xterm-sess-1-terminal-tab-1');
		expect(xtermMountMock).toHaveBeenCalledTimes(1);

		// Switch back to AI mode (isVisible=false) while ptyInitialized is still false and pid is 0.
		rerender(
			<LayerStackProvider>
				<TerminalView
					session={slice}
					theme={theme}
					fontFamily="monospace"
					isVisible={false}
					onTabStateChange={vi.fn()}
					onTabPidChange={vi.fn()}
				/>
			</LayerStackProvider>
		);

		expect(queryByTestId('mock-xterm-sess-1-terminal-tab-1')).not.toBeNull();
		expect(xtermMountMock).toHaveBeenCalledTimes(1);
	});
});
