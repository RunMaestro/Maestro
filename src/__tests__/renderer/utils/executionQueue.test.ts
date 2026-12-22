import { describe, it, expect } from 'vitest';
import {
	isRunnableQueueItem,
	nextRunnableQueueItem,
	hasRunnableQueueItem,
	takeNextRunnableQueueItem,
	reorderQueueItem,
	resolveQueuedItemTabName,
	hasWorkAheadOfNewMessage,
	applyQueuedItemRelease,
	getForceSendEligibility,
	getQueueBusyContext,
	getWaitingForOtherTabTitle,
	shouldOfferForceSend,
	applyQueuedItemEdit,
	toQueuedCommandItem,
	applyQueuedItemDispatchFailure,
	isSameQueuedPrompt,
	findQueuedDuplicate,
	releaseConnectionHeldQueueItems,
	hasConsultHoldForTab,
	dropConsultHold,
} from '../../../renderer/utils/executionQueue';
import type { AITab, QueuedItem, Session } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

function item(id: string, paused = false): QueuedItem {
	return { id, timestamp: 0, tabId: 'tab-1', type: 'message', text: id, paused };
}

function tabItem(id: string, tabId: string): QueuedItem {
	return { id, timestamp: 0, tabId, type: 'message', text: id };
}

describe('executionQueue helpers', () => {
	it('isRunnableQueueItem treats user and connection holds as non-runnable', () => {
		expect(isRunnableQueueItem(item('a'))).toBe(true);
		expect(isRunnableQueueItem(item('b', true))).toBe(false);
		expect(isRunnableQueueItem({ ...item('c'), waitingForConnection: true })).toBe(false);
	});

	it('releaseConnectionHeldQueueItems removes only the connection hold', () => {
		const held = { ...item('a', true), waitingForConnection: true };
		const queue = [held, item('b')];
		const released = releaseConnectionHeldQueueItems(queue);

		expect(released[0]).toEqual(item('a', true));
		expect(released[1]).toEqual(item('b'));
		expect(releaseConnectionHeldQueueItems(released)).toBe(released);
	});

	it('nextRunnableQueueItem returns the first non-paused item', () => {
		const q = [item('a', true), item('b'), item('c')];
		expect(nextRunnableQueueItem(q)?.id).toBe('b');
		expect(nextRunnableQueueItem([item('a', true)])).toBeUndefined();
		expect(nextRunnableQueueItem([])).toBeUndefined();
	});

	it('does not let later work overtake a connection-held item', () => {
		const q = [
			item('paused', true),
			{ ...item('held'), waitingForConnection: true },
			item('later'),
		];
		expect(nextRunnableQueueItem(q)).toBeUndefined();
		expect(hasRunnableQueueItem(q)).toBe(false);
		expect(takeNextRunnableQueueItem(q)).toEqual({ item: null, remaining: q });
	});

	it('hasRunnableQueueItem reflects whether any item can run', () => {
		expect(hasRunnableQueueItem([item('a', true), item('b')])).toBe(true);
		expect(hasRunnableQueueItem([item('a', true), item('b', true)])).toBe(false);
		expect(hasRunnableQueueItem([])).toBe(false);
	});

	it('takeNextRunnableQueueItem removes the first runnable item, preserving order of the rest', () => {
		const q = [item('a', true), item('b'), item('c')];
		const { item: taken, remaining } = takeNextRunnableQueueItem(q);
		expect(taken?.id).toBe('b');
		// The paused item ahead of it stays in place; 'c' keeps its order.
		expect(remaining.map((i) => i.id)).toEqual(['a', 'c']);
	});

	it('takeNextRunnableQueueItem returns null + unchanged queue when all items are paused', () => {
		const q = [item('a', true), item('b', true)];
		const { item: taken, remaining } = takeNextRunnableQueueItem(q);
		expect(taken).toBeNull();
		expect(remaining).toBe(q);
	});
});

describe('reorderQueueItem', () => {
	it('moves an item within the whole queue when no tabId is given', () => {
		const q = [item('a'), item('b'), item('c')];
		expect(reorderQueueItem(q, 0, 2).map((i) => i.id)).toEqual(['b', 'c', 'a']);
		expect(reorderQueueItem(q, 2, 0).map((i) => i.id)).toEqual(['c', 'a', 'b']);
	});

	it('returns the same queue reference for no-op or out-of-range moves', () => {
		const q = [item('a'), item('b')];
		expect(reorderQueueItem(q, 1, 1)).toBe(q);
		expect(reorderQueueItem(q, -1, 0)).toBe(q);
		expect(reorderQueueItem(q, 0, 5)).toBe(q);
	});

	it('reorders only the target tab and keeps other tabs in their absolute slots', () => {
		// Interleaved: tab-1 at slots 0 and 2, tab-2 at slot 1.
		const q = [tabItem('a', 'tab-1'), tabItem('x', 'tab-2'), tabItem('c', 'tab-1')];
		// In tab-1's filtered view [a, c], move a (0) after c (1).
		const result = reorderQueueItem(q, 0, 1, 'tab-1');
		// tab-1 items become [c, a] back in slots 0 and 2; tab-2 'x' stays at slot 1.
		expect(result.map((i) => i.id)).toEqual(['c', 'x', 'a']);
	});

	it('treats tab-scoped indices as positions within that tab only', () => {
		const q = [
			tabItem('a', 'tab-1'),
			tabItem('b', 'tab-1'),
			tabItem('x', 'tab-2'),
			tabItem('c', 'tab-1'),
		];
		// tab-1 filtered view [a, b, c]; move c (index 2) to front (index 0).
		const result = reorderQueueItem(q, 2, 0, 'tab-1');
		expect(result.map((i) => i.id)).toEqual(['c', 'a', 'x', 'b']);
	});

	it('returns the same queue reference for out-of-range tab-scoped moves', () => {
		const q = [tabItem('a', 'tab-1'), tabItem('x', 'tab-2')];
		// tab-1 has only one item, so index 1 is out of range for its view.
		expect(reorderQueueItem(q, 0, 1, 'tab-1')).toBe(q);
	});
});

describe('hasWorkAheadOfNewMessage', () => {
	it('is false for an idle agent with an empty queue', () => {
		const session = createMockSession({ aiTabs: [createMockAITab({ id: 'tab-1' })] });
		expect(hasWorkAheadOfNewMessage(session)).toBe(false);
	});

	it('is true while any tab is mid-turn, including a closed-but-thinking orphan', () => {
		const busy = createMockSession({
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
		});
		expect(hasWorkAheadOfNewMessage(busy)).toBe(true);

		// A tab closed mid-send keeps working in the background and still holds
		// the agent's order, so a new message lands behind it.
		const orphaned = createMockSession({
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			orphanedThinkingTabs: [createMockAITab({ id: 'tab-gone', state: 'busy' })],
		});
		expect(hasWorkAheadOfNewMessage(orphaned)).toBe(true);
	});

	it('counts runnable and connection-held work, but not user-paused work', () => {
		const queued = createMockSession({
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			executionQueue: [item('a')],
		});
		expect(hasWorkAheadOfNewMessage(queued)).toBe(true);

		// A paused item is invisible to dispatch, so nothing is actually ahead.
		const held = createMockSession({
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			executionQueue: [item('a', true)],
		});
		expect(hasWorkAheadOfNewMessage(held)).toBe(false);

		const connectionHeld = createMockSession({
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			executionQueue: [{ ...item('a'), waitingForConnection: true }],
		});
		expect(hasWorkAheadOfNewMessage(connectionHeld)).toBe(true);
	});

	it('is true while Auto Run is active, which never marks the agent busy', () => {
		const session = createMockSession({ aiTabs: [createMockAITab({ id: 'tab-1' })] });
		expect(hasWorkAheadOfNewMessage(session, { autoRunActive: true })).toBe(true);
	});
});

describe('applyQueuedItemRelease', () => {
	it('returns the agent to idle when the released tab was the only one working', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: 123,
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy', thinkingStartTime: 123 })],
		});

		const next = applyQueuedItemRelease(session, 'tab-1');

		expect(next.aiTabs[0].state).toBe('idle');
		expect(next.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(next.state).toBe('idle');
		expect(next.busySource).toBeUndefined();
		expect(next.thinkingStartTime).toBeUndefined();
	});

	it('keeps the agent busy when another tab is still mid-turn', () => {
		// Blanking the agent state here would strand the other tab's thinking pill.
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: 123,
			aiTabs: [
				createMockAITab({ id: 'tab-1', state: 'busy', thinkingStartTime: 123 }),
				createMockAITab({ id: 'tab-2', state: 'busy', thinkingStartTime: 456 }),
			],
		});

		const next = applyQueuedItemRelease(session, 'tab-1');

		expect(next.aiTabs[0].state).toBe('idle');
		expect(next.aiTabs[1].state).toBe('busy');
		expect(next.state).toBe('busy');
		expect(next.thinkingStartTime).toBe(123);
	});

	it('keeps the agent busy for a still-thinking orphan tab', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
			orphanedThinkingTabs: [createMockAITab({ id: 'tab-gone', state: 'busy' })],
		});

		const next = applyQueuedItemRelease(session, 'tab-1');

		expect(next.state).toBe('busy');
		expect(next.orphanedThinkingTabs?.[0].state).toBe('busy');
	});

	it('leaves the queue untouched', () => {
		const session = createMockSession({
			state: 'busy',
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
			executionQueue: [item('a'), item('b')],
		});

		expect(applyQueuedItemRelease(session, 'tab-1').executionQueue.map((i) => i.id)).toEqual([
			'a',
			'b',
		]);
	});
});

describe('resolveQueuedItemTabName', () => {
	const tab = (id: string, name?: string) => ({ id, name, state: 'idle' }) as unknown as AITab;
	const session = (tabs: AITab[], orphans: AITab[] = []) =>
		({ aiTabs: tabs, orphanedThinkingTabs: orphans }) as unknown as Session;

	it('prefers the live tab name over the snapshot taken when the item was queued', () => {
		const queued = { tabId: 'tab-1', tabName: 'New' };
		expect(resolveQueuedItemTabName(session([tab('tab-1', 'PR #1427')]), queued)).toBe('PR #1427');
	});

	it('gives two items on the same tab the same label once that tab is named', () => {
		const s = session([tab('tab-1', 'PR #1427')]);
		const first = { tabId: 'tab-1', tabName: 'New' };
		const second = { tabId: 'tab-1', tabName: 'PR #1427' };
		expect(resolveQueuedItemTabName(s, first)).toBe(resolveQueuedItemTabName(s, second));
	});

	it('falls back to an orphaned (closed but draining) tab before the snapshot', () => {
		const s = session([], [tab('tab-9', 'Draining Tab')]);
		expect(resolveQueuedItemTabName(s, { tabId: 'tab-9', tabName: 'Stale' })).toBe('Draining Tab');
	});

	it('falls back to the snapshot when the tab is gone entirely', () => {
		expect(resolveQueuedItemTabName(session([]), { tabId: 'gone', tabName: 'Old Name' })).toBe(
			'Old Name'
		);
	});
});

describe('shouldOfferForceSend', () => {
	const tab = (id: string, state: 'idle' | 'busy') => ({ id, state }) as unknown as AITab;
	const session = (tabs: AITab[]) => ({ aiTabs: tabs }) as unknown as Session;
	const queued = { id: 'q1', tabId: 'tab-1' };
	const eligibility = (tabs: AITab[], forcedParallelEnabled = true) =>
		getForceSendEligibility(session(tabs), queued, { forcedParallelEnabled });

	it('offers the control on a quiet agent, where forcing is always allowed', () => {
		const e = eligibility([tab('tab-1', 'idle')]);
		expect(e.canForce).toBe(true);
		expect(shouldOfferForceSend(e)).toBe(true);
	});

	it('offers it disabled when only the Forced Parallel setting is in the way', () => {
		// The one blocked reason the user can act on: the tooltip names a
		// setting, so the dimmed button is a signpost rather than a dead control.
		const e = eligibility([tab('tab-1', 'idle'), tab('tab-2', 'busy')], false);
		expect(e.blockedReason).toBe('needs-forced-parallel');
		expect(shouldOfferForceSend(e)).toBe(true);
	});

	it("hides it when the item's own tab is mid-turn", () => {
		// A tab runs one turn at a time, so the item is next in line by
		// definition and the wait resolves itself.
		const e = eligibility([tab('tab-1', 'busy')]);
		expect(e.blockedReason).toBe('target-tab-busy');
		expect(shouldOfferForceSend(e)).toBe(false);
	});

	it('hides it when there is no tab left to run on', () => {
		// No AI tabs at all, so there is not even an active tab to fall back to.
		const e = eligibility([]);
		expect(e.blockedReason).toBe('no-target-tab');
		expect(shouldOfferForceSend(e)).toBe(false);
	});

	it('hides it when eligibility has not been computed', () => {
		expect(shouldOfferForceSend(null)).toBe(false);
		expect(shouldOfferForceSend(undefined)).toBe(false);
	});
});

/**
 * A write-mode message waits for EVERY tab of its agent, not only its own (#2398).
 * The card must say so when another tab is the reason, or an idle tab with a
 * queued message reads as a stuck queue.
 */
describe('getWaitingForOtherTabTitle', () => {
	const tab = (id: string, state: 'idle' | 'busy', name = id) =>
		({ id, state, name }) as unknown as AITab;
	const session = (tabs: AITab[]) => ({ aiTabs: tabs }) as unknown as Session;
	const queued: QueuedItem = tabItem('q1', 'tab-1');
	const busy = (tabs: AITab[]) => getQueueBusyContext(session(tabs), queued);
	const NO_RETRY = () => false;
	const CONSULT_HOLD = {
		pending: [{ targetSessionId: 's-b', targetAgentName: 'Backend' }],
		replies: [],
	};

	it('names the other tab when the own tab is idle and another is working', () => {
		const title = getWaitingForOtherTabTitle(
			queued,
			busy([tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor')]),
			NO_RETRY
		);
		expect(title).toContain('"Refactor" is working');
	});

	it('summarizes three or more working tabs', () => {
		const title = getWaitingForOtherTabTitle(
			queued,
			busy([
				tab('tab-1', 'idle'),
				tab('tab-2', 'busy', 'A'),
				tab('tab-3', 'busy', 'B'),
				tab('tab-4', 'busy', 'C'),
			]),
			NO_RETRY
		);
		expect(title).toContain('"A" and 2 other tabs are working');
	});

	it("is null when the item's own tab is the busy one", () => {
		expect(
			getWaitingForOtherTabTitle(
				queued,
				busy([tab('tab-1', 'busy'), tab('tab-2', 'busy')]),
				NO_RETRY
			)
		).toBeNull();
	});

	it('is null when no other tab is working', () => {
		expect(getWaitingForOtherTabTitle(queued, busy([tab('tab-1', 'idle')]), NO_RETRY)).toBeNull();
	});

	it('is null when another reason already explains the wait', () => {
		const tabs = [tab('tab-1', 'idle'), tab('tab-2', 'busy')];
		for (const patch of [
			{ paused: true },
			{ waitingForConnection: true },
			{ awaitingConsult: CONSULT_HOLD },
			{ forceParallel: true },
		]) {
			expect(getWaitingForOtherTabTitle({ ...queued, ...patch }, busy(tabs), NO_RETRY)).toBeNull();
		}
	});

	it('is null when no busy context was computed', () => {
		expect(getWaitingForOtherTabTitle(queued, null, NO_RETRY)).toBeNull();
	});

	it('is null for a read-only message, which runs beside a working write tab', () => {
		const readOnly = { ...queued, readOnlyMode: true };
		expect(
			getWaitingForOtherTabTitle(
				readOnly,
				busy([tab('tab-1', 'idle'), tab('tab-2', 'busy')]),
				NO_RETRY
			)
		).toBeNull();
	});

	it('counts a closed tab that is still working as a blocker', () => {
		const closed = { ...tab('tab-2', 'busy', 'Closed'), id: 'tab-2' };
		const withOrphan = {
			aiTabs: [tab('tab-1', 'idle')],
			orphanedThinkingTabs: [closed],
		} as unknown as Session;
		const title = getWaitingForOtherTabTitle(
			queued,
			getQueueBusyContext(withOrphan, queued),
			NO_RETRY
		);
		expect(title).toContain('"Closed" is working');
	});

	it('is null for a follow-up behind its own tab consult hold, even without the flag', () => {
		// The consult hold rides on the earlier item; the follow-up carries no awaitingConsult.
		const held: QueuedItem = { ...tabItem('held', 'tab-1'), awaitingConsult: CONSULT_HOLD };
		const followUp = tabItem('q2', 'tab-1');
		const sessionWithHold = {
			aiTabs: [tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor')],
			executionQueue: [held, followUp],
		} as unknown as Session;
		expect(
			getWaitingForOtherTabTitle(followUp, getQueueBusyContext(sessionWithHold, followUp), NO_RETRY)
		).toBeNull();
	});

	it('still names the other tab for an item ahead of its own tab consult hold', () => {
		// The hold sits behind this item, so it cannot block it: the queue runs this item first.
		const followUp = tabItem('q1', 'tab-1');
		const held: QueuedItem = { ...tabItem('held', 'tab-1'), awaitingConsult: CONSULT_HOLD };
		const sessionAhead = {
			aiTabs: [tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor')],
			executionQueue: [followUp, held],
		} as unknown as Session;
		expect(
			getWaitingForOtherTabTitle(followUp, getQueueBusyContext(sessionAhead, followUp), NO_RETRY)
		).toContain('"Refactor" is working');
	});

	it('still names the other tab when the consult hold sits on a different tab', () => {
		const heldElsewhere: QueuedItem = {
			...tabItem('held', 'tab-9'),
			awaitingConsult: CONSULT_HOLD,
		};
		const followUp = tabItem('q2', 'tab-1');
		const sessionElsewhere = {
			aiTabs: [tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor')],
			executionQueue: [heldElsewhere, followUp],
		} as unknown as Session;
		expect(
			getWaitingForOtherTabTitle(
				followUp,
				getQueueBusyContext(sessionElsewhere, followUp),
				NO_RETRY
			)
		).toContain('"Refactor" is working');
	});

	it('is null for an item behind an earlier connection barrier, whose own flag is unset', () => {
		// The barrier item sits ahead in the queue; the queue selector stops there.
		const barrier: QueuedItem = { ...tabItem('barrier', 'tab-1'), waitingForConnection: true };
		const followUp = tabItem('q2', 'tab-3');
		const session = {
			aiTabs: [tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor'), tab('tab-3', 'idle')],
			executionQueue: [barrier, followUp],
		} as unknown as Session;
		expect(
			getWaitingForOtherTabTitle(followUp, getQueueBusyContext(session, followUp), NO_RETRY)
		).toBeNull();
	});

	it('still names the other tab for an item ahead of a connection barrier', () => {
		const barrier: QueuedItem = { ...tabItem('barrier', 'tab-1'), waitingForConnection: true };
		const first = tabItem('q1', 'tab-3');
		const session = {
			aiTabs: [tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor'), tab('tab-3', 'idle')],
			executionQueue: [first, barrier],
		} as unknown as Session;
		expect(
			getWaitingForOtherTabTitle(first, getQueueBusyContext(session, first), NO_RETRY)
		).toContain('"Refactor" is working');
	});

	it('treats the active tab as the target of an item whose tab closed, not as an other tab', () => {
		// Dispatch falls back to the active tab (resolveQueuedItemTarget), so a busy
		// active tab is the item's own target: it waits for its own turn, not another tab.
		const orphanedItem = tabItem('q1', 'tab-gone');
		const session = {
			aiTabs: [tab('tab-1', 'busy', 'Active'), tab('tab-2', 'idle')],
			activeTabId: 'tab-1',
			executionQueue: [orphanedItem],
		} as unknown as Session;
		const ctx = getQueueBusyContext(session, orphanedItem);
		expect(ctx.targetTabId).toBe('tab-1');
		expect(ctx.targetTabBusy).toBe(true);
		expect(ctx.otherBusyTabs).toEqual([]);
		expect(getWaitingForOtherTabTitle(orphanedItem, ctx, NO_RETRY)).toBeNull();
	});

	it('names only genuinely other tabs for an item whose tab closed onto an idle active tab', () => {
		const orphanedItem = tabItem('q1', 'tab-gone');
		const session = {
			aiTabs: [tab('tab-1', 'idle', 'Active'), tab('tab-2', 'busy', 'Refactor')],
			activeTabId: 'tab-1',
			executionQueue: [orphanedItem],
		} as unknown as Session;
		expect(
			getWaitingForOtherTabTitle(orphanedItem, getQueueBusyContext(session, orphanedItem), NO_RETRY)
		).toContain('"Refactor" is working');
	});

	it("is null when a provider retry is pending on the item's own tab", () => {
		const title = getWaitingForOtherTabTitle(
			queued,
			busy([tab('tab-1', 'idle'), tab('tab-2', 'busy')]),
			(tabId) => tabId === 'tab-1'
		);
		expect(title).toBeNull();
	});

	it('is null when a failed item at the queue head has a retry pending on another tab', () => {
		// queueIsHeldByRetry: a retry on the next runnable item's tab freezes the
		// whole queue, so a later item on an idle tab waits on that retry.
		const failedHead = tabItem('failed', 'tab-3');
		const followUp = tabItem('q2', 'tab-1');
		const session = {
			aiTabs: [tab('tab-1', 'idle'), tab('tab-2', 'busy', 'Refactor'), tab('tab-3', 'idle')],
			executionQueue: [failedHead, followUp],
		} as unknown as Session;
		const ctx = getQueueBusyContext(session, followUp);
		expect(ctx.queueHeadTabId).toBe('tab-3');
		expect(getWaitingForOtherTabTitle(followUp, ctx, (tabId) => tabId === 'tab-3')).toBeNull();
		// Once the retry settles, the other tab is the reason again.
		expect(getWaitingForOtherTabTitle(followUp, ctx, NO_RETRY)).toContain('"Refactor" is working');
	});
});

/**
 * applyQueuedItemEdit is the single write for a queued-message edit. Both save
 * paths call it - the inline chat list (App.tsx, active agent) and the
 * Execution Queue browser (useQueueHandlers, any agent by id) - because they
 * had already drifted once: one of them dropped `turnSettings`, silently
 * discarding the model and effort the user had just picked in the modal.
 */
describe('toQueuedCommandItem', () => {
	it('turns a message into the named command and drops its mention flags', () => {
		const message: QueuedItem = {
			...item('a'),
			crossAgentMention: true,
			crossAgentOnly: false,
			images: ['data:image/png;base64,A'],
		};

		const command = toQueuedCommandItem(message, {
			command: '/commit',
			commandArgs: 'the auth fix',
			description: 'Commit changes',
		});

		expect(command).toMatchObject({
			id: 'a',
			type: 'command',
			command: '/commit',
			commandArgs: 'the auth fix',
			commandDescription: 'Commit changes',
			images: ['data:image/png;base64,A'],
		});
		expect(command.text).toBeUndefined();
		expect(command.crossAgentMention).toBeUndefined();
		expect(command.crossAgentOnly).toBeUndefined();
	});
});

describe('applyQueuedItemEdit', () => {
	const patch = (over: Partial<QueuedItem['turnSettings']> | undefined = undefined) => ({
		text: 'edited',
		images: [] as string[],
		turnSettings: over ?? {},
	});

	it('writes the model/effort override onto the target item', () => {
		const queue = [item('a'), item('b')];

		const next = applyQueuedItemEdit(queue, 'a', {
			text: 'edited',
			images: [],
			turnSettings: { model: 'opus', effort: 'ultrathink' },
		});

		expect(next[0].text).toBe('edited');
		expect(next[0].turnSettings).toEqual({ model: 'opus', effort: 'ultrathink' });
	});

	it('leaves every other item untouched', () => {
		const queue = [item('a'), item('b')];

		const next = applyQueuedItemEdit(queue, 'a', patch({ model: 'opus' }));

		expect(next[1]).toBe(queue[1]);
		expect(next[1].text).toBe('b');
	});

	it('assigns turnSettings rather than merging, so a cleared picker clears', () => {
		const queue = [{ ...item('a'), turnSettings: { model: 'opus', effort: 'ultrathink' } }];

		// User cleared the model back to "Default" but kept the effort.
		const next = applyQueuedItemEdit(queue, 'a', patch({ effort: 'ultrathink' }));

		expect(next[0].turnSettings).toEqual({ effort: 'ultrathink' });
		expect(next[0].turnSettings?.model).toBeUndefined();
	});

	it('preserves queue order and length', () => {
		const queue = [item('a'), item('b'), item('c')];

		const next = applyQueuedItemEdit(queue, 'b', patch({ model: 'opus' }));

		expect(next.map((i) => i.id)).toEqual(['a', 'b', 'c']);
	});

	it('is a no-op when the id is not in the queue', () => {
		const queue = [item('a')];

		const next = applyQueuedItemEdit(queue, 'missing', patch({ model: 'opus' }));

		expect(next[0]).toBe(queue[0]);
	});

	it('does not disturb an item paused state', () => {
		const queue = [item('a', /* paused */ true)];

		const next = applyQueuedItemEdit(queue, 'a', patch({ model: 'opus' }));

		expect(next[0].paused).toBe(true);
	});

	// The user replaced a queued message with `/commit` and it drained as the
	// literal text, which the provider refused as an unknown command.
	it('turns a message edited into a slash command into that command', () => {
		const queue = [{ ...item('a'), crossAgentMention: true, crossAgentOnly: true }];

		const next = applyQueuedItemEdit(
			queue,
			'a',
			{ text: '/commit', images: [], turnSettings: { model: 'opus' } },
			{ crossAgentMention: false, crossAgentOnly: false },
			{ command: '/commit', commandArgs: '', description: 'Commit and push' }
		);

		expect(next[0]).toMatchObject({
			id: 'a',
			type: 'command',
			command: '/commit',
			commandArgs: '',
			commandDescription: 'Commit and push',
			turnSettings: { model: 'opus' },
		});
		expect(next[0].text).toBeUndefined();
		expect(next[0].crossAgentMention).toBeUndefined();
		expect(next[0].crossAgentOnly).toBeUndefined();
	});

	it('keeps the item a message when no slash command is passed', () => {
		const next = applyQueuedItemEdit([item('a')], 'a', patch());

		expect(next[0].type).toBe('message');
		expect(next[0].command).toBeUndefined();
	});
});

// ============================================================================
// applyQueuedItemDispatchFailure
// ============================================================================

describe('applyQueuedItemDispatchFailure', () => {
	function sessionWithCard(overrides: Partial<Session> = {}): Session {
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			thinkingStartTime: 111,
			logs: [
				{ id: 'log-old', timestamp: 1, source: 'user', text: 'send this' },
				{ id: 'log-card', timestamp: 2, source: 'user', text: 'send this', queuedItemId: 'q1' },
			],
		});
		return createMockSession({
			id: 's1',
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: 111,
			aiTabs: [tab],
			activeTabId: 'tab-1',
			executionQueue: [],
			...overrides,
		} as Partial<Session>);
	}

	const failed: QueuedItem = {
		id: 'q1',
		timestamp: 0,
		tabId: 'tab-1',
		type: 'message',
		text: 'send this',
	};

	it('releases the tab, removes only the card this dispatch wrote, and re-queues at the head', () => {
		const later: QueuedItem = { ...failed, id: 'q2', text: 'later' };
		const next = applyQueuedItemDispatchFailure(
			sessionWithCard({ executionQueue: [later] }),
			failed,
			{
				hold: false,
			}
		);

		expect(next.aiTabs[0].state).toBe('idle');
		expect(next.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(next.state).toBe('idle');
		// The identical message the user really did send earlier survives; only the
		// stamped card for this failed dispatch goes.
		expect(next.aiTabs[0].logs.map((l) => l.id)).toEqual(['log-old']);
		// Head of the queue, so it keeps its place ahead of everything behind it.
		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1', 'q2']);
		expect(next.executionQueue[0].paused).toBeFalsy();
	});

	it('holds the item when the failure is not a transient collision', () => {
		const next = applyQueuedItemDispatchFailure(sessionWithCard(), failed, { hold: true });

		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1']);
		// Preserved and visible, but it cannot spin the queue against a wall that
		// would refuse it identically on the next tick.
		expect(next.executionQueue[0].paused).toBe(true);
	});

	it('is idempotent when the item is already back in the queue', () => {
		// `retryStore.holdFailedItemInQueue` parks the failed turn in the queue for
		// the life of an outage. A second copy would double-send the prompt.
		const held = sessionWithCard({ executionQueue: [failed] });

		const next = applyQueuedItemDispatchFailure(held, failed, { hold: false });

		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1']);
	});

	it('leaves the agent busy when another tab is still running its own turn', () => {
		const base = sessionWithCard();
		const withOther = {
			...base,
			aiTabs: [...base.aiTabs, createMockAITab({ id: 'tab-2', state: 'busy' })],
		} as Session;

		const next = applyQueuedItemDispatchFailure(withOther, failed, { hold: false });

		expect(next.aiTabs.find((t) => t.id === 'tab-1')!.state).toBe('idle');
		expect(next.aiTabs.find((t) => t.id === 'tab-2')!.state).toBe('busy');
		expect(next.state).toBe('busy');
	});

	it('strips the card from a closed-but-still-draining orphan tab', () => {
		const orphan = createMockAITab({
			id: 'tab-9',
			state: 'busy',
			logs: [{ id: 'log-card', timestamp: 2, source: 'user', text: 'x', queuedItemId: 'q1' }],
		});
		const base = createMockSession({
			id: 's1',
			state: 'busy',
			aiTabs: [createMockAITab({ id: 'tab-1' })],
			activeTabId: 'tab-1',
			executionQueue: [],
			orphanedThinkingTabs: [orphan],
		} as Partial<Session>);

		const next = applyQueuedItemDispatchFailure(
			base,
			{ ...failed, tabId: 'tab-9' },
			{
				hold: false,
			}
		);

		expect(next.orphanedThinkingTabs![0].logs).toHaveLength(0);
		expect(next.orphanedThinkingTabs![0].state).toBe('idle');
	});
});

// The re-authentication resume replays a snapshotted prompt. If the user
// already re-sent that prompt by hand (which is what they do when the failed
// turn is invisible), running both spends two turns on one question.
describe('isSameQueuedPrompt', () => {
	const base: QueuedItem = { id: 'a', timestamp: 0, tabId: 'tab-1', type: 'message', text: 'hi' };

	it('matches the same ask under a different id', () => {
		expect(isSameQueuedPrompt(base, { ...base, id: 'b', timestamp: 999 })).toBe(true);
	});

	it('ignores leading and trailing whitespace', () => {
		expect(isSameQueuedPrompt(base, { ...base, id: 'b', text: '  hi\n' })).toBe(true);
	});

	it('does not match a different tab', () => {
		expect(isSameQueuedPrompt(base, { ...base, id: 'b', tabId: 'tab-2' })).toBe(false);
	});

	it('does not match different text', () => {
		expect(isSameQueuedPrompt(base, { ...base, id: 'b', text: 'something else' })).toBe(false);
	});

	it('does not match when one carries attachments', () => {
		expect(isSameQueuedPrompt(base, { ...base, id: 'b', images: ['img'] })).toBe(false);
	});

	it('distinguishes slash commands by name and arguments', () => {
		const cmd: QueuedItem = {
			id: 'a',
			timestamp: 0,
			tabId: 'tab-1',
			type: 'command',
			command: '/x',
		};
		expect(isSameQueuedPrompt(cmd, { ...cmd, id: 'b' })).toBe(true);
		expect(isSameQueuedPrompt(cmd, { ...cmd, id: 'b', command: '/y' })).toBe(false);
		expect(isSameQueuedPrompt(cmd, { ...cmd, id: 'b', commandArgs: 'now' })).toBe(false);
	});

	it('findQueuedDuplicate locates the user copy in the queue', () => {
		const queue = [tabItem('other', 'tab-2'), { ...base, id: 'user-copy' }];
		expect(findQueuedDuplicate({ executionQueue: queue }, base)?.id).toBe('user-copy');
		expect(findQueuedDuplicate({ executionQueue: [] }, base)).toBeUndefined();
	});
});

/**
 * A consult hold is a barrier for ONE tab: the turn that @mentioned another
 * agent is not finished until the reply lands, so nothing queued for that tab
 * may run ahead of it - while other tabs carry on.
 */
describe('consult hold', () => {
	const held = (tabId: string): QueuedItem => ({
		id: `hold-${tabId}`,
		timestamp: 0,
		tabId,
		type: 'message',
		text: 'Waiting',
		awaitingConsult: {
			pending: [{ targetSessionId: 's-b', targetAgentName: 'Backend' }],
			replies: [],
		},
	});

	it('is not runnable while it waits', () => {
		expect(isRunnableQueueItem(held('tab-1'))).toBe(false);
	});

	it('blocks later items for its own tab but not for other tabs', () => {
		const queue = [held('tab-1'), tabItem('same', 'tab-1'), tabItem('other', 'tab-2')];

		expect(nextRunnableQueueItem(queue)?.id).toBe('other');
		const { item: taken, remaining } = takeNextRunnableQueueItem(queue);
		expect(taken?.id).toBe('other');
		expect(remaining.map((i) => i.id)).toEqual(['hold-tab-1', 'same']);
	});

	it('leaves nothing runnable when only its own tab has work', () => {
		const queue = [held('tab-1'), tabItem('same', 'tab-1')];
		expect(hasRunnableQueueItem(queue)).toBe(false);
		expect(takeNextRunnableQueueItem(queue)).toEqual({ item: null, remaining: queue });
	});

	it('counts as work ahead of a new message', () => {
		const session = createMockSession({ aiTabs: [], executionQueue: [held('tab-1')] });
		expect(hasWorkAheadOfNewMessage(session)).toBe(true);
	});

	it('is found per tab', () => {
		const queue = [held('tab-1')];
		expect(hasConsultHoldForTab(queue, 'tab-1')).toBe(true);
		expect(hasConsultHoldForTab(queue, 'tab-2')).toBe(false);
		expect(hasConsultHoldForTab(queue, undefined)).toBe(false);
	});

	it('drops only its own tab, and returns the same queue when absent', () => {
		const other = tabItem('other', 'tab-1');
		const queue = [held('tab-1'), held('tab-2'), other];
		expect(dropConsultHold(queue, 'tab-1').map((i) => i.id)).toEqual(['hold-tab-2', 'other']);
		const plain = [other];
		expect(dropConsultHold(plain, 'tab-1')).toBe(plain);
	});

	it('cannot be force sent: it has nothing to send until the reply lands', () => {
		const session = { aiTabs: [{ id: 'tab-1', state: 'idle' }] } as unknown as Session;
		const e = getForceSendEligibility(session, held('tab-1'), { forcedParallelEnabled: true });
		expect(e.blockedReason).toBe('awaiting-consult');
		expect(e.canForce).toBe(false);
		expect(shouldOfferForceSend(e)).toBe(false);
	});

	it('is dropped when the turn that placed it fails to dispatch', () => {
		// The restored item places a fresh hold when it dispatches again; the old
		// one would otherwise deliver a continuation for a turn that never ran.
		const failedMention: QueuedItem = {
			id: 'q1',
			timestamp: 0,
			tabId: 'tab-1',
			type: 'message',
			text: 'ask @Backend',
			crossAgentMention: true,
		};
		const session = createMockSession({
			id: 's1',
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
			activeTabId: 'tab-1',
			executionQueue: [held('tab-1')],
		} as Partial<Session>);

		const recovered = applyQueuedItemDispatchFailure(session, failedMention, { hold: false });

		expect(recovered.executionQueue.map((i) => i.id)).toEqual(['q1']);
	});
});
