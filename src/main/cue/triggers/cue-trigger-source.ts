/**
 * Common interface for every Cue trigger source.
 *
 * A trigger source owns the *external* mechanism for one subscription -
 * a setInterval timer, a chokidar watcher, a GitHub poller, etc. - and emits
 * `CueEvent`s through the context-supplied `emit` callback whenever the trigger
 * fires. Each source is responsible for its own start/stop lifecycle so the
 * runtime never has to know whether it owns timers, watchers, or pollers.
 *
 * The runtime keeps an array of `CueTriggerSource` per session and calls
 * `stop()` on each one when the session is torn down. Replaces the previous
 * `state.timers: Timer[]` + `state.watchers: (() => void)[]` parallel arrays.
 */

import type { MainLogLevel } from '../../../shared/logger-types';
import type { SessionInfo } from '../../../shared/types';
import type { CueEvent, CueSubscription } from '../cue-types';
import type { CueSessionRegistry } from '../cue-session-registry';

/**
 * The minimum surface a trigger source must expose. The runtime never calls
 * anything else on a source - keeping the interface tight ensures that adding
 * a new source type is mechanical (define start/stop/nextTriggerAt + register
 * with the factory).
 */
export interface CueTriggerSource {
	/**
	 * Start the source. Must be idempotent - the runtime currently calls
	 * start() exactly once per source instance, but defensive idempotency keeps
	 * the contract simple if that ever changes.
	 */
	start(): void;

	/**
	 * Stop the source and release all underlying resources (clear timers,
	 * close watchers, cancel polls, etc.). Must be idempotent.
	 */
	stop(): void;

	/**
	 * Returns ms-since-epoch of the next expected fire time, or `null` if the
	 * source is not time-based or its next fire is unknown (e.g. file watchers
	 * fire on demand). The query service uses this for the "next trigger" UI
	 * column.
	 */
	nextTriggerAt(): number | null;

	/**
	 * Optional: trigger an immediate evaluation/poll outside the source's normal
	 * schedule. Called by `engine.reconcileAfterWake()` so GitHub pollers can
	 * detect items that appeared while the laptop was asleep without waiting
	 * for the next scheduled poll (which may be up to `poll_minutes` away).
	 *
	 * Sources that don't have a meaningful "poll now" semantics (heartbeat,
	 * scheduled, file watchers, task scanners - these either tick on tight
	 * intervals or are reconciled separately) omit this method.
	 */
	pollNow?(): void;

	/**
	 * Optional: the system timezone moved (laptop crossed a timezone, or the OS
	 * clock was reconfigured). Called by `engine.handleTimeZoneChange()` after
	 * the process has already been switched to the new zone, so `new Date()` is
	 * correct by the time this runs.
	 *
	 * Only sources whose schedule is expressed in *local wall-clock* terms need
	 * this - `time.scheduled` recomputes its cached next-fire projection.
	 * Interval-based sources (heartbeat, pollers, task scanners) and absolute
	 * timestamps (`time.once`) are unaffected: their next fire is a fixed point
	 * on the epoch timeline, which a zone change does not move.
	 */
	onTimeZoneChange?(): void;

	/**
	 * Optional: resolves once every event this source has already accepted
	 * has reached its outcome (emitted, filtered, blocked) and the source has
	 * written its "handled" record. Called by the engine's drain after
	 * `stop()`, so an event accepted just before shutdown is dispatched (and
	 * deferred to the queue) instead of lost. Only a source whose emit can lag
	 * its acceptance needs it: the webhook and GitHub sources, whose SusFactor
	 * guard is asynchronous (`cue-guarded-emit.ts`). Must not reject.
	 */
	settle?(): Promise<void>;

	/**
	 * Optional: this source's schedule, for a cue.yaml reload to hand to the
	 * source that replaces it (`CueTriggerSourceContext.carry`). Called just
	 * before the reload stops this source. `null` when there is no schedule to
	 * keep (not started, or already stopped). Only `time.heartbeat` has one: a
	 * reload that rebuilt it from scratch fired it again as if the engine had
	 * just started.
	 */
	scheduleCarry?(): CueScheduleCarry | null;
}

/**
 * A running heartbeat's schedule, carried across a cue.yaml reload when the
 * subscription's name and trigger config (`triggerGroupKey`) did not change.
 */
export interface CueScheduleCarry {
	/** When the old source would have fired next (ms since epoch). */
	nextFireMs: number;
	/** The registry's last-run record for the subscription, which may be a
	 *  sleep catch-up rather than the source's own run. The reload unregisters
	 *  the session and that drops the record, so it travels here. */
	lastFiredMs: number | undefined;
	/** The old source's own last run, so the new one can tell its predecessor's
	 *  run apart from a catch-up the way the old one did. */
	ownFiredMs: number | undefined;
}

/**
 * Context passed to every trigger source factory. Sources should treat this
 * as immutable for the lifetime of the source.
 *
 * `emit` is the *post-filter dispatch* callback. Each source is responsible
 * for calling {@link passesFilter} (from `cue-trigger-filter`) before invoking
 * `emit` so that filter logic stays in exactly one place.
 */
export interface CueTriggerSourceContext {
	session: SessionInfo;
	subscription: CueSubscription;
	registry: CueSessionRegistry;
	enabled: () => boolean;
	onLog: (level: MainLogLevel, message: string, data?: unknown) => void;
	/**
	 * Dispatch an event for this source's subscription. The runtime wires this
	 * to filter check + state.lastTriggered update + dispatchSubscription.
	 * Sources should call this whenever the trigger fires; they should NOT
	 * touch session state directly.
	 */
	emit: (event: CueEvent) => void | number;
	/**
	 * Optional: request that the subscription self-destruct from cue.yaml.
	 * Used by `time.once` to consume one-shot tasks after they fire (or after
	 * they miss their grace window). The runtime is responsible for the actual
	 * YAML rewrite - sources never touch the file directly. Reasons:
	 *  - `missed-grace`: `fire_at` was already past the grace window on first
	 *    poll, so the sub self-destructs without firing.
	 *  - `filtered`: the fire time arrived but the sub's `filter` rejected the
	 *    event, so it will never fire and must be cleaned up.
	 *  - `completed`: the run finished successfully (terminal status).
	 *  - `failed`: the run failed or timed out and `self_destruct_on_failure`
	 *    is `true`.
	 */
	requestSelfDestruct?(
		subscriptionName: string,
		reason: 'missed-grace' | 'filtered' | 'completed' | 'failed'
	): void;
	/**
	 * Optional: the schedule of the source this one replaces on a cue.yaml
	 * reload. Set only when the subscription's name and trigger config are
	 * unchanged; a source that receives it resumes that schedule instead of
	 * firing on start.
	 */
	carry?: CueScheduleCarry;
	/**
	 * Optional self-edit suppression predicate for `file.changed` watchers:
	 * returns true while a Cue run is active in `projectRoot` or within its
	 * post-run cooldown window (`F-05`).
	 */
	isSelfEditSuppressed?: (projectRoot: string, cooldownMs?: number) => boolean;
}
