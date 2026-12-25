/**
 * Cue Log Payload - typed discriminated union for structured activity updates.
 *
 * Every `onLog(level, message, data?)` emission in the Cue engine should pass a
 * payload conforming to this union (or omit it entirely). The renderer narrows
 * on `payload.type` to route toasts, refreshes, and inline banners.
 *
 * Adding a new log type:
 *   1) Add a new union member here.
 *   2) Emit it from the appropriate Cue module.
 *   3) If the renderer needs to react specifically, narrow in useCue's
 *      onActivityUpdate listener.
 */

import type { CuePendingEscalationSummary, CuePolicyTier } from './cue/policy-contracts';

/**
 * Why a queued event was dropped without running. `stale`, `malformed`,
 * `session-missing` and `subscription-missing` come from the restore at start
 * (and `stale` from the runtime drain too). A cue.yaml reload drops with
 * `subscription-missing` (the subscription was removed, renamed or switched
 * off), `superseded` (a heartbeat whose timing changed fires on load instead
 * of running its waiting tick) or `session-missing` (the agent is gone).
 */
export type CueQueueDropReason =
	| 'stale'
	| 'malformed'
	| 'session-missing'
	| 'subscription-missing'
	| 'superseded';

export type CueLogPayload =
	| { type: 'engineStarted' }
	| { type: 'engineStopped' }
	| {
			/** One phase of a graceful drain (`CueEngine.drain`); counts are in the message. */
			type: 'engineDrain';
			drainPhase: 'disarmed' | 'waiting' | 'stopping' | 'persisted' | 'finished' | 'forced';
			count?: number;
	  }
	| { type: 'configReloaded'; sessionId: string }
	| { type: 'configRemoved'; sessionId: string }
	| { type: 'triggerHealthWarning'; sessionId: string; message: string }
	| {
			type: 'runStarted';
			runId: string;
			sessionId: string;
			subscriptionName: string;
			/** The pipeline the subscription belongs to (its name, as `cue_events.pipeline_id` stores it). */
			pipelineId?: string;
	  }
	| {
			type: 'runFinished';
			runId: string;
			sessionId: string;
			subscriptionName: string;
			status: string;
			pipelineId?: string;
	  }
	| {
			type: 'runStopped';
			runId: string;
			sessionId: string;
			subscriptionName: string;
			/** The pipeline the subscription belongs to (its name, as `cue_events.pipeline_id` stores it). */
			pipelineId?: string;
	  }
	| {
			/**
			 * A subscription's `gate` skipped an event: nothing was spawned, and
			 * a `gated` row was recorded with the reason. Not a `runFinished`,
			 * because no run started, so it must not count as one.
			 */
			type: 'runGated';
			runId: string;
			sessionId: string;
			subscriptionName: string;
			reason: string;
	  }
	| {
			/**
			 * A subscription's `gate` could not be checked (the `cue-gate` task
			 * is off, its model is not installed, its server is down). `ran`
			 * says which way the subscription's `gate_on_unavailable` policy
			 * went. Raised to the user as a sticky notice even with the Cue
			 * modal closed: an unchecked gate is either spending turns the gate
			 * was meant to save, or skipping events the user expects handled.
			 */
			type: 'gateUnavailable';
			sessionId: string;
			subscriptionName: string;
			message: string;
			ran: boolean;
	  }
	| {
			/**
			 * The prompt-injection screen refused a dispatch: nothing was
			 * spawned, and a `blocked-injection` row was recorded. Raised to
			 * the user as a notice they have to dismiss. The event is in
			 * quarantine (Safety > Needs a decision) until they allow it once or
			 * dismiss it.
			 */
			type: 'injectionBlocked';
			runId: string;
			sessionId: string;
			/** The owning agent's name, for the notice's header strip. */
			sessionName: string;
			subscriptionName: string;
			pipelineName?: string;
			reason: string;
			/** The screen could not score it, so it waits. False: it scored as an injection. */
			held: boolean;
			/** The user already knows about this exact text: refresh, do not notify. */
			repeat?: true;
			variable?: string;
			score?: number;
	  }
	/** The user allowed or dismissed a quarantined event (app or CLI): refresh the lists. */
	| { type: 'quarantineChanged' }
	| {
			/**
			 * A subscription asked for the prompt-injection screen and it could
			 * not run, and the run started anyway (an agent prompt fails open).
			 * Raised as a sticky notice: text the user wanted screened is
			 * reaching an agent unscreened.
			 */
			type: 'injectionScreenUnavailable';
			sessionId: string;
			subscriptionName: string;
			message: string;
	  }
	| {
			type: 'queueOverflow';
			/** Absent on older activity payloads, which described oldest-entry eviction. */
			outcome?: 'incoming-rejected' | 'oldest-evicted';
			sessionId: string;
			sessionName: string;
			subscriptionName: string;
			queuedAt: number;
			/**
			 * How many drops this report stands for. Absent means one. A burst is
			 * reported as its first drop, then one summary per window carrying the
			 * rest (see `createCueDropCoalescer`).
			 */
			droppedCount?: number;
	  }
	| { type: 'queueRestored'; sessionId: string; count: number }
	| {
			type: 'queueDropped';
			/** Omitted for aggregate restore-path drops that span multiple sessions. */
			sessionId?: string;
			count: number;
			reason: CueQueueDropReason;
	  }
	| {
			type: 'fanInTimeout';
			ownerSessionId: string;
			subscriptionName: string;
			mode: 'continue' | 'break';
	  }
	| {
			type: 'fanInComplete';
			ownerSessionId: string;
			subscriptionName: string;
			sourceCount: number;
	  }
	| {
			/**
			 * Unattended AI time to credit toward the Conductor level (badge
			 * progression + leaderboard). Emitted once per terminal Cue run that
			 * represents agent work, whatever its status - a failed, timed-out,
			 * or stopped run still consumed unattended machine time. Command
			 * nodes never emit this event.
			 *
			 * `creditMs` is always a whole number of minutes, but the engine
			 * carries the sub-minute remainder across runs, so a run shorter
			 * than a minute contributes rather than being floored away (it just
			 * may not emit until a later run pushes the total over a minute).
			 * See cue-engine's creditConductorTime().
			 */
			type: 'conductorTimeCredit';
			creditMs: number;
	  }
	| { type: 'rateLimitBackoff'; triggerName: string; backoffMs: number }
	| { type: 'githubPollError'; triggerName: string }
	| { type: 'heartbeatFailure'; consecutiveFailures: number }
	| {
			/**
			 * A subscription reached its failure-alert threshold of consecutive
			 * failed runs on one agent (`escalated: false`), or ten times that
			 * (`escalated: true`). Emitted at most twice per streak; the host
			 * turns each into a red toast. See `cue-failure-streak.ts`.
			 */
			type: 'subscriptionFailing';
			sessionId: string;
			sessionName: string;
			subscriptionName: string;
			consecutiveFailures: number;
			threshold: number;
			escalated: boolean;
			lastError?: string;
	  }
	| {
			/** A run succeeded after the subscription had been reported failing. */
			type: 'subscriptionRecovered';
			sessionId: string;
			sessionName: string;
			subscriptionName: string;
			/** Length of the streak that just ended. */
			consecutiveFailures: number;
	  }
	| {
			/**
			 * The computer settled on battery and Cue started holding work, or
			 * the hold ended. One of each per hold, not one per subscription:
			 * these are what the desktop turns into its two notices.
			 */
			type: 'batteryHoldStarted' | 'batteryHoldEnded';
			/** An agent the hold covers, for the notice's jump target. */
			sessionId: string;
			message: string;
	  }
	| {
			/**
			 * A subscription started waiting for power, or stopped waiting.
			 * Refreshes the held state in open views; raises no notice.
			 */
			type: 'batteryHeldChanged';
			sessionId: string;
			subscriptionName: string;
	  }
	| { type: 'zombieProcess'; pid: number; runId: string }
	| {
			type: 'pathTraversalBlocked';
			kind: 'glob' | 'watcher' | 'prompt';
			pattern: string;
	  }
	| {
			type: 'policyEscalation';
			escalation: CuePendingEscalationSummary;
	  }
	| {
			type: 'policyBlocked';
			policyId: string;
			tier: CuePolicyTier;
			sessionId: string;
			subscriptionName: string;
			policyReceiptId?: string;
			message: string;
	  }
	| {
			type: 'circuitBreakerTripped';
			sessionId: string;
			subscriptionName: string;
			consecutiveFailures: number;
			cooldownUntil: number;
	  };

/** Narrowing helper for the renderer when matching by type string. */
export type CueLogPayloadType = CueLogPayload['type'];
