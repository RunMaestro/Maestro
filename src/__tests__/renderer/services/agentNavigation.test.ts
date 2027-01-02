/**
 * Tests for agentNavigation - the shared "take me to that agent" path.
 *
 * The value of this module is the housekeeping around `setActiveSessionId`:
 * a jump that leaves the Document Graph overlay up, leaves a group chat
 * rendering, lands on a stale terminal tab, or leaves the agent inside a
 * collapsed group looks to the user like the click did nothing. Each of those
 * steps gets a test, because each was a separate bug in a separate caller
 * before this module existed.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	jumpToAgent,
	revealAgentInSidebar,
	openAgentSettings,
} from '../../../renderer/services/agentNavigation';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useFileExplorerStore } from '../../../renderer/stores/fileExplorerStore';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { createMockSession, createMockAITab } from '../../helpers';
import { getSidebarRevealToken } from '../../../renderer/utils/sidebarReveal';
import type { Session } from '../../../renderer/types';

const SESSION_ID = 'session-1';

function seed(overrides: Partial<Session> = {}, groups: { id: string; collapsed: boolean }[] = []) {
	const session = createMockSession({
		id: SESSION_ID,
		name: 'Test Agent',
		activeBrowserTabId: 'browser-1',
		activeTerminalTabId: 'terminal-1',
		...overrides,
	});
	useSessionStore.setState({
		sessions: [session],
		activeSessionId: 'other-agent',
		groups,
	} as never);
	return session;
}

beforeEach(() => {
	useSessionStore.setState({ sessions: [], groups: [], activeSessionId: null } as never);
	useUIStore.setState({ bookmarksCollapsed: false });
	useFileExplorerStore.setState({ isGraphViewOpen: false } as never);
	useGroupChatStore.setState({ activeGroupChatId: 'chat-1' } as never);
});

describe('jumpToAgent', () => {
	it('selects the agent and forces the AI view', () => {
		seed();

		expect(jumpToAgent(SESSION_ID)).toBe(true);

		const state = useSessionStore.getState();
		expect(state.activeSessionId).toBe(SESSION_ID);
		const session = state.sessions.find((s) => s.id === SESSION_ID);
		// The agent was last viewed on a browser/terminal tab; without clearing
		// those the main window keeps rendering them instead of the transcript.
		expect(session?.activeBrowserTabId).toBeNull();
		expect(session?.activeTerminalTabId).toBeNull();
	});

	it('dismisses a group chat that would render instead of the agent', () => {
		seed();

		jumpToAgent(SESSION_ID);

		expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
	});

	it('closes the left drawer that would cover the agent on a narrow viewport', () => {
		const originalWidth = window.innerWidth;
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
		seed();
		useUIStore.setState({ leftSidebarOpen: true });

		jumpToAgent(SESSION_ID);

		expect(useUIStore.getState().leftSidebarOpen).toBe(false);
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
	});

	it('leaves the Left Bar open when it is a permanent column', () => {
		const originalWidth = window.innerWidth;
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
		seed();
		useUIStore.setState({ leftSidebarOpen: true });

		jumpToAgent(SESSION_ID);

		expect(useUIStore.getState().leftSidebarOpen).toBe(true);
		Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth });
	});

	it('closes the Document Graph overlay that would cover the agent', () => {
		seed();
		useFileExplorerStore.setState({ isGraphViewOpen: true } as never);

		jumpToAgent(SESSION_ID);

		expect(useFileExplorerStore.getState().isGraphViewOpen).toBe(false);
	});

	it('lands on a named AI tab when the agent still has it', () => {
		seed({ aiTabs: [createMockAITab({ id: 'tab-a' }), createMockAITab({ id: 'tab-b' })] });

		jumpToAgent(SESSION_ID, { tabId: 'tab-b' });

		expect(useSessionStore.getState().sessions[0].activeTabId).toBe('tab-b');
	});

	describe('stayInTiledGroup', () => {
		const tiled = {
			activeGroupId: 'g1',
			tabGroups: [
				{
					id: 'g1',
					layout: {
						kind: 'split',
						id: 'root',
						children: [
							{ kind: 'leaf', id: 'l1', tab: { type: 'file', id: 'file-1' } },
							{ kind: 'leaf', id: 'l2', tab: { type: 'ai', id: 'tab-b' } },
						],
					},
				},
			],
			aiTabs: [createMockAITab({ id: 'tab-a' }), createMockAITab({ id: 'tab-b' })],
		} as unknown as Partial<Session>;

		it('makes a pane of the active group active and keeps the split up', () => {
			seed(tiled);
			useFileExplorerStore.setState({ isGraphViewOpen: true } as never);

			jumpToAgent(SESSION_ID, { tabId: 'tab-b', stayInTiledGroup: true });

			const session = useSessionStore.getState().sessions[0];
			expect(session.activeGroupId).toBe('g1');
			expect(session.activeTabId).toBe('tab-b');
			// Still dismisses what would cover the agent.
			expect(useGroupChatStore.getState().activeGroupChatId).toBeNull();
			expect(useFileExplorerStore.getState().isGraphViewOpen).toBe(false);
		});

		it('moves focus off a focused file pane, which would hide the composer', () => {
			seed({
				...tiled,
				tabGroups: [{ ...(tiled.tabGroups as never[])[0], focusedPaneId: 'l1' }],
			} as unknown as Partial<Session>);
			jumpToAgent(SESSION_ID, { tabId: 'tab-b', stayInTiledGroup: true });
			const session = useSessionStore.getState().sessions[0];
			expect(session.tabGroups?.[0].focusedPaneId).toBe('l2');
			expect(session.activeTabId).toBe('tab-b');
			expect(session.inputMode).toBe('ai');
			expect(session.activeGroupId).toBe('g1');
		});

		it('clears a zoom on another pane, which would hide the target pane', () => {
			seed(tiled);
			useUIStore.setState({ zoomedPaneId: 'l1' } as never);
			jumpToAgent(SESSION_ID, { tabId: 'tab-b', stayInTiledGroup: true });
			expect(useUIStore.getState().zoomedPaneId).toBeNull();
		});

		it('keeps a zoom that is already on the target pane', () => {
			seed(tiled);
			useUIStore.setState({ zoomedPaneId: 'l2' } as never);
			jumpToAgent(SESSION_ID, { tabId: 'tab-b', stayInTiledGroup: true });
			expect(useUIStore.getState().zoomedPaneId).toBe('l2');
		});

		it('leaves the group for a tab that is not one of its panes', () => {
			seed(tiled);
			jumpToAgent(SESSION_ID, { tabId: 'tab-a', stayInTiledGroup: true });
			const session = useSessionStore.getState().sessions[0];
			expect(session.activeGroupId).toBeNull();
			expect(session.activeTabId).toBe('tab-a');
		});
	});

	it('ignores a tab id the agent no longer has', () => {
		const session = seed({ aiTabs: [createMockAITab({ id: 'tab-a' })], activeTabId: 'tab-a' });
		const original = session.activeTabId;

		jumpToAgent(SESSION_ID, { tabId: 'tab-that-was-closed' });

		// Still switches to the AI view, just without moving the active tab.
		expect(useSessionStore.getState().sessions[0].activeTabId).toBe(original);
	});

	it('reveals the agent it just selected', () => {
		// The reveal is part of the jump, not a second thing the caller has to
		// remember: selecting an agent inside a collapsed group otherwise moves
		// nothing the user can see.
		seed({ groupId: 'group-1', bookmarked: false }, [{ id: 'group-1', collapsed: true }]);

		jumpToAgent(SESSION_ID);

		expect(useSessionStore.getState().groups[0].collapsed).toBe(false);
	});

	it('asks the Left Bar to scroll the agent into view', () => {
		// Explicit, because jumping to the agent that is already active changes
		// nothing the Left Bar watches, yet its row may be scrolled out of sight.
		seed();
		const before = getSidebarRevealToken();

		revealAgentInSidebar(useSessionStore.getState().sessions[0]);

		expect(getSidebarRevealToken()).toBe(before + 1);
	});

	it('reports a miss instead of switching when the agent is gone', () => {
		expect(jumpToAgent('deleted-agent')).toBe(false);
		expect(useSessionStore.getState().activeSessionId).toBeNull();
	});
});

describe('revealAgentInSidebar', () => {
	it('expands the collapsed group holding an unbookmarked agent', () => {
		const session = seed({ groupId: 'group-1', bookmarked: false }, [
			{ id: 'group-1', collapsed: true },
		]);

		revealAgentInSidebar(session);

		expect(useSessionStore.getState().groups[0].collapsed).toBe(false);
	});

	it('expands bookmarks when a bookmarked agent is visible nowhere else', () => {
		const session = seed({ groupId: 'group-1', bookmarked: true }, [
			{ id: 'group-1', collapsed: true },
		]);
		useUIStore.setState({ bookmarksCollapsed: true });

		revealAgentInSidebar(session);

		expect(useUIStore.getState().bookmarksCollapsed).toBe(false);
		// The group stays as the user left it - the bookmark row is the lighter
		// of the two reveals, so expanding both would be over-eager.
		expect(useSessionStore.getState().groups[0].collapsed).toBe(true);
	});

	it('leaves both sections alone when a bookmarked agent is already visible', () => {
		const session = seed({ groupId: 'group-1', bookmarked: true }, [
			{ id: 'group-1', collapsed: false },
		]);
		useUIStore.setState({ bookmarksCollapsed: true });

		revealAgentInSidebar(session);

		expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
	});

	it('leaves the Classic bookmarks flag alone in Studio, where the Pinned row always shows', () => {
		const encoreFeatures = { ...useSettingsStore.getState().encoreFeatures };
		useSettingsStore.setState({ encoreFeatures: { ...encoreFeatures, studio: true } });
		const session = seed({ groupId: 'group-1', bookmarked: true }, [
			{ id: 'group-1', collapsed: true },
		]);
		useUIStore.setState({ bookmarksCollapsed: true });

		try {
			revealAgentInSidebar(session);
			expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
		} finally {
			useSettingsStore.setState({ encoreFeatures });
		}
	});
});

describe('openAgentSettings', () => {
	it('opens the Edit Agent modal carrying the agent', () => {
		const session = seed();
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');

		openAgentSettings(session);

		expect(openModal).toHaveBeenCalledWith('editAgent', { session });
	});

	it('carries the tab the caller is sending the user to', () => {
		const session = seed();
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');

		openAgentSettings(session, { tab: 'peers' });

		expect(openModal).toHaveBeenCalledWith('editAgent', { session, initialTab: 'peers' });
	});
});
