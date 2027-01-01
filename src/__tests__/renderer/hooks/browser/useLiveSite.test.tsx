import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLiveSite } from '../../../../renderer/hooks/browser/useLiveSite';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import type { BrowserTab } from '../../../../shared/browserPage';
import type { LiveSiteOpenResult } from '../../../../shared/liveSite';

const DEV = 'http://localhost:5173';
const opened = (id = 'view-1'): LiveSiteOpenResult => ({
	ok: true,
	id,
	frameUrl: 'http://host:6001/start',
	probeUrl: 'http://host:6001/probe',
	frameOrigin: 'http://host:6001',
	siteOrigin: DEV,
	path: '/',
	isPublic: false,
});

let tabNumber = 0;
const liveOpen = vi.fn();
const liveClose = vi.fn();
const probe = vi.fn();

// The choices are kept per tab for the life of the app, so each test has its own tab.
const makeTab = (url: string, extra: Partial<BrowserTab> = {}): BrowserTab => ({
	id: `tab-${++tabNumber}`,
	url,
	title: '',
	createdAt: 0,
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
	...extra,
});

function render(first: BrowserTab) {
	useSessionStore.setState({
		sessions: [{ id: 'agent-1', browserTabs: [first] }] as never,
	});
	return renderHook(({ tab }) => useLiveSite({ tab, onUpdateTab: vi.fn() }), {
		initialProps: { tab: first },
	});
}

beforeEach(() => {
	liveOpen.mockReset().mockResolvedValue(opened());
	liveClose.mockReset().mockResolvedValue(undefined);
	probe.mockReset().mockResolvedValue({ ok: true });
	vi.stubGlobal('fetch', probe);
	Object.assign(window.maestro.browserSession ?? (window.maestro.browserSession = {} as never), {
		liveOpen,
		liveClose,
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
	useSessionStore.setState({ sessions: [] });
});

describe('useLiveSite', () => {
	it('shows a dev site live, and closes its view with the tab', async () => {
		const { result, unmount } = render(makeTab(`${DEV}/`));
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		unmount();
		expect(liveClose).toHaveBeenCalledWith('view-1', false);
	});

	it('streams any other site, with nothing to choose', async () => {
		liveOpen.mockResolvedValue({ ok: false, reason: 'not-local' });
		const { result } = render(makeTab('https://example.com/'));
		await waitFor(() => expect(result.current.state).toEqual({ kind: 'stream', fallback: null }), {
			interval: 5,
		});
	});

	it('streams a tab of an agent on another machine, and says so for a dev site only', async () => {
		liveOpen.mockResolvedValue({ ok: false, reason: 'other-machine' });
		for (const [url, fallback] of [
			[`${DEV}/`, 'other-machine'],
			['https://example.com/', null],
		] as const) {
			const { result } = render(makeTab(url));
			await waitFor(() => expect(result.current.state).toEqual({ kind: 'stream', fallback }), {
				interval: 5,
			});
		}
	});

	it('streams, and gives the view back, when this browser cannot reach the site', async () => {
		probe.mockRejectedValue(new TypeError('Failed to fetch'));
		const { result } = render(makeTab(`${DEV}/`));
		await waitFor(
			() => expect(result.current.state).toEqual({ kind: 'stream', fallback: 'unreachable' }),
			{ interval: 5 }
		);
		expect(liveClose).toHaveBeenCalledWith('view-1', true);
	});

	it('never opens another local port that the page moved its tab to, until the user does', async () => {
		const tab = makeTab(`${DEV}/`);
		const { result, rerender } = render(tab);
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		liveOpen.mockClear();
		rerender({ tab: { ...tab, url: 'http://127.0.0.1:2375/' } });
		expect(result.current.state).toEqual({ kind: 'stream', fallback: 'moved' });
		expect(liveOpen).not.toHaveBeenCalled();
		act(() => result.current.showLive());
		expect(liveOpen).toHaveBeenCalledTimes(1);
	});

	it('opens the address the page left for, although the host replaces the tab first', async () => {
		const tab = makeTab(`${DEV}/`);
		const { result, rerender } = render(tab);
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		act(() => result.current.leave('https://login.example.com/'));
		rerender({ tab: { ...tab, remotePage: true } });
		expect(result.current.state).toEqual({ kind: 'stream', fallback: 'left' });
		expect(result.current.streamTab.requestedUrl).toBe('https://login.example.com/');
		act(() => result.current.updateStreamTab(tab.id, { requestedUrl: undefined }));
		expect(result.current.streamTab.requestedUrl).toBeUndefined();
		// The reason stays once the host's tab is on the other site, and for the way back.
		rerender({ tab: { ...tab, url: 'https://login.example.com/' } });
		expect(result.current.state).toEqual({ kind: 'stream', fallback: 'away' });
		rerender({ tab });
		expect(result.current.state).toEqual({ kind: 'stream', fallback: 'left' });
	});

	it('streams the page the user was on, and uses the stream for Design Mode', async () => {
		const tab = makeTab(`${DEV}/`);
		const { result, rerender } = render(tab);
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		act(() => result.current.setPath(DEV, '/settings'));
		rerender({ tab: { ...tab, designMode: true } });
		expect(result.current.state).toEqual({ kind: 'stream', fallback: 'chosen' });
		expect(result.current.streamTab.requestedUrl).toBe(`${DEV}/settings`);
	});

	it('never shows a site the host moved to before this client heard of it', async () => {
		liveOpen.mockResolvedValue({ ...opened(), siteOrigin: 'http://localhost:2375' });
		const { result } = render(makeTab(`${DEV}/`));
		await waitFor(
			() => expect(result.current.state).toEqual({ kind: 'stream', fallback: 'moved' }),
			{ interval: 5 }
		);
		expect(probe).not.toHaveBeenCalled();
		expect(liveClose).toHaveBeenCalledWith('view-1', false);
	});

	it('streams an incognito tab, whose storage would stay in this browser', () => {
		const { result } = render(makeTab(`${DEV}/`, { ephemeral: true }));
		expect(result.current.state).toEqual({ kind: 'stream', fallback: 'incognito' });
		expect(liveOpen).not.toHaveBeenCalled();
	});

	it('lets a newer request replace the address that still waits', async () => {
		const tab = makeTab(`${DEV}/`);
		const { result, rerender } = render(tab);
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		act(() => result.current.leave('https://login.example.com/'));
		rerender({ tab: { ...tab, requestedUrl: 'https://docs.example.com/' } });
		expect(result.current.streamTab.requestedUrl).toBe('https://docs.example.com/');
		rerender({ tab });
		expect(result.current.streamTab.requestedUrl).toBeUndefined();
	});

	it('opens at the same page after the user looked at another agent', async () => {
		const tab = makeTab(`${DEV}/`);
		const { result, unmount } = render(tab);
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		act(() => result.current.setPath(DEV, '/settings'));
		unmount();
		liveOpen.mockClear();
		render(tab);
		expect(liveOpen.mock.calls[0][1]).toMatchObject({ path: '/settings' });
	});

	it('still opens the address the page left for after a visit to another agent', async () => {
		const tab = makeTab(`${DEV}/`);
		const { result, unmount } = render(tab);
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		act(() => result.current.leave('https://login.example.com/'));
		unmount();
		expect(render(tab).result.current.streamTab.requestedUrl).toBe('https://login.example.com/');
	});

	it('opens again at the same page after the connection drops', async () => {
		const { result } = render(makeTab(`${DEV}/`));
		await waitFor(() => expect(result.current.state.kind).toBe('live'), { interval: 5 });
		act(() => result.current.setPath(DEV, '/settings'));
		liveOpen.mockClear().mockResolvedValue(opened('view-2'));
		for (const state of ['reconnecting', 'connected'])
			act(() => {
				window.dispatchEvent(new CustomEvent('maestro:bridge-state', { detail: { state } }));
			});
		await waitFor(
			() => expect(result.current.state).toMatchObject({ kind: 'live', site: { id: 'view-2' } }),
			{ interval: 5 }
		);
		expect(liveOpen.mock.calls[0][1]).toMatchObject({ path: '/settings' });
	});
});

describe('over a tunnel', () => {
	const refused = (reason: string) => ({
		ok: false,
		reason,
		...(reason === 'starting' ? { id: 'wait-1' } : {}),
	});
	const publicSite = { ...opened('public-1'), isPublic: true };
	/** Let time pass in steps shorter than a poll, until the tab shows this. */
	async function shows(result: { current: { state: object } }, state: object) {
		for (let steps = 0; steps < 40; steps++) {
			await act(async () => void (await vi.advanceTimersByTimeAsync(500)));
			if (
				Object.entries(state).every(
					([key, value]) => Reflect.get(result.current.state, key) === value
				)
			)
				return;
		}
		expect(result.current.state).toMatchObject(state);
	}
	const host = (answers: unknown[]) =>
		liveOpen.mockImplementation(async (_target, request) =>
			request.publicAddressFor === DEV ? answers.shift() : refused('separate-address')
		);
	beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout'] }));
	afterEach(() => vi.useRealTimers());

	it('asks for a public address only after the user chose Live', async () => {
		host([refused('starting'), refused('starting'), publicSite]);
		const { result } = render(makeTab(`${DEV}/`));
		await shows(result, { kind: 'stream', fallback: 'separate-address' });
		expect(liveOpen.mock.calls[0][1]).not.toHaveProperty('publicAddressFor');
		act(() => result.current.showLive());
		await shows(result, { kind: 'stream', fallback: 'starting' });
		await shows(result, { kind: 'live' });
	});

	it('stops asking, and gives the address up, when the user chooses Stream', async () => {
		host([refused('starting'), publicSite, refused('starting')]);
		const { result } = render(makeTab(`${DEV}/`));
		await shows(result, { fallback: 'separate-address' });
		act(() => result.current.showLive());
		await shows(result, { kind: 'live' });
		act(() => result.current.showStream());
		await shows(result, { kind: 'stream', fallback: 'chosen' });
		expect(liveClose).toHaveBeenLastCalledWith('public-1', true);
		const asked = liveOpen.mock.calls.length;
		act(() => result.current.showLive());
		await shows(result, { fallback: 'starting' });
		act(() => result.current.showStream());
		await vi.advanceTimersByTimeAsync(5_000);
		expect(liveOpen).toHaveBeenCalledTimes(asked + 1);
		expect(liveClose).toHaveBeenLastCalledWith('wait-1', true);
	});

	it('keeps the address for a tab that is only out of view', async () => {
		host([publicSite]);
		const { result, unmount } = render(makeTab(`${DEV}/`));
		await shows(result, { fallback: 'separate-address' });
		act(() => result.current.showLive());
		await shows(result, { kind: 'live' });
		unmount();
		expect(liveClose).toHaveBeenLastCalledWith('public-1', false);
	});

	it('tries a new address again, then streams and gives it up', async () => {
		probe.mockRejectedValue(new TypeError('Failed to fetch'));
		host([publicSite]);
		const { result } = render(makeTab(`${DEV}/`));
		await shows(result, { fallback: 'separate-address' });
		act(() => result.current.showLive());
		await shows(result, { kind: 'stream', fallback: 'public-unreachable' });
		expect(probe).toHaveBeenCalledTimes(3);
		expect(liveClose).toHaveBeenLastCalledWith('public-1', true);
	});

	it('streams in a browser that does not keep the cookie', async () => {
		host([publicSite]);
		const { result } = render(makeTab(`${DEV}/`));
		await shows(result, { fallback: 'separate-address' });
		act(() => result.current.showLive());
		await shows(result, { kind: 'live' });
		act(() => result.current.block());
		await shows(result, { kind: 'stream', fallback: 'blocked' });
	});
});
