import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { DevServerTabChips } from '../../../../renderer/components/TabBar/DevServerTabChips';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { Session } from '../../../../renderer/types';
import { mockTheme } from '../../../helpers/mockTheme';

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'sess-1',
		name: 'Test Agent',
		cwd: '/tmp/my-app',
		fullPath: '/tmp/my-app',
		toolType: 'claude-code',
		inputMode: 'ai',
		aiTabs: [],
		terminalTabs: [],
		browserTabs: [
			{
				id: 'bt-1',
				url: 'https://app.corva.ai/home',
				title: 'Corva Home',
				createdAt: 0,
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			},
		],
		unifiedTabOrder: [{ type: 'browser', id: 'bt-1' }],
		activeBrowserTabId: 'bt-1',
		isGitRepo: false,
		bookmarked: false,
		...overrides,
	} as Session;
}

describe('DevServerTabChips', () => {
	const origDevServer = (window.maestro as any)?.devServer;

	beforeEach(() => {
		useSessionStore.setState({
			sessions: [makeSession()],
			activeSessionId: 'sess-1',
		});
	});

	afterEach(() => {
		(window.maestro as any).devServer = origDevServer;
	});

	it('opens a fresh dedicated browser tab if the previous tab was redirected off-host, and restarts managed servers on click', async () => {
		const startMock = vi.fn().mockResolvedValue({ success: true });
		(window.maestro as any).devServer = {
			list: vi.fn().mockResolvedValue([
				{
					id: 'srv-8095',
					sessionId: 'sess-1',
					sessionName: 'Test Agent',
					cwd: '/tmp/my-app',
					kind: 'managed',
					status: 'running',
					label: 'My App',
					framework: 'vite',
					command: 'npm run dev',
					port: 8095,
					host: '127.0.0.1',
					pid: 1234,
					startedAt: 1,
					error: null,
					localUrl: 'https://app.local.corva.ai:8095',
					proxyPath: '/tok/p/srv-8095/',
					lanUrl: null,
					tunnelUrl: null,
					logsTail: [],
				},
			]),
			onChanged: vi.fn(() => () => {}),
			start: startMock,
		};

		render(<DevServerTabChips sessionId="sess-1" theme={mockTheme} activeBrowserTabId="bt-1" />);

		const openBtn = await screen.findByTestId('tabbar-dev-server-open-8095');
		expect(openBtn).toHaveTextContent('Dev Site');
		expect(openBtn).not.toHaveTextContent(':8095');

		// Existing tab bt-1 was redirected to app.corva.ai/home, so clicking :8095 opens a dedicated tab.
		fireEvent.click(openBtn);
		const updated = useSessionStore.getState().sessions[0];
		expect(updated.browserTabs).toHaveLength(2);
		const created = updated.browserTabs![1];
		expect(created.url).toBe('https://app.local.corva.ai:8095');
		expect(updated.activeBrowserTabId).toBe(created.id);

		// Clicking inline restart calls devServer.start with restart: true.
		fireEvent.click(screen.getByTestId('tabbar-dev-server-restart-8095'));
		await waitFor(() => {
			expect(startMock).toHaveBeenCalledWith(
				expect.objectContaining({
					id: 'srv-8095',
					cwd: '/tmp/my-app',
					port: 8095,
					restart: true,
				})
			);
		});
	});

	it('keeps the Dev Server chip visible while restarting even when backend emits an empty or portless starting snapshot', async () => {
		let onChangedListener: ((servers: any[]) => void) | null = null;
		let resolveRestart!: (value: any) => void;
		const restartPromise = new Promise((resolve) => {
			resolveRestart = resolve;
		});
		const serverEntry = {
			id: 'srv-8095',
			sessionId: 'sess-1',
			sessionName: 'Test Agent',
			cwd: '/tmp/my-app',
			kind: 'managed',
			status: 'running',
			label: 'My App',
			framework: 'vite',
			command: 'npm run dev',
			port: 8095,
			host: '127.0.0.1',
			pid: 1234,
			startedAt: 1,
			error: null,
			localUrl: 'https://app.local.corva.ai:8095',
			proxyPath: '/tok/p/srv-8095/',
			lanUrl: null,
			tunnelUrl: null,
			logsTail: [],
		};

		(window.maestro as any).devServer = {
			list: vi.fn().mockResolvedValue([serverEntry]),
			onChanged: vi.fn((cb: (servers: any[]) => void) => {
				onChangedListener = cb;
				return () => {
					onChangedListener = null;
				};
			}),
			start: vi.fn(() => restartPromise),
		};

		render(<DevServerTabChips sessionId="sess-1" theme={mockTheme} activeBrowserTabId="bt-1" />);

		const restartBtn = await screen.findByTestId('tabbar-dev-server-restart-8095');
		fireEvent.click(restartBtn);

		// Backend stops the old process and emits [] before respawning: chip must NOT vanish.
		act(() => {
			onChangedListener?.([]);
		});
		expect(screen.getByTestId('tabbar-dev-server-chip-8095')).toBeInTheDocument();
		expect(screen.getByTestId('tabbar-dev-server-restart-8095')).toBeDisabled();

		// Backend spawns the replacement with status: 'starting' and port: null: chip still stays visible.
		act(() => {
			onChangedListener?.([{ ...serverEntry, status: 'starting', port: null }]);
		});
		expect(screen.getByTestId('tabbar-dev-server-chips')).toHaveTextContent('Dev Site');

		// Backend finishes restart: chip returns to running on port 8095.
		act(() => {
			onChangedListener?.([serverEntry]);
			resolveRestart({ success: true, server: serverEntry });
		});
		await waitFor(() => {
			expect(screen.getByTestId('tabbar-dev-server-restart-8095')).not.toBeDisabled();
		});
	});

	it('deduplicates same-port entries and keeps the running server over a stale errored one', async () => {
		const baseServer = {
			sessionId: 'sess-1',
			sessionName: 'Test Agent',
			cwd: '/tmp/my-app',
			kind: 'managed',
			label: 'My App',
			framework: 'vite',
			command: 'npm run dev',
			port: 8095,
			host: '127.0.0.1',
			pid: 1234,
			startedAt: 1,
			error: null,
			localUrl: 'https://app.local.corva.ai:8095',
			proxyPath: '/tok/p/srv-1/',
			lanUrl: null,
			tunnelUrl: null,
			logsTail: [],
		};

		(window.maestro as any).devServer = {
			list: vi.fn().mockResolvedValue([
				{ ...baseServer, id: 'srv-old-err', status: 'error', error: 'exited' },
				{ ...baseServer, id: 'srv-live', status: 'running' },
			]),
			onChanged: vi.fn(() => () => {}),
			start: vi.fn(),
		};

		render(<DevServerTabChips sessionId="sess-1" theme={mockTheme} activeBrowserTabId="bt-1" />);

		const openBtn = await screen.findByTestId('tabbar-dev-server-open-8095');
		expect(screen.getAllByTestId('tabbar-dev-server-chip-8095')).toHaveLength(1);
		expect(openBtn).toHaveTextContent('Dev Site');
		expect(openBtn).not.toHaveTextContent(':8095');
	});
});
