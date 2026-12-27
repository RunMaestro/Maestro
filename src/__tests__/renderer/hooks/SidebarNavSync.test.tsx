/**
 * SidebarNavSync publishes the Left Bar's nav projections. Studio draws the
 * bookmark rows in its Pinned group whatever the Classic Bookmarks collapse
 * flag says, so those rows must stay jump targets (Opt+Cmd+NUMBER) there.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { act, render } from '@testing-library/react';
import { SidebarNavSync } from '../../../renderer/hooks/session/SidebarNavSync';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useSidebarNavStore } from '../../../renderer/stores/sidebarNavStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useStudioThreadsStore } from '../../../renderer/stores/studioThreadsStore';
import { projectFolderKey } from '../../../renderer/utils/studioThreads';
import { createMockSession, resetStores } from '../../helpers';

const jumpTargetIds = () => useSidebarNavStore.getState().visibleSessions.map((s) => s.id);

describe('SidebarNavSync', () => {
	beforeEach(() => {
		resetStores(useSessionStore, useSettingsStore, useSidebarNavStore, useUIStore);
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'a', name: 'Alpha', bookmarked: true })],
			groups: [],
		});
		useUIStore.setState({ bookmarksCollapsed: true });
	});

	it('drops collapsed bookmark rows from the jump targets in Classic', () => {
		render(<SidebarNavSync />);

		expect(jumpTargetIds()).toEqual(['a']);
	});

	it('keeps the bookmark row a jump target in Studio, where the Pinned group never collapses', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: true },
		});

		render(<SidebarNavSync />);

		// One row, under Pinned: the agent leaves its own section while pinned.
		expect(jumpTargetIds()).toEqual(['a']);
		expect(useUIStore.getState().bookmarksCollapsed).toBe(true);
	});

	it('gives a pinned Studio row one place, and its own place back under the unread filter', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: true },
		});
		const pinned = createMockSession({
			id: 'pinned',
			name: 'Pinned thread',
			sessionKind: 'conversation',
			projectRoot: '/repo/studio',
			bookmarked: true,
			state: 'busy',
		});
		const agent = createMockSession({ id: 'agent', name: 'Build', groupId: 'g', bookmarked: true });
		useSessionStore.setState({
			sessions: [agent, pinned],
			groups: [{ id: 'g', name: 'Core', emoji: '', collapsed: false }],
		});
		useStudioThreadsStore.setState({ projectFolders: [], collapsedProjects: {} });

		render(<SidebarNavSync />);
		const navKeys = () => [...useSidebarNavStore.getState().navIndexMap.keys()];
		expect(navKeys()).toEqual(['bookmark:agent', 'bookmark:pinned']);

		act(() => useUIStore.setState({ showUnreadAgentsOnly: true }));
		expect(navKeys()).toContain('ungrouped:pinned');
	});

	it('keeps a thread and its worktrees in the project above agents, including after collapse', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: true },
		});
		const thread = createMockSession({
			id: 'thread',
			name: 'Review the layout',
			sessionKind: 'conversation',
			projectRoot: '/repo/studio',
		});
		const branch = createMockSession({ id: 'branch', parentSessionId: thread.id });
		const agent = createMockSession({ id: 'agent', name: 'Build' });
		useSessionStore.setState({ sessions: [agent, thread, branch], groups: [] });
		useStudioThreadsStore.setState({ projectFolders: [], collapsedProjects: {} });

		render(<SidebarNavSync />);
		const navIds = () => useSidebarNavStore.getState().navSessions.map((s) => s.id);
		expect(navIds()).toEqual(['thread', 'branch', 'agent']);
		expect(jumpTargetIds()).toEqual(['thread', 'agent']);

		act(() => {
			useSessionStore.setState({
				sessions: [agent, { ...thread, worktreesExpanded: false }, branch],
			});
		});
		expect(navIds()).toEqual(['thread', 'agent']);

		act(() => {
			useStudioThreadsStore.setState({
				collapsedProjects: { [projectFolderKey('/repo/studio')]: true },
			});
		});
		expect(navIds()).toEqual(['agent']);
		expect(jumpTargetIds()).toEqual(['agent']);
	});

	it('orders Studio standalone threads by project group recency and skips collapsed projects', () => {
		useSettingsStore.setState({
			encoreFeatures: { ...useSettingsStore.getState().encoreFeatures, studio: true },
		});
		const oldThread = createMockSession({
			id: 't-old',
			name: 'Alpha thread',
			sessionKind: 'conversation',
			cwd: '/repo/alpha',
			projectRoot: '/repo/alpha',
			createdAt: 1000,
		});
		const newThread = createMockSession({
			id: 't-new',
			name: 'Zeta thread',
			sessionKind: 'conversation',
			cwd: '/repo/zeta',
			projectRoot: '/repo/zeta',
			createdAt: 5000,
		});
		const regularAgent = createMockSession({
			id: 'agent-1',
			name: 'Beta agent',
			cwd: '/repo/beta',
		});
		useSessionStore.setState({ sessions: [oldThread, newThread, regularAgent], groups: [] });
		useStudioThreadsStore.setState({ projectFolders: [], collapsedProjects: {} });

		const { rerender } = render(<SidebarNavSync />);
		// Newer project (zeta) precedes older project (alpha), both ahead of regular agents
		expect(useSidebarNavStore.getState().navSessions.map((s) => s.id)).toEqual([
			't-new',
			't-old',
			'agent-1',
		]);
		expect(jumpTargetIds()).toEqual(['t-new', 't-old', 'agent-1']);

		// Collapsing zeta removes its thread from navSessions and visibleSessions
		useStudioThreadsStore.setState({
			collapsedProjects: { [projectFolderKey('/repo/zeta')]: true },
		});
		rerender(<SidebarNavSync />);
		expect(useSidebarNavStore.getState().navSessions.map((s) => s.id)).toEqual([
			't-old',
			'agent-1',
		]);
		expect(jumpTargetIds()).toEqual(['t-old', 'agent-1']);
	});
});
