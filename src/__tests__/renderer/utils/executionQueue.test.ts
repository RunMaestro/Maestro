import { describe, it, expect } from 'vitest';
import {
	isRunnableQueueItem,
	nextRunnableQueueItem,
	nextQueueDrainItem,
	hasRunnableQueueItem,
	takeNextRunnableQueueItem,
	reorderQueueItem,
	resolveQueuedItemTabName,
	hasWorkAheadOfNewMessage,
	applyQueuedItemRelease,
	getForceSendEligibility,
	getForceSendTitle,
	getQueueBusyContext,
	getWaitingForOtherTabTitle,
	shouldOfferForceSend,
	describeSteerBlocked,
	getSteerEligibility,
	shouldOfferSteer,
	getSteerTitle,
	applyQueuedItemEdit,
	toQueuedCommandItem,
	applyQueuedItemDispatchFailure,
	isSameQueuedPrompt,
	findQueuedDuplicate,
	releaseConnectionHeldQueueItems,
	hasConsultHoldForTab,
	dropConsultHold,
	findQueuedMergeTarget,
	mergeQueuedItemIntoPrevious,
	applyReplayDispatch,
	releaseTranslationHolds,
} from '../../../renderer/utils/executionQueue';
import { mergeSessionPersistenceChanges } from '../../../shared/sessionPersistenceMerge';
import type { AITab, QueuedItem, Session } from '../../../renderer/types';
import { AGENT_MODES, agentModeFields } from '../../helpers';
import { createMockSession, createModeSession } from '../../helpers/mockSession';
import { joinMergedQueueImages } from '../../../shared/maestro-lib/turns/queue';
import { createMockAITab } from '../../helpers/mockTab';

function item(id: string, paused = false): QueuedItem {
	return { id, timestamp: 0, tabId: 'tab-1', type: 'message', text: id, paused };
}

function tabItem(id: string, tabId: string): QueuedItem {
	return { id, timestamp: 0, tabId, type: 'message', text: id };
}

describe('queued images in every mode (M2)', () => {
	const PNG = 'data:image/png;base64,iVBORw0KGgo=';
	const JPEG = 'data:image/jpeg;base64,/9j/4AAQ';

	// A local or SSH agent's queue lives in this desktop; a hosted agent's lives on its host, which
	// merges with the same `joinMergedQueueImages` rule. The merged card carries the same images.
	it.each(AGENT_MODES)('%s: a merge keeps the upper images, then the lower ones', (mode) => {
		const session = createModeSession(mode, {
			executionQueue: [
				{ ...item('upper'), images: [PNG] },
				{ ...item('lower'), images: [JPEG] },
			],
		});
		const merged =
			mode === 'hosted'
				? joinMergedQueueImages(session.executionQueue[0].images, session.executionQueue[1].images)
				: mergeQueuedItemIntoPrevious(session.executionQueue, 'lower')!.queue[0].images;
		expect(merged).toEqual([PNG, JPEG]);
		expect(joinMergedQueueImages(undefined, [])).toBeUndefined();
	});
});

describe('executionQueue helpers', () => {
	it('an isHeld item blocks only its own tab, keeping each tab in order', () => {
		const heldHead = tabItem('a1', 'tab-a');
		const behindHeld = tabItem('a2', 'tab-a');
		const otherTab = tabItem('b1', 'tab-b');
		const queue = [heldHead, otherTab, behindHeld];
		const isHeld = (candidate: QueuedItem) => candidate.id === 'a1';
		expect(nextRunnableQueueItem(queue, isHeld)).toBe(otherTab);
		expect(nextQueueDrainItem(queue, isHeld)).toBe(otherTab);
		expect(takeNextRunnableQueueItem(queue, isHeld)).toEqual({
			item: otherTab,
			remaining: [heldHead, behindHeld],
		});
		// a2 never jumps its held head, even with tab-b drained.
		expect(nextRunnableQueueItem([heldHead, behindHeld], isHeld)).toBeUndefined();
		// Without a predicate the walk is unchanged.
		expect(nextRunnableQueueItem(queue)).toBe(heldHead);
	});

	it('holds admission work and later work on the same tab while other tabs proceed', () => {
		const held = { ...tabItem('held', 'tab-1'), pendingAdmissionId: 'dispatch-1' };
		const sameTab = tabItem('same', 'tab-1');
		const otherTab = tabItem('other', 'tab-2');
		const queue = [held, sameTab, otherTab];
		expect(isRunnableQueueItem(held)).toBe(false);
		expect(nextRunnableQueueItem(queue)).toBe(otherTab);
		expect(takeNextRunnableQueueItem(queue)).toEqual({
			item: otherTab,
			remaining: [held, sameTab],
		});
		expect(hasWorkAheadOfNewMessage(createMockSession({ executionQueue: [held] }))).toBe(true);
		expect(releaseConnectionHeldQueueItems([held])[0]).toEqual(held);
	});

	it('prevents editing or merging either side of a pending admission', () => {
		const first = item('first');
		const held = { ...item('held'), pendingAdmissionId: 'dispatch-1' };
		const last = item('last');
		expect(mergeQueuedItemIntoPrevious([first, held], held.id)).toBeNull();
		expect(mergeQueuedItemIntoPrevious([held, last], last.id)).toBeNull();
		expect(applyQueuedItemEdit([held], held.id, { text: 'changed' })[0]).toEqual(held);
	});

	it('disables force send and steering for pending admission independently of user pause', () => {
		const held = { ...item('held'), pendingAdmissionId: 'dispatch-1' };
		const session = createMockSession({
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
		});
		const force = getForceSendEligibility(session, held, { forcedParallelEnabled: true });
		expect(force).toMatchObject({ canForce: false, blockedReason: 'pending-admission' });
		expect(shouldOfferForceSend(force)).toBe(false);
		expect(getSteerEligibility(session, held)).toEqual({
			canSteer: false,
			blockedReason: 'pending-admission',
		});
	});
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

describe('mergeQueuedItemIntoPrevious', () => {
	it.each([
		['user', 'user', 'user'],
		['user', 'auto', 'auto'],
		['user', undefined, undefined],
		['auto', 'user', 'auto'],
		[undefined, 'user', undefined],
	] as const)('keeps merged provenance conservative for %s + %s', (first, second, expected) => {
		const result = mergeQueuedItemIntoPrevious(
			[msg('a', { querySource: first }), msg('b', { querySource: second })],
			'b'
		);
		expect(result?.queue[0].querySource).toBe(expected);
	});

	const msg = (id: string, overrides: Partial<QueuedItem> = {}): QueuedItem => ({
		id,
		timestamp: 0,
		tabId: 'tab-1',
		type: 'message',
		text: `text ${id}`,
		...overrides,
	});

	it.each([
		[true, true, true],
		[true, undefined, undefined],
		[undefined, true, undefined],
	])('reads as Auto Drive only when both halves are: %s + %s', (first, second, expected) => {
		const result = mergeQueuedItemIntoPrevious(
			[msg('a', { autoDrive: first }), msg('b', { autoDrive: second })],
			'b'
		);
		expect(result?.queue[0].autoDrive).toBe(expected);
	});

	it('appends the text and images to the item above and keeps its id, place and settings', () => {
		const q = [
			msg('a', { images: ['img-a'], paused: true, turnSettings: { model: 'opus' } }),
			msg('b', { images: ['img-b'], turnSettings: { model: 'haiku' } }),
			msg('c'),
		];
		const result = mergeQueuedItemIntoPrevious(q, 'b');
		expect(result?.targetId).toBe('a');
		expect(result?.queue.map((i) => i.id)).toEqual(['a', 'c']);
		expect(result?.queue[0]).toMatchObject({
			text: 'text a\n\ntext b',
			images: ['img-a', 'img-b'],
			paused: true,
			turnSettings: { model: 'opus' },
		});
	});

	it('separates the two with exactly one blank line, whatever whitespace they carried', () => {
		const q = [msg('a', { text: 'first\n\n\n  ' }), msg('b', { text: '\n\n  second' })];
		expect(mergeQueuedItemIntoPrevious(q, 'b')?.queue[0].text).toBe('first\n\n  second');
	});

	it('merges into the previous item for the SAME tab, skipping other tabs', () => {
		const q = [msg('a'), msg('x', { tabId: 'tab-2' }), msg('b')];
		expect(findQueuedMergeTarget(q, 'b')?.id).toBe('a');
		expect(mergeQueuedItemIntoPrevious(q, 'b')?.queue.map((i) => i.id)).toEqual(['a', 'x']);
	});

	it('keeps an @mention from either message so dispatch re-plans the consult', () => {
		const q = [msg('a'), msg('b', { crossAgentMention: true })];
		expect(mergeQueuedItemIntoPrevious(q, 'b')?.queue[0].crossAgentMention).toBe(true);
	});

	it('keeps a picked mention routing, preferring the earlier message', () => {
		expect(
			mergeQueuedItemIntoPrevious([msg('a'), msg('b', { mentionRouting: 'handoff' })], 'b')
				?.queue[0].mentionRouting
		).toBe('handoff');
		expect(
			mergeQueuedItemIntoPrevious(
				[msg('a', { mentionRouting: 'parallel' }), msg('b', { mentionRouting: 'handoff' })],
				'b'
			)?.queue[0].mentionRouting
		).toBe('parallel');
	});

	it('refuses the first item, commands, leading-mention messages, and consult holds', () => {
		expect(mergeQueuedItemIntoPrevious([msg('a'), msg('b')], 'a')).toBeNull();
		expect(mergeQueuedItemIntoPrevious([msg('a', { type: 'command' }), msg('b')], 'b')).toBeNull();
		expect(mergeQueuedItemIntoPrevious([msg('a'), msg('b', { type: 'command' })], 'b')).toBeNull();
		expect(
			mergeQueuedItemIntoPrevious([msg('a'), msg('b', { crossAgentOnly: true })], 'b')
		).toBeNull();
		expect(
			mergeQueuedItemIntoPrevious(
				[msg('a', { awaitingConsult: {} as QueuedItem['awaitingConsult'] }), msg('b')],
				'b'
			)
		).toBeNull();
		expect(mergeQueuedItemIntoPrevious([msg('a'), msg('x', { tabId: 'tab-2' })], 'x')).toBeNull();
		expect(mergeQueuedItemIntoPrevious([msg('a')], 'missing')).toBeNull();
	});
});

describe('reorderQueueItem', () => {
	it('keeps admission holds and same-tab work in order in both queue views', () => {
		const held = { ...tabItem('held', 'tab-1'), pendingAdmissionId: 'dispatch-1' };
		const q = [
			tabItem('before', 'tab-1'),
			held,
			tabItem('other', 'tab-2'),
			tabItem('after', 'tab-1'),
		];
		expect(reorderQueueItem(q, 1, 3)).toBe(q);
		expect(reorderQueueItem(q, 3, 0)).toBe(q);
		expect(reorderQueueItem(q, 0, 3)).toBe(q);
		expect(reorderQueueItem(q, 1, 2, 'tab-1')).toBe(q);
		expect(reorderQueueItem(q, 2, 0, 'tab-1')).toBe(q);
		expect(nextRunnableQueueItem(reorderQueueItem(q, 3, 0))?.id).toBe('before');
	});

	it('allows other tabs and same-tab work on one side of an admission hold to reorder', () => {
		const held = { ...tabItem('held', 'tab-1'), pendingAdmissionId: 'dispatch-1' };
		const q = [held, tabItem('a', 'tab-1'), tabItem('other', 'tab-2'), tabItem('b', 'tab-1')];
		expect(reorderQueueItem(q, 2, 0).map((i) => i.id)).toEqual(['other', 'held', 'a', 'b']);
		expect(reorderQueueItem(q, 2, 1, 'tab-1').map((i) => i.id)).toEqual([
			'held',
			'b',
			'other',
			'a',
		]);
	});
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

	it('hides it for a message held on a context translation review, even on a quiet agent', () => {
		// Every send of it meets the same translation gate, so a forced send could only be held
		// again. The card's Review Translation is its way out.
		const held = {
			tabId: 'tab-1',
			translationHold: { provider: 'claude-code' as const, reason: 'Review it first.' },
		};
		const e = getForceSendEligibility(session([tab('tab-1', 'idle')]), held, {
			forcedParallelEnabled: true,
		});
		expect(e.canForce).toBe(false);
		expect(e.blockedReason).toBe('translation-review');
		expect(shouldOfferForceSend(e)).toBe(false);
		expect(getForceSendTitle(e)).toContain('Review Translation');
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

	it("makes an edited Auto Drive message the user's", () => {
		const next = applyQueuedItemEdit([{ ...item('a'), autoDrive: true }], 'a', patch());
		expect(next[0]).not.toHaveProperty('autoDrive');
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

	// The model router's answer is about the item's words. Edit the words and
	// the answer is about something else, so it is dropped and the dispatch
	// routes the message for what it now says.
	describe('the answer the model router gave an item on Auto', () => {
		const route = { tier: 'low', effort: 'low', engine: 'Embedding router', calibrated: false };
		const routed = { model: 'auto', effort: 'high', route } as QueuedItem['turnSettings'];

		it('is dropped when the text changed', () => {
			const queue = [{ ...item('a'), turnSettings: routed }];

			const next = applyQueuedItemEdit(queue, 'a', {
				text: 'a rewritten request',
				images: [],
				turnSettings: routed!,
			});

			expect(next[0].turnSettings).toEqual({ model: 'auto', effort: 'high' });
		});

		it('is kept when only the settings or the images changed', () => {
			const queue = [{ ...item('a'), turnSettings: routed }];

			const next = applyQueuedItemEdit(queue, 'a', {
				text: queue[0].text!,
				images: ['data:image/png;base64,AAAA'],
				turnSettings: { ...routed!, effort: 'low' },
			});

			expect(next[0].turnSettings).toEqual({ model: 'auto', effort: 'low', route });
		});

		// An answer means nothing on a named model: the edit took the item off
		// Auto, so the answer goes even though the words are the same.
		it('is dropped when the edit names a model, with the text unchanged', () => {
			const queue = [{ ...item('a'), turnSettings: routed }];

			const next = applyQueuedItemEdit(queue, 'a', {
				text: queue[0].text!,
				images: [],
				turnSettings: { ...routed!, model: 'opus' },
			});

			expect(next[0].turnSettings).toEqual({ model: 'opus', effort: 'high' });
			expect(next[0].turnSettings).not.toHaveProperty('route');
		});

		it('is dropped when the edit clears the model back to the default, with the text unchanged', () => {
			const queue = [{ ...item('a'), turnSettings: routed }];

			const next = applyQueuedItemEdit(queue, 'a', {
				text: queue[0].text!,
				images: [],
				turnSettings: { ...routed!, model: undefined },
			});

			expect(next[0].turnSettings).not.toHaveProperty('route');
			expect(next[0].turnSettings?.model).toBeUndefined();
			expect(next[0].turnSettings?.effort).toBe('high');
		});

		it('is kept when the text is unchanged and the model is still Auto', () => {
			const queue = [{ ...item('a'), turnSettings: routed }];

			const next = applyQueuedItemEdit(queue, 'a', {
				text: queue[0].text!,
				images: [],
				turnSettings: routed!,
			});

			expect(next[0].turnSettings).toEqual({ model: 'auto', effort: 'high', route });
		});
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

	it('writes the re-derived @mention fields, dropping a routing the edit invalidated', () => {
		const queue = [{ ...item('a'), crossAgentMention: true, mentionRouting: 'handoff' as const }];

		const kept = applyQueuedItemEdit(queue, 'a', patch(), {
			crossAgentMention: true,
			crossAgentOnly: false,
			mentionRouting: 'handoff',
		});
		expect(kept[0].mentionRouting).toBe('handoff');

		// The edit removed every mention: no consult, no routing.
		const dropped = applyQueuedItemEdit(queue, 'a', patch(), {
			crossAgentMention: false,
			crossAgentOnly: false,
			mentionRouting: undefined,
		});
		expect(dropped[0].crossAgentMention).toBe(false);
		expect(dropped[0].mentionRouting).toBeUndefined();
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

	// A queued `/plan auth` edited to plain text still ran `/plan`: the drain reads the command first.
	it('turns a command edited into ordinary text back into a message', () => {
		const queue: QueuedItem[] = [
			{
				...item('a'),
				type: 'command',
				text: undefined,
				command: '/plan',
				commandArgs: 'auth',
				commandDescription: 'Plan it',
			},
		];

		const next = applyQueuedItemEdit(queue, 'a', { ...patch(), text: 'Explain the design' });

		expect(next[0]).toMatchObject({ type: 'message', text: 'Explain the design' });
		expect(next[0].command).toBeUndefined();
		expect(next[0].commandArgs).toBeUndefined();
		expect(next[0].commandDescription).toBeUndefined();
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
			{ collision: false }
		);

		expect(next.aiTabs[0].state).toBe('idle');
		expect(next.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(next.state).toBe('idle');
		// The identical message the user really did send earlier survives; only the
		// stamped card for this failed dispatch goes.
		expect(next.aiTabs[0].logs.map((l) => l.id)).toEqual(['log-old']);
		// Head of the queue, so it keeps its place ahead of everything behind it.
		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1', 'q2']);
	});

	it('stamps a translation review hold on the held item, and any other failure clears it', () => {
		const hold = { provider: 'codex' as const, reason: 'Review context translation first.' };
		const held = applyQueuedItemDispatchFailure(sessionWithCard(), failed, {
			collision: false,
			translationHold: hold,
		});
		expect(held.executionQueue[0]).toMatchObject({ id: 'q1', paused: true, translationHold: hold });
		// The tab is released either way: a held send leaves nothing running.
		expect(held.aiTabs[0].state).toBe('idle');
		expect(held.aiTabs[0].thinkingStartTime).toBeUndefined();

		const later = applyQueuedItemDispatchFailure(sessionWithCard(), held.executionQueue[0], {
			collision: false,
		});
		expect(later.executionQueue[0]).not.toHaveProperty('translationHold');
	});

	it.each([false, true])(
		'retains recovered work against a stale peer dequeue (collision=%s)',
		(collision) => {
			const baseline = sessionWithCard({ executionQueue: [failed] });
			const recovered = applyQueuedItemDispatchFailure(sessionWithCard(), failed, { collision });
			// A peer persisted the original dequeue before hearing about spawn failure.
			const stored = mergeSessionPersistenceChanges(
				{ ...baseline, executionQueue: [] },
				recovered,
				baseline,
				true
			);
			expect(stored.executionQueue).toEqual(recovered.executionQueue);
			const mirrored = mergeSessionPersistenceChanges(
				{ ...baseline, executionQueue: [] },
				recovered,
				baseline,
				true,
				true
			);
			expect(mirrored.executionQueue).toEqual(recovered.executionQueue);
			// Once the recovered attempt really runs, its own removal must win.
			expect(
				mergeSessionPersistenceChanges(
					{ ...recovered, executionQueue: [] },
					recovered,
					recovered,
					true,
					true
				).executionQueue
			).toEqual([]);
		}
	);

	it('holds the item when the failure is not a transient collision', () => {
		const next = applyQueuedItemDispatchFailure(sessionWithCard(), failed, { collision: false });

		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1']);
		// Preserved and visible, but it cannot spin the queue against a wall that
		// would refuse it identically on the next tick.
		expect(next.executionQueue[0].paused).toBe(true);
	});

	// "Agent process already running": a process still owns the tab's key, and
	// only the exit handler removes it, so that exit will come and settle the tab.
	it('leaves a colliding tab and the agent busy, with the item runnable', () => {
		const next = applyQueuedItemDispatchFailure(sessionWithCard(), failed, { collision: true });

		expect(next.aiTabs[0].state).toBe('busy');
		expect(next.state).toBe('busy');
		expect(next.busySource).toBe('ai');
		// The card still goes: this prompt was never delivered.
		expect(next.aiTabs[0].logs.map((l) => l.id)).toEqual(['log-old']);
		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1']);
		expect(next.executionQueue[0].paused).toBeFalsy();
	});

	it('is idempotent when the item is already back in the queue', () => {
		// `retryStore.holdFailedItemInQueue` parks the failed turn in the queue for
		// the life of an outage. A second copy would double-send the prompt.
		const held = sessionWithCard({ executionQueue: [failed] });

		const next = applyQueuedItemDispatchFailure(held, failed, { collision: true });

		expect(next.executionQueue.map((i) => i.id)).toEqual(['q1']);
	});

	it('leaves the agent busy when another tab is still running its own turn', () => {
		const base = sessionWithCard();
		const withOther = {
			...base,
			aiTabs: [...base.aiTabs, createMockAITab({ id: 'tab-2', state: 'busy' })],
		} as Session;

		const next = applyQueuedItemDispatchFailure(withOther, failed, { collision: false });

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
			{ collision: false }
		);

		expect(next.orphanedThinkingTabs![0].logs).toHaveLength(0);
		expect(next.orphanedThinkingTabs![0].state).toBe('idle');
	});
});

// The re-authentication resume replays a snapshotted prompt. If the user
// already re-sent that prompt by hand (which is what they do when the failed
// turn is invisible), running both spends two turns on one question.
describe('applyReplayDispatch', () => {
	const busySession = () =>
		createMockSession({
			id: 's1',
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy' })],
			activeTabId: 'tab-1',
			executionQueue: [],
		} as Partial<Session>);

	it('refuses a tab that is mid-turn', () => {
		const result = applyReplayDispatch(busySession(), item('q1'));
		expect(result.blocked).toBe('target-tab-busy');
	});

	it('resends onto a tab the caller itself marked busy for this turn', () => {
		const result = applyReplayDispatch(busySession(), item('q1'), undefined, {
			targetBusyIsOurs: true,
		});
		expect(result.blocked).toBeUndefined();
		expect(result.session.aiTabs[0].state).toBe('busy');
		expect(result.session.state).toBe('busy');
	});
});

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

		const recovered = applyQueuedItemDispatchFailure(session, failedMention, {
			collision: true,
		});

		expect(recovered.executionQueue.map((i) => i.id)).toEqual(['q1']);
	});
});

// ============================================================================
// getSteerEligibility / shouldOfferSteer  (chat steering)
// ============================================================================

describe('getSteerEligibility', () => {
	function steerableSession(overrides: Partial<Session> = {}): Session {
		return createMockSession({
			id: 's1',
			toolType: 'claude-code',
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					state: 'busy',
					turnCodexTransport: overrides.codexTransport,
				}),
			],
			activeTabId: 'tab-1',
			enableMaestroP: true,
			maestroPMode: 'interactive',
			claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
			...overrides,
		} as Partial<Session>);
	}
	const item = { tabId: 'tab-1', text: 'change course' };

	it('cannot steer a queued provider capture into another running harness', () => {
		const session = steerableSession();
		expect(getSteerEligibility(session, { ...item, turnSettings: { provider: 'codex' } })).toEqual({
			canSteer: false,
			blockedReason: 'provider-mismatch',
		});
	});

	it('uses the running provider rather than the next selected harness for steering', () => {
		const session = steerableSession();
		session.aiTabs[0] = { ...session.aiTabs[0], tabProvider: 'codex', turnProvider: 'claude-code' };
		expect(getSteerEligibility(session, item).canSteer).toBe(true);
	});

	it('allows steering a Claude interactive turn that is running', () => {
		const eligibility = getSteerEligibility(steerableSession(), item);
		expect(eligibility).toEqual({ canSteer: true });
		expect(shouldOfferSteer(eligibility)).toBe(true);
	});

	// A dispatch callback is another agent's report. Typing it into the running
	// turn would land it mid-thread as if the user wrote it, so the control is
	// not offered at all; the callback runs as its own turn once the tab is idle.
	it('refuses and hides Steer for a queued dispatch callback', () => {
		const eligibility = getSteerEligibility(steerableSession(), {
			...item,
			dispatchCallback: true,
		});
		expect(eligibility).toEqual({ canSteer: false, blockedReason: 'dispatch-callback' });
		expect(shouldOfferSteer(eligibility)).toBe(false);
		expect(describeSteerBlocked('dispatch-callback')).toMatch(/own turn/);
	});

	it('refuses when the target tab is not working', () => {
		// There is no turn in flight to steer, and this message is about to become
		// that turn anyway.
		const session = steerableSession({
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'idle' })],
		});
		expect(getSteerEligibility(session, item)).toEqual({
			canSteer: false,
			blockedReason: 'tab-not-working',
		});
	});

	it('refuses when the API token source is resolved', () => {
		// `claude --print` closes stdin and holds no writable PTY for the turn, so
		// there is physically nothing to type into.
		const session = steerableSession({
			claudeInteractive: { mode: 'api', modeReason: 'limit' },
		});
		expect(getSteerEligibility(session, item)).toEqual({
			canSteer: false,
			blockedReason: 'api-token-source',
		});
	});

	it('refuses a dynamic agent that has fallen back to API', () => {
		// The whole reason this reads the RESOLVED mode: a dynamic agent is configured
		// identically in both states, so only the resolved value knows which shape the
		// turn in flight actually has.
		const session = steerableSession({
			enableMaestroP: true,
			maestroPMode: 'dynamic',
			claudeInteractive: { mode: 'api', modeReason: 'limit' },
		} as Partial<Session>);
		expect(getSteerEligibility(session, item).blockedReason).toBe('api-token-source');
	});

	it('allows a dynamic agent currently resolved to interactive', () => {
		const session = steerableSession({
			enableMaestroP: true,
			maestroPMode: 'dynamic',
			claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
		} as Partial<Session>);
		expect(getSteerEligibility(session, item).canSteer).toBe(true);
	});

	it('refuses when no mode has been resolved yet', () => {
		// Absent until the agent has spawned at least once. Unknown is not interactive.
		const session = steerableSession({ claudeInteractive: undefined });
		expect(getSteerEligibility(session, item).blockedReason).toBe('api-token-source');
	});

	it('refuses a provider that has no steering channel', () => {
		const session = steerableSession({ toolType: 'opencode' });
		expect(getSteerEligibility(session, item).blockedReason).toBe('not-claude');
	});

	it('offers steering only for native adapters with an in-turn channel', () => {
		for (const toolType of ['claude-code', 'copilot-cli', 'hermes', 'pi', 'omp'] as const) {
			const session = steerableSession({
				toolType,
				harnessControlMode: 'native',
				claudeInteractive: undefined,
			});
			expect(getSteerEligibility(session, item).canSteer, toolType).toBe(true);
		}
		const acpSession = steerableSession({
			toolType: 'qwen3-coder',
			harnessControlMode: 'native',
			claudeInteractive: undefined,
		});
		expect(getSteerEligibility(acpSession, item).blockedReason).toBe('not-claude');
	});

	it('allows native steering after Claude publishes API transport mode', () => {
		const session = steerableSession({
			harnessControlMode: 'native',
			claudeInteractive: { mode: 'api', modeReason: 'auto' },
		});
		expect(getSteerEligibility(session, { ...item, text: '/clear' }).canSteer).toBe(true);
	});

	it('keeps the TUI prefix guard when native startup resolves to interactive fallback', () => {
		const session = steerableSession({
			harnessControlMode: 'native',
			claudeInteractive: { mode: 'interactive', modeReason: 'auto' },
		});
		expect(getSteerEligibility(session, { ...item, text: '/clear' }).blockedReason).toBe(
			'tui-command-prefix'
		);
	});

	it('allows a Codex agent on the app-server transport', () => {
		// `turn/steer` reaches a running app-server turn; the Claude token-mode check
		// does not apply to Codex at all.
		const session = steerableSession({
			toolType: 'codex',
			codexTransport: 'app-server',
			claudeInteractive: undefined,
		});
		const eligibility = getSteerEligibility(session, item);
		expect(eligibility).toEqual({ canSteer: true });
		expect(shouldOfferSteer(eligibility)).toBe(true);
	});

	it.each(['exec', undefined] as const)(
		'hides Steer when app-server was requested but the actual transport is %s',
		(turnCodexTransport) => {
			const session = steerableSession({
				toolType: 'codex',
				codexTransport: 'app-server',
				aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy', turnCodexTransport })],
			});
			const eligibility = getSteerEligibility(session, item);
			expect(eligibility).toEqual({ canSteer: false, blockedReason: 'codex-exec' });
			expect(shouldOfferSteer(eligibility)).toBe(false);
		}
	);

	it('keeps the running transport when the preference changes mid-turn', () => {
		const session = steerableSession({
			toolType: 'codex',
			codexTransport: 'exec',
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'busy', turnCodexTransport: 'app-server' })],
		});
		expect(getSteerEligibility(session, item).canSteer).toBe(true);
	});

	it('refuses a Codex agent on exec with codex-exec', () => {
		// `codex exec` accepts nothing once a turn has started. An unset transport is the
		// default app-server, which does steer (see the next test).
		for (const codexTransport of ['exec'] as const) {
			const eligibility = getSteerEligibility(
				steerableSession({ toolType: 'codex', codexTransport }),
				item
			);
			expect(eligibility).toEqual({ canSteer: false, blockedReason: 'codex-exec' });
			expect(shouldOfferSteer(eligibility)).toBe(false);
		}
	});

	it('applies the item refusals to a Codex app-server agent unchanged', () => {
		const session = steerableSession({ toolType: 'codex', codexTransport: 'app-server' });
		expect(
			getSteerEligibility(session, {
				tabId: 'tab-1',
				text: 'use this screenshot',
				images: ['maestro-image://store/abc.png'],
			}).blockedReason
		).toBe('has-images');
		expect(
			getSteerEligibility(session, { tabId: 'tab-1', text: 'x'.repeat(8193) }).blockedReason
		).toBe('too-long');
	});

	it('refuses a paused item, including one an unconfirmed steer just paused', () => {
		// Steering it again would type the text a second time.
		expect(getSteerEligibility(steerableSession(), { ...item, paused: true })).toEqual({
			canSteer: false,
			blockedReason: 'paused',
		});
	});

	it('refuses a Claude steer the TUI would read as a slash or bash command', () => {
		for (const text of ['/compact', '  /clear', '!rm -rf build']) {
			expect(getSteerEligibility(steerableSession(), { tabId: 'tab-1', text }).blockedReason).toBe(
				'tui-command-prefix'
			);
		}
		// Codex takes turn/steer as plain input.
		const codex = steerableSession({ toolType: 'codex', codexTransport: 'app-server' });
		expect(getSteerEligibility(codex, { tabId: 'tab-1', text: '/compact' }).canSteer).toBe(true);
	});

	it('refuses a read-only message into a turn that started with full access', () => {
		// Steering cannot narrow the permissions the running turn was spawned with.
		const fullAccessTurn = steerableSession({
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					state: 'busy',
					logs: [{ id: 'u1', timestamp: 0, source: 'user', text: 'refactor it' }],
				}),
			],
		});
		expect(getSteerEligibility(fullAccessTurn, { ...item, readOnlyMode: true }).blockedReason).toBe(
			'read-only'
		);
		// The tab flipped to read-only after the turn started: dispatch would honor it.
		const flipped = steerableSession({
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					state: 'busy',
					readOnlyMode: true,
					logs: [{ id: 'u1', timestamp: 0, source: 'user', text: 'refactor it' }],
				}),
			],
		});
		expect(getSteerEligibility(flipped, item).blockedReason).toBe('read-only');
	});

	it('allows a read-only message into a turn known to be read-only', () => {
		const readOnlyTurn = steerableSession({
			aiTabs: [
				createMockAITab({
					id: 'tab-1',
					state: 'busy',
					readOnlyMode: true,
					logs: [{ id: 'u1', timestamp: 0, source: 'user', text: 'plan it', readOnly: true }],
				}),
			],
		});
		expect(getSteerEligibility(readOnlyTurn, { ...item, readOnlyMode: true }).canSteer).toBe(true);
	});

	it('refuses an item held for a reconnect', () => {
		expect(
			getSteerEligibility(steerableSession(), { ...item, waitingForConnection: true }).blockedReason
		).toBe('waiting-for-connection');
	});

	it.each(AGENT_MODES)('steers a %s Claude TUI agent the same way (parity F1)', (mode) => {
		const session = steerableSession(agentModeFields(mode));
		const queued = { ...item, hostQueued: mode === 'hosted' || undefined };
		expect(getSteerEligibility(session, queued)).toEqual({ canSteer: true });
		// The blocked reasons are the same in every mode too.
		expect(getSteerEligibility(session, { ...queued, text: '/compact' })).toEqual(
			getSteerEligibility(steerableSession(), { ...item, text: '/compact' })
		);
	});

	it('refuses an SSH Claude agent whose remote maestro-p is too old to relay a steer', () => {
		const outdated = {
			claudeInteractive: {
				mode: 'interactive' as const,
				modeReason: 'auto' as const,
				steeringUnavailable: 'maestro-p-outdated' as const,
			},
		};
		const ssh = steerableSession({ ...agentModeFields('ssh'), ...outdated });
		expect(getSteerEligibility(ssh, item).blockedReason).toBe('maestro-p-outdated');
		expect(describeSteerBlocked('maestro-p-outdated')).toBe(
			'Update maestro-p on this remote to steer.'
		);
		// A version fact about the remote: the same record on an agent whose turns run
		// elsewhere (local, or on its host) says nothing about them.
		expect(getSteerEligibility(steerableSession(outdated), item).canSteer).toBe(true);
		expect(
			getSteerEligibility(steerableSession({ ...agentModeFields('hosted'), ...outdated }), {
				...item,
				hostQueued: true,
			}).canSteer
		).toBe(true);
	});

	it('names the native transport, not SSH, for a native-control agent on a remote (F2 lock)', () => {
		const native = steerableSession({
			...agentModeFields('ssh'),
			toolType: 'copilot-cli',
			harnessControlMode: 'native',
			claudeInteractive: undefined,
		});
		expect(getSteerEligibility(native, item).blockedReason).toBe('native-local-only');
	});

	it("steers a hosted agent's host item as a local one: its host runs the TUI, not SSH", () => {
		const hosted = steerableSession({
			sshRemoteId: 'r1',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1', workingDirOverride: undefined },
		} as Partial<Session>);
		const local = steerableSession();
		expect(getSteerEligibility(hosted, { ...item, hostQueued: true })).toEqual(
			getSteerEligibility(local, item)
		);
		expect(getSteerEligibility(hosted, { ...item, hostQueued: true }).canSteer).toBe(true);
	});

	// No spawn on this machine ever resolves a hosted agent's mode: its record keeps the `api`
	// it was created with, so the configured token source decides, as on the host.
	it("judges a hosted Claude agent by its token source, not this machine's stale stamp", () => {
		const hostedOn = (fields: Partial<Session>) =>
			steerableSession({
				sshRemoteId: 'r1',
				claudeInteractive: { mode: 'api', modeReason: 'auto' },
				...fields,
			} as Partial<Session>);
		const queued = { ...item, hostQueued: true };
		expect(
			getSteerEligibility(hostedOn({ enableMaestroP: true, maestroPMode: 'interactive' }), queued)
		).toEqual({ canSteer: true });
		expect(
			getSteerEligibility(hostedOn({ enableMaestroP: true, maestroPMode: 'dynamic' }), queued)
				.canSteer
		).toBe(true);
		expect(getSteerEligibility(hostedOn({ enableMaestroP: false }), queued).blockedReason).toBe(
			'api-token-source'
		);
	});

	it('steers an SSH Codex agent on app-server, and names the transport for one on exec', () => {
		const remote = {
			toolType: 'codex',
			sshRemoteId: 'r1',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1', workingDirOverride: undefined },
		} as Partial<Session>;
		const appServer = steerableSession({ ...remote, codexTransport: 'app-server' });
		const exec = steerableSession({ ...remote, codexTransport: 'exec' });
		expect(getSteerEligibility(appServer, item).canSteer).toBe(true);
		expect(getSteerEligibility(exec, item).blockedReason).toBe('codex-exec');
	});

	it('refuses when the agent has no tabs at all', () => {
		const session = steerableSession({ aiTabs: [], activeTabId: undefined });
		expect(getSteerEligibility(session, item).blockedReason).toBe('no-target-tab');
	});

	it('refuses an item with nothing to type', () => {
		// Steering TYPES into the composer, so an empty message has nothing to steer
		// with.
		expect(getSteerEligibility(steerableSession(), { tabId: 'tab-1', text: '   ' })).toEqual({
			canSteer: false,
			blockedReason: 'nothing-to-type',
		});
	});

	it('refuses an item carrying images rather than silently dropping them', () => {
		// Images reach a maestro-p turn as `@/path` mentions translated from a
		// stream-json envelope on stdin, and stdin is long closed once a turn is
		// running - there is no way to attach a file mid-turn. Typing the text alone
		// would discard what the user attached, so the item stays queued and sends
		// intact when the turn ends.
		expect(
			getSteerEligibility(steerableSession(), {
				tabId: 'tab-1',
				text: 'use this screenshot',
				images: ['maestro-image://store/abc.png'],
			})
		).toEqual({ canSteer: false, blockedReason: 'has-images' });
	});

	it('refuses a consult hold: its text is a placeholder until the reply lands', () => {
		expect(
			getSteerEligibility(steerableSession(), {
				tabId: 'tab-1',
				text: 'Waiting',
				awaitingConsult: {
					pending: [{ targetSessionId: 's-b', targetAgentName: 'Backend' }],
					replies: [],
				},
			})
		).toEqual({ canSteer: false, blockedReason: 'awaiting-consult' });
	});

	it('refuses an @mention whose consult has not fired yet', () => {
		// The consult fires when processQueuedItem dispatches the item. Steering
		// bypasses that, so the mentioned agent would never be asked.
		expect(
			getSteerEligibility(steerableSession(), {
				tabId: 'tab-1',
				text: 'ask @Backend about the schema',
				crossAgentMention: true,
			})
		).toEqual({ canSteer: false, blockedReason: 'cross-agent-mention' });
	});

	it('refuses an item carrying agent-only context rather than dropping it', () => {
		// agentContext holds a consult's replies and is prepended only at spawn.
		expect(
			getSteerEligibility(steerableSession(), {
				tabId: 'tab-1',
				text: 'continue',
				agentContext: 'Backend replied: use v2',
			})
		).toEqual({ canSteer: false, blockedReason: 'has-agent-context' });
	});

	it('refuses an item over the steering byte cap', () => {
		// maestro-p would refuse it; it waits and sends normally instead.
		expect(
			getSteerEligibility(steerableSession(), { tabId: 'tab-1', text: 'x'.repeat(8193) })
		).toEqual({ canSteer: false, blockedReason: 'too-long' });
	});

	it('is mutually exclusive with Force Send', () => {
		// Force Send needs the target tab IDLE, steering needs it BUSY, so a queued
		// card offers exactly one of them and never both.
		const busy = steerableSession();
		const idle = steerableSession({
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'idle' })],
		});
		const forceOpts = { forcedParallelEnabled: true };

		expect(getSteerEligibility(busy, item).canSteer).toBe(true);
		expect(getForceSendEligibility(busy, item, forceOpts).canForce).toBe(false);

		expect(getSteerEligibility(idle, item).canSteer).toBe(false);
		expect(getForceSendEligibility(idle, item, forceOpts).canForce).toBe(true);
	});

	it('is mutually exclusive with Force Send for a Codex app-server agent', () => {
		const codex = { toolType: 'codex', codexTransport: 'app-server' } as const;
		const busy = steerableSession(codex);
		const idle = steerableSession({
			...codex,
			aiTabs: [createMockAITab({ id: 'tab-1', state: 'idle' })],
		});
		const forceOpts = { forcedParallelEnabled: true };

		expect(getSteerEligibility(busy, item).canSteer).toBe(true);
		expect(getForceSendEligibility(busy, item, forceOpts).canForce).toBe(false);

		expect(getSteerEligibility(idle, item).canSteer).toBe(false);
		expect(getForceSendEligibility(idle, item, forceOpts).canForce).toBe(true);
	});
});

describe('shouldOfferSteer', () => {
	it('hides the control for every blocked reason the card cannot fix', () => {
		// None of them is actionable from a queued card, so a dimmed button would just
		// be a dead control.
		for (const blockedReason of [
			'no-target-tab',
			'tab-not-working',
			'not-claude',
			'codex-exec',
			'api-token-source',
			'nothing-to-type',
			'awaiting-consult',
			'cross-agent-mention',
			'has-agent-context',
			'too-long',
			'paused',
			'waiting-for-connection',
			'native-local-only',
			'maestro-p-outdated',
			'steer-in-flight',
			'tui-command-prefix',
		] as const) {
			expect(shouldOfferSteer({ canSteer: false, blockedReason })).toBe(false);
		}
	});

	it('keeps a dimmed control for an item blocked only by its images', () => {
		// The card looks steerable, and Edit can drop the image, so the button stays
		// and its tooltip explains instead of vanishing.
		expect(shouldOfferSteer({ canSteer: false, blockedReason: 'has-images' })).toBe(true);
	});

	it('handles a missing eligibility', () => {
		expect(shouldOfferSteer(null)).toBe(false);
		expect(shouldOfferSteer(undefined)).toBe(false);
	});
});

describe('getSteerTitle', () => {
	it('describes the steer when it can run', () => {
		expect(getSteerTitle({ canSteer: true })).toMatch(/turn that is running now/);
	});

	it('explains the image block and names the remedy', () => {
		const title = getSteerTitle({ canSteer: false, blockedReason: 'has-images' });
		expect(title).toBe(describeSteerBlocked('has-images'));
		expect(title).toContain('Remove the image');
	});
});

describe('describeSteerBlocked', () => {
	it('words every blocked reason as its own sentence', () => {
		// A keyboard steer has no button to hide, so each reason has to say
		// something the user can act on rather than fall through to the generic line.
		const fallback = describeSteerBlocked(undefined);
		const reasons = [
			'no-target-tab',
			'tab-not-working',
			'not-claude',
			'codex-exec',
			'api-token-source',
			'nothing-to-type',
			'has-images',
			'awaiting-consult',
			'cross-agent-mention',
			'has-agent-context',
			'too-long',
			'paused',
			'waiting-for-connection',
			'native-local-only',
			'maestro-p-outdated',
			'steer-in-flight',
			'tui-command-prefix',
			'read-only',
		];
		const sentences = reasons.map((reason) => describeSteerBlocked(reason));
		for (const sentence of sentences) {
			expect(sentence).not.toBe(fallback);
			expect(sentence).toMatch(/^[A-Z].*\.$/);
		}
		expect(new Set(sentences).size).toBe(reasons.length);
	});

	it('names the remedy where there is one', () => {
		expect(describeSteerBlocked('codex-exec')).toContain('exec fallbacks');
		expect(describeSteerBlocked('too-long')).toContain('8 KB');
	});

	it('falls back for a reason this build does not know', () => {
		// The reason crosses a process boundary as a plain string, so an unknown
		// one (or an Object.prototype key) must not leak through as the sentence.
		const fallback = describeSteerBlocked(undefined);
		expect(describeSteerBlocked('some-future-reason')).toBe(fallback);
		expect(describeSteerBlocked('toString')).toBe(fallback);
	});
});

describe('host queue drain candidate selection', () => {
	it('offers an unpaused managed item only to the host consumer, retaining its exact row', () => {
		const held = { ...item('held'), pendingAdmissionId: 'dispatch' };
		expect(nextQueueDrainItem([held])).toBe(held);
		expect(nextRunnableQueueItem([held])).toBeUndefined();
		expect(held.pendingAdmissionId).toBe('dispatch');
	});
	it('preserves a paused admission barrier for its own tab while other tabs proceed', () => {
		const held = { ...item('held', true), pendingAdmissionId: 'dispatch' };
		const same = item('same');
		const other = tabItem('other', 'tab-2');
		expect(nextQueueDrainItem([held, same, other])).toBe(other);
	});
	it('keeps connection and consult barriers and earlier eligible work ahead of managed work', () => {
		const held = { ...item('held'), pendingAdmissionId: 'dispatch' };
		const earlier = item('earlier');
		expect(nextQueueDrainItem([earlier, held])).toBe(earlier);
		expect(nextQueueDrainItem([{ ...earlier, waitingForConnection: true }, held])).toBeUndefined();
		expect(nextQueueDrainItem([{ ...earlier, awaitingConsult: 'consult' }, held])).toBeUndefined();
	});
});

describe('releaseTranslationHolds', () => {
	const hold = { provider: 'codex' as const, reason: 'Review context translation first.' };
	const heldOn = (id: string, tabId: string, provider = hold.provider): QueuedItem => ({
		...tabItem(id, tabId),
		paused: true,
		translationHold: { ...hold, provider },
	});

	it('runs the messages a committed translation held, on its tabs and provider only', () => {
		const queue = [
			heldOn('a', 'tab-1'),
			heldOn('b', 'tab-2'),
			heldOn('c', 'tab-1', 'claude-code'),
			{ ...tabItem('d', 'tab-1'), paused: true },
		];
		const released = releaseTranslationHolds(queue, new Set(['tab-1']), 'codex');
		expect(released[0]).not.toHaveProperty('translationHold');
		expect(released[0].paused).toBe(false);
		// Another tab, another provider, and the user's own hold are untouched.
		expect(released.slice(1)).toEqual(queue.slice(1));
	});

	it('returns the same queue when nothing on those tabs is held', () => {
		const queue = [tabItem('a', 'tab-1')];
		expect(releaseTranslationHolds(queue, new Set(['tab-1']), 'codex')).toBe(queue);
	});
});
