/** #2462: with Live Mode off, main sends the tab inventory when a write of the agents changes it. */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	broadcastStoredTabChanges,
	type StoredTabAgent,
} from '../../../main/web-server/stored-tab-broadcast';

const agent = (id: string, extra: Partial<StoredTabAgent> = {}): StoredTabAgent => ({
	id,
	activeTabId: 't1',
	aiTabs: [{ id: 't1', name: 'One' }],
	...extra,
});

describe('broadcastStoredTabChanges', () => {
	const broadcastStoredTabs = vi.fn();
	const server = (live = false, clients = true) => ({
		isLanAccessible: () => live,
		hasNonBridgeClients: () => clients,
		broadcastStoredTabs,
	});
	const sentIds = () => broadcastStoredTabs.mock.calls.map(([ids]) => [...ids]);

	beforeEach(() => broadcastStoredTabs.mockReset());

	it.each([
		['a new tab', { aiTabs: [{ id: 't1', name: 'One' }, { id: 't2' }] }],
		['a closed tab', { aiTabs: [] }],
		['a rename', { aiTabs: [{ id: 't1', name: 'Two' }] }],
		['a star', { aiTabs: [{ id: 't1', name: 'One', starred: true }] }],
		['another active tab', { activeTabId: 't2' }],
	])('sends only the agent with %s', (_label, change) => {
		broadcastStoredTabChanges(
			server(),
			[agent('a1'), agent('a2')],
			[agent('a1', change), agent('a2')]
		);
		expect(sentIds()).toEqual([['a1']]);
	});

	it('sends the tabs of an agent the write added', () => {
		broadcastStoredTabChanges(server(), [], [agent('a1')]);
		expect(sentIds()).toEqual([['a1']]);
	});

	it('compares a stored tab that has no id, which a bridge client can write', () => {
		const noId = (name: string) =>
			agent('a1', { aiTabs: [{ name }] as unknown as StoredTabAgent['aiTabs'] });
		broadcastStoredTabChanges(server(), [noId('One')], [noId('Two')]);
		expect(sentIds()).toEqual([['a1']]);
	});

	it('stays silent on a change the tab list does not draw', () => {
		const typed = { aiTabs: [{ id: 't1', name: 'One', starred: false, inputValue: 'draft' }] };
		broadcastStoredTabChanges(server(), [agent('a1')], [agent('a1', typed)]);
		expect(broadcastStoredTabs).not.toHaveBeenCalled();
	});

	it.each([
		['Live Mode is on, when the renderer sends it', server(true)],
		['no client reads it', server(false, false)],
		['there is no server', null],
	])('stays silent while %s', (_label, target) => {
		broadcastStoredTabChanges(target, [agent('a1')], [agent('a1', { aiTabs: [] })]);
		expect(broadcastStoredTabs).not.toHaveBeenCalled();
	});
});
