import { useCallback } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type { UsageStats } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';

export interface LiveUsageSlice {
	tabUsageStats: UsageStats | undefined;
	sessionUsageStats: UsageStats | undefined;
	sessionContextUsage: number;
}

function usageStatsEqual(a: UsageStats | undefined, b: UsageStats | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.inputTokens === b.inputTokens &&
		a.outputTokens === b.outputTokens &&
		a.cacheReadInputTokens === b.cacheReadInputTokens &&
		a.cacheCreationInputTokens === b.cacheCreationInputTokens &&
		a.inputCacheWriteTokens === b.inputCacheWriteTokens &&
		a.totalCostUsd === b.totalCostUsd &&
		a.reasoningTokens === b.reasoningTokens &&
		a.contextWindow === b.contextWindow &&
		a.contextWindowResolved === b.contextWindowResolved &&
		a.contextWindowModel === b.contextWindowModel &&
		a.absoluteUsage?.inputTokens === b.absoluteUsage?.inputTokens &&
		a.absoluteUsage?.cacheReadInputTokens === b.absoluteUsage?.cacheReadInputTokens &&
		a.absoluteUsage?.cacheCreationInputTokens === b.absoluteUsage?.cacheCreationInputTokens
	);
}

export function liveUsageSliceEqual(a: LiveUsageSlice | null, b: LiveUsageSlice | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.sessionContextUsage === b.sessionContextUsage &&
		usageStatsEqual(a.tabUsageStats, b.tabUsageStats) &&
		usageStatsEqual(a.sessionUsageStats, b.sessionUsageStats)
	);
}

/**
 * Narrowly subscribe to live tab & session usageStats plus session contextUsage
 * keyed by `(sessionId, tabId)`. Keeps streaming usage ticks flowing to header
 * and OMP Workbench indicators without re-rendering MainPanel, TabBar, or
 * InputArea.
 *
 * Returns `null` when disabled or when the session is absent from
 * `useSessionStore` (standalone unit tests), letting callers fall back to props.
 */
export function useLiveTabUsage(
	sessionId: string,
	tabId?: string,
	enabled = true
): LiveUsageSlice | null {
	return useStoreWithEqualityFn(
		useSessionStore,
		useCallback(
			(s): LiveUsageSlice | null => {
				if (!enabled) return null;
				const liveSession = s.sessions.find((item) => item.id === sessionId);
				if (!liveSession) return null;
				const liveTab = tabId ? liveSession.aiTabs?.find((t) => t.id === tabId) : undefined;
				return {
					tabUsageStats: liveTab?.usageStats,
					sessionUsageStats: liveSession.usageStats,
					sessionContextUsage: liveSession.contextUsage,
				};
			},
			[enabled, sessionId, tabId]
		),
		liveUsageSliceEqual
	);
}
