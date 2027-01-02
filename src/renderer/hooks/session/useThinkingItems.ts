/**
 * useThinkingItems - narrow store subscription for the ThinkingStatusPill.
 *
 * PERF: Does not subscribe to the full `sessions` array reference. Uses
 * `useStoreWithEqualityFn` so MaestroConsoleInner / MainPanel / InputArea are not
 * re-rendered on log streaming or token ticks; only the leaf that paints the pill
 * updates when busy/orphan fields change, while `currentCycleTokens` is subscribed
 * narrowly inside the rendered token readout / dropdown row.
 *
 * A hosted agent is its own Left Bar record, kept in step with its host
 * (`startHostedAgentSync()`), so its busy tabs are listed here like any agent's,
 * and Stop reaches the host through `interruptTurn()`.
 */

import { useMemo } from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type { Session, ThinkingItem } from '../../types';
import { useSessionStore } from '../../stores/sessionStore';
import { buildThinkingItems } from '../../utils/thinkingItems';

function thinkingSessionEqual(a: Session, b: Session): boolean {
	if (a === b) return true;
	if (
		a.id !== b.id ||
		a.name !== b.name ||
		a.toolType !== b.toolType ||
		a.agentSessionId !== b.agentSessionId ||
		a.state !== b.state ||
		a.busySource !== b.busySource ||
		a.thinkingStartTime !== b.thinkingStartTime
	) {
		return false;
	}

	const aTabs = a.aiTabs;
	const bTabs = b.aiTabs;
	if (aTabs !== bTabs) {
		if (!aTabs || !bTabs || aTabs.length !== bTabs.length) return false;
		for (let i = 0; i < aTabs.length; i++) {
			const at = aTabs[i];
			const bt = bTabs[i];
			if (
				at.id !== bt.id ||
				at.agentSessionId !== bt.agentSessionId ||
				at.turnProvider !== bt.turnProvider ||
				at.tabProvider !== bt.tabProvider ||
				at.turnSessionId !== bt.turnSessionId ||
				at.providerSessions !== bt.providerSessions ||
				at.name !== bt.name ||
				at.state !== bt.state ||
				at.thinkingStartTime !== bt.thinkingStartTime
			) {
				return false;
			}
		}
	}

	const aOrphans = a.orphanedThinkingTabs;
	const bOrphans = b.orphanedThinkingTabs;
	if (aOrphans !== bOrphans) {
		if (!aOrphans || !bOrphans || aOrphans.length !== bOrphans.length) return false;
		for (let i = 0; i < aOrphans.length; i++) {
			const ao = aOrphans[i];
			const bo = bOrphans[i];
			if (
				ao.id !== bo.id ||
				ao.agentSessionId !== bo.agentSessionId ||
				ao.turnProvider !== bo.turnProvider ||
				ao.tabProvider !== bo.tabProvider ||
				ao.turnSessionId !== bo.turnSessionId ||
				ao.providerSessions !== bo.providerSessions ||
				ao.name !== bo.name ||
				ao.state !== bo.state ||
				ao.thinkingStartTime !== bo.thinkingStartTime
			) {
				return false;
			}
		}
	}

	return true;
}

function thinkingSessionsEquality(a: Session[], b: Session[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (!thinkingSessionEqual(a[i], b[i])) return false;
	}
	return true;
}

/**
 * Flat list of busy/orphan thinking items for the status pill.
 *
 * @param ownsSession Optional multi-window ownership predicate (from WindowContext).
 * @param includeWaiting Also list turns stopped on a question for the user.
 */
export function useThinkingItems(
	ownsSession?: (sessionId: string) => boolean,
	includeWaiting?: boolean
): ThinkingItem[] {
	const sessions = useStoreWithEqualityFn(
		useSessionStore,
		(s) => s.sessions,
		thinkingSessionsEquality
	);
	return useMemo(
		() => buildThinkingItems(sessions, ownsSession, includeWaiting),
		[sessions, ownsSession, includeWaiting]
	);
}
