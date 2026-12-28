import { describe, expect, it } from 'vitest';
import type { AITabData } from '../../../../main/web-server/types';
import type { AITab, Session } from '../../../../renderer/types';
import { reconcileTabInventory } from '../../../../renderer/utils/tabHelpers/inventorySync';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';

const hostTab = (overrides: Partial<AITabData> = {}): AITabData => ({
	id: 'tab-1',
	agentSessionId: null,
	name: null,
	starred: false,
	inputValue: '',
	createdAt: 1,
	state: 'idle',
	hasUnread: false,
	...overrides,
});

/** An agent whose front tab is `front`, so `tab-1` is in the background by default. */
const agentWith = (tab: Partial<AITab>, overrides: Partial<Session> = {}): Session =>
	createMockSession({
		aiTabs: [createMockAITab({ id: 'tab-1', ...tab }), createMockAITab({ id: 'front' })],
		activeTabId: 'front',
		inputMode: 'ai',
		...overrides,
	});

const reconcileOne = (
	session: Session,
	host: Partial<AITabData>,
	last?: Partial<AITabData>,
	isActiveAgent = true
) =>
	reconcileTabInventory(session, [hostTab(host)], {
		lastFrame: last && [hostTab(last)],
		isActiveAgent,
	})[0];

describe('reconcileTabInventory', () => {
	describe('name and starred', () => {
		it('keeps this client edit when the desktop did not change the field', () => {
			const session = agentWith({ name: 'Mine', starred: true });
			const unchanged = { name: 'Old', starred: false };

			expect(reconcileOne(session, { ...unchanged, state: 'busy' }, unchanged)).toMatchObject({
				name: 'Mine',
				starred: true,
				state: 'busy',
			});
		});

		it('takes the desktop value when the desktop changed it', () => {
			const session = agentWith({ name: 'Mine', starred: false });

			expect(
				reconcileOne(session, { name: 'Theirs', starred: true }, { name: 'Old', starred: false })
			).toMatchObject({ name: 'Theirs', starred: true });
		});

		it('settles the two fields separately', () => {
			const session = agentWith({ name: 'Mine', starred: false });

			expect(
				reconcileOne(session, { name: 'Old', starred: true }, { name: 'Old', starred: false })
			).toMatchObject({ name: 'Mine', starred: true });
		});

		it('takes the desktop value when there is no last frame', () => {
			const session = agentWith({ name: 'Mine', starred: true });

			expect(reconcileOne(session, { name: 'Theirs', starred: false })).toMatchObject({
				name: 'Theirs',
				starred: false,
			});
		});
	});

	describe('hasUnread', () => {
		const read = { hasUnread: false };
		const unread = { hasUnread: true };

		it.each([
			['does not put back a dot this client cleared', read, unread, unread, false],
			['raises a dot the desktop has just raised', read, unread, read, true],
			['lets the desktop clear a dot', unread, read, unread, false],
			['keeps a dot both clients have', unread, unread, unread, true],
			['does not raise a dot without a last frame', read, unread, undefined, false],
			['keeps a dot both have without a last frame', unread, unread, undefined, true],
		])('%s', (_name, mine, host, last, expected) => {
			expect(reconcileOne(agentWith(mine), host, last).hasUnread).toBe(expected);
		});

		it('never raises a dot on the tab this client has in front', () => {
			const session = agentWith(read, { activeTabId: 'tab-1' });

			expect(reconcileOne(session, unread, read).hasUnread).toBe(false);
		});

		it.each([
			['keeps a held mark when the desktop still says read', unread, read, false, true],
			['keeps a held mark on the tab in front', unread, read, true, true],
			['does not raise a dot again that was cleared here while held', read, unread, false, false],
		])('%s', (_name, mine, host, inFront, expected) => {
			const session = agentWith(mine, { activeTabId: inFront ? 'tab-1' : 'front' });

			const [settled] = reconcileTabInventory(session, [hostTab(host)], {
				lastFrame: [hostTab(read)],
				isActiveAgent: true,
				heldUnreadTabIds: new Set(['tab-1']),
			});

			expect(settled.hasUnread).toBe(expected);
		});

		it.each([
			['another agent is on screen', {}, false],
			['a file is in front', { activeFileTabId: 'file-1' }, true],
			['a browser tab is in front', { activeBrowserTabId: 'browser-1' }, true],
			['a terminal is in front', { inputMode: 'terminal', activeTerminalTabId: 'term-1' }, true],
		] as const)('raises a dot on the selected tab when %s', (_name, overrides, isActiveAgent) => {
			const session = agentWith(read, {
				activeTabId: 'tab-1',
				filePreviewTabs: [{ id: 'file-1' }] as Session['filePreviewTabs'],
				browserTabs: [{ id: 'browser-1' }] as Session['browserTabs'],
				terminalTabs: [{ id: 'term-1' }] as Session['terminalTabs'],
				...overrides,
			});

			expect(reconcileOne(session, unread, read, isActiveAgent).hasUnread).toBe(true);
		});
	});

	it('passes a tab this client does not have through unchanged', () => {
		const added = hostTab({ id: 'new', name: 'New', starred: true, hasUnread: true });

		const tabs = reconcileTabInventory(agentWith({}), [added], {
			lastFrame: [],
			isActiveAgent: true,
		});

		expect(tabs).toEqual([added]);
	});

	it('does not hide a tab this client snoozed, because the desktop never heard of it', () => {
		const snoozed = createMockAITab({ id: 'tab-1' });
		const session = createMockSession({
			aiTabs: [createMockAITab({ id: 'front' })],
			activeTabId: 'front',
			snoozedTabs: [
				{ id: 'snooze-1', type: 'ai', tab: snoozed, unifiedIndex: 0, snoozedAt: 1, wakeAt: 2 },
			],
		});

		const tabs = reconcileTabInventory(session, [hostTab()], {
			lastFrame: [hostTab()],
			isActiveAgent: true,
		});

		expect(tabs.map((tab) => tab.id)).toEqual(['tab-1']);
	});
});
