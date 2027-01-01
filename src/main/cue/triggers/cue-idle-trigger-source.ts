/**
 * Trigger source for `agent.idle` subscriptions.
 *
 * Fires once the agent that owns the subscription has had nothing running and
 * nothing waiting for `idle_minutes`. The monitor decides what counts as work
 * and guards against a trigger that re-arms itself (see
 * {@link CueIdleMonitor}); this source applies the threshold and fires at most
 * once per idle period.
 */

import { DEFAULT_IDLE_MINUTES } from '../../../shared/cue/contracts';
import { getCueIdleMonitor, type AgentIdleSnapshot } from '../cue-idle-monitor';
import { createCueEvent } from '../cue-types';
import { passesFilter } from './cue-trigger-filter';
import type { CueTriggerSource, CueTriggerSourceContext } from './cue-trigger-source';

const MINUTE_MS = 60_000;

export function createCueIdleTriggerSource(ctx: CueTriggerSourceContext): CueTriggerSource | null {
	const { subscription, session } = ctx;
	if (subscription.event !== 'agent.idle') return null;

	const monitor = getCueIdleMonitor();
	if (!monitor) {
		ctx.onLog(
			'warn',
			`[CUE] "${subscription.name}" (agent.idle) cannot see agent activity in this process; it will not fire`
		);
		return null;
	}

	const thresholdMs = (subscription.idle_minutes ?? DEFAULT_IDLE_MINUTES) * MINUTE_MS;
	let unsubscribe: (() => void) | null = null;
	/** The period this source has already dealt with. */
	let handledPeriodId: number | null = null;

	function onSample({ working, period }: AgentIdleSnapshot): void {
		if (working || !period || period.id === handledPeriodId) return;
		const now = Date.now();
		const idleMs = now - period.since;
		if (idleMs < thresholdMs || !ctx.enabled()) return;
		handledPeriodId = period.id;

		const event = createCueEvent('agent.idle', subscription.name, {
			idle_since: new Date(period.since).toISOString(),
			idle_minutes: Math.round(idleMs / MINUTE_MS),
			idle_duration_ms: idleMs,
		});
		if (!passesFilter(subscription, event, ctx.onLog)) return;

		// Whatever this starts must not re-arm an idle trigger, on this agent or
		// on the agent a `maestro-cli send` command delivers to.
		monitor!.noteIdleFire(session.id);
		if (subscription.command?.mode === 'cli')
			monitor!.noteIdleFire(subscription.command.cli.target);

		ctx.onLog('cue', `[CUE] "${subscription.name}" triggered (agent.idle)`);
		ctx.emit(event);
	}

	return {
		start() {
			if (unsubscribe) return; // idempotent
			unsubscribe = monitor.subscribe(session.id, onSample);
			// A cue.yaml reload rebuilds this source in the middle of a period. Past
			// the threshold, the old source already fired for it; before it, the
			// period is still owed a fire.
			const { period } = monitor.getSnapshot(session.id);
			if (period && Date.now() - period.since >= thresholdMs) handledPeriodId = period.id;
		},

		stop() {
			unsubscribe?.();
			unsubscribe = null;
		},

		nextTriggerAt() {
			const { working, period } = monitor.getSnapshot(session.id);
			if (working || !period || period.id === handledPeriodId) return null;
			return period.since + thresholdMs;
		},
	};
}
