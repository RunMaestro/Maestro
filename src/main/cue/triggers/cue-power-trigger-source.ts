/**
 * Trigger source for `power.battery` and `power.ac` subscriptions.
 *
 * Fires once when this computer has switched to that power source and stayed on
 * it. What counts as switched is decided in `cue-power-monitor.ts`, which the
 * battery hold reads too: a bumped cable, the state at engine start, a cue.yaml
 * reload, and a repeat reading of the same source never get here.
 */

import { hasPowerSource } from '../../power-source';
import { watchCuePower } from '../cue-power-monitor';
import { createCueEvent } from '../cue-types';
import { passesFilter } from './cue-trigger-filter';
import type { CueTriggerSource, CueTriggerSourceContext } from './cue-trigger-source';

export function createCuePowerTriggerSource(ctx: CueTriggerSourceContext): CueTriggerSource | null {
	const { subscription } = ctx;
	const eventType = subscription.event;
	if (eventType !== 'power.battery' && eventType !== 'power.ac') return null;

	if (!hasPowerSource()) {
		ctx.onLog(
			'warn',
			`[CUE] "${subscription.name}" (${eventType}) cannot read the power source in this process; it will not fire`
		);
		return null;
	}

	const source = eventType === 'power.battery' ? 'battery' : 'ac';
	let stopWatching: (() => void) | null = null;

	return {
		start() {
			if (stopWatching) return; // idempotent
			stopWatching = watchCuePower((change) => {
				if (change?.source !== source || !ctx.enabled()) return;
				const event = createCueEvent(eventType, subscription.name, {
					power_source: change.source,
					changed_at: new Date(change.changedAt).toISOString(),
				});
				if (!passesFilter(subscription, event, ctx.onLog)) return;
				ctx.onLog('cue', `[CUE] "${subscription.name}" triggered (${eventType})`);
				ctx.emit(event);
			});
		},

		stop() {
			stopWatching?.();
			stopWatching = null;
		},

		nextTriggerAt() {
			return null;
		},
	};
}
