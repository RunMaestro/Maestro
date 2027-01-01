import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNavigationHistory } from '../../../../renderer/hooks/session/useNavigationHistory';
import { useSessionNavigation } from '../../../../renderer/hooks/session/useSessionNavigation';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useGroupChatStore } from '../../../../renderer/stores/groupChatStore';
import { useNavHistoryStore } from '../../../../renderer/stores/navHistoryStore';
import type { Session } from '../../../../renderer/types';

function makeSession(id: string, tabId: string): Session {
	return {
		id,
		name: `Agent ${id}`,
		cwd: `/tmp/${id}`,
		fullPath: `/tmp/${id}`,
		toolType: 'claude-code',
		inputMode: 'ai',
		aiTabs: [
			{
				id: tabId,
				name: 'Main',
				logs: [],
				inputValue: '',
				stagedImages: [],
				state: 'idle',
				createdAt: 1,
				readOnlyMode: false,
				saveToHistory: true,
				showThinking: 'off',
			},
		],
		activeTabId: tabId,
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		sketchTabs: [],
		activeSketchTabId: null,
		unifiedTabOrder: [{ type: 'ai', id: tabId }],
		isGitRepo: false,
		bookmarked: false,
	} as unknown as Session;
}

describe('useSessionNavigation availability sync', () => {
	beforeEach(() => {
		useNavHistoryStore.setState({
			canGoBack: false,
			canGoForward: false,
			onNavBack: null,
			onNavForward: null,
		});
		useGroupChatStore.setState({
			groupChats: [],
			activeGroupChatId: null,
		});
		useSessionStore.setState({
			sessions: [makeSession('agent-a', 'tab-a'), makeSession('agent-b', 'tab-b')],
			activeSessionId: 'agent-a',
		});
	});

	it('disables Back immediately when the only previous agent is removed', () => {
		const cyclePositionRef = { current: -1 };
		const setActiveSessionId = (id: string) => useSessionStore.setState({ activeSessionId: id });
		const setSessions: React.Dispatch<React.SetStateAction<Session[]>> = (updater) => {
			useSessionStore.setState((state) => ({
				sessions: typeof updater === 'function' ? updater(state.sessions) : updater,
			}));
		};

		const { result } = renderHook(() => {
			const { pushNavigation, navigateBack, navigateForward, syncAvailability } =
				useNavigationHistory();
			const nav = useSessionNavigation({
				navigateBack,
				navigateForward,
				syncNavAvailability: syncAvailability,
				setActiveSessionId,
				setSessions,
				cyclePositionRef,
			});
			return { ...nav, pushNavigation };
		});

		// Visit A: cannot go back or forward yet.
		act(() => {
			result.current.pushNavigation({ sessionId: 'agent-a', tabId: 'tab-a', tabKind: 'ai' });
		});
		expect(useNavHistoryStore.getState().canGoBack).toBe(false);
		expect(useNavHistoryStore.getState().canGoForward).toBe(false);

		// Visit B: Back becomes enabled.
		act(() => {
			useSessionStore.setState({ activeSessionId: 'agent-b' });
			result.current.pushNavigation({ sessionId: 'agent-b', tabId: 'tab-b', tabKind: 'ai' });
		});

		expect(useNavHistoryStore.getState().canGoBack).toBe(true);
		expect(useNavHistoryStore.getState().canGoForward).toBe(false);

		// Remove A without clicking Back: Back must immediately disable.
		act(() => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.filter((s) => s.id !== 'agent-a'),
			}));
		});

		expect(useNavHistoryStore.getState().canGoBack).toBe(false);
	});

	it('skips redundant availability checks on output-only session log updates', () => {
		const syncSpy = vi.fn();
		const cyclePositionRef = { current: -1 };

		renderHook(() =>
			useSessionNavigation({
				navigateBack: () => null,
				navigateForward: () => null,
				syncNavAvailability: syncSpy,
				setActiveSessionId: vi.fn(),
				setSessions: vi.fn(),
				cyclePositionRef,
			})
		);

		expect(syncSpy).toHaveBeenCalledTimes(1);

		// Streamed log update does not change active session or tab IDs.
		act(() => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.map((s) =>
					s.id === 'agent-a'
						? {
								...s,
								aiTabs: s.aiTabs.map((t) => ({
									...t,
									logs: [
										...t.logs,
										{ id: 'log-1', timestamp: 2, source: 'stdout' as const, text: 'hello' },
									],
								})),
							}
						: s
				),
			}));
		});

		expect(syncSpy).toHaveBeenCalledTimes(1);

		// Removing a session triggers a recompute.
		act(() => {
			useSessionStore.setState((state) => ({
				sessions: state.sessions.filter((s) => s.id !== 'agent-b'),
			}));
		});

		expect(syncSpy).toHaveBeenCalledTimes(2);
	});
});
