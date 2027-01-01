import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useHostBrowserRelayResponder } from '../../../renderer/hooks/browser/useHostBrowserRelayResponder';
import { updateBrowserTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import {
	handBrowserTabBackToDesktop,
	isBrowserTabHandingBack,
} from '../../../renderer/services/browserTabHandBack';
import { createMockSession } from '../../helpers/mockSession';
import type { BrowserRelayRequest } from '../../../shared/browserRelay';
import type { BrowserPageEvent } from '../../../shared/browserPage';

vi.mock('../../../renderer/utils/runtimeContext', () => ({ isWebDesktop: () => false }));
const windowContext = vi.hoisted(() => ({
	current: null as null | { isMainWindow: boolean; ownsSession: (id: string) => boolean },
}));
vi.mock('../../../renderer/contexts/WindowContext', () => ({
	useWindowContextOptional: () => windowContext.current,
}));

const originalApi = window.maestro.browserSession;
let request: (value: BrowserRelayRequest) => void;
const respond = vi.fn();
const target = {
	sessionId: 'session-1',
	tabId: 'browser-1',
	requestId: 'request-1',
	kind: 'resolve' as const,
};

beforeEach(() => {
	vi.clearAllMocks();
	// clearAllMocks keeps implementations: one test's assertion inside
	// `respond` must not fire in the next.
	respond.mockReset();
	windowContext.current = null;
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: target.sessionId,
				browserTabs: [
					{
						id: target.tabId,
						url: 'https://example.com',
						title: 'Example',
						createdAt: 1,
						partition: 'persist:maestro-browser-session-session-1',
						canGoBack: false,
						canGoForward: false,
						isLoading: false,
						webContentsId: 999,
					},
				],
			}),
		],
	});
	window.maestro.browserSession = {
		...originalApi,
		onRelayRequest: vi.fn((callback) => {
			request = callback;
			return () => {};
		}),
		onCreateTabRequest: vi.fn(() => () => {}),
		onPageEvent: vi.fn(() => () => {}),
		relayReady: vi.fn().mockResolvedValue(undefined),
		relayRespond: respond,
	};
});
afterEach(() => {
	window.maestro.browserSession = originalApi;
	document.querySelectorAll('webview').forEach((element) => element.remove());
});

describe('native browser relay resolution', () => {
	it("says whether the tab's localhost is this computer, and opens nothing for it", () => {
		renderHook(() => useHostBrowserRelayResponder());
		const ask = () => act(() => request({ ...target, kind: 'url' }));
		ask();
		expect(respond).toHaveBeenLastCalledWith(
			target.requestId,
			expect.objectContaining({ ok: true, isOnOtherMachine: false })
		);
		const overSsh = (remoteBrowserTunnel?: boolean) =>
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((session) => ({
					...session,
					sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
					remoteBrowserTunnel,
				})),
			}));
		overSsh();
		ask();
		expect(respond).toHaveBeenLastCalledWith(
			target.requestId,
			expect.objectContaining({ isOnOtherMachine: true })
		);
		// With the tunnel off, the agent's tabs load from this computer.
		overSsh(false);
		ask();
		expect(respond).toHaveBeenLastCalledWith(
			target.requestId,
			expect.objectContaining({ isOnOtherMachine: false })
		);
	});

	it('resolves the live DOM guest instead of a stale stored id without changing presentation', async () => {
		const guest = Object.assign(document.createElement('webview'), { getWebContentsId: () => 42 });
		guest.setAttribute('data-maestro-browser-tab', target.tabId);
		document.body.append(guest);
		renderHook(() => useHostBrowserRelayResponder());
		act(() => request(target));
		await waitFor(() =>
			expect(respond).toHaveBeenCalledWith(
				target.requestId,
				expect.objectContaining({ ok: true, webContentsId: 42 })
			)
		);
		expect(useSessionStore.getState().sessions[0].browserTabs?.[0].remotePage).toBeUndefined();
	});

	it('reserves an offscreen presentation before acknowledging an unmounted tab', async () => {
		respond.mockImplementation(() => {
			expect(useSessionStore.getState().sessions[0].browserTabs?.[0].remotePage).toBe(true);
		});
		renderHook(() => useHostBrowserRelayResponder());
		act(() => request(target));
		await waitFor(() =>
			expect(respond).toHaveBeenCalledWith(
				target.requestId,
				expect.objectContaining({ ok: true, webContentsId: undefined })
			)
		);
	});
});

// A tab a remote client streamed used to stay an 8 fps picture on the desktop
// until restart. Looking at it hands it back to a native webview.
describe('handing a streamed tab back to a native webview', () => {
	const tabState = () => useSessionStore.getState().sessions[0].browserTabs?.[0];
	const mountGuest = () => {
		const guest = Object.assign(document.createElement('webview'), { getWebContentsId: () => 42 });
		guest.setAttribute('data-maestro-browser-tab', target.tabId);
		document.body.append(guest);
	};
	let pageEvent: (event: BrowserPageEvent) => void;
	let closePage: () => void;

	beforeEach(() => {
		updateBrowserTab(target.sessionId, target.tabId, { remotePage: true });
		window.maestro.browserSession.onPageEvent = vi.fn((callback) => {
			pageEvent = callback;
			return () => {};
		});
		window.maestro.browserSession.pageClose = vi.fn(
			() => new Promise<void>((resolve) => (closePage = resolve))
		);
	});

	it('shows the native webview before closing the offscreen page', async () => {
		const handBack = handBrowserTabBackToDesktop(target);
		expect(tabState()?.remotePage).toBe(false);
		expect(window.maestro.browserSession.pageClose).toHaveBeenCalledWith(target);
		expect(isBrowserTabHandingBack(target.tabId)).toBe(true);
		closePage();
		mountGuest();
		await handBack;
		expect(isBrowserTabHandingBack(target.tabId)).toBe(false);
	});

	it('answers a relay request with the webview that is mounting, not a new offscreen page', async () => {
		renderHook(() => useHostBrowserRelayResponder());
		const handBack = handBrowserTabBackToDesktop(target);
		act(() => request(target));
		closePage();
		setTimeout(mountGuest, 40);
		await handBack;
		await waitFor(() =>
			expect(respond).toHaveBeenCalledWith(
				target.requestId,
				expect.objectContaining({ ok: true, webContentsId: 42 })
			)
		);
		expect(tabState()?.remotePage).toBe(false);
	});

	it('keeps the closing offscreen page from marking the tab streamed again', async () => {
		renderHook(() => useHostBrowserRelayResponder());
		const handBack = handBrowserTabBackToDesktop(target);
		const state = {
			offscreen: true,
			width: 1024,
			height: 768,
			url: 'https://example.com',
			title: 'Example',
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
			webContentsId: 7,
			ready: true,
			favicon: null,
		};
		act(() => pageEvent({ target, type: 'page-title-updated', state }));
		expect(tabState()?.remotePage).toBe(false);
		closePage();
		mountGuest();
		await handBack;
		// Once the hand-back is over, a real offscreen page still marks the tab.
		act(() => pageEvent({ target, type: 'page-opened', state }));
		expect(tabState()?.remotePage).toBe(true);
	});
});

// MAESTRO-16N: main only accepts readiness from the primary window, so a
// secondary window registering it threw an unhandled rejection on open.
describe('relay readiness registration', () => {
	it('registers and releases readiness from the primary window', () => {
		windowContext.current = { isMainWindow: true, ownsSession: () => true };
		const { unmount } = renderHook(() => useHostBrowserRelayResponder());
		expect(window.maestro.browserSession.relayReady).toHaveBeenCalledWith(true);
		unmount();
		expect(window.maestro.browserSession.relayReady).toHaveBeenCalledWith(false);
	});

	it('never registers readiness from a secondary window, but still answers relay requests', () => {
		windowContext.current = { isMainWindow: false, ownsSession: () => true };
		const { unmount } = renderHook(() => useHostBrowserRelayResponder());
		expect(window.maestro.browserSession.onRelayRequest).toHaveBeenCalled();
		unmount();
		expect(window.maestro.browserSession.relayReady).not.toHaveBeenCalled();
	});
});
