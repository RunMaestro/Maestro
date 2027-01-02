/**
 * Types for `maestro-cli dispatch --notify-on-complete` (dispatch with callback).
 *
 * A dispatch callback is an ephemeral, in-memory promise that "when THIS
 * dispatch finishes, wake the caller with a real turn in its live tab". It is
 * deliberately NOT a Cue subscription: Cue subscriptions are persistent YAML and
 * Cue dispatch spawns a fresh headless process, which would answer without the
 * orchestrator's accumulated context.
 */

/** Terminal status reported to the caller in {{DISPATCH_STATUS}}. */
export type DispatchCallbackStatus = 'completed' | 'failed' | 'timeout' | 'cancelled';

/**
 * Lifecycle of a callback entry.
 *
 * - `pending` - registered, but the dispatched process has not started yet.
 *   Exits observed in this state belong to a turn that was already running (or
 *   to a queued dispatch's predecessor) and must NOT fire the callback.
 * - `armed` - the dispatched process started; the next exit is ours.
 * - `grace` - the process exited with no Auto Run active. We wait a short grace
 *   window before firing, because the dispatched turn may have just kicked off
 *   an Auto Run whose state broadcast has not landed yet.
 * - `awaiting-autorun` - the process exited while an Auto Run is running in the
 *   target agent. We stay parked until the Auto Run's running -> not-running
 *   edge so an N-task run wakes the caller once, not N times.
 * - `awaiting-retry` - the turn failed and the renderer's Agent Resilience
 *   scheduled a resend of it (a quota or availability outage). The resend's
 *   spawn re-arms the entry; if the retry is dropped without one, it fires
 *   `failed` then. Without this the caller heard `failed` seconds into an
 *   outage and nothing when the resend finished the work.
 * - `awaiting-autodrive` - the turn ended well and Auto Drive is reading it, or
 *   has picked a message that is on its way. That message's spawn re-arms the
 *   entry; if none is sent, it fires then. The caller hears back once the agent
 *   is really done, not after the first turn that asked for a go-ahead.
 * - `fired` / `cancelled` - terminal.
 */
export type DispatchCallbackState =
	| 'pending'
	| 'armed'
	| 'grace'
	| 'awaiting-autorun'
	| 'awaiting-retry'
	| 'awaiting-autodrive'
	| 'fired'
	| 'cancelled';

/** What the dispatch site knows when it arms a callback. */
export interface DispatchCallbackRegistration {
	/** Agent the prompt was dispatched to. */
	targetAgentId: string;
	/** Tab within the target agent the prompt landed in. */
	targetTabId: string;
	/** Display name of the target agent (for the callback prompt). */
	targetName?: string;
	/** Agent to wake when the dispatch finishes. */
	callerAgentId: string;
	/**
	 * Specific caller tab to wake. Without one, the callback opens a new tab in
	 * the caller agent (never its active tab, which may be unrelated work).
	 */
	callerTabId?: string;
	/** Overrides the whole default callback prompt body. */
	callbackPrompt?: string;
	/**
	 * Give up and fire a `timeout` callback after this long. A prompt that has to
	 * queue starts this clock when its turn starts, not while it waits in line.
	 */
	timeoutMs: number;
	/** The prompt that was dispatched (surfaced as {{DISPATCH_PROMPT}}). */
	prompt: string;
	/**
	 * Arm immediately if a process for this tab already spawned in the recent
	 * past. Only safe for `--new-tab`, where the tab id is brand new and any
	 * spawn against it must be our dispatch - it closes the race where the
	 * renderer spawns before the new-tab ack round-trips back to the server.
	 * Never set this for an existing tab: a still-running predecessor turn would
	 * arm (and then fire) the callback.
	 */
	armFromRecentSpawn?: boolean;
	/** Held queue admission; unrelated spawns cannot arm this callback. */
	pendingAdmissionId?: string;
	/**
	 * Deliver to this Auto Run instead of waking a tab. Set when the dispatch ran
	 * inside an Auto Run task (`MAESTRO_CALLER_AUTORUN_ID`): the run waits for the
	 * result before its next turn, so there is no caller tab to wake and
	 * `callerTabId` / `callbackPrompt` are unused.
	 */
	autoRunId?: string;
}

export interface DispatchCallbackEntry extends DispatchCallbackRegistration {
	callbackId: string;
	/** Immutable queue identity survives release of the pending spawn fence. */
	admissionId?: string;
	/**
	 * Composite process session id the exit listener sees for this tab:
	 * `{agentId}-ai-{tabId}`. This is the correlation key - completions from
	 * other tabs of the same agent never match.
	 */
	processSessionId: string;
	/**
	 * The execution-queue item the prompt became, when the tab was busy. Several
	 * queued messages can share one tab, so this is what tells our turn from theirs.
	 */
	queueItemId?: string;
	/** Armed by a turn whose source could not name its message (see `noteSpawn`). */
	armedByUnnamedTurn?: boolean;
	/** Until when the item counts as waiting although the saved queue does not list it. */
	waitingUntil?: number;
	createdAt: number;
	expiresAt: number;
	state: DispatchCallbackState;
	/** Wall-clock ms when the dispatched process started (set on spawn). */
	startedAt?: number;
	exitCode?: number | null;
	/**
	 * The turn failed whatever its exit code said. Claude Code exits 0 when it is
	 * stopped, and a provider error can end a turn in band with exit 0.
	 */
	turnFailed?: boolean;
	/** Maestro ended the turn on request (Stop, a closed tab, a watchdog). */
	stopped?: boolean;
	/** The error the agent raised in the turn that ended. */
	errorMessage?: string;
	durationMs?: number;
	/**
	 * The renderer reported a pending retry for this tab while the process was
	 * still running, so a failing exit parks instead of firing.
	 */
	retryPending?: boolean;
	/**
	 * Tail of the display text the dispatched process emitted since it started.
	 * The source of {{DISPATCH_OUTPUT}}: History only gets an entry for this
	 * turn after an opt-in synopsis, long after the callback fires.
	 */
	output?: string;
}

/** What the exit of a dispatched turn says beyond its code. */
export interface DispatchExitFacts {
	/** See `DispatchCallbackEntry.turnFailed`. */
	turnFailed?: boolean;
	/** See `DispatchCallbackEntry.stopped`. A stopped turn did not complete. */
	stopped?: boolean;
	/** The agent's error, when the source of the exit carries it (a hosted turn). */
	errorMessage?: string;
}

/** Payload handed to the delivery side when a callback fires. */
export interface DispatchCallbackFire {
	entry: DispatchCallbackEntry;
	status: DispatchCallbackStatus;
	exitCode: number | null;
	/** Why it failed, in one line (`describeDispatchFailure`). Set on `failed`. */
	failureReason?: string;
	durationMs: number;
	/** Captured tail of the dispatched turn's output (see DispatchCallbackEntry.output). */
	output?: string;
	/**
	 * The callback waited for an Auto Run batch the turn started. `output` then
	 * holds only the turn's launch reply, so the batch summary in History wins.
	 */
	awaitedAutoRun?: boolean;
	/** Auto Run progress, when the dispatch ended via an Auto Run batch. */
	tasksCompleted?: number;
	tasksTotal?: number;
}
