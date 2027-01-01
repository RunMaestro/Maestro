/**
 * Tests for mergeContextWindow - the context-window half of the usage merge in
 * useBatchedSessionUpdates.
 *
 * The main process ALWAYS emits a context window (falling back to 200k when the
 * omp model catalog has not primed yet), so an unresolved delta must never
 * downgrade a gauge that already showed an authoritative resolved window. A
 * resolved delta always wins, which keeps genuine model switches propagating.
 *
 * The merge decision is a pure exported helper, so it is unit-tested directly
 * rather than through a hook harness.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
	mergeContextWindow,
	useBatchedSessionUpdates,
} from '../../../../renderer/hooks/session/useBatchedSessionUpdates';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { reportedInputTokens } from '../../../../shared/modelUsage';
import type { Session, UsageStats } from '../../../../renderer/types';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import { resetStore } from '../../../helpers/resetStores';

const ONE_M = 1_000_000;
const FALLBACK = 200_000;

describe('useBatchedSessionUpdates keeps AI diagnostics separate from answers', () => {
	beforeEach(() => {
		resetStore(useSessionStore);
	});

	it.each([
		{ showThinking: 'off' as const, stderrFirst: true },
		{ showThinking: 'off' as const, stderrFirst: false },
		{ showThinking: 'on' as const, stderrFirst: true },
		{ showThinking: 'on' as const, stderrFirst: false },
		{ showThinking: 'sticky' as const, stderrFirst: true },
		{ showThinking: 'sticky' as const, stderrFirst: false },
	])(
		'preserves both channels with Thinking $showThinking and stderrFirst=$stderrFirst',
		({ showThinking, stderrFirst }) => {
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 's1',
						state: 'busy',
						aiTabs: [createMockAITab({ id: 't1', state: 'busy', showThinking })],
					}),
				],
			});
			const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
			const channels = stderrFirst ? [true, false] : [false, true];

			act(() => {
				for (const isStderr of channels) {
					// Both channels arrive before a single flush. Same-channel chunks
					// still coalesce, but diagnostics never become assistant output.
					result.current.appendLog(
						's1',
						't1',
						true,
						isStderr ? 'Codex warning: ' : 'The ',
						isStderr
					);
					result.current.appendLog(
						's1',
						't1',
						true,
						isStderr ? 'ignored setting\n' : 'answer.',
						isStderr
					);
				}
				result.current.flushNow();
			});

			const session = useSessionStore.getState().sessions[0];
			const tab = session.aiTabs[0];
			expect(tab.logs.map(({ source, text }) => ({ source, text }))).toEqual(
				channels.map((isStderr) => ({
					source: isStderr ? 'stderr' : 'stdout',
					text: isStderr ? 'Codex warning: ignored setting\n' : 'The answer.',
				}))
			);
			expect(session.state).toBe('busy');
			expect(tab.state).toBe('busy');
			expect(tab.agentError).toBeUndefined();
		}
	);

	it.each(['on', 'sticky'] as const)(
		'keeps Thinking %s through a diagnostic and applies normal answer cleanup',
		(showThinking) => {
			const thinking = {
				id: 'thinking',
				timestamp: 1,
				source: 'thinking' as const,
				text: 'Working',
			};
			useSessionStore.setState({
				sessions: [
					createMockSession({
						id: 's1',
						aiTabs: [createMockAITab({ id: 't1', showThinking, logs: [thinking] })],
					}),
				],
			});
			const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
			act(() => {
				result.current.appendLog('s1', 't1', true, 'Codex warning: ignored setting\n', true);
				result.current.flushNow();
			});
			expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual([
				thinking,
				expect.objectContaining({ source: 'stderr', text: 'Codex warning: ignored setting\n' }),
			]);

			act(() => {
				result.current.appendLog('s1', 't1', true, 'The answer.');
				result.current.flushNow();
			});
			const logs = useSessionStore.getState().sessions[0].aiTabs[0].logs;
			expect(logs.filter((log) => log.source === 'thinking')).toEqual(
				showThinking === 'sticky' ? [thinking] : []
			);
			expect(logs.slice(-2)).toEqual([
				expect.objectContaining({ source: 'stderr', text: 'Codex warning: ignored setting\n' }),
				expect.objectContaining({ source: 'stdout', text: 'The answer.' }),
			]);
		}
	);
});

describe('mergeContextWindow', () => {
	it('keeps a resolved window when an unresolved delta arrives', () => {
		expect(
			mergeContextWindow(
				{ contextWindow: FALLBACK },
				{ contextWindow: ONE_M, contextWindowResolved: true }
			)
		).toEqual({ contextWindow: ONE_M, contextWindowResolved: true });
	});

	it('keeps a resolved window when the delta explicitly says unresolved', () => {
		expect(
			mergeContextWindow(
				{ contextWindow: FALLBACK, contextWindowResolved: false },
				{ contextWindow: ONE_M, contextWindowResolved: true }
			)
		).toEqual({ contextWindow: ONE_M, contextWindowResolved: true });
	});

	it('lets a resolved delta replace a previously resolved window (model switch)', () => {
		expect(
			mergeContextWindow(
				{ contextWindow: FALLBACK, contextWindowResolved: true },
				{ contextWindow: ONE_M, contextWindowResolved: true }
			)
		).toEqual({ contextWindow: FALLBACK, contextWindowResolved: true });
	});

	it('takes the delta window before anything has resolved', () => {
		expect(mergeContextWindow({ contextWindow: FALLBACK }, undefined)).toEqual({
			contextWindow: FALLBACK,
			contextWindowResolved: undefined,
		});
		expect(mergeContextWindow({ contextWindow: FALLBACK }, { contextWindow: ONE_M })).toEqual({
			contextWindow: FALLBACK,
			contextWindowResolved: undefined,
		});
	});

	it('falls back to the existing window when the delta carries none', () => {
		expect(mergeContextWindow({ contextWindow: 0 }, { contextWindow: FALLBACK })).toEqual({
			contextWindow: FALLBACK,
			contextWindowResolved: undefined,
		});
		expect(mergeContextWindow({ contextWindow: 0 }, undefined)).toEqual({
			contextWindow: 0,
			contextWindowResolved: undefined,
		});
	});

	it('promotes an unresolved existing window when a resolved delta lands', () => {
		expect(
			mergeContextWindow(
				{ contextWindow: ONE_M, contextWindowResolved: true },
				{ contextWindow: FALLBACK }
			)
		).toEqual({ contextWindow: ONE_M, contextWindowResolved: true });
	});

	it('keeps a same-model resolved window across a transient unresolved delta', () => {
		expect(
			mergeContextWindow(
				{ contextWindow: FALLBACK, contextWindowModel: 'opus' },
				{ contextWindow: ONE_M, contextWindowResolved: true, contextWindowModel: 'opus' }
			)
		).toEqual({ contextWindow: ONE_M, contextWindowResolved: true, contextWindowModel: 'opus' });
	});

	it('does NOT keep a resolved window when a different model reports unresolved', () => {
		// Model switch to a model absent from the primed omp catalog: the gauge must
		// drop to the new model's fallback rather than stay on the old model's window.
		expect(
			mergeContextWindow(
				{ contextWindow: FALLBACK, contextWindowModel: 'haiku' },
				{ contextWindow: ONE_M, contextWindowResolved: true, contextWindowModel: 'opus' }
			)
		).toEqual({
			contextWindow: FALLBACK,
			contextWindowResolved: undefined,
			contextWindowModel: 'haiku',
		});
	});
});

/**
 * The in-batch accumulator (updateUsage) folds multiple usage events that arrive
 * between flushes. It now routes its context-window through the same
 * `mergeContextWindow` rule as the flush path, so a resolved window is preserved
 * even when a same-model unresolved fallback delta accumulates on top of it
 * before the batch commits. Token accounting is unchanged.
 */
describe('useBatchedSessionUpdates accumulator preserves resolved window', () => {
	const resolved = (over: Partial<UsageStats> = {}): UsageStats => ({
		inputTokens: 100,
		outputTokens: 50,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0.02,
		contextWindow: ONE_M,
		contextWindowResolved: true,
		contextWindowModel: 'opus',
		...over,
	});

	// Same model, but the main process re-emits the 200k fallback (catalog not
	// re-primed for this turn). Must NOT downgrade the gauge.
	const unresolvedFallback = (over: Partial<UsageStats> = {}): UsageStats => ({
		inputTokens: 20,
		outputTokens: 10,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0.01,
		contextWindow: FALLBACK,
		contextWindowModel: 'opus',
		...over,
	});

	beforeEach(() => {
		useSessionStore.setState({ sessions: [] } as never);
	});

	it('keeps the resolved window when a same-model fallback delta accumulates (session-level)', () => {
		useSessionStore.setState({
			sessions: [{ id: 's1' } as unknown as Session],
		} as never);

		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		act(() => {
			result.current.updateUsage('s1', null, resolved());
			result.current.updateUsage('s1', null, unresolvedFallback());
			result.current.flushNow();
		});

		const stats = useSessionStore.getState().sessions[0].usageStats;
		expect(stats?.contextWindow).toBe(ONE_M);
		expect(stats?.contextWindowResolved).toBe(true);
		// Token accounting still accumulates both deltas at the session level.
		expect(stats?.inputTokens).toBe(120);
		expect(stats?.outputTokens).toBe(60);
	});

	it('keeps the resolved window when a same-model fallback delta accumulates (tab-level)', () => {
		useSessionStore.setState({
			sessions: [
				{
					id: 's1',
					aiTabs: [{ id: 't1', logs: [] }],
				} as unknown as Session,
			],
		} as never);

		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		act(() => {
			result.current.updateUsage('s1', 't1', resolved());
			result.current.updateUsage('s1', 't1', unresolvedFallback());
			result.current.flushNow();
		});

		const tab = useSessionStore.getState().sessions[0].aiTabs?.[0];
		expect(tab?.usageStats?.contextWindow).toBe(ONE_M);
		expect(tab?.usageStats?.contextWindowResolved).toBe(true);
	});
});

/**
 * A tab's usage record used to drop the provider's occupancy snapshot, leaving
 * the header gauge only the turn's summed token spend to measure. On a 1M
 * window that sum stays under the limit, so it was displayed as the context
 * size (issue #1782). The snapshot now rides with the input/cache fields.
 */
describe('useBatchedSessionUpdates carries the occupancy snapshot on a tab', () => {
	const snapshot = (inputTokens: number): NonNullable<UsageStats['absoluteUsage']> => ({
		inputTokens,
		outputTokens: 600,
		cacheReadInputTokens: 78_900,
		cacheCreationInputTokens: 4_500,
		reasoningTokens: 0,
	});

	const turn = (over: Partial<UsageStats> = {}): UsageStats => ({
		inputTokens: 22,
		outputTokens: 4_100,
		cacheReadInputTokens: 437_222,
		cacheCreationInputTokens: 89_297,
		totalCostUsd: 0.4,
		contextWindow: ONE_M,
		contextWindowResolved: true,
		contextWindowModel: 'opus',
		...over,
	});

	const tabStats = () => useSessionStore.getState().sessions[0].aiTabs?.[0]?.usageStats;

	beforeEach(() => {
		useSessionStore.setState({
			sessions: [{ id: 's1', aiTabs: [{ id: 't1', logs: [] }] } as unknown as Session],
		} as never);
	});

	it('stores the snapshot beside the turn totals', () => {
		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		act(() => {
			result.current.updateUsage('s1', 't1', turn({ absoluteUsage: snapshot(3) }));
			result.current.flushNow();
		});

		expect(tabStats()?.absoluteUsage).toEqual(snapshot(3));
		// The turn's spend is untouched: it still feeds the token rows.
		expect(tabStats()?.cacheReadInputTokens).toBe(437_222);
	});

	it('keeps the newest snapshot when two reports land in one batch', () => {
		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		act(() => {
			result.current.updateUsage('s1', 't1', turn({ absoluteUsage: snapshot(3) }));
			result.current.updateUsage('s1', 't1', turn({ absoluteUsage: snapshot(9) }));
			result.current.flushNow();
		});

		expect(tabStats()?.absoluteUsage).toEqual(snapshot(9));
	});

	it('drops a stale snapshot when a later real report carries none', () => {
		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		act(() => {
			result.current.updateUsage('s1', 't1', turn({ absoluteUsage: snapshot(3) }));
			result.current.flushNow();
		});
		act(() => {
			result.current.updateUsage('s1', 't1', turn({ cacheReadInputTokens: 50_000 }));
			result.current.flushNow();
		});

		expect(tabStats()?.cacheReadInputTokens).toBe(50_000);
		expect(tabStats()?.absoluteUsage).toBeUndefined();
	});

	it('preserves the snapshot across an output-only delta and a window correction', () => {
		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		act(() => {
			result.current.updateUsage('s1', 't1', turn({ absoluteUsage: snapshot(3) }));
			result.current.flushNow();
		});
		act(() => {
			result.current.updateUsage(
				's1',
				't1',
				turn({
					inputTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					outputTokens: 120,
				})
			);
			result.current.flushNow();
		});
		expect(tabStats()?.absoluteUsage).toEqual(snapshot(3));

		act(() => {
			result.current.updateUsage('s1', 't1', turn({ contextWindowCorrectionOnly: true }));
			result.current.flushNow();
		});
		expect(tabStats()?.absoluteUsage).toEqual(snapshot(3));
	});

	it.each(['one flush', 'two flushes'])(
		'keeps the token counts through a report that holds none, in %s',
		(flushes) => {
			const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
			const contextOnly = turn({
				inputTokens: 0,
				outputTokens: 0,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0,
				absoluteUsage: snapshot(9),
				accounting: { tokensReported: false } as UsageStats['accounting'],
			});
			act(() => {
				result.current.updateUsage('s1', 't1', turn({ inputTokens: 42, outputTokens: 7 }));
				if (flushes === 'two flushes') result.current.flushNow();
				result.current.updateUsage('s1', 't1', contextOnly);
				result.current.flushNow();
			});
			expect(tabStats()).toMatchObject({
				inputTokens: 42,
				outputTokens: 7,
				absoluteUsage: snapshot(9),
			});
		}
	);
});

/** Codex counts cache writes inside its input; an agent keeps its totals when it switches. */
describe('useBatchedSessionUpdates keeps what each provider reported as input', () => {
	const claude: UsageStats = {
		inputTokens: 700,
		outputTokens: 50,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 300,
		totalCostUsd: 0,
		contextWindow: 200_000,
	};
	const codex: UsageStats = { ...claude, inputCacheWriteTokens: 300 };
	const agent = () => useSessionStore.getState().sessions[0];
	const tabUsage = () => agent().aiTabs[0].usageStats;

	beforeEach(() => {
		useSessionStore.setState({
			sessions: [{ id: 's1', aiTabs: [{ id: 't1', logs: [] }] } as unknown as Session],
		} as never);
	});

	const report = (tabId: string | null, batches: UsageStats[][]) => {
		const { result } = renderHook(() => useBatchedSessionUpdates(10_000));
		for (const batch of batches) {
			act(() => {
				for (const usage of batch) result.current.updateUsage('s1', tabId, usage);
				result.current.flushNow();
			});
		}
	};

	it.each([
		['in separate updates', [[claude], [codex], [codex]]],
		['in one update', [[claude, codex, codex]]],
	])('adds up an agent that ran Claude and then Codex, %s', (_when, batches) => {
		report(null, batches);
		expect(reportedInputTokens(agent().usageStats)).toBe(700 + 1000 + 1000);
	});

	it.each([
		['in separate updates', [[claude], [codex]]],
		['in one update', [[claude, codex]]],
	])('shows the latest turn of a tab, %s', (_when, batches) => {
		report('t1', batches);
		expect(reportedInputTokens(tabUsage())).toBe(1000);
	});

	it('keeps the count across an output-only update and drops it with the next provider', () => {
		report('t1', [[codex], [{ ...claude, inputTokens: 0, cacheCreationInputTokens: 0 }]]);
		expect(reportedInputTokens(tabUsage())).toBe(1000);

		report('t1', [[claude]]);
		expect(reportedInputTokens(tabUsage())).toBe(700);
	});
});
