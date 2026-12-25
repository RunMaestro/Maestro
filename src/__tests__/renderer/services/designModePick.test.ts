/**
 * Which AI tab a Design Mode pick goes to: the pick card's "To" default, a tab
 * opened for the pick, and a tab that is not there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: vi.fn(),
}));

import {
	deliverDesignPick,
	designPickTargets,
	queueDesignPick,
	type DesignPickDelivery,
} from '../../../renderer/services/designModePick';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { NEW_AI_TAB } from '../../../shared/aiTabTarget';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const agent = () => useSessionStore.getState().sessions.find((s) => s.id === 'agent-1')!;

function pick(targetTabId?: string): DesignPickDelivery {
	return {
		sessionId: 'agent-1',
		browserTabId: 'browser-1',
		region: {
			url: 'https://example.com/',
			rect: { x: 0, y: 0, width: 200, height: 100 },
			viewport: { width: 1200, height: 800 },
			elements: [],
			elementsTruncated: false,
		},
		screenshot: null,
		note: 'Tighten this.',
		reveal: false,
		targetTabId,
	};
}

beforeEach(() => {
	vi.mocked(notifyToast).mockClear();
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'agent-1',
				aiTabs: [createMockAITab({ id: 'tab-a' })],
				unifiedTabOrder: [{ type: 'ai', id: 'tab-a' }],
				activeTabId: 'tab-a',
				executionQueue: [],
			}),
		],
		activeSessionId: 'agent-1',
	});
});

describe('Design Mode pick target', () => {
	it('opens a tab for the pick without moving the view, and leaves the open one alone', async () => {
		const delivered = await deliverDesignPick(pick(NEW_AI_TAB));

		expect(agent().aiTabs).toHaveLength(2);
		expect(delivered?.aiTabId).not.toBe('tab-a');
		const landed = agent().aiTabs.find((tab) => tab.id === delivered?.aiTabId);
		expect(landed?.stagedDesignPicks).toHaveLength(1);
		expect(agent().aiTabs[0].stagedDesignPicks ?? []).toHaveLength(0);
		expect(agent().activeTabId).toBe('tab-a');
	});

	it('queues into a new tab, then into that same tab when it is named', async () => {
		const first = await queueDesignPick(pick(NEW_AI_TAB));
		const second = await queueDesignPick(pick(first!.aiTabId));

		expect(second?.aiTabId).toBe(first?.aiTabId);
		expect(agent().aiTabs).toHaveLength(2);
		expect(agent().executionQueue.map((item) => item.tabId)).toEqual([
			first?.aiTabId,
			first?.aiTabId,
		]);
	});

	it('starts on New Tab, or on the active tab while picks wait in its composer', async () => {
		expect(designPickTargets(agent())).toMatchObject({
			activeTabId: 'tab-a',
			defaultTabId: NEW_AI_TAB,
		});

		await deliverDesignPick(pick('tab-a'));

		expect(designPickTargets(agent()).defaultTabId).toBe('tab-a');
	});

	it('goes nowhere else when the named tab is gone', async () => {
		expect(await deliverDesignPick(pick('closed'))).toBeNull();
		expect(agent().aiTabs).toHaveLength(1);
		expect(agent().aiTabs[0].stagedDesignPicks ?? []).toHaveLength(0);
		expect(notifyToast).toHaveBeenCalled();
	});
});
