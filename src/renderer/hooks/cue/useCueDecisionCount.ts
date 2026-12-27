/**
 * How many Cue items wait for the user's decision: events the prompt-injection
 * screen held or blocked, and paused runs.
 *
 * It feeds the shield in the Left Bar header, which is the one notice of a
 * stopped event that no notification setting can silence. A toast shows nothing
 * with toasts off, and an OS notification and the Notification Center each have
 * their own switch. The count comes from the stored records, so it is also
 * there after a restart.
 *
 * Counted by the same model as the Safety tab's badge, without the SusFactor
 * posture warning: that is a setting to review, not an event that waits.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CueLogPayload } from '../../../shared/cue-log-types';
import { cueService } from '../../services/cue';
import { groupOpenQuarantines } from '../../utils/cueQuarantine';
import { countCueSafetyAttention } from '../../utils/cueSafetyAttention';
import { logger } from '../../utils/logger';
import { useThrottledCallback } from '../utils/useThrottle';

/** Other Cue activity can settle an item too (a re-screened event that now runs). */
const ACTIVITY_THROTTLE_MS = 5_000;
const MAX_BLOCKS = 500;

/** Activity that changes the list itself, so the count must follow at once. */
const DECISION_EVENTS: ReadonlySet<CueLogPayload['type']> = new Set([
	'injectionBlocked',
	'quarantineChanged',
	'policyEscalation',
]);

export function useCueDecisionCount(enabled: boolean): number {
	const [count, setCount] = useState(0);
	const requestRef = useRef(0);
	const enabledRef = useRef(enabled);
	enabledRef.current = enabled;

	const refresh = useCallback(async () => {
		if (!enabledRef.current) return;
		const request = ++requestRef.current;
		try {
			const [escalations, blocks] = await Promise.all([
				window.maestro.cuePolicy.listEscalations(),
				window.maestro.cueSusFactor.listBlocks({
					allowed: false,
					dismissed: false,
					limit: MAX_BLOCKS,
				}),
			]);
			if (request !== requestRef.current) return;
			setCount(
				countCueSafetyAttention({
					escalations,
					quarantinedItems: groupOpenQuarantines(blocks).length,
					susFactorFailOpen: false,
					failOpenAcknowledged: true,
				}).count
			);
		} catch (error) {
			// Keep the last count: a failed read must not hide an item that waits.
			logger.warn('Could not read the Cue items that wait for a decision', 'Cue', error);
		}
	}, []);

	const throttledRefresh = useThrottledCallback(() => void refresh(), ACTIVITY_THROTTLE_MS);

	useEffect(() => {
		if (!enabled) return;
		void refresh();
		const unsubscribers = [
			cueService.onActivityUpdate((payload) => {
				if (payload && DECISION_EVENTS.has(payload.type)) void refresh();
				else throttledRefresh();
			}),
			window.maestro.cuePolicy.onEscalationOpened(() => void refresh()),
			window.maestro.cuePolicy.onEscalationResolved(() => void refresh()),
		];
		return () => {
			// A reply still in flight belongs to a listener that is gone.
			requestRef.current++;
			for (const unsubscribe of unsubscribers) unsubscribe();
			setCount(0);
		};
	}, [enabled, refresh, throttledRefresh]);

	return count;
}
