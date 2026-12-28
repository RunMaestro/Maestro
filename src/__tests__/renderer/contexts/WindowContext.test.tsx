/**
 * Tests for WindowContext
 *
 * WindowContext teaches each renderer which window it is and which agents
 * (sessions) belong to it. The behaviour that matters most - and is exercised
 * here - is the single-window-per-agent invariant: opening an agent that lives
 * in another window focuses that window instead of stealing the agent.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import React, { ReactNode } from 'react';
import {
	WindowProvider,
	useWindowContext,
	useWindowContextOptional,
	useWindowOwnsSession,
} from '../../../renderer/contexts/WindowContext';
import type { WindowInfo, WindowState } from '../../../shared/window-types';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { isWebDesktop } from '../../../renderer/utils/runtimeContext';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { useFederationStationStore } from '../../../renderer/services/federationStations';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import { createMirroredPeer } from '../../../shared/maestro-lib/client/peer-mirror';

// The primary-window-empty guard surfaces a toast; mock it so tests assert the
// guard fired without the real toast's side effects (logger/notification IPC).
vi.mock('../../../renderer/stores/notificationStore', async () => {
	const actual = await vi.importActual('../../../renderer/stores/notificationStore');
	return { ...actual, notifyToast: vi.fn() };
});

// Web-desktop detection drives the provider's window-scoping opt-out (a
// browser client mirrors every agent). Default to the Electron desktop
// (false); the web-desktop describe block flips it per test.
vi.mock('../../../renderer/utils/runtimeContext', async () => {
	const actual = await vi.importActual('../../../renderer/utils/runtimeContext');
	return { ...actual, isWebDesktop: vi.fn(() => false) };
});

const windows = () => window.maestro.windows;

/** The descriptive title the renderer HTML ships with (primary-window baseline). */
const PRIMARY_HTML_TITLE = 'Maestro - Agent Orchestration Command Center';

/** Replace the live agent list the guard reads when counting a window's agents. */
function seedSessions(ids: string[]): void {
	useSessionStore.setState({ sessions: ids.map((id) => createMockSession({ id })) });
}

/** Build a full WindowState, overriding only the fields a test cares about. */
function makeState(partial: Partial<WindowState> & Pick<WindowState, 'id'>): WindowState {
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

/** Build a WindowInfo for the `windows.list()` mock. */
function makeInfo(partial: Partial<WindowInfo> & Pick<WindowInfo, 'id'>): WindowInfo {
	return {
		isMain: false,
		sessionIds: [],
		activeSessionId: null,
		...partial,
	};
}

/** Set the renderer URL so the provider reads the desired `?windowId=` param. */
function setUrl(search: string): void {
	window.history.replaceState({}, '', search || '/');
}

function wrapper({ children }: { children: ReactNode }) {
	return <WindowProvider>{children}</WindowProvider>;
}

describe('WindowContext', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		setUrl('/');
		// Start each test from the HTML baseline so the title-badge assertions see a
		// clean slate (the provider only overrides it for secondary windows).
		document.title = PRIMARY_HTML_TITLE;
		// The empty-primary guard reads the live agent list; start each test from a
		// clean store so a prior test's seed can't leak into one that doesn't seed.
		useSessionStore.setState({ sessions: [] });
		useFederationStationStore.setState({ links: [] });
		usePeerMirrorStore.getState().reset();
		// Default to the Electron desktop; web-desktop tests flip this.
		vi.mocked(isWebDesktop).mockReturnValue(false);
		// Reset the windows IPC mocks to their neutral baseline; tests override.
		vi.mocked(windows().getState).mockResolvedValue(null);
		vi.mocked(windows().list).mockResolvedValue([]);
		vi.mocked(windows().getForSession).mockResolvedValue(null);
		vi.mocked(windows().focusWindow).mockResolvedValue({ focused: true });
		vi.mocked(windows().create).mockResolvedValue(null);
		vi.mocked(windows().moveSession).mockResolvedValue({ moved: true });
		// Default the broadcast subscription to a no-op unsubscribe; the refresh
		// tests capture the registered callback to simulate a broadcast.
		vi.mocked(windows().onSessionMoved).mockReturnValue(() => {});
		// Same for the drop-zone highlight push; highlight tests capture the callback.
		vi.mocked(windows().onHighlightDropZone).mockReturnValue(() => {});
	});

	afterEach(() => {
		setUrl('/');
	});

	describe('useWindowContext outside provider', () => {
		it('throws when used without a WindowProvider', () => {
			const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			expect(() => renderHook(() => useWindowContext())).toThrow(
				'useWindowContext must be used within a WindowProvider'
			);
			consoleSpy.mockRestore();
		});
	});

	describe('window identity', () => {
		it('treats a window with no ?windowId param as the primary window', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });

			// isMainWindow is known synchronously from the URL.
			expect(result.current.isMainWindow).toBe(true);
			// The primary has no URL id, so it adopts the registry's id on hydrate.
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));
			expect(result.current.sessionIds).toEqual(['a', 'b']);
			expect(result.current.activeSessionId).toBe('a');
		});

		it('treats a window with a ?windowId param as a secondary window', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['c'], activeSessionId: 'c' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });

			expect(result.current.isMainWindow).toBe(false);
			// Secondary windows know their id synchronously from the param.
			expect(result.current.windowId).toBe('win-2');
			await waitFor(() => expect(result.current.sessionIds).toEqual(['c']));
			expect(result.current.activeSessionId).toBe('c');
		});

		it('leaves state empty when getState returns null', async () => {
			setUrl('/?windowId=win-9');
			vi.mocked(windows().getState).mockResolvedValue(null);

			const { result } = renderHook(() => useWindowContext(), { wrapper });

			await waitFor(() => expect(windows().getState).toHaveBeenCalled());
			expect(result.current.windowId).toBe('win-9');
			expect(result.current.sessionIds).toEqual([]);
			expect(result.current.activeSessionId).toBeNull();
		});
	});

	describe('window number + title badge', () => {
		it.each([
			{ secondary: false, name: undefined, title: PRIMARY_HTML_TITLE },
			{ secondary: true, name: undefined, title: 'Maestro [2]' },
			{ secondary: true, name: 'Review', title: 'Review' },
		])(
			'preserves the native title $title when agents await input',
			async ({ secondary, name, title }) => {
				setUrl(secondary ? '/?windowId=win-2' : '/');
				vi.mocked(windows().getState).mockResolvedValue(
					makeState({ id: secondary ? 'win-2' : 'primary-1' })
				);
				vi.mocked(windows().list).mockResolvedValue([
					makeInfo({ id: 'primary-1', isMain: true }),
					makeInfo({ id: 'win-2', name }),
				]);
				useSessionStore.setState({
					sessions: [createMockSession({ id: 'waiting', state: 'waiting_input' })],
				});

				const { result } = renderHook(() => useWindowContext(), { wrapper });
				await waitFor(() => expect(result.current.windows).toHaveLength(2));
				expect(document.title).toBe(title);
				act(() => useSessionStore.getState().updateSession('waiting', { state: 'idle' }));
				expect(document.title).toBe(title);
			}
		);

		it('reports the primary window as number 1 and leaves its title untouched', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'primary-1' }));
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'primary-1', isMain: true })]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			expect(result.current.windowNumber).toBe(1);
			// The primary keeps its descriptive HTML title - no "[N]" badge.
			expect(document.title).toBe(PRIMARY_HTML_TITLE);
		});

		it('numbers a secondary window by its registry position and badges its title', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });

			await waitFor(() => expect(result.current.windowNumber).toBe(2));
			await waitFor(() => expect(document.title).toBe('Maestro [2]'));
		});

		it('numbers the third window as 3 and badges it accordingly', async () => {
			setUrl('/?windowId=win-3');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-3' }));
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2' }),
				makeInfo({ id: 'win-3' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });

			await waitFor(() => expect(result.current.windowNumber).toBe(3));
			await waitFor(() => expect(document.title).toBe('Maestro [3]'));
		});

		it('re-badges the title when a registry shift changes this window number', async () => {
			setUrl('/?windowId=win-3');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-3' }));
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2' }),
				makeInfo({ id: 'win-3' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(document.title).toBe('Maestro [3]'));

			// win-2 closes: this window slides up to position 2 on the next hydrate.
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-3' }),
			]);
			const handler = vi.mocked(windows().onSessionMoved).mock.calls[0][0];
			await act(async () => {
				handler({ type: 'session-moved' });
			});

			await waitFor(() => expect(result.current.windowNumber).toBe(2));
			await waitFor(() => expect(document.title).toBe('Maestro [2]'));
		});
	});

	describe('openSession - single-window-per-agent invariant', () => {
		it('focuses the owning window when the agent lives elsewhere', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));
			vi.mocked(windows().getForSession).mockResolvedValue('win-2');

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.openSession('agent-x');
			});

			expect(windows().focusWindow).toHaveBeenCalledWith('win-2');
			// The agent is NOT stolen into this window.
			expect(result.current.sessionIds).toEqual([]);
			expect(result.current.activeSessionId).toBeNull();
		});

		it('opens an unowned agent locally', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));
			vi.mocked(windows().getForSession).mockResolvedValue(null);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.openSession('agent-y');
			});

			expect(windows().focusWindow).not.toHaveBeenCalled();
			expect(result.current.sessionIds).toEqual(['agent-y']);
			expect(result.current.activeSessionId).toBe('agent-y');
		});

		it('activates an agent already owned by this window without re-adding it', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['agent-z', 'other'], activeSessionId: 'other' })
			);
			vi.mocked(windows().getForSession).mockResolvedValue('win-1');

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['agent-z', 'other']));

			await act(async () => {
				await result.current.openSession('agent-z');
			});

			expect(windows().focusWindow).not.toHaveBeenCalled();
			expect(result.current.sessionIds).toEqual(['agent-z', 'other']);
			expect(result.current.activeSessionId).toBe('agent-z');
		});
	});

	describe('closeTab', () => {
		it('removes the agent and focuses the left neighbour when it was active', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b', 'c'], activeSessionId: 'b' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a', 'b', 'c']));

			act(() => {
				result.current.closeTab('b');
			});

			expect(result.current.sessionIds).toEqual(['a', 'c']);
			expect(result.current.activeSessionId).toBe('a');
		});

		it('leaves the active agent unchanged when closing a different tab', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b', 'c'], activeSessionId: 'b' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a', 'b', 'c']));

			act(() => {
				result.current.closeTab('c');
			});

			expect(result.current.sessionIds).toEqual(['a', 'b']);
			expect(result.current.activeSessionId).toBe('b');
		});

		it('clears the active agent when the last tab closes', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a'], activeSessionId: 'a' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a']));

			act(() => {
				result.current.closeTab('a');
			});

			expect(result.current.sessionIds).toEqual([]);
			expect(result.current.activeSessionId).toBeNull();
		});
	});

	describe('registerNewSession - spawn-flicker claim', () => {
		it('scopes a new agent into a secondary window AND records registry ownership', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a']));

			await act(async () => {
				await result.current.registerNewSession('fresh');
			});

			// The agent surfaces in this window immediately (local scope) and becomes active...
			expect(result.current.sessionIds).toEqual(['a', 'fresh']);
			expect(result.current.activeSessionId).toBe('fresh');
			// ...and the registry is told this window owns it, so the primary's catch-all
			// never flashes the agent and the layout persists it here.
			expect(windows().registerSession).toHaveBeenCalledWith('fresh');
		});

		it('focuses a new agent in the primary window without a registry write (catch-all owner)', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			await act(async () => {
				await result.current.registerNewSession('fresh');
			});

			expect(result.current.activeSessionId).toBe('fresh');
			// The primary already surfaces any unclaimed agent, so no claim is recorded.
			expect(windows().registerSession).not.toHaveBeenCalled();
		});

		it('does not duplicate an agent already scoped to this window', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a']));

			await act(async () => {
				await result.current.registerNewSession('a');
			});

			expect(result.current.sessionIds).toEqual(['a']);
			expect(result.current.activeSessionId).toBe('a');
		});
	});

	describe('moveSessionToNewWindow', () => {
		it('creates a new window, transfers ownership, and drops the agent locally', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);
			vi.mocked(windows().create).mockResolvedValue({
				id: 'win-3',
				isMain: false,
				sessionIds: ['a'],
				activeSessionId: null,
			});

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.moveSessionToNewWindow('a');
			});

			// No bounds passed -> the main process picks a default position.
			expect(windows().create).toHaveBeenCalledWith(['a'], undefined);
			expect(windows().moveSession).toHaveBeenCalledWith('a', 'win-1', 'win-3');
			expect(result.current.sessionIds).toEqual(['b']);
			// 'a' was active and left, so focus moves to the surviving neighbour.
			expect(result.current.activeSessionId).toBe('b');
		});

		it('moves the whole worktree unit (parent + children) when a CHILD is moved', async () => {
			// Option A: moving a worktree child relocates its entire parent unit.
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'primary-1' }));
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'primary-1', isMain: true })]);
			vi.mocked(windows().create).mockResolvedValue(
				makeInfo({ id: 'win-2', sessionIds: ['parent', 'c1', 'c2'] })
			);
			// A parent with two worktree children, plus another top-level agent so the
			// move doesn't trip the primary-empty guard. resolveAgentUnit reads this.
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'parent' }),
					createMockSession({ id: 'c1', parentSessionId: 'parent' }),
					createMockSession({ id: 'c2', parentSessionId: 'parent' }),
					createMockSession({ id: 'other' }),
				],
			} as unknown as Parameters<typeof useSessionStore.setState>[0]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			await act(async () => {
				// Move a worktree CHILD - the whole unit should relocate.
				await result.current.moveSessionToNewWindow('c1');
			});

			// New window is created owning the whole unit, rooted at the parent...
			expect(windows().create).toHaveBeenCalledWith(['parent', 'c1', 'c2'], undefined);
			// ...and every unit member's ownership transfers from the primary.
			expect(windows().moveSession).toHaveBeenCalledWith('parent', 'primary-1', 'win-2');
			expect(windows().moveSession).toHaveBeenCalledWith('c1', 'primary-1', 'win-2');
			expect(windows().moveSession).toHaveBeenCalledWith('c2', 'primary-1', 'win-2');
		});

		it('positions the new window at the provided drop-point bounds', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);
			vi.mocked(windows().create).mockResolvedValue({
				id: 'win-3',
				isMain: false,
				sessionIds: ['a'],
				activeSessionId: null,
			});

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.moveSessionToNewWindow('a', { x: 540, y: 260 });
			});

			// The drop-point bounds are threaded straight through to windows.create.
			expect(windows().create).toHaveBeenCalledWith(['a'], { x: 540, y: 260 });
			expect(windows().moveSession).toHaveBeenCalledWith('a', 'win-1', 'win-3');
			expect(result.current.sessionIds).toEqual(['b']);
		});

		it('does nothing if the new window could not be created', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);
			vi.mocked(windows().create).mockResolvedValue(null);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.moveSessionToNewWindow('a');
			});

			expect(windows().moveSession).not.toHaveBeenCalled();
			expect(result.current.sessionIds).toEqual(['a', 'b']);
			expect(result.current.activeSessionId).toBe('a');
		});
	});

	describe('moveSessionToWindow', () => {
		it('docks the agent into an existing window and drops it locally', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.moveSessionToWindow('a', 'win-2');
			});

			expect(windows().moveSession).toHaveBeenCalledWith('a', 'win-1', 'win-2');
			expect(result.current.sessionIds).toEqual(['b']);
			// 'a' was active and left, so focus moves to the surviving neighbour.
			expect(result.current.activeSessionId).toBe('b');
		});

		it('does nothing when the move is onto this same window', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.moveSessionToWindow('a', 'win-1');
			});

			expect(windows().moveSession).not.toHaveBeenCalled();
			expect(result.current.sessionIds).toEqual(['a', 'b']);
			expect(result.current.activeSessionId).toBe('a');
		});

		it('keeps the agent locally when the registry reports the move failed', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);
			vi.mocked(windows().moveSession).mockResolvedValue({
				moved: false,
				error: 'Unknown source or destination window',
			});

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			await act(async () => {
				await result.current.moveSessionToWindow('a', 'win-2');
			});

			expect(windows().moveSession).toHaveBeenCalledWith('a', 'win-1', 'win-2');
			// Move rejected: the agent stays put rather than being stranded.
			expect(result.current.sessionIds).toEqual(['a', 'b']);
			expect(result.current.activeSessionId).toBe('a');
		});

		it('moves from the agent OWNER window, not the initiating window', async () => {
			// Initiated from the primary, but the agent lives in a secondary window.
			// The move source must be resolved to the real owner (win-2), so the Left
			// Bar can relocate any agent regardless of which window is focused.
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' }),
				makeInfo({ id: 'win-3' }),
			]);
			seedSessions(['a', 'b']);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));
			await waitFor(() => expect(result.current.windows.some((w) => w.id === 'win-2')).toBe(true));

			await act(async () => {
				await result.current.moveSessionToWindow('a', 'win-3');
			});

			expect(windows().moveSession).toHaveBeenCalledWith('a', 'win-2', 'win-3');
		});
	});

	describe('linked station worktree units', () => {
		function seedLinkedUnit(extraPrimary = true) {
			const peer = createMirroredPeer({
				remoteId: 'ssh-station',
				peerId: 'station',
				name: 'Station',
			});
			const pointer = (agentId: string) => ({
				peer: peer.peerId,
				agentId,
				at: 1,
				stationRemoteId: peer.remoteId,
			});
			usePeerMirrorStore.getState().hydrate([
				{
					...peer,
					connection: 'connected',
					agents: [
						{ id: 'host-parent', name: 'Parent', toolType: 'claude-code' },
						{
							id: 'host-child',
							name: 'Worktree',
							toolType: 'claude-code',
							parentSessionId: 'host-parent',
						},
					],
				},
			]);
			useFederationStationStore.setState({
				links: [{ remoteId: peer.remoteId, peerId: peer.peerId, name: peer.name, linked: true }],
			});
			const sessions = [
				createMockSession({ id: 'parent', groupId: 'original', liftedTo: pointer('host-parent') }),
				createMockSession({ id: 'child', groupId: 'original', liftedTo: pointer('host-child') }),
				...(extraPrimary ? [createMockSession({ id: 'other' })] : []),
			];
			useSessionStore.setState({
				sessions,
				groups: [{ id: 'original', name: 'Original Group', emoji: '', collapsed: false }],
			});
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'primary-1' }));
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['parent'] }),
			]);
			return sessions;
		}

		it('moves the hosted worktree unit into a new window from each actual owner', async () => {
			const originalRows = seedLinkedUnit();
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-3' }));
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveSessionToNewWindow('child')).toMatchObject({
					moved: true,
					movedAgentIds: ['parent', 'child'],
				});
			});
			expect(windows().create).toHaveBeenCalledWith(['parent', 'child'], undefined);
			expect(windows().moveSession).toHaveBeenCalledWith('parent', 'win-2', 'win-3');
			expect(windows().moveSession).toHaveBeenCalledWith('child', 'primary-1', 'win-3');
			expect(useSessionStore.getState().sessions).toBe(originalRows);
		});

		it('gathers a hosted worktree into the window already holding its parent', async () => {
			seedLinkedUnit();
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveSessionToWindow('parent', 'win-2')).toEqual({
					moved: true,
					windowId: 'win-2',
					movedAgentIds: ['child'],
				});
			});
			expect(windows().moveSession).toHaveBeenCalledTimes(1);
			expect(windows().moveSession).toHaveBeenCalledWith('child', 'primary-1', 'win-2');
		});

		it('moves each hosted unit member only once when both pointers belong to a saved group', async () => {
			seedLinkedUnit();
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-3' }));
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveGroupToNewWindow('original')).toMatchObject({
					moved: true,
					movedAgentIds: ['parent', 'child'],
				});
			});
			expect(windows().create).toHaveBeenCalledWith(['parent', 'child'], undefined);
			expect(windows().moveSession).toHaveBeenCalledTimes(2);
		});

		it.each(['duplicate-parent', 'child'])(
			'moves the unit shown together in its own window when moving %s',
			async (target) => {
				const [parent, child, other] = seedLinkedUnit();
				const liftedTo = {
					peer: 'station',
					agentId: 'host-parent',
					at: 1,
					hostRemoteId: 'ssh-station',
				};
				useSessionStore.setState({
					sessions: [
						{ ...parent, liftedTo },
						createMockSession({ id: 'duplicate-parent', liftedTo }),
						child,
						other,
					],
				});
				vi.mocked(windows().list).mockResolvedValue([
					makeInfo({ id: 'primary-1', isMain: true }),
					makeInfo({ id: 'win-2', sessionIds: ['parent'] }),
					makeInfo({ id: 'win-3', sessionIds: ['duplicate-parent', 'child'] }),
				]);
				vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-4' }));
				const { result } = renderHook(() => useWindowContext(), { wrapper });
				await waitFor(() => expect(result.current.windows).toHaveLength(3));
				await act(async () => {
					expect(await result.current.moveSessionToNewWindow(target)).toMatchObject({
						moved: true,
						movedAgentIds: ['duplicate-parent', 'child'],
					});
				});
				expect(windows().create).toHaveBeenCalledWith(['duplicate-parent', 'child'], undefined);
				expect(windows().moveSession).toHaveBeenCalledTimes(2);
				expect(windows().moveSession).toHaveBeenCalledWith('duplicate-parent', 'win-3', 'win-4');
				expect(windows().moveSession).toHaveBeenCalledWith('child', 'win-3', 'win-4');
			}
		);

		it('collects a split duplicate worktree using its host identity', async () => {
			const [parent, child, other] = seedLinkedUnit();
			const duplicate = { ...child, id: 'duplicate-child' };
			useSessionStore.setState({ sessions: [parent, child, duplicate, other] });
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['parent', 'child'] }),
				makeInfo({ id: 'win-3', sessionIds: ['duplicate-child'] }),
			]);
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-4' }));
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(3));
			await act(async () => {
				expect(await result.current.moveSessionToNewWindow('duplicate-child')).toMatchObject({
					moved: true,
					movedAgentIds: ['parent', 'child', 'duplicate-child'],
				});
			});
			expect(windows().create).toHaveBeenCalledWith(
				['parent', 'child', 'duplicate-child'],
				undefined
			);
			expect(windows().moveSession).toHaveBeenCalledWith('parent', 'win-2', 'win-4');
			expect(windows().moveSession).toHaveBeenCalledWith('child', 'win-2', 'win-4');
			expect(windows().moveSession).toHaveBeenCalledWith('duplicate-child', 'win-3', 'win-4');
		});

		it('keeps saved worktree parentage while the host roster is unavailable', async () => {
			const [parent, child, other] = seedLinkedUnit();
			usePeerMirrorStore.getState().reset();
			useSessionStore.setState({
				sessions: [parent, { ...child, parentSessionId: parent.id }, other],
			});
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-3' }));
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveSessionToNewWindow('child')).toMatchObject({
					moved: true,
					movedAgentIds: ['parent', 'child'],
				});
			});
			expect(windows().create).toHaveBeenCalledWith(['parent', 'child'], undefined);
		});

		it('honors a known host agent with no parent over its stale saved worktree parentage', async () => {
			const [parent, child, other] = seedLinkedUnit();
			const [peer] = Object.values(usePeerMirrorStore.getState().peers);
			usePeerMirrorStore.getState().hydrate([
				{
					...peer,
					agents: peer.agents.map((agent) => ({ ...agent, parentSessionId: undefined })),
				},
			]);
			useSessionStore.setState({
				sessions: [parent, { ...child, parentSessionId: parent.id }, other],
			});
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-3' }));
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveSessionToNewWindow('child')).toMatchObject({
					moved: true,
					movedAgentIds: ['child'],
				});
			});
			expect(windows().create).toHaveBeenCalledWith(['child'], undefined);
		});

		it('guards the last primary-owned row even if it is a duplicate host pointer', async () => {
			seedLinkedUnit(false);
			const liftedTo = {
				peer: 'station',
				agentId: 'host-parent',
				at: 1,
				hostRemoteId: 'ssh-station',
			};
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'parent', liftedTo }),
					createMockSession({ id: 'duplicate', liftedTo }),
				],
			});
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveSessionToWindow('duplicate', 'win-2')).toMatchObject({
					moved: false,
					error: expect.stringMatching(/last agent/),
				});
			});
			expect(windows().moveSession).not.toHaveBeenCalled();
			expect(notifyToast).toHaveBeenCalled();
		});

		it('keeps the only primary-owned worktree from leaving the primary empty', async () => {
			seedLinkedUnit(false);
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));
			await act(async () => {
				expect(await result.current.moveSessionToWindow('parent', 'win-2')).toMatchObject({
					moved: false,
					error: expect.stringMatching(/last agent/),
				});
			});
			expect(windows().moveSession).not.toHaveBeenCalled();
			expect(notifyToast).toHaveBeenCalled();
		});
	});

	describe('primary-window-empty guard', () => {
		it('blocks detaching the last agent out of the primary window (toast shown)', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'primary-1', isMain: true })]);
			// The primary surfaces exactly one agent (catch-all owner, nothing claimed).
			seedSessions(['only']);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			await act(async () => {
				await result.current.moveSessionToNewWindow('only');
			});

			// Move is blocked: no window is created and the user is told why.
			expect(windows().create).not.toHaveBeenCalled();
			expect(windows().moveSession).not.toHaveBeenCalled();
			expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ color: 'yellow' }));
		});

		it('blocks docking the last agent out of the primary window (toast shown)', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2' }),
			]);
			seedSessions(['only']);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			await act(async () => {
				await result.current.moveSessionToWindow('only', 'win-2');
			});

			expect(windows().moveSession).not.toHaveBeenCalled();
			expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ color: 'yellow' }));
		});

		it('allows the move when the primary keeps another agent', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'primary-1', isMain: true })]);
			// Two unclaimed agents -> moving one still leaves the primary populated.
			seedSessions(['a', 'b']);
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-3', sessionIds: ['a'] }));

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			await act(async () => {
				await result.current.moveSessionToNewWindow('a');
			});

			expect(windows().create).toHaveBeenCalledWith(['a'], undefined);
			expect(windows().moveSession).toHaveBeenCalledWith('a', 'primary-1', 'win-3');
			expect(notifyToast).not.toHaveBeenCalled();
		});

		it('allows emptying a SECONDARY window (only the primary is guarded)', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['only'], activeSessionId: 'only' })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['only'], activeSessionId: 'only' }),
			]);
			// 'only' is this secondary's lone agent; a secondary may be emptied.
			seedSessions(['only']);
			vi.mocked(windows().create).mockResolvedValue(
				makeInfo({ id: 'win-3', sessionIds: ['only'] })
			);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['only']));

			await act(async () => {
				await result.current.moveSessionToNewWindow('only');
			});

			expect(windows().create).toHaveBeenCalledWith(['only'], undefined);
			expect(windows().moveSession).toHaveBeenCalledWith('only', 'win-2', 'win-3');
			expect(notifyToast).not.toHaveBeenCalled();
			expect(result.current.sessionIds).toEqual([]);
		});
	});

	describe('callback stability', () => {
		it('keeps action callbacks stable across re-renders', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { result, rerender } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			const { closeTab } = result.current;
			rerender();
			expect(result.current.closeTab).toBe(closeTab);
		});
	});

	describe('ownsSession', () => {
		it('primary window owns every agent no other window has claimed', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['claimed'], activeSessionId: 'claimed' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			// The catch-all primary owns any agent no secondary window took over...
			expect(result.current.ownsSession('free-agent')).toBe(true);
			// ...but not one a secondary window has explicitly claimed.
			await waitFor(() => expect(result.current.ownsSession('claimed')).toBe(false));
		});

		it('secondary window owns only its scoped agents', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true, sessionIds: ['x'], activeSessionId: 'x' }),
				makeInfo({ id: 'win-2', sessionIds: ['a', 'b'], activeSessionId: 'a' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a', 'b']));

			expect(result.current.ownsSession('a')).toBe(true);
			expect(result.current.ownsSession('b')).toBe(true);
			// A secondary window is NOT a catch-all: it owns neither another window's
			// agent nor an entirely unclaimed one.
			expect(result.current.ownsSession('x')).toBe(false);
			expect(result.current.ownsSession('free-agent')).toBe(false);
		});
	});

	describe('getSessionWindow - cross-window ownership + numbering', () => {
		it('returns null for every agent in the common single-window case', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'primary-1', isMain: true })]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			// The lone primary surfaces every agent, so nothing lives "elsewhere".
			expect(result.current.getSessionWindow('a')).toBeNull();
			expect(result.current.getSessionWindow('anything')).toBeNull();
		});

		it('from the primary window: badges agents a secondary has claimed', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['claimed'], activeSessionId: 'claimed' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('primary-1'));

			// The secondary is the 2nd window in registry order -> number 2.
			await waitFor(() =>
				expect(result.current.getSessionWindow('claimed')).toEqual({
					windowId: 'win-2',
					windowNumber: 2,
				})
			);
			// A catch-all agent the primary itself surfaces gets no badge.
			expect(result.current.getSessionWindow('free-agent')).toBeNull();
		});

		it('from a secondary window: catch-all agents belong to the primary (window 1)', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['claimed'], activeSessionId: 'claimed' })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['claimed'], activeSessionId: 'claimed' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['claimed']));

			// An unclaimed agent is surfaced by the primary catch-all -> window 1.
			await waitFor(() =>
				expect(result.current.getSessionWindow('free-agent')).toEqual({
					windowId: 'primary-1',
					windowNumber: 1,
				})
			);
			// This window's own agent gets no badge.
			expect(result.current.getSessionWindow('claimed')).toBeNull();
		});

		it('from a secondary window: badges an agent owned by ANOTHER secondary', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' }),
				makeInfo({ id: 'win-3', sessionIds: ['b'], activeSessionId: 'b' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a']));

			// win-3 is the 3rd window in registry order -> number 3.
			await waitFor(() =>
				expect(result.current.getSessionWindow('b')).toEqual({
					windowId: 'win-3',
					windowNumber: 3,
				})
			);
			expect(result.current.getSessionWindow('a')).toBeNull();
		});
	});

	describe('windows:sessionMoved broadcast', () => {
		it('re-hydrates scope and window list when a broadcast arrives', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.sessionIds).toEqual(['a']));

			// Agent 'b' moves INTO this window: the registry now reports a + b.
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a', 'b'], activeSessionId: 'a' })
			);

			// Fire the broadcast the preload would deliver on the IPC channel.
			const handler = vi.mocked(windows().onSessionMoved).mock.calls[0][0];
			await act(async () => {
				handler({
					type: 'session-moved',
					sessionId: 'b',
					fromWindowId: 'primary-1',
					toWindowId: 'win-2',
				});
			});

			await waitFor(() => expect(result.current.sessionIds).toEqual(['a', 'b']));
		});

		it('subscribes on mount and unsubscribes on unmount', async () => {
			const unsubscribe = vi.fn();
			vi.mocked(windows().onSessionMoved).mockReturnValue(unsubscribe);
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { unmount } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(windows().onSessionMoved).toHaveBeenCalled());

			unmount();
			expect(unsubscribe).toHaveBeenCalled();
		});
	});

	describe('windows:highlightDropZone (drop-zone highlight)', () => {
		it('defaults isDropTarget to false', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			expect(result.current.isDropTarget).toBe(false);
		});

		it('lights up and clears when a push targets this window', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			// Fire the push the preload would deliver on the IPC channel.
			const handler = vi.mocked(windows().onHighlightDropZone).mock.calls[0][0];
			act(() => handler({ windowId: 'win-1', active: true }));
			expect(result.current.isDropTarget).toBe(true);

			act(() => handler({ windowId: 'win-1', active: false }));
			expect(result.current.isDropTarget).toBe(false);
		});

		it('ignores a push targeting a different window', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windowId).toBe('win-1'));

			const handler = vi.mocked(windows().onHighlightDropZone).mock.calls[0][0];
			act(() => handler({ windowId: 'win-2', active: true }));
			expect(result.current.isDropTarget).toBe(false);
		});

		it('subscribes on mount and unsubscribes on unmount', async () => {
			const unsubscribe = vi.fn();
			vi.mocked(windows().onHighlightDropZone).mockReturnValue(unsubscribe);
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { unmount } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(windows().onHighlightDropZone).toHaveBeenCalled());

			unmount();
			expect(unsubscribe).toHaveBeenCalled();
		});
	});

	describe('useWindowContextOptional', () => {
		it('returns null outside a provider instead of throwing', () => {
			const { result } = renderHook(() => useWindowContextOptional());
			expect(result.current).toBeNull();
		});

		it('returns the live context value inside a provider', async () => {
			setUrl('/?windowId=win-1');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-1' }));

			const { result } = renderHook(() => useWindowContextOptional(), { wrapper });

			await waitFor(() => expect(result.current?.windowId).toBe('win-1'));
			expect(typeof result.current?.ownsSession).toBe('function');
		});
	});

	describe('useWindowOwnsSession', () => {
		it('returns true outside a provider so single-window views stay unscoped', () => {
			const { result } = renderHook(() => useWindowOwnsSession('any-agent'));
			expect(result.current).toBe(true);
		});

		it('returns true for a null/undefined sessionId (nothing to gate)', () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-2' }));

			const { result } = renderHook(() => useWindowOwnsSession(null), { wrapper });
			expect(result.current).toBe(true);
		});

		it('primary window owns an unclaimed agent but not one claimed elsewhere', async () => {
			setUrl('/');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'primary-1', sessionIds: [], activeSessionId: null })
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['claimed'], activeSessionId: 'claimed' }),
			]);

			const { result: free } = renderHook(() => useWindowOwnsSession('free-agent'), { wrapper });
			expect(free.current).toBe(true);

			const { result: claimed } = renderHook(() => useWindowOwnsSession('claimed'), { wrapper });
			await waitFor(() => expect(claimed.current).toBe(false));
		});

		it('secondary window owns only its scoped agents', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(
				makeState({ id: 'win-2', sessionIds: ['a'], activeSessionId: 'a' })
			);

			const { result: owned } = renderHook(() => useWindowOwnsSession('a'), { wrapper });
			await waitFor(() => expect(owned.current).toBe(true));

			const { result: other } = renderHook(() => useWindowOwnsSession('b'), { wrapper });
			expect(other.current).toBe(false);
		});
	});

	describe('web-desktop client (not window-scoped)', () => {
		it.each([0, 1, 3])('shows %i agents with open input requests in the page title', (count) => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			useSessionStore.setState({
				sessions: Array.from({ length: count }, (_, index) =>
					createMockSession({ id: `waiting-${index}`, state: 'waiting_input' })
				),
			});

			renderHook(() => useWindowContext(), { wrapper });

			expect(document.title).toBe(count > 0 ? `(${count}) Maestro` : 'Maestro');
		});

		it('counts each waiting agent once regardless of its tabs or the selected agent', () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			useSessionStore.setState({
				activeSessionId: 'idle',
				sessions: [
					createMockSession({ id: 'idle' }),
					createMockSession({
						id: 'waiting',
						state: 'waiting_input',
						aiTabs: [
							createMockAITab({ id: 'tab-1', state: 'busy' }),
							createMockAITab({ id: 'tab-2', state: 'busy', hasUnread: true }),
						],
					}),
				],
			});

			renderHook(() => useWindowContext(), { wrapper });

			expect(document.title).toBe('(1) Maestro');
		});

		it('shares the needs-input count exclusions for Pianola and worktree children', () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'root', state: 'waiting_input' }),
					createMockSession({ id: 'manager', isPianola: true, state: 'waiting_input' }),
					createMockSession({ id: 'child', parentSessionId: 'root', state: 'waiting_input' }),
				],
			});
			renderHook(() => useWindowContext(), { wrapper });
			expect(document.title).toBe('(1) Maestro');
		});

		it('excludes empty, idle, unread, busy, connecting and failed agents', () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'empty' }),
					createMockSession({
						id: 'unread',
						aiTabs: [createMockAITab({ hasUnread: true })],
					}),
					createMockSession({ id: 'busy', state: 'busy' }),
					createMockSession({ id: 'connecting', state: 'connecting' }),
					createMockSession({ id: 'error', state: 'error' }),
				],
			});

			renderHook(() => useWindowContext(), { wrapper });

			expect(document.title).toBe('Maestro');
		});

		it('updates when requests open, are answered or their agents are removed', () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			seedSessions(['a', 'b']);
			renderHook(() => useWindowContext(), { wrapper });
			expect(document.title).toBe('Maestro');

			act(() => useSessionStore.getState().updateSession('a', { state: 'waiting_input' }));
			expect(document.title).toBe('(1) Maestro');
			act(() => useSessionStore.getState().updateSession('b', { state: 'waiting_input' }));
			expect(document.title).toBe('(2) Maestro');
			act(() => useSessionStore.getState().updateSession('a', { state: 'busy' }));
			expect(document.title).toBe('(1) Maestro');
			act(() => useSessionStore.getState().updateSession('b', { state: 'idle' }));
			expect(document.title).toBe('Maestro');
			act(() => useSessionStore.getState().updateSession('a', { state: 'waiting_input' }));
			expect(document.title).toBe('(1) Maestro');
			act(() => useSessionStore.getState().removeSession('a'));
			expect(document.title).toBe('Maestro');
		});

		it('permits every agent and never hydrates the registry ownership map', async () => {
			vi.mocked(isWebDesktop).mockReturnValue(true);
			// The registry says a secondary window claimed agent-x. A web client
			// mirrors every agent, so it must NOT adopt that ownership map (doing
			// so would silently drop process events + views for agent-x).
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'primary-1' }));
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['agent-x'], activeSessionId: 'agent-x' }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await act(async () => {});

			expect(result.current.ownsSession('agent-x')).toBe(true);
			expect(result.current.windows).toEqual([]);
			expect(windows().getState).not.toHaveBeenCalled();
		});

		it('stays permissive when a hydrate invoke rejects (bridge without a real window)', async () => {
			// Desktop path, but getState fails (e.g. transient IPC error). The
			// hydrate must degrade to "no scoping" instead of dying with an
			// unhandled rejection and leaving half-initialized state.
			vi.mocked(windows().getState).mockRejectedValue(new Error('no sender'));
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'w1', isMain: true })]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await act(async () => {});

			expect(result.current.ownsSession('anything')).toBe(true);
			expect(result.current.windowId).toBeNull();
		});
	});

	describe('group moves', () => {
		const GROUP = { id: 'g1', name: 'Council', emoji: '🏛️', collapsed: false };

		/**
		 * Primary owns g1a (+ its worktree child wt) and an ungrouped `other`;
		 * win-2 owns g1b. So group g1 is split across two windows.
		 */
		function seedSplitGroup(extraPrimary: string[] = ['other']): void {
			useSessionStore.setState({
				sessions: [
					createMockSession({ id: 'g1a', groupId: 'g1' }),
					createMockSession({ id: 'wt', parentSessionId: 'g1a', groupId: 'g1' }),
					createMockSession({ id: 'g1b', groupId: 'g1' }),
					...extraPrimary.map((id) => createMockSession({ id })),
				],
				groups: [GROUP],
			} as unknown as Parameters<typeof useSessionStore.setState>[0]);
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'primary-1' }));
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['g1b'] }),
			]);
		}

		it('gathers a split group into ONE new window, each member leaving its own owner', async () => {
			seedSplitGroup();
			vi.mocked(windows().create).mockResolvedValue(makeInfo({ id: 'win-3' }));
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));

			let outcome: Awaited<ReturnType<typeof result.current.moveGroupToNewWindow>> | undefined;
			await act(async () => {
				outcome = await result.current.moveGroupToNewWindow('g1');
			});

			expect(windows().create).toHaveBeenCalledWith(['g1a', 'wt', 'g1b'], undefined);
			expect(windows().moveSession).toHaveBeenCalledWith('g1a', 'primary-1', 'win-3');
			expect(windows().moveSession).toHaveBeenCalledWith('wt', 'primary-1', 'win-3');
			expect(windows().moveSession).toHaveBeenCalledWith('g1b', 'win-2', 'win-3');
			expect(outcome).toEqual({
				moved: true,
				windowId: 'win-3',
				movedAgentIds: ['g1a', 'wt', 'g1b'],
			});
		});

		it('moves into an existing window, skipping members already there', async () => {
			seedSplitGroup();
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));

			await act(async () => {
				await result.current.moveGroupToWindow('g1', 'win-2');
			});

			expect(windows().moveSession).toHaveBeenCalledTimes(2);
			expect(windows().moveSession).toHaveBeenCalledWith('g1a', 'primary-1', 'win-2');
			expect(windows().moveSession).toHaveBeenCalledWith('wt', 'primary-1', 'win-2');
		});

		it('blocks a group move that would empty the primary window', async () => {
			seedSplitGroup([]);
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));

			let outcome: Awaited<ReturnType<typeof result.current.moveGroupToWindow>> | undefined;
			await act(async () => {
				outcome = await result.current.moveGroupToWindow('g1', 'win-2');
			});

			expect(outcome?.moved).toBe(false);
			expect(outcome?.error).toMatch(/last agent/);
			expect(notifyToast).toHaveBeenCalled();
			expect(windows().moveSession).not.toHaveBeenCalled();
		});

		it('refuses an empty group without touching the registry', async () => {
			seedSplitGroup();
			useSessionStore.setState({
				groups: [GROUP, { id: 'empty', name: 'Empty', emoji: '', collapsed: false }],
			} as unknown as Parameters<typeof useSessionStore.setState>[0]);
			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(2));

			let outcome: Awaited<ReturnType<typeof result.current.moveGroupToNewWindow>> | undefined;
			await act(async () => {
				outcome = await result.current.moveGroupToNewWindow('empty');
			});

			expect(outcome).toEqual({ moved: false, error: 'This group has no agents to move' });
			expect(windows().create).not.toHaveBeenCalled();
		});

		it('uses batched windows.moveSessions when available for multi-session moves', async () => {
			seedSplitGroup();
			const moveSessions = vi.fn().mockResolvedValue({ moved: true, movedIds: ['g1a', 'wt'] });
			(window.maestro.windows as any).moveSessions = moveSessions;
			try {
				const { result } = renderHook(() => useWindowContext(), { wrapper });
				await waitFor(() => expect(result.current.windows).toHaveLength(2));

				let outcome: Awaited<ReturnType<typeof result.current.moveGroupToWindow>> | undefined;
				await act(async () => {
					outcome = await result.current.moveGroupToWindow('g1', 'win-2');
				});

				expect(moveSessions).toHaveBeenCalledTimes(1);
				expect(moveSessions).toHaveBeenCalledWith(
					[
						{ sessionId: 'g1a', fromWindowId: 'primary-1' },
						{ sessionId: 'wt', fromWindowId: 'primary-1' },
					],
					'win-2'
				);
				expect(windows().moveSession).not.toHaveBeenCalled();
				expect(outcome).toEqual({
					moved: true,
					windowId: 'win-2',
					movedAgentIds: ['g1a', 'wt'],
				});
			} finally {
				delete (window.maestro.windows as any).moveSessions;
			}
		});

		it('coalesces burst windows:sessionMoved hydrate triggers into in-flight plus one trailing re-run', async () => {
			setUrl('/?windowId=win-2');
			const resolvers: Array<() => void> = [];
			vi.mocked(windows().getState).mockImplementation(
				() =>
					new Promise((resolve) => {
						const callNum = resolvers.length + 1;
						resolvers.push(() =>
							resolve(
								makeState({
									id: 'win-2',
									sessionIds: [`s-${callNum}`],
									activeSessionId: `s-${callNum}`,
								})
							)
						);
					})
			);
			vi.mocked(windows().list).mockResolvedValue([
				makeInfo({ id: 'primary-1', isMain: true }),
				makeInfo({ id: 'win-2', sessionIds: ['s-1'] }),
			]);

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(resolvers).toHaveLength(1));

			// Complete initial mount hydrate.
			await act(async () => {
				resolvers[0]();
			});
			await waitFor(() => expect(result.current.sessionIds).toEqual(['s-1']));

			const handler = vi.mocked(windows().onSessionMoved).mock.calls[0][0];
			// Fire 5 broadcasts in a synchronous burst: only 1 new hydrate starts immediately.
			act(() => {
				handler({ type: 'session-moved' });
				handler({ type: 'session-moved' });
				handler({ type: 'session-moved' });
				handler({ type: 'session-moved' });
				handler({ type: 'session-moved' });
			});
			expect(windows().getState).toHaveBeenCalledTimes(2);
			expect(windows().list).toHaveBeenCalledTimes(2);

			// Resolving call #2 triggers exactly 1 trailing catch-up hydrate (#3), not 4 more.
			await act(async () => {
				resolvers[1]();
			});
			await waitFor(() => expect(resolvers).toHaveLength(3));
			expect(windows().getState).toHaveBeenCalledTimes(3);
			expect(windows().list).toHaveBeenCalledTimes(3);

			await act(async () => {
				resolvers[2]();
			});
			await waitFor(() => expect(result.current.sessionIds).toEqual(['s-3']));
			expect(windows().getState).toHaveBeenCalledTimes(3);
		});
	});

	describe('maestro-cli window (remote command)', () => {
		it('only the primary window answers, through the same move methods', async () => {
			useSessionStore.setState({
				sessions: [createMockSession({ id: 'a', name: 'Alpha' })],
				groups: [],
			} as unknown as Parameters<typeof useSessionStore.setState>[0]);
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'primary-1' }));
			vi.mocked(windows().list).mockResolvedValue([makeInfo({ id: 'primary-1', isMain: true })]);
			let handler: ((request: unknown, channel: string) => void) | undefined;
			vi.mocked(windows().onRemoteCommand).mockImplementation((cb) => {
				handler = cb as typeof handler;
				return () => {};
			});

			const { result } = renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(result.current.windows).toHaveLength(1));
			expect(handler).toBeDefined();

			await act(async () => {
				handler?.({ action: 'list' }, 'reply-1');
			});
			await waitFor(() =>
				expect(windows().sendRemoteCommandResponse).toHaveBeenCalledWith('reply-1', {
					success: true,
					windows: [
						{
							windowId: 'primary-1',
							windowNumber: 1,
							isMain: true,
							label: 'Main Window',
							agents: [{ id: 'a', name: 'Alpha' }],
						},
					],
				})
			);
		});

		it('a secondary window does not subscribe', async () => {
			setUrl('/?windowId=win-2');
			vi.mocked(windows().getState).mockResolvedValue(makeState({ id: 'win-2' }));
			renderHook(() => useWindowContext(), { wrapper });
			await waitFor(() => expect(windows().getState).toHaveBeenCalled());
			expect(windows().onRemoteCommand).not.toHaveBeenCalled();
		});
	});
});
