import { describe, it, expect } from 'vitest';
import { computeSortedSessions } from '../../../renderer/hooks/session/computeSortedSessions';
import { createMockSession } from '../../helpers';

describe('computeSortedSessions - unread filter jump-badge visibility', () => {
	it('keeps an errored agent in visibleSessions under the unread filter', () => {
		const errored = createMockSession({ id: 'e1', name: 'Errored', state: 'error' });
		const idle = createMockSession({ id: 'i1', name: 'Idle' });

		const { visibleSessions } = computeSortedSessions({
			sessions: [errored, idle],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
		});

		const names = visibleSessions.map((s) => s.name);
		expect(names).toContain('Errored');
		expect(names).not.toContain('Idle');
	});

	it('keeps a parent visible when one of its worktree children is errored', () => {
		const parent = createMockSession({ id: 'p1', name: 'Parent' });
		const child = createMockSession({
			id: 'c1',
			name: 'Worktree Child',
			parentSessionId: 'p1',
			state: 'error',
		});

		const { visibleSessions } = computeSortedSessions({
			sessions: [parent, child],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
		});

		expect(visibleSessions.map((s) => s.name)).toContain('Parent');
	});

	it('excludes idle agents with no unread/errored children under the unread filter', () => {
		const idle = createMockSession({ id: 'a1', name: 'Idle Alone' });

		const { visibleSessions } = computeSortedSessions({
			sessions: [idle],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
		});

		expect(visibleSessions.map((s) => s.name)).not.toContain('Idle Alone');
	});

	it('keeps an auto-running (batch) agent in visibleSessions under the unread filter', () => {
		const batch = createMockSession({ id: 'b1', name: 'AutoRunning' });
		const idle = createMockSession({ id: 'i1', name: 'Idle' });

		const { visibleSessions } = computeSortedSessions({
			sessions: [batch, idle],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
			activeBatchSessionIds: ['b1'],
		});

		const names = visibleSessions.map((s) => s.name);
		expect(names).toContain('AutoRunning');
		expect(names).not.toContain('Idle');
	});

	it('keeps a stuck (outage) agent in visibleSessions under the unread filter', () => {
		const stuck = createMockSession({ id: 's1', name: 'Stuck' });
		const idle = createMockSession({ id: 'i1', name: 'Idle' });

		const { visibleSessions } = computeSortedSessions({
			sessions: [stuck, idle],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
			stuckOutageSessionIds: ['s1'],
		});

		const names = visibleSessions.map((s) => s.name);
		expect(names).toContain('Stuck');
		expect(names).not.toContain('Idle');
	});

	it('keeps a parent visible when a worktree child is auto-running a batch', () => {
		const parent = createMockSession({ id: 'p1', name: 'Parent' });
		const child = createMockSession({ id: 'c1', name: 'Child', parentSessionId: 'p1' });

		const { visibleSessions } = computeSortedSessions({
			sessions: [parent, child],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
			activeBatchSessionIds: ['c1'],
		});

		expect(visibleSessions.map((s) => s.name)).toContain('Parent');
	});

	it('keeps a parent visible when a worktree child is stuck in an outage', () => {
		const parent = createMockSession({ id: 'p1', name: 'Parent' });
		const child = createMockSession({ id: 'c1', name: 'Child', parentSessionId: 'p1' });

		const { visibleSessions } = computeSortedSessions({
			sessions: [parent, child],
			groups: [],
			bookmarksCollapsed: false,
			showUnreadAgentsOnly: true,
			stuckOutageSessionIds: ['c1'],
		});

		expect(visibleSessions.map((s) => s.name)).toContain('Parent');
	});

	it('gives no jump slot to the Bookmarks section the filter hides', () => {
		const agent = createMockSession({ id: 'b1', name: 'Marked', bookmarked: true, state: 'busy' });
		const input = { sessions: [agent], groups: [], bookmarksCollapsed: false };

		expect(computeSortedSessions(input).visibleSessions).toHaveLength(2);
		expect(
			computeSortedSessions({ ...input, showUnreadAgentsOnly: true }).visibleSessions
		).toHaveLength(1);
	});

	it('gives collapsed worktree children a nav row only while the filter forces them open', () => {
		const parent = createMockSession({ id: 'p1', name: 'Parent', worktreesExpanded: false });
		const child = createMockSession({ id: 'c1', name: 'Child', parentSessionId: 'p1' });
		const input = { sessions: [parent, child], groups: [], bookmarksCollapsed: false };

		expect(computeSortedSessions(input).navSessions.map((s) => s.id)).toEqual(['p1']);
		expect(
			computeSortedSessions({ ...input, showUnreadAgentsOnly: true }).navSessions.map((s) => s.id)
		).toEqual(['p1', 'c1']);
	});
});
