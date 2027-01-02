/** A remote agent's browser tab: no page before its route is up, and an error in place of one after. */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserTabView } from '../../../../renderer/components/MainPanel/BrowserTabView';
import { flushSessionPersistenceNow } from '../../../../renderer/services/sessionPersistenceFlush';
import { isWebDesktop } from '../../../../renderer/utils/runtimeContext';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { BrowserTab, Session } from '../../../../renderer/types';
import type { BrowserTunnelEvent, BrowserTunnelStatus } from '../../../../shared/browserTunnel';
import { createMockSession } from '../../../helpers/mockSession';
import { mockTheme } from '../../../helpers/mockTheme';

vi.mock('../../../../renderer/utils/runtimeContext', () => ({
	isWebDesktop: vi.fn(() => false),
	isElectronDesktop: vi.fn(() => true),
}));
vi.mock('../../../../renderer/services/sessionPersistenceFlush', async (original) => ({
	...(await original<object>()),
	flushSessionPersistenceNow: vi.fn(async () => true),
}));

const PARTITION = 'persist:maestro-browser-session-agent-1';
const tab: BrowserTab = {
	id: 'browser-1',
	url: 'http://localhost:3000/',
	title: 'Dev',
	createdAt: 1,
	partition: PARTITION,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
};
const remote = (state: 'connecting' | 'up' | 'down', error?: string): BrowserTunnelStatus => ({
	route: 'remote',
	routeKey: 'remote:r1',
	machine: 'Build box',
	state,
	...(error ? { error } : {}),
});

let push: (status: BrowserTunnelStatus) => void;
const prepare = vi.fn<(partition: string) => Promise<BrowserTunnelStatus>>();
const retry = vi.fn<(partition: string) => Promise<BrowserTunnelStatus>>();
const onUpdateTab = vi.fn();

function show(agent: Partial<Session>) {
	useSessionStore.setState({
		sessions: [createMockSession({ id: 'agent-1', browserTabs: [tab], ...agent })],
	});
	return render(<BrowserTabView tab={tab} theme={mockTheme} onUpdateTab={onUpdateTab} />);
}
const ssh: Partial<Session> = { sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } };
const page = () => document.querySelector('webview');
const settle = () => act(async () => {});

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(isWebDesktop).mockReturnValue(false);
	vi.stubGlobal(
		'ResizeObserver',
		class {
			observe() {}
			disconnect() {}
		}
	);
	const listeners = new Set<(event: BrowserTunnelEvent) => void>();
	push = (status) => {
		act(() => listeners.forEach((listener) => listener({ partition: PARTITION, status })));
	};
	retry.mockResolvedValue(remote('connecting'));
	Object.assign(window.maestro.browserSession, {
		tunnelPrepare: prepare,
		tunnelRetry: retry,
		onTunnelStatus: (listener: (event: BrowserTunnelEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	});
});

describe('BrowserTabView through a tunnel', () => {
	it('mounts a local agent at once and asks main nothing', () => {
		show({});
		expect(page()).not.toBeNull();
		expect(prepare).not.toHaveBeenCalled();
		expect(screen.queryByTestId('browser-tab-machine')).toBeNull();
	});

	it('has no page until the tunnel is up, then names the machine it loads through', async () => {
		prepare.mockResolvedValue(remote('connecting'));
		show(ssh);
		expect(page()).toBeNull();
		await settle();
		expect(page()).toBeNull();
		expect(screen.getByText('Connecting to Build box')).toBeInTheDocument();

		push(remote('up'));
		expect(page()).not.toBeNull();
		expect(screen.getByTestId('browser-tab-machine')).toHaveTextContent('Build box');
		expect(screen.queryByTestId('browser-tunnel-notice')).toBeNull();
	});

	it.each(['dom-ready', 'did-stop-loading'])(
		'keeps Reload inert when the tunnel drops before %s, then allows guest commands',
		async (readyEvent) => {
			prepare.mockResolvedValue(remote('up'));
			const { rerender } = show(ssh);
			await settle();
			const reload = vi.fn();
			const stop = vi.fn();
			const webview = Object.assign(page()!, {
				reload,
				stop,
				canGoBack: () => false,
				canGoForward: () => false,
				getURL: () => tab.url,
				isLoading: () => false,
				executeJavaScript: vi.fn().mockResolvedValue(undefined),
			});
			push(remote('down', 'ssh exited'));
			const reloadButton = screen.getByRole('button', { name: 'Reload' });
			expect(reloadButton).toBeDisabled();
			fireEvent.click(reloadButton);
			fireEvent.click(reloadButton);
			expect(reload).not.toHaveBeenCalled();

			const loadingView = (
				<BrowserTabView
					tab={{ ...tab, isLoading: true }}
					theme={mockTheme}
					onUpdateTab={onUpdateTab}
				/>
			);
			rerender(loadingView);
			const stopButton = screen.getByTitle('Stop');
			expect(stopButton).toBeDisabled();
			fireEvent.click(stopButton);
			expect(stop).not.toHaveBeenCalled();

			push(remote('up'));
			act(() => void webview.dispatchEvent(new Event(readyEvent)));
			rerender(<BrowserTabView tab={tab} theme={mockTheme} onUpdateTab={onUpdateTab} />);
			fireEvent.click(reloadButton);
			expect(reload).toHaveBeenCalledTimes(1);

			act(() => void webview.dispatchEvent(new Event('did-start-navigation')));
			rerender(loadingView);
			fireEvent.click(stopButton);
			expect(stop).toHaveBeenCalledTimes(1);
		}
	);

	it('covers the page with the reason and Retry when the tunnel drops, and keeps it mounted', async () => {
		prepare.mockResolvedValue(remote('up'));
		show(ssh);
		await settle();
		const mounted = page();

		push(remote('down', 'ssh exited'));
		expect(screen.getByRole('alert')).toHaveTextContent(/Cannot reach Build box.*ssh exited/);
		expect(page()).toBe(mounted);
		fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
		expect(retry).toHaveBeenCalledWith(PARTITION);
		await settle();

		push(remote('up'));
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('never mounts while main still has the settings from before the agent moved', async () => {
		prepare.mockResolvedValue({ route: 'local' });
		show(ssh);
		await settle();
		expect(flushSessionPersistenceNow).toHaveBeenCalled();
		expect(prepare).toHaveBeenCalledTimes(2);
		expect(page()).toBeNull();
		expect(screen.getByRole('alert')).toBeInTheDocument();
	});

	it('asks again for a route the agent left and came back to', async () => {
		prepare.mockResolvedValue(remote('up'));
		show(ssh);
		await settle();
		expect(page()).not.toBeNull();

		prepare.mockReturnValue(new Promise(() => {}));
		const moveTo = (remoteId: string) =>
			act(() =>
				useSessionStore.setState((state) => ({
					sessions: state.sessions.map((agent) => ({
						...agent,
						sessionSshRemoteConfig: { enabled: true, remoteId },
					})),
				}))
			);
		moveTo('r2');
		expect(page()).toBeNull();
		moveTo('r1');
		expect(page()).toBeNull();
	});

	it('opens the streamed page of a browser client only once the tunnel is up', async () => {
		vi.mocked(isWebDesktop).mockReturnValue(true);
		const relayOpen = vi.fn(async () => {
			throw new Error('not in this test');
		});
		Object.assign(window.maestro.browserSession, { relayOpen });
		prepare.mockResolvedValue(remote('down', 'ssh exited'));
		show(ssh);
		await settle();
		expect(relayOpen).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();

		push(remote('up'));
		await settle();
		expect(relayOpen).toHaveBeenCalledTimes(1);
		// The host could not open it. The tunnel's next return tries again.
		push(remote('down'));
		push(remote('up'));
		await settle();
		expect(relayOpen).toHaveBeenCalledTimes(2);
	});

	it('gives the tab back before a view that replaces it opens it again', async () => {
		vi.mocked(isWebDesktop).mockReturnValue(true);
		const first = Promise.withResolvers<string>();
		const calls: string[] = [];
		const relayOpen = vi.fn(() => {
			calls.push('open');
			return calls.length === 1 ? first.promise : new Promise<string>(() => {});
		});
		const relayClose = vi.fn(async () => {
			calls.push('close');
		});
		Object.assign(window.maestro.browserSession, { relayOpen, relayClose });
		prepare.mockResolvedValue(remote('up'));
		show(ssh);
		await settle();
		// The tunnel goes off while the host still opens the page.
		prepare.mockResolvedValue({ route: 'local' });
		act(() =>
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((agent) => ({ ...agent, remoteBrowserTunnel: false })),
			}))
		);
		await settle();
		expect(calls).toEqual(['open']);
		first.resolve('lease');
		await vi.waitFor(() => expect(calls).toEqual(['open', 'close', 'open']), { interval: 5 });
	});

	it('says which machine did not open the address', async () => {
		prepare.mockResolvedValue(remote('up'));
		show(ssh);
		await settle();
		const failed = Object.assign(new Event('did-fail-load'), {
			isMainFrame: true,
			errorCode: -120,
			validatedURL: 'http://localhost:3000/',
		});
		act(() => void page()!.dispatchEvent(failed));
		expect(screen.getByRole('alert')).toHaveTextContent(
			/Build box could not open this page.*http:\/\/localhost:3000/
		);
	});

	it('loads from this computer when the agent is switched off', async () => {
		prepare.mockResolvedValue({ route: 'local' });
		show({ ...ssh, remoteBrowserTunnel: false });
		await settle();
		expect(page()).not.toBeNull();
		expect(screen.queryByTestId('browser-tab-machine')).toBeNull();
	});
});
