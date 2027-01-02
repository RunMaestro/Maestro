/**
 * The starred list is rebuilt only when its signature changes. The signature is
 * cached per agent and per tab object, so these cover both directions: a change
 * the list shows must reach it, and a change it does not show must not.
 */

import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useStarredItems } from '../../../renderer/hooks/session/useStarredItems';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { AITab, Session } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import { resetAllStores } from '../../helpers/resetStores';

describe('useStarredItems', () => {
	const tab = createMockAITab({ id: 'starred-tab', name: 'First', starred: true });
	const agent = createMockSession({
		id: 'agent',
		name: 'Agent',
		aiTabs: [tab],
		activeTabId: tab.id,
	});
	const put = (next: Session) => act(() => useSessionStore.setState({ sessions: [next] }));
	const withTab = (patch: Partial<AITab>): Session => ({
		...agent,
		aiTabs: [{ ...tab, ...patch }],
	});

	beforeEach(() => {
		resetAllStores();
		useSettingsStore.setState({ showStarredSessionsSection: true });
		useSessionStore.setState({ sessions: [agent], activeSessionId: agent.id });
	});

	it('follows a replaced tab or agent, and ignores a change it does not show', async () => {
		const { result, unmount } = renderHook(() => useStarredItems({}));
		const rows = () => result.current.starredItems;
		// Let the named-session read from disk land before comparing references.
		await act(async () => {});
		expect(rows()).toEqual([
			expect.objectContaining({ tabId: tab.id, displayName: 'First', hasUnread: false }),
		]);

		const before = rows();
		put(withTab({ logs: [{ id: 'log', timestamp: 1, source: 'ai', text: 'streamed' }] }));
		expect(rows()).toBe(before);

		put(withTab({ name: 'Second', hasUnread: true }));
		expect(rows()).toEqual([expect.objectContaining({ displayName: 'Second', hasUnread: true })]);

		put({ ...withTab({ name: 'Second' }), name: 'Renamed' });
		expect(rows()).toEqual([expect.objectContaining({ agentName: 'Renamed' })]);

		put(withTab({ starred: false }));
		expect(rows()).toEqual([]);
		unmount();
	});
});
