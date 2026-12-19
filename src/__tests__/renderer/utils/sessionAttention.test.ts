/**
 * Unit tests for the shared Left Bar "needs attention" predicate that drives
 * the unread-agents filter across categorization, the bell badge, rendered
 * worktree children, jump badges, the collapsed rail, and keyboard cycling.
 */

import { describe, it, expect } from 'vitest';
import {
	classifySessionInboxBucket,
	sessionIsWorking,
	sessionNeedsAttention,
	sessionNeedsHumanAttention,
	sessionOrChildrenNeedAttention,
	outageIdsFromSignature,
	type AttentionContext,
} from '../../../renderer/utils/sessionAttention';
import { createMockSession, createMockAITab } from '../../helpers';

const EMPTY_CTX: AttentionContext = {
	batchSessionIds: new Set(),
	stuckOutageIds: new Set(),
};

describe('outageIdsFromSignature', () => {
	it('returns an empty set for an empty signature (no phantom empty-string id)', () => {
		const ids = outageIdsFromSignature('');
		expect(ids.size).toBe(0);
		expect(ids.has('')).toBe(false);
	});

	it('splits a comma-joined signature into ids', () => {
		expect(outageIdsFromSignature('a,b,c')).toEqual(new Set(['a', 'b', 'c']));
	});
});

describe('sessionNeedsAttention', () => {
	it('is false for an idle, read agent with no batch or outage', () => {
		expect(sessionNeedsAttention(createMockSession({ id: 'a' }), EMPTY_CTX)).toBe(false);
	});

	it('is true when any AI tab is unread', () => {
		const session = createMockSession({ id: 'a', aiTabs: [createMockAITab({ hasUnread: true })] });
		expect(sessionNeedsAttention(session, EMPTY_CTX)).toBe(true);
	});

	it('is false when the only unread tab is a hidden consult tab', () => {
		// A cross-agent @mention is answered in the background: it draws no chip on
		// the consulted agent, so an unread on it would be a badge with nothing on
		// screen to clear it.
		const session = createMockSession({
			id: 'a',
			aiTabs: [createMockAITab({ hasUnread: true, hidden: true })],
		});
		expect(sessionNeedsAttention(session, EMPTY_CTX)).toBe(false);
	});

	it('is true when a visible tab is unread alongside a hidden consult tab', () => {
		const session = createMockSession({
			id: 'a',
			aiTabs: [
				createMockAITab({ id: 'consult', hasUnread: true, hidden: true }),
				createMockAITab({ id: 'visible', hasUnread: true }),
			],
		});
		expect(sessionNeedsAttention(session, EMPTY_CTX)).toBe(true);
	});

	it('is true when busy', () => {
		expect(sessionNeedsAttention(createMockSession({ id: 'a', state: 'busy' }), EMPTY_CTX)).toBe(
			true
		);
	});

	it('is true when in an error state', () => {
		expect(sessionNeedsAttention(createMockSession({ id: 'a', state: 'error' }), EMPTY_CTX)).toBe(
			true
		);
	});

	it('is true when auto-running an Auto Run batch even though idle and read', () => {
		const ctx: AttentionContext = { batchSessionIds: new Set(['b1']), stuckOutageIds: new Set() };
		expect(sessionNeedsAttention(createMockSession({ id: 'b1' }), ctx)).toBe(true);
	});

	it('is true when stuck auto-retrying an outage', () => {
		const ctx: AttentionContext = { batchSessionIds: new Set(), stuckOutageIds: new Set(['s1']) };
		expect(sessionNeedsAttention(createMockSession({ id: 's1' }), ctx)).toBe(true);
	});

	it('matches batch/outage membership by id, not by another agent id', () => {
		const ctx: AttentionContext = {
			batchSessionIds: new Set(['other']),
			stuckOutageIds: new Set(['nope']),
		};
		expect(sessionNeedsAttention(createMockSession({ id: 'a' }), ctx)).toBe(false);
	});
});

describe('sessionOrChildrenNeedAttention', () => {
	it('is false when neither the parent nor any child needs attention', () => {
		const parent = createMockSession({ id: 'p' });
		const child = createMockSession({ id: 'c', parentSessionId: 'p' });
		expect(sessionOrChildrenNeedAttention(parent, [child], EMPTY_CTX)).toBe(false);
	});

	it('is true when the parent itself needs attention', () => {
		const parent = createMockSession({ id: 'p', state: 'error' });
		expect(sessionOrChildrenNeedAttention(parent, [], EMPTY_CTX)).toBe(true);
	});

	it('is true when a worktree child is busy', () => {
		const parent = createMockSession({ id: 'p' });
		const child = createMockSession({ id: 'c', parentSessionId: 'p', state: 'busy' });
		expect(sessionOrChildrenNeedAttention(parent, [child], EMPTY_CTX)).toBe(true);
	});

	it('is true when a worktree child is auto-running a batch', () => {
		const parent = createMockSession({ id: 'p' });
		const child = createMockSession({ id: 'c', parentSessionId: 'p' });
		const ctx: AttentionContext = { batchSessionIds: new Set(['c']), stuckOutageIds: new Set() };
		expect(sessionOrChildrenNeedAttention(parent, [child], ctx)).toBe(true);
	});

	it('is true when a worktree child is stuck in an outage', () => {
		const parent = createMockSession({ id: 'p' });
		const child = createMockSession({ id: 'c', parentSessionId: 'p' });
		const ctx: AttentionContext = { batchSessionIds: new Set(), stuckOutageIds: new Set(['c']) };
		expect(sessionOrChildrenNeedAttention(parent, [child], ctx)).toBe(true);
	});

	it('handles an undefined children list', () => {
		expect(
			sessionOrChildrenNeedAttention(
				createMockSession({ id: 'p', state: 'busy' }),
				undefined,
				EMPTY_CTX
			)
		).toBe(true);
		expect(
			sessionOrChildrenNeedAttention(createMockSession({ id: 'p2' }), undefined, EMPTY_CTX)
		).toBe(false);
	});
});

describe('classifySessionInboxBucket', () => {
	it('classifies idle read sessions as quiet', () => {
		expect(classifySessionInboxBucket(createMockSession({ id: 'a' }), [], EMPTY_CTX)).toBe('quiet');
	});

	it('classifies busy, Auto Run batch, and headless-active sessions as working', () => {
		expect(
			classifySessionInboxBucket(createMockSession({ id: 'a', state: 'busy' }), [], EMPTY_CTX)
		).toBe('working');
		expect(
			classifySessionInboxBucket(createMockSession({ id: 'b' }), [], {
				batchSessionIds: new Set(['b']),
				stuckOutageIds: new Set(),
			})
		).toBe('working');
		expect(
			classifySessionInboxBucket(createMockSession({ id: 'h' }), [], {
				batchSessionIds: new Set(),
				stuckOutageIds: new Set(),
				headlessCounts: { h: 1 },
			})
		).toBe('working');
	});

	it('prioritizes needs_human over working when an agent is both busy and unread or errored', () => {
		const busyUnread = createMockSession({
			id: 'a',
			state: 'busy',
			aiTabs: [createMockAITab({ hasUnread: true })],
		});
		expect(sessionIsWorking(busyUnread, EMPTY_CTX)).toBe(true);
		expect(sessionNeedsHumanAttention(busyUnread, EMPTY_CTX)).toBe(true);
		expect(classifySessionInboxBucket(busyUnread, [], EMPTY_CTX)).toBe('needs_human');

		const batchOutage = createMockSession({ id: 'o', state: 'busy' });
		expect(
			classifySessionInboxBucket(batchOutage, [], {
				batchSessionIds: new Set(['o']),
				stuckOutageIds: new Set(['o']),
			})
		).toBe('needs_human');
	});

	it('ignores hidden consult unread tabs so background busy agents stay in working', () => {
		const busyHiddenConsult = createMockSession({
			id: 'a',
			state: 'busy',
			aiTabs: [createMockAITab({ hasUnread: true, hidden: true })],
		});
		expect(classifySessionInboxBucket(busyHiddenConsult, [], EMPTY_CTX)).toBe('working');
	});

	it('rolls worktree child states up with needs_human taking precedence over working', () => {
		const idleParent = createMockSession({ id: 'p' });
		const busyChild = createMockSession({ id: 'c1', parentSessionId: 'p', state: 'busy' });
		const errorChild = createMockSession({ id: 'c2', parentSessionId: 'p', state: 'error' });

		expect(classifySessionInboxBucket(idleParent, [busyChild], EMPTY_CTX)).toBe('working');
		expect(classifySessionInboxBucket(idleParent, [busyChild, errorChild], EMPTY_CTX)).toBe(
			'needs_human'
		);
	});
});
