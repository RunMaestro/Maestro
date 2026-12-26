/**
 * Tests for group chat per-turn measurement.
 *
 * Group chat turns never reach the renderer's stats pipeline, so this module is
 * the only thing that can say how long a turn ran or what it burned. These
 * cases pin the properties that keep the answer attributable: parallel
 * participants stay separate, a turn nobody started reports nothing rather
 * than a fabricated zero, and a turn that replaces an unclaimed one takes over
 * its spend.
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';

const mockRecordActivityCounter = vi.fn();
vi.mock('../../../main/stats/record-activity', () => ({
	recordActivityCounter: (...args: unknown[]) => mockRecordActivityCounter(...args),
}));
import {
	beginGroupChatTurn,
	recordGroupChatTurnUsage,
	finishGroupChatTurn,
	resolveGroupChatTurnKey,
	getGroupChatTurnCount,
	getGroupChatTurnAgentType,
	resetGroupChatTurnMetricsForTests,
} from '../../../main/group-chat/group-chat-turn-metrics';
import type { UsageStats } from '../../../shared/types';

const CHAT = '550e8400-e29b-41d4-a716-446655440000';

function usage(overrides: Partial<UsageStats> = {}): UsageStats {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0,
		contextWindow: 200000,
		...overrides,
	};
}

describe('group-chat-turn-metrics', () => {
	beforeEach(() => {
		resetGroupChatTurnMetricsForTests();
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe('resolveGroupChatTurnKey', () => {
		it('resolves a participant session', () => {
			expect(resolveGroupChatTurnKey(`group-chat-${CHAT}-participant-rc-1702934567890`)).toEqual({
				groupChatId: CHAT,
				participantName: 'rc',
			});
		});

		it('resolves a moderator session to the name the history log uses', () => {
			expect(resolveGroupChatTurnKey(`group-chat-${CHAT}-moderator-1702934567890`)).toEqual({
				groupChatId: CHAT,
				participantName: 'Moderator',
			});
		});

		it('refuses a session that is not a group chat turn', () => {
			expect(resolveGroupChatTurnKey('agent-123-ai-tab1')).toBeNull();
		});
	});

	it('reports the elapsed time of a finished turn', () => {
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-1`);
		vi.advanceTimersByTime(90_000);

		expect(finishGroupChatTurn(CHAT, 'rc').elapsedTimeMs).toBe(90_000);
	});

	it('sums usage events into the turn that is running', () => {
		const session = `group-chat-${CHAT}-participant-rc-1`;
		beginGroupChatTurn(session);
		recordGroupChatTurnUsage(session, usage({ inputTokens: 100, outputTokens: 20 }));
		recordGroupChatTurnUsage(
			session,
			usage({ cacheReadInputTokens: 800, cacheCreationInputTokens: 80, totalCostUsd: 0.5 })
		);

		const metrics = finishGroupChatTurn(CHAT, 'rc');
		expect(metrics.tokenCount).toBe(1000);
		expect(metrics.cost).toBeCloseTo(0.5);
	});

	it('prices a turn whose provider reports no cost, and marks it estimated', () => {
		const session = `group-chat-${CHAT}-participant-Codex-1`;
		beginGroupChatTurn(session, { toolType: 'codex' });
		recordGroupChatTurnUsage(
			session,
			usage({ inputTokens: 1_000_000, cacheReadInputTokens: 900_000, outputTokens: 10_000 })
		);

		const metrics = finishGroupChatTurn(CHAT, 'Codex');
		// Codex counts cache reads inside input, so they are not added again.
		expect(metrics.tokenCount).toBe(1_010_000);
		expect(metrics.cost).toBeGreaterThan(0);
		expect(metrics.costEstimated).toBe(true);
	});

	it('keeps a provider-reported cost as is', () => {
		const session = `group-chat-${CHAT}-participant-rc-1`;
		beginGroupChatTurn(session, { toolType: 'claude-code' });
		recordGroupChatTurnUsage(session, usage({ inputTokens: 100, totalCostUsd: 0.25 }));

		const metrics = finishGroupChatTurn(CHAT, 'rc');
		expect(metrics.cost).toBeCloseTo(0.25);
		expect(metrics.costEstimated).toBeUndefined();
	});

	it('names the provider only for the turn in flight', () => {
		const session = `group-chat-${CHAT}-participant-Codex-1`;
		expect(getGroupChatTurnAgentType(session)).toBeUndefined();
		beginGroupChatTurn(session, { toolType: 'codex' });
		expect(getGroupChatTurnAgentType(session)).toBe('codex');
		finishGroupChatTurn(CHAT, 'Codex');
		expect(getGroupChatTurnAgentType(session)).toBeUndefined();
	});

	it('keeps parallel participants apart', () => {
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-1`);
		beginGroupChatTurn(`group-chat-${CHAT}-participant-Maestro-2`);
		recordGroupChatTurnUsage(`group-chat-${CHAT}-participant-rc-1`, usage({ inputTokens: 500 }));
		recordGroupChatTurnUsage(`group-chat-${CHAT}-participant-Maestro-2`, usage({ inputTokens: 7 }));

		expect(finishGroupChatTurn(CHAT, 'rc').tokenCount).toBe(500);
		expect(finishGroupChatTurn(CHAT, 'Maestro').tokenCount).toBe(7);
	});

	it('reports nothing at all when no turn is in flight', () => {
		expect(finishGroupChatTurn(CHAT, 'rc')).toEqual({});
	});

	it('omits tokens rather than reporting a fabricated zero', () => {
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-1`);
		const metrics = finishGroupChatTurn(CHAT, 'rc');

		expect(metrics.elapsedTimeMs).toBeDefined();
		expect(metrics.tokenCount).toBeUndefined();
		expect(metrics.cost).toBeUndefined();
	});

	it('carries the spend of every unclaimed turn into the one that replaces it, but not its time', () => {
		const turns = ['1', 'recovery-2', 'recovery-3'].map(
			(suffix) => `group-chat-${CHAT}-participant-rc-${suffix}`
		);
		for (const [index, session] of turns.entries()) {
			beginGroupChatTurn(session, { toolType: 'claude-code' });
			recordGroupChatTurnUsage(
				session,
				usage({ inputTokens: [900, 90, 5][index], totalCostUsd: 0.25 })
			);
			vi.advanceTimersByTime(10_000);
		}

		const metrics = finishGroupChatTurn(CHAT, 'rc');
		expect(metrics.tokenCount).toBe(995);
		expect(metrics.cost).toBeCloseTo(0.75);
		expect(metrics.elapsedTimeMs).toBe(10_000);

		// Claimed once: the next turn starts from nothing.
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-4`);
		expect(finishGroupChatTurn(CHAT, 'rc').tokenCount).toBeUndefined();
	});

	it('prices a replaced turn for the agent that ran it', () => {
		const first = `group-chat-${CHAT}-participant-rc-1`;
		beginGroupChatTurn(first, { toolType: 'codex' });
		// Codex counts cache reads inside input, so they are not added again.
		recordGroupChatTurnUsage(
			first,
			usage({ inputTokens: 1_000_000, cacheReadInputTokens: 900_000 })
		);

		const second = `group-chat-${CHAT}-participant-rc-2`;
		beginGroupChatTurn(second, { toolType: 'claude-code' });
		recordGroupChatTurnUsage(second, usage({ inputTokens: 100, totalCostUsd: 0.25 }));

		const metrics = finishGroupChatTurn(CHAT, 'rc');
		expect(metrics.tokenCount).toBe(1_000_100);
		expect(metrics.cost).toBeGreaterThan(0.25);
		expect(metrics.costEstimated).toBe(true);
	});

	it.each(['replaced', 'replacing'] as const)(
		'leaves the cost blank when the %s turn has an unknown charge, and keeps all tokens',
		(unknownTurn) => {
			for (const turn of ['replaced', 'replacing'] as const) {
				const session = `group-chat-${CHAT}-participant-Grok-${turn === 'replaced' ? 1 : 2}`;
				beginGroupChatTurn(session, { toolType: 'grok' });
				recordGroupChatTurnUsage(session, {
					...usage({ inputTokens: 100, totalCostUsd: 0.25 }),
					...(turn === unknownTurn
						? {
								accounting: {
									source: 'runtime-stream',
									scope: 'turn',
									reporting: 'delta',
									cost: { status: 'unknown' },
								},
							}
						: {}),
				});
			}

			const metrics = finishGroupChatTurn(CHAT, 'Grok');
			expect(metrics.tokenCount).toBe(200);
			expect(metrics.cost).toBeUndefined();
			expect(metrics.costEstimated).toBeUndefined();
		}
	);

	it('ignores a late event from an abandoned session', () => {
		const first = `group-chat-${CHAT}-participant-rc-1`;
		beginGroupChatTurn(first);
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-recovery-2`);
		recordGroupChatTurnUsage(first, usage({ inputTokens: 900 }));

		expect(finishGroupChatTurn(CHAT, 'rc').tokenCount).toBeUndefined();
	});

	it('drops the turn once it has been claimed', () => {
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-1`);
		expect(getGroupChatTurnCount()).toBe(1);

		finishGroupChatTurn(CHAT, 'rc');
		expect(getGroupChatTurnCount()).toBe(0);
	});

	it('leaves the cost blank when its provider calls the charge unknown, and keeps the tokens', () => {
		const session = `group-chat-${CHAT}-participant-Grok-1`;
		beginGroupChatTurn(session, { toolType: 'grok' });
		recordGroupChatTurnUsage(session, {
			...usage({ inputTokens: 1_000_000, totalCostUsd: 0.000001 }),
			accounting: {
				source: 'runtime-stream',
				scope: 'turn',
				reporting: 'delta',
				cost: { status: 'unknown' },
			},
		});

		const metrics = finishGroupChatTurn(CHAT, 'Grok');
		expect(metrics.tokenCount).toBe(1_000_000);
		expect(metrics.cost).toBeUndefined();
		expect(metrics.costEstimated).toBeUndefined();
	});

	it('does not price a turn whose agent is unknown', () => {
		const session = `group-chat-${CHAT}-participant-rc-1`;
		beginGroupChatTurn(session);
		recordGroupChatTurnUsage(session, usage({ inputTokens: 1_000_000 }));

		const metrics = finishGroupChatTurn(CHAT, 'rc');
		expect(metrics.tokenCount).toBe(1_000_000);
		expect(metrics.cost).toBeUndefined();
		expect(metrics.costEstimated).toBeUndefined();
	});

	it('ignores sessions that are not group chat turns', () => {
		beginGroupChatTurn('agent-123-ai-tab1');
		expect(getGroupChatTurnCount()).toBe(0);
	});

	it('counts a moderator turn as one group chat round, and not its respawn', () => {
		mockRecordActivityCounter.mockClear();
		beginGroupChatTurn(`group-chat-${CHAT}-participant-rc-1`);
		expect(mockRecordActivityCounter).not.toHaveBeenCalled();

		beginGroupChatTurn(`group-chat-${CHAT}-moderator-1702934567890`);
		beginGroupChatTurn(`group-chat-${CHAT}-moderator-1702934567999`);
		expect(mockRecordActivityCounter).toHaveBeenCalledTimes(1);
		expect(mockRecordActivityCounter).toHaveBeenCalledWith('groupChatRounds');

		finishGroupChatTurn(CHAT, 'Moderator');
		beginGroupChatTurn(`group-chat-${CHAT}-moderator-1702934568000`);
		expect(mockRecordActivityCounter).toHaveBeenCalledTimes(2);
	});
});
