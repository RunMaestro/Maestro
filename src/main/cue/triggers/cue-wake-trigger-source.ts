/**
 * Trigger source for `system.wake` subscriptions.
 *
 * Fires after the computer wakes from a sleep of at least `min_sleep_minutes`.
 * The sleep tracker measures each sleep once, however many resume events one
 * wake raises, so this source needs no duplicate check of its own.
 *
 * This is about the MACHINE. `presence.return` is about the user, who may come
 * back much later than the wake, or without one.
 */

import { DEFAULT_WAKE_SLEEP_MINUTES } from '../../../shared/cue/contracts';
import { onSystemSleep } from '../../utils/sleep-tracker';
import { createCueEvent } from '../cue-types';
import { passesFilter } from './cue-trigger-filter';
import type { CueTriggerSource, CueTriggerSourceContext } from './cue-trigger-source';

const MINUTE_MS = 60_000;

/**
 * Wait between the wake and the fire. The network is usually not back at the
 * moment of the resume event, and an agent started then fails to connect. It
 * also lets the resume handler apply a timezone change first.
 */
export const WAKE_SETTLE_MS = 5_000;

export function createCueWakeTriggerSource(ctx: CueTriggerSourceContext): CueTriggerSource | null {
	const { subscription } = ctx;
	if (subscription.event !== 'system.wake') return null;

	const minSleepMs = (subscription.min_sleep_minutes ?? DEFAULT_WAKE_SLEEP_MINUTES) * MINUTE_MS;
	let unsubscribe: (() => void) | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;

	function clearTimer(): void {
		if (timer) clearTimeout(timer);
		timer = null;
	}

	function fire(sleptMs: number, wokeAt: number): void {
		if (!ctx.enabled()) return;
		const event = createCueEvent('system.wake', subscription.name, {
			slept_at: new Date(wokeAt - sleptMs).toISOString(),
			woke_at: new Date(wokeAt).toISOString(),
			sleep_minutes: Math.round(sleptMs / MINUTE_MS),
			sleep_duration_ms: sleptMs,
		});
		if (!passesFilter(subscription, event, ctx.onLog)) return;
		ctx.onLog('cue', `[CUE] "${subscription.name}" triggered (system.wake)`);
		ctx.emit(event);
	}

	return {
		start() {
			if (unsubscribe) return; // idempotent
			unsubscribe = onSystemSleep((sleptMs) => {
				// A nap too short to count leaves an earlier wake's fire in place.
				if (sleptMs < minSleepMs) return;
				const wokeAt = Date.now();
				clearTimer();
				timer = setTimeout(() => {
					timer = null;
					fire(sleptMs, wokeAt);
				}, WAKE_SETTLE_MS);
			});
		},

		stop() {
			unsubscribe?.();
			unsubscribe = null;
			clearTimer();
		},

		nextTriggerAt() {
			return null;
		},
	};
}
