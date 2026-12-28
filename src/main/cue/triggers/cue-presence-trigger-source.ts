/**
 * Trigger source for `presence.return` and `presence.leave` subscriptions.
 *
 * Listens to the process-wide {@link CuePresenceMonitor} and applies the
 * subscription's own thresholds:
 *
 *  - `presence.leave` fires once the user has been away `away_minutes`. The
 *    clock starts at their last input (a lock, an idle stretch, a suspend),
 *    and a return before it runs out cancels it. A timer that wakes far later
 *    than it was due, or a sleep covered the due time, means the machine slept
 *    through the threshold; nobody is around to act on a "left" event delivered
 *    at wake, so it is dropped.
 *  - `presence.return` fires when the user comes back from an absence of at
 *    least `away_minutes`. With `settle_minutes > 0` it waits that long first
 *    and fires only if the user is still there - a quick unlock, glance, and
 *    re-lock drops the return. A dropped return CARRIES its absence forward:
 *    the next return is measured from when the user originally left, so two
 *    hours away broken by a ten-second glance still counts as two hours.
 */

import { DEFAULT_PRESENCE_AWAY_MINUTES } from '../../../shared/cue/contracts';
import {
	getCuePresenceMonitor,
	type PresenceReturnReason,
	type PresenceTransition,
} from '../cue-presence-monitor';
import { createCueEvent } from '../cue-types';
import { passesFilter } from './cue-trigger-filter';
import type { CueTriggerSource, CueTriggerSourceContext } from './cue-trigger-source';

/** A leave timer this late was frozen across a system sleep. */
const LEAVE_LATE_TOLERANCE_MS = 60_000;

const MINUTE_MS = 60_000;

/** Largest delay `setTimeout` honors; a longer one fires after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * The absence each `presence.leave` subscription last fired for, keyed by
 * session and subscription name, per monitor. A YAML reload rebuilds the
 * source, and the rebuilt one would otherwise fire the same absence again.
 * Held beside the monitor, so it outlives the source and resets with the
 * monitor; a new absence has a new `awaySince`, so it never blocks.
 *
 * A stopped source drops its entry one tick later unless a source with the
 * same key starts first. A reload stops and starts in one synchronous pass, so
 * its entry survives; a removed subscription's entry does not linger.
 */
interface FiredLeaves {
	fired: Map<string, number>;
	pendingDrops: Map<string, ReturnType<typeof setTimeout>>;
}

const firedLeavesByMonitor = new WeakMap<object, FiredLeaves>();

function firedLeavesFor(monitor: object): FiredLeaves {
	let state = firedLeavesByMonitor.get(monitor);
	if (!state) {
		state = { fired: new Map(), pendingDrops: new Map() };
		firedLeavesByMonitor.set(monitor, state);
	}
	return state;
}

function keepFiredLeave(state: FiredLeaves, key: string): void {
	const pending = state.pendingDrops.get(key);
	if (pending) clearTimeout(pending);
	state.pendingDrops.delete(key);
}

function dropFiredLeaveLater(state: FiredLeaves, key: string): void {
	keepFiredLeave(state, key);
	state.pendingDrops.set(
		key,
		setTimeout(() => {
			state.pendingDrops.delete(key);
			state.fired.delete(key);
		}, 0)
	);
}

export function createCuePresenceTriggerSource(
	ctx: CueTriggerSourceContext
): CueTriggerSource | null {
	const { subscription } = ctx;
	const eventType = subscription.event;
	if (eventType !== 'presence.return' && eventType !== 'presence.leave') return null;

	const monitor = getCuePresenceMonitor();
	if (!monitor) {
		ctx.onLog(
			'warn',
			`[CUE] "${subscription.name}" (${eventType}) has no presence signal source in this process; it will not fire`
		);
		return null;
	}

	const awayMinutes =
		typeof subscription.away_minutes === 'number' && subscription.away_minutes > 0
			? subscription.away_minutes
			: DEFAULT_PRESENCE_AWAY_MINUTES;
	const awayMs = awayMinutes * MINUTE_MS;
	const leaveKey = `${ctx.session.id}\u0000${subscription.name}`;
	const firedLeaveState = firedLeavesFor(monitor);
	const firedLeaves = firedLeaveState.fired;
	const settleMs =
		typeof subscription.settle_minutes === 'number' && subscription.settle_minutes > 0
			? subscription.settle_minutes * MINUTE_MS
			: 0;

	let unsubscribe: (() => void) | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timerDueAt: number | null = null;
	/** presence.return: absence start inherited from a return the settle window dropped. */
	let carriedAwaySince: number | null = null;
	/** presence.return: a qualifying return waiting out its settle window. */
	let pendingReturn: {
		awaySince: number;
		returnedAt: number;
		reason: PresenceReturnReason;
	} | null = null;

	function clearTimer(): void {
		if (timer) clearTimeout(timer);
		timer = null;
		timerDueAt = null;
	}

	function arm(dueAt: number, onFire: () => void): void {
		clearTimer();
		timerDueAt = dueAt;
		timer = setTimeout(
			() => {
				timer = null;
				// A threshold more than MAX_TIMER_MS away is armed in slices; wake
				// and re-arm until the real due time.
				if (Date.now() < dueAt) {
					arm(dueAt, onFire);
					return;
				}
				timerDueAt = null;
				onFire();
			},
			Math.min(Math.max(0, dueAt - Date.now()), MAX_TIMER_MS)
		);
	}

	function fire(payload: Record<string, unknown>, label: string): void {
		if (!ctx.enabled()) return;
		const event = createCueEvent(eventType, subscription.name, payload);
		if (!passesFilter(subscription, event, ctx.onLog)) return;
		ctx.onLog('cue', `[CUE] "${subscription.name}" triggered (${eventType}, ${label})`);
		ctx.emit(event);
	}

	function returnPayload(awaySince: number, returnedAt: number, reason: PresenceReturnReason) {
		return {
			presence: 'return',
			reason,
			away_since: new Date(awaySince).toISOString(),
			returned_at: new Date(returnedAt).toISOString(),
			away_minutes: Math.round((returnedAt - awaySince) / MINUTE_MS),
			away_duration_ms: returnedAt - awaySince,
		};
	}

	function onLeaveTransition(t: PresenceTransition): void {
		if (t.kind === 'return') {
			clearTimer();
			return;
		}
		if (firedLeaves.get(leaveKey) === t.awaySince) return;
		const dueAt = t.awaySince + awayMs;
		// A threshold already behind us (the absence began before it was noticed)
		// fires straight away; lateness is measured from when it was meant to run.
		const armedAt = Date.now();
		const scheduledFor = Math.max(dueAt, armedAt);
		const reason = t.reason;
		arm(dueAt, () => {
			const now = Date.now();
			const snapshot = monitor!.getSnapshot();
			if (!snapshot.away || snapshot.awaySince !== t.awaySince) return;
			// Consumed either way: a skipped absence must not be re-judged after a
			// reload, where its late-timer check would pass against a fresh schedule.
			firedLeaves.set(leaveKey, t.awaySince);
			// A sleep that crossed the due time froze the timer, even when it wakes
			// within the tolerance below. Every recorded sleep counts, not only the
			// last, so a second sleep after the mark cannot revive the leave. This
			// holds for a late start too: a sleep that covered the mark cancels the
			// leave whenever the source started.
			const sleptThrough = monitor!.sleptAcross(dueAt);
			// A sleep during the countdown that ended before the due time delays the
			// timer by its length. The leave still belongs at the mark, so only the
			// lateness beyond that sleep counts against it.
			const lateMs = now - scheduledFor - monitor!.asleepMsBetween(armedAt, now);
			if (sleptThrough || lateMs > LEAVE_LATE_TOLERANCE_MS) {
				ctx.onLog(
					'cue',
					`[CUE] "${subscription.name}" skipped: the machine slept through the ${awayMinutes}m away threshold`
				);
				return;
			}
			// The cached `away` flag only moves on a poll; read idle time now so a
			// user who came back since the last poll does not get a leave.
			monitor!.refresh();
			const refreshed = monitor!.getSnapshot();
			if (!refreshed.away || refreshed.awaySince !== t.awaySince) return;
			fire(
				{
					presence: 'leave',
					reason,
					away_since: new Date(t.awaySince).toISOString(),
					away_minutes: Math.round((now - t.awaySince) / MINUTE_MS),
					away_duration_ms: now - t.awaySince,
				},
				reason
			);
		});
	}

	function onReturnTransition(t: PresenceTransition): void {
		if (t.kind === 'away') {
			// Gone again before the settle window closed: drop the return, but
			// keep the original absence so the next return is measured from it.
			if (pendingReturn) {
				carriedAwaySince = pendingReturn.awaySince;
				pendingReturn = null;
				clearTimer();
			}
			return;
		}
		const awaySince = carriedAwaySince ?? t.awaySince;
		carriedAwaySince = null;
		if (t.at - awaySince < awayMs) return;
		if (settleMs === 0) {
			fire(returnPayload(awaySince, t.at, t.reason), t.reason);
			return;
		}
		pendingReturn = { awaySince, returnedAt: t.at, reason: t.reason };
		arm(t.at + settleMs, () => {
			// The cached `away` flag only moves on a poll, and the monitor polls
			// every 15s while present. Read idle time now so a return that is
			// already walking away again inside the window is dropped. The pending
			// return stays set through the refresh: an away transition it emits
			// carries the absence forward itself, and the check below covers a
			// refresh that changes nothing.
			monitor!.refresh();
			const settled = pendingReturn;
			pendingReturn = null;
			if (!settled) return;
			if (monitor!.getSnapshot().away) {
				carriedAwaySince = settled.awaySince;
				return;
			}
			fire(returnPayload(settled.awaySince, settled.returnedAt, settled.reason), settled.reason);
		});
	}

	return {
		start() {
			if (unsubscribe) return; // idempotent
			if (eventType === 'presence.leave') keepFiredLeave(firedLeaveState, leaveKey);
			unsubscribe = monitor.subscribe(
				eventType === 'presence.leave' ? onLeaveTransition : onReturnTransition
			);
			// The monitor only reports transitions from now on. A source that starts
			// while the user is already away (a YAML reload while another agent keeps
			// the monitor active) would otherwise never arm its leave timer.
			const snapshot = monitor.getSnapshot();
			if (eventType === 'presence.leave' && snapshot.away && snapshot.awaySince !== null) {
				onLeaveTransition({
					kind: 'away',
					at: Date.now(),
					awaySince: snapshot.awaySince,
					reason: snapshot.awayReason ?? 'idle',
				});
			}
		},

		stop() {
			if (unsubscribe && eventType === 'presence.leave') {
				dropFiredLeaveLater(firedLeaveState, leaveKey);
			}
			unsubscribe?.();
			unsubscribe = null;
			clearTimer();
			pendingReturn = null;
			carriedAwaySince = null;
		},

		nextTriggerAt() {
			// Only known while a leave threshold or a settle window is counting down.
			return timerDueAt;
		},
	};
}
