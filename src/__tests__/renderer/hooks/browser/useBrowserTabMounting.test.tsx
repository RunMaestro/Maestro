import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
	useBrowserTabMounting,
	useMountedBrowserTabs,
} from '../../../../renderer/hooks/browser/useBrowserTabMounting';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import {
	useCoworkingBrowserKeepAliveStore,
	BROWSER_KEEPALIVE_TTL_MS,
} from '../../../../renderer/stores/coworkingBrowserKeepAliveStore';
import type { BrowserTab, Session } from '../../../../renderer/types';

function makeBrowserTab(id: string): BrowserTab {
	return {
		id,
		url: `file:///${id}.html`,
		title: id,
		createdAt: 0,
		canGoBack: false,
		canGoForward: false,
		isLoading: false,
	};
}

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'session-1',
		name: 'Test Session',
		cwd: '/test',
		fullPath: '/test',
		toolType: 'claude-code',
		inputMode: 'ai',
		aiTabs: [],
		terminalTabs: [],
		browserTabs: [],
		activeBrowserTabId: null,
		isGitRepo: false,
		bookmarked: false,
		...overrides,
	} as Session;
}

function setPolicy(keepAlive: 'idle' | 'off' | 'recent' | 'all', limit = 10, idleMinutes = 15) {
	useSettingsStore.setState({
		browserTabKeepAlive: keepAlive,
		browserTabKeepAliveLimit: limit,
		browserTabKeepAliveIdleMinutes: idleMinutes,
	});
}

/** Build an active group whose layout tiles the given browser tab ids as leaves. */
function withBrowserGroup(overrides: Partial<Session>, browserLeafIds: string[]): Session {
	const children = browserLeafIds.map((id, i) => ({
		kind: 'leaf' as const,
		id: `leaf-${i}`,
		tab: { type: 'browser' as const, id },
	}));
	const group = {
		id: 'g1',
		name: 'Group',
		createdAt: 0,
		focusedPaneId: 'leaf-0',
		layout: {
			kind: 'split' as const,
			id: 'split-1',
			direction: 'row' as const,
			sizes: children.map(() => 1 / children.length),
			children,
		},
	};
	return makeSession({ ...overrides, tabGroups: [group], activeGroupId: 'g1' } as Partial<Session>);
}

describe('useBrowserTabMounting', () => {
	beforeEach(() => {
		setPolicy('off', 10);
	});

	it('returns empty for a null session', () => {
		const { result } = renderHook(() => useBrowserTabMounting(null));
		expect(result.current).toEqual([]);
	});

	it("'off' mounts only the active browser tab", () => {
		const session = makeSession({
			browserTabs: [makeBrowserTab('a'), makeBrowserTab('b'), makeBrowserTab('c')],
			activeBrowserTabId: 'b',
		});
		const { result } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual(['b']);
	});

	it("'off' mounts nothing when no browser tab is active", () => {
		const session = makeSession({
			browserTabs: [makeBrowserTab('a'), makeBrowserTab('b')],
			activeBrowserTabId: null,
		});
		const { result } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual([]);
	});

	it("'all' mounts every browser tab in live order", () => {
		setPolicy('all');
		const session = makeSession({
			browserTabs: [makeBrowserTab('a'), makeBrowserTab('b'), makeBrowserTab('c')],
			activeBrowserTabId: 'b',
		});
		const { result } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual(['a', 'b', 'c']);
	});

	it("'recent' keeps the N most-recently-active tabs, evicting the least recent", () => {
		setPolicy('recent', 2);
		const tabs = [makeBrowserTab('a'), makeBrowserTab('b'), makeBrowserTab('c')];
		const { result, rerender } = renderHook(({ s }) => useBrowserTabMounting(s), {
			initialProps: { s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'a' }) },
		});
		// Activate a → b → c. Recency: [c, b, a]; with limit 2, 'a' is evicted.
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'b' }) });
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'c' }) });
		// Emitted in live order, filtered to the kept set {b, c}.
		expect(result.current).toEqual(['b', 'c']);
	});

	it("'recent' always includes the active tab even before recency catches up", () => {
		setPolicy('recent', 1);
		const tabs = [makeBrowserTab('a'), makeBrowserTab('b')];
		const { result, rerender } = renderHook(({ s }) => useBrowserTabMounting(s), {
			initialProps: { s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'a' }) },
		});
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'b' }) });
		expect(result.current).toEqual(['b']);
	});

	it('drops tabs that were closed from the mounted set', () => {
		setPolicy('all');
		const { result, rerender } = renderHook(({ s }) => useBrowserTabMounting(s), {
			initialProps: {
				s: makeSession({
					browserTabs: [makeBrowserTab('a'), makeBrowserTab('b')],
					activeBrowserTabId: 'a',
				}),
			},
		});
		expect(result.current).toEqual(['a', 'b']);
		rerender({ s: makeSession({ browserTabs: [makeBrowserTab('a')], activeBrowserTabId: 'a' }) });
		expect(result.current).toEqual(['a']);
	});

	it("'off' still mounts a browser tab tiled into the active group (no active standalone tab)", () => {
		// Regression: while a group is active, activeBrowserTabId is null, so 'off'
		// used to mount nothing - a tiled browser pane rendered blank.
		const session = withBrowserGroup(
			{
				browserTabs: [makeBrowserTab('a'), makeBrowserTab('b'), makeBrowserTab('c')],
				activeBrowserTabId: null,
			},
			['b']
		);
		const { result } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual(['b']);
	});

	it("'off' mounts both the active standalone tab and a tiled group browser pane", () => {
		const session = withBrowserGroup(
			{
				browserTabs: [makeBrowserTab('a'), makeBrowserTab('b'), makeBrowserTab('c')],
				activeBrowserTabId: 'a',
			},
			['c']
		);
		const { result } = renderHook(() => useBrowserTabMounting(session));
		// Emitted in live order: a (active) and c (tiled).
		expect(result.current).toEqual(['a', 'c']);
	});

	it("'recent' mounts tiled group browser panes beyond the LRU cap", () => {
		setPolicy('recent', 1);
		// Two browser panes tiled; even with cap 1 both must mount.
		const session = withBrowserGroup(
			{
				browserTabs: [makeBrowserTab('a'), makeBrowserTab('b'), makeBrowserTab('c')],
				activeBrowserTabId: null,
			},
			['a', 'c']
		);
		const { result } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual(['a', 'c']);
	});

	it('does not mount a group browser leaf whose tab no longer exists', () => {
		const session = withBrowserGroup(
			{ browserTabs: [makeBrowserTab('a')], activeBrowserTabId: null },
			['gone']
		);
		const { result } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual([]);
	});

	it("does not keep a previous agent's tabs alive after switching agents", () => {
		setPolicy('recent', 10);
		const agent1 = makeSession({
			id: 'agent-1',
			browserTabs: [makeBrowserTab('a1'), makeBrowserTab('b1')],
			activeBrowserTabId: 'a1',
		});
		const { result, rerender } = renderHook(({ s }) => useBrowserTabMounting(s), {
			initialProps: { s: agent1 },
		});
		rerender({ s: makeSession({ ...agent1, activeBrowserTabId: 'b1' }) as Session });
		// Switch to a different agent with its own tabs.
		const agent2 = makeSession({
			id: 'agent-2',
			browserTabs: [makeBrowserTab('a2')],
			activeBrowserTabId: 'a2',
		});
		rerender({ s: agent2 });
		expect(result.current).toEqual(['a2']);
	});
});

describe('useBrowserTabMounting keep-alive pins (agent-driven tabs)', () => {
	const keepAlive = () => useCoworkingBrowserKeepAliveStore.getState();

	beforeEach(() => {
		// Default policy: only the active tab mounts unless a pin says otherwise.
		setPolicy('off', 10);
		// Module-level singleton store: start every case with no pins/timers.
		keepAlive().clear();
	});

	afterEach(() => {
		keepAlive().clear();
	});

	it("'off' keeps a pinned, backgrounded, live tab mounted and unions it in live-tab order", () => {
		const session = makeSession({
			browserTabs: [makeBrowserTab('a'), makeBrowserTab('b')],
			activeBrowserTabId: 'a',
		});
		const { result, rerender } = renderHook(() => useBrowserTabMounting(session));
		// Under 'off' with no agent pins, only the active browser tab is mounted.
		expect(result.current).toEqual(['a']);

		// A focused agent pins the backgrounded tab 'b'. It must now stay mounted
		// alongside the active tab so the agent can keep driving it after the user
		// clicks away - and it is emitted in live-tab order, not pin order.
		act(() => {
			keepAlive().pin('b');
		});
		rerender();
		expect(result.current).toEqual(['a', 'b']);

		// Dropping the pin unmounts 'b' again, back to just the active tab.
		act(() => {
			keepAlive().clear();
		});
		rerender();
		expect(result.current).toEqual(['a']);
	});

	it('unions pins in live-tab order even when the pinned tab precedes the active tab', () => {
		// active = 'b' (second), pinned = 'a' (first). Result must follow live-tab
		// order [a, b], never active-first or pin-first ordering.
		const session = makeSession({
			browserTabs: [makeBrowserTab('a'), makeBrowserTab('b')],
			activeBrowserTabId: 'b',
		});
		const { result, rerender } = renderHook(() => useBrowserTabMounting(session));
		expect(result.current).toEqual(['b']);
		act(() => {
			keepAlive().pin('a');
		});
		rerender();
		expect(result.current).toEqual(['a', 'b']);
	});

	it('drops a pinned tab from the mounted set once its keep-alive TTL lapses', () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		try {
			const session = makeSession({
				browserTabs: [makeBrowserTab('a'), makeBrowserTab('b')],
				activeBrowserTabId: 'a',
			});
			const { result } = renderHook(() => useBrowserTabMounting(session));
			expect(result.current).toEqual(['a']);

			act(() => {
				keepAlive().pin('b');
			});
			expect(result.current).toEqual(['a', 'b']);

			// Idle past the TTL: the store's prune timer fires, drops the pin, and
			// the subscribing hook re-renders with 'b' unmounted (no manual clear).
			act(() => {
				vi.advanceTimersByTime(BROWSER_KEEPALIVE_TTL_MS + 100);
			});
			expect(result.current).toEqual(['a']);
		} finally {
			keepAlive().clear();
			vi.useRealTimers();
		}
	});
});

describe("useBrowserTabMounting and useMountedBrowserTabs dynamic 'idle' mode", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		setPolicy('idle', 10, 5);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('keeps inactive tabs mounted until idle timeout expires, then unmounts them automatically', () => {
		const tabs = [makeBrowserTab('a'), makeBrowserTab('b')];
		const { result, rerender } = renderHook(({ s }) => useBrowserTabMounting(s), {
			initialProps: { s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'a' }) },
		});
		expect(result.current).toEqual(['a']);

		// Switch to tab 'b': 'a' starts its 5-minute idle countdown but stays mounted.
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'b' }) });
		expect(result.current).toEqual(['a', 'b']);

		// After 4 minutes, 'a' is still alive.
		act(() => {
			vi.advanceTimersByTime(4 * 60_000);
		});
		expect(result.current).toEqual(['a', 'b']);

		// After 5+ minutes unused, 'a' automatically unmounts while active 'b' stays alive.
		act(() => {
			vi.advanceTimersByTime(61_000);
		});
		expect(result.current).toEqual(['b']);
	});

	it('keeps browser tabs alive across agent switches in stable order until idle timeout lapses', () => {
		const agent1 = makeSession({
			id: 'agent-1',
			browserTabs: [makeBrowserTab('a1')],
			activeBrowserTabId: 'a1',
		});
		const agent2 = makeSession({
			id: 'agent-2',
			browserTabs: [makeBrowserTab('a2')],
			activeBrowserTabId: 'a2',
		});
		const sessions = [agent1, agent2];

		const { result, rerender } = renderHook(
			({ active, all }) => useMountedBrowserTabs(active, all),
			{ initialProps: { active: agent1, all: sessions } }
		);
		expect(result.current.map((e) => e.tab.id)).toEqual(['a1']);

		// Switch to agent 2: agent 1's tab stays warm in its original DOM slot [a1, a2].
		rerender({ active: agent2, all: sessions });
		expect(result.current.map((e) => e.tab.id)).toEqual(['a1', 'a2']);

		// Switch back to agent 1 within the idle window: order stays [a1, a2], zero remount.
		act(() => {
			vi.advanceTimersByTime(2 * 60_000);
		});
		rerender({ active: agent1, all: sessions });
		expect(result.current.map((e) => e.tab.id)).toEqual(['a1', 'a2']);

		// After 5+ minutes without returning to agent 2, 'a2' sleeps automatically.
		act(() => {
			vi.advanceTimersByTime(5 * 60_000 + 1_000);
		});
		expect(result.current.map((e) => e.tab.id)).toEqual(['a1']);
	});

	it('resets the idle countdown when returning to a tab before timeout', () => {
		const tabs = [makeBrowserTab('a'), makeBrowserTab('b')];
		const { result, rerender } = renderHook(({ s }) => useBrowserTabMounting(s), {
			initialProps: { s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'a' }) },
		});

		// Switch to 'b' (a starts 5m countdown), wait 4m, return to 'a' (resets a's timer, b starts 5m countdown).
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'b' }) });
		act(() => {
			vi.advanceTimersByTime(4 * 60_000);
		});
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'a' }) });
		// Switch back to 'b' immediately: 'a' now has a fresh 5m countdown from t=4m.
		rerender({ s: makeSession({ browserTabs: tabs, activeBrowserTabId: 'b' }) });

		// 3 minutes later (t=7m total, only 3m since last leaving 'a'): 'a' must still be alive.
		act(() => {
			vi.advanceTimersByTime(3 * 60_000);
		});
		expect(result.current).toEqual(['a', 'b']);

		// 2+ more minutes later (5m+ since leaving 'a'): 'a' finally sleeps.
		act(() => {
			vi.advanceTimersByTime(2 * 60_000 + 1_000);
		});
		expect(result.current).toEqual(['b']);
	});
});
