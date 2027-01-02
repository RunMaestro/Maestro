import type { PluginJson } from '../plugins/primitives';
/**
 * Shared Cue contracts used across main, preload, and renderer.
 *
 * Keep these types runtime-agnostic and free of Node/Electron dependencies.
 */

import type { TaskSelectionMode, UsageStats } from '../types';
import type { RefusalReason } from '../stats-types';
import type { CueGateOnUnavailable } from './gate';
import type { CueBatteryWaitingSubscription, CueOnBattery } from './battery-hold';
import type { EffortLevel, ModelTier } from '../modelTiers';
import type { RunOnTarget } from '../local-models/run-on';
import type { CueFailureStreak } from './failure-streak';
import {
	CUE_SHELL_ARG_MODES,
	type CueBoundaryPreset,
	type CuePermissionMode,
	type CueShellArgMode,
	type CueSusFactorFailMode,
} from './policy-contracts';

export { CUE_SHELL_ARG_MODES, type CueShellArgMode };

/** Days of the week for scheduled triggers */
export type CueScheduleDay = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';

/** All valid schedule day values */
export const CUE_SCHEDULE_DAYS: CueScheduleDay[] = [
	'mon',
	'tue',
	'wed',
	'thu',
	'fri',
	'sat',
	'sun',
];

/** Event types that can trigger a Cue subscription */
export type CueEventType =
	| 'app.startup'
	| 'time.heartbeat'
	| 'time.scheduled'
	| 'time.once'
	| 'file.changed'
	| 'agent.completed'
	| 'autorun.completed'
	| 'github.pull_request'
	| 'github.issue'
	| 'github.label'
	| 'task.pending'
	| 'cli.trigger'
	| 'presence.return'
	| 'presence.leave'
	| 'power.battery'
	| 'power.ac'
	| 'system.wake'
	| 'agent.idle'
	| 'webhook.received'
	| 'plugin.event';

/** All valid event type values */
export const CUE_EVENT_TYPES: CueEventType[] = [
	'app.startup',
	'time.heartbeat',
	'time.scheduled',
	'time.once',
	'file.changed',
	'agent.completed',
	'autorun.completed',
	'github.pull_request',
	'github.issue',
	'github.label',
	'task.pending',
	'cli.trigger',
	'presence.return',
	'presence.leave',
	'power.battery',
	'power.ac',
	'system.wake',
	'agent.idle',
	'webhook.received',
	'plugin.event',
];

/** Default `away_minutes` for `presence.*` subscriptions that omit it. */
export const DEFAULT_PRESENCE_AWAY_MINUTES = 10;
/** How an Auto Run ended, as an `autorun.completed` event reports it. */
export type CueAutoRunEndStatus = 'completed' | 'stopped' | 'failed';

/** All valid Auto Run end statuses. */
export const CUE_AUTORUN_END_STATUSES: readonly CueAutoRunEndStatus[] = [
	'completed',
	'stopped',
	'failed',
];

/**
 * One finished Auto Run, as the client that drew its end reports it to the
 * engine (`cue:notifyAutoRunCompleted`). It becomes the payload of an
 * `autorun.completed` event: once per run, never once per task.
 *
 * `status` is how the run ended, not how well it went: `completed` ran to its
 * natural end (tasks may still be unchecked, and the two counts do not say
 * whether they are: the total includes tasks checked before the run),
 * `stopped` was ended early on purpose (Stop, Kill, an agent's halt marker),
 * `failed` ended on an agent error (ended while paused on one, or ran out
 * with one still standing).
 */
export interface CueAutoRunCompletion {
	/** The agent that ran the Auto Run. */
	sessionId: string;
	/** Folder-relative document names the run was given. Empty for a goal run. */
	documents: string[];
	completedTasks: number;
	totalTasks: number;
	status: CueAutoRunEndStatus;
	elapsedTimeMs: number;
	/**
	 * Set when a Cue `action: autorun` run launched this Auto Run: that Cue run's
	 * id, which the launch handed to the run and the run hands back here. The
	 * engine looks its own record of that launch up by it, so the event continues
	 * the launching run's chain. Absent for a run the user started.
	 */
	cueRunId?: string;
}

/** Most documents and longest name an `autorun.completed` report carries. */
const AUTORUN_COMPLETION_MAX_DOCUMENTS = 200;
const AUTORUN_COMPLETION_MAX_NAME_CHARS = 512;
/** Longest Cue run id a report may name. A run id is a UUID. */
const AUTORUN_COMPLETION_MAX_RUN_ID_CHARS = 128;

function nonNegativeNumber(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Read an untyped `cue:notifyAutoRunCompleted` argument. The channel is also
 * reachable over the web bridge, so the shape is checked here and never
 * trusted: a report with no agent or an unknown status is refused (null).
 */
export function parseCueAutoRunCompletion(raw: unknown): CueAutoRunCompletion | null {
	if (!raw || typeof raw !== 'object') return null;
	const value = raw as Record<string, unknown>;
	if (typeof value.sessionId !== 'string' || value.sessionId === '') return null;
	if (!CUE_AUTORUN_END_STATUSES.includes(value.status as CueAutoRunEndStatus)) return null;
	const documents = Array.isArray(value.documents)
		? value.documents
				.filter((name): name is string => typeof name === 'string' && name !== '')
				.slice(0, AUTORUN_COMPLETION_MAX_DOCUMENTS)
				.map((name) => name.slice(0, AUTORUN_COMPLETION_MAX_NAME_CHARS))
		: [];
	return {
		sessionId: value.sessionId,
		documents,
		completedTasks: Math.floor(nonNegativeNumber(value.completedTasks)),
		totalTasks: Math.floor(nonNegativeNumber(value.totalTasks)),
		status: value.status as CueAutoRunEndStatus,
		elapsedTimeMs: Math.floor(nonNegativeNumber(value.elapsedTimeMs)),
		...(typeof value.cueRunId === 'string' &&
		value.cueRunId !== '' &&
		value.cueRunId.length <= AUTORUN_COMPLETION_MAX_RUN_ID_CHARS
			? { cueRunId: value.cueRunId }
			: {}),
	};
}

/** Default `min_sleep_minutes` for `system.wake` subscriptions that omit it. */
export const DEFAULT_WAKE_SLEEP_MINUTES = 1;

/** Default `idle_minutes` for `agent.idle` subscriptions that omit it. */
export const DEFAULT_IDLE_MINUTES = 1;

/**
 * Per-subscription config for `webhook.received` triggers.
 *
 * Maestro runs one local HTTP listener (loopback-only by default) shared by
 * every `webhook.received` subscription across every agent. Each subscription
 * claims a path segment under `/cue/` and authenticates deliveries with its
 * own shared secret, so two projects can never read each other's payloads.
 *
 * Delivery URL: `http://127.0.0.1:<port>/cue/<path>`. Port and bind host come
 * from `MAESTRO_CUE_WEBHOOK_PORT` / `MAESTRO_CUE_WEBHOOK_HOST`; to accept
 * deliveries from the public internet, point a tunnel (ngrok, cloudflared) or
 * a reverse proxy at the loopback port rather than binding it to 0.0.0.0.
 */
export interface CueWebhookConfig {
	/** URL path segment under `/cue/`. Defaults to a slug of the subscription
	 *  name when omitted. Multiple subscriptions may share a path - every
	 *  matching subscription that authenticates receives the delivery. */
	path?: string;
	/** Literal shared secret. Discouraged: `cue.yaml` is normally committed.
	 *  Prefer {@link secret_env}. Exactly one of the two is required. */
	secret?: string;
	/** Name of an environment variable holding the shared secret. Read from
	 *  the Maestro process environment at delivery time, so rotating the
	 *  secret does not require a config edit. */
	secret_env?: string;
	/** When set, deliveries authenticate by HMAC-SHA256 over the raw request
	 *  body instead of by presenting the secret directly. The header value may
	 *  be bare hex or `sha256=<hex>` (GitHub / GitLab style). */
	signature_header?: string;
}

/**
 * Normalize a user-supplied webhook path (or a subscription name used as the
 * fallback) into a URL segment: lowercase, non-alphanumerics collapsed to
 * single hyphens, trimmed. Returns an empty string when nothing usable
 * survives, which the config validator reports as an error.
 *
 * Lives in the shared contract rather than the listener so the validator can
 * check a config without pulling the HTTP server into its import graph.
 */
export function normalizeWebhookPath(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

/** Valid GitHub state filters for polling triggers */
export type CueGitHubState = 'open' | 'closed' | 'merged' | 'all';

/** All valid GitHub state values */
export const CUE_GITHUB_STATES: CueGitHubState[] = ['open', 'closed', 'merged', 'all'];

/** Which kind of item a `github.label` subscription watches. */
export type CueGitHubLabelTarget = 'pr' | 'issue' | 'both';

/** All valid `gh_label_target` values */
export const CUE_GITHUB_LABEL_TARGETS: CueGitHubLabelTarget[] = ['pr', 'issue', 'both'];

/** What a subscription does when it fires. */
export type CueAction = 'prompt' | 'command' | 'notify' | 'autorun';

/** Sub-mode of a `command` action. */
export type CueCommandMode = 'shell' | 'cli';

/**
 * Toast notification config for `action: 'notify'` subscriptions.
 * Notify subscriptions surface a toast in the desktop UI via the owning
 * agent - clicking the toast jumps to that agent.
 *
 * Used primarily by `time.once` reminder/task subscriptions emitted from
 * `maestro-cli cue schedule --notify`, but any event type can drive a
 * notify action.
 */
export interface CueNotifyConfig {
	/** Toast body. When omitted, falls back to the subscription's `label`
	 *  (preferred), then `prompt`, then `name`. */
	message?: string;
	/** When true, render the toast as dismissible (no auto-timeout - the
	 *  user must explicitly close it). Maps to `notifyToast({ dismissible: true })`. */
	sticky?: boolean;
}

/** The three places a worktree-bound Auto Run can land. */
export const CUE_AUTORUN_WORKTREE_MODES = [
	'existing-open',
	'existing-closed',
	'create-new',
] as const;
export type CueAutoRunWorktreeMode = (typeof CUE_AUTORUN_WORKTREE_MODES)[number];

/**
 * Where an `action: 'autorun'` run executes when it is NOT the owning agent's
 * own checkout. The cue.yaml spelling of the Auto Run window's "Run in
 * Worktree" choice; `src/shared/cue/autorun-worktree.ts` converts it to and
 * from the `WorktreeRunTarget` the launch path speaks.
 *
 * Everything here is captured when the run is scheduled and resolved when it
 * FIRES, so each mode names something that can still be found then: an agent
 * id, a path on disk, or a branch to create.
 */
export interface CueAutoRunWorktree {
	mode: CueAutoRunWorktreeMode;
	/** `existing-open`: id of the worktree agent to run in. */
	agent_id?: string;
	/** `existing-closed`: absolute path of a worktree already on disk. */
	path?: string;
	/** `create-new`: branch the new worktree is created on. */
	branch?: string;
	/** Ref a new branch is cut from, and the pull request's target branch. */
	base_branch?: string;
	/** Open a pull request when the run finishes. Absent means no. */
	create_pr?: boolean;
}

/**
 * Auto Run config for `action: 'autorun'` subscriptions.
 *
 * An autorun subscription launches an Auto Run in the owning agent instead of
 * spawning a prompt. Paired with a `time.once` trigger this is what backs
 * "schedule this Auto Run for 6am" - the Cue engine already owns persistence,
 * the missed-fire grace window, and the activity log, so scheduling does not
 * need a second timer of its own.
 *
 * `documents` is deliberately a list of ABSOLUTE paths captured at schedule
 * time rather than a folder resolved when the run fires. An agent's Auto Run
 * folder is a mutable setting: resolving it late means repointing the folder
 * between scheduling and firing silently runs the agent against a different
 * set of documents than the user chose.
 */
export interface CueAutoRunConfig {
	/** Absolute paths to the `.md` documents to run, in order. Non-empty. */
	documents: string[];
	/** Per-document "uncheck every task when the run finishes" flags, aligned
	 *  index-for-index with {@link documents}. Absent means all-false. */
	reset_on_completion?: boolean[];
	/** Extra instructions prepended to the run, mirroring the Auto Run panel's
	 *  prompt box. */
	prompt?: string;
	/** Re-run the document set once every task is checked off. */
	loop_enabled?: boolean;
	/** Loop ceiling. Only meaningful when `loop_enabled` is true. */
	max_loops?: number;
	/** Run-scoped model override. Wins over the agent's configured model for
	 *  this run only and is never written back to the session. */
	model?: string;
	/** Run-scoped reasoning-effort override. Same scope rules as `model`. */
	effort?: string;
	/** "Fresh context per" in the Auto Run window: one agent turn per task
	 *  (`task`, the default when absent) or one per document (`document`). */
	task_selection_mode?: TaskSelectionMode;
	/** Where the run's model runs, in place of the agent's own model source
	 *  (`BatchRunConfig.runOn`). Absent means the agent's own. */
	run_on?: RunOnTarget;
	/** Ignore the documents' `MAESTRO:MODEL` hints and run every task on the
	 *  run's own model. Absent means the hints apply. */
	ignore_model_hints?: boolean;
	/** Resume on its own after an agent error pauses the run. Absent means ON,
	 *  as everywhere else (see `resolveAutoResumePolicy`). */
	auto_resume_on_error?: boolean;
	/** Minutes between auto-resume attempts. Absent means the default. */
	auto_resume_after_min?: number;
	/** Auto-resume attempt ceiling. Absent means the default. */
	max_auto_resumes?: number;
	/** Run in a worktree instead of the owning agent's own checkout. Absent
	 *  means the owning agent's checkout. */
	worktree?: CueAutoRunWorktree;
}

/**
 * A maestro-cli sub-command. Currently only `send` is supported, but the
 * shape leaves room for future sub-commands.
 */
export interface CueCommandCliCall {
	command: 'send';
	/** Session ID (or template variable) to send the message to. */
	target: string;
	/** Message body. Defaults to `{{CUE_SOURCE_OUTPUT}}` when omitted. */
	message?: string;
	/** Send into a fresh AI tab. Absent preserves the CLI's default tab behavior. */
	new_tab?: boolean;
	/**
	 * AI tab id (or template variable) within `target` to deliver into. The
	 * message waits behind a busy turn in that tab (`dispatch --tab --queue`),
	 * never moves the user's view, and the reply marks the tab unread. A tab
	 * that is gone when the run fires falls back to a new tab plus a toast, so
	 * the prompt is never dropped. Omitted: the agent's active tab.
	 */
	tab?: string;
}

/**
 * A `command` action - either an arbitrary shell command (PATH-aware, runs in
 * the owning session's project root) or a structured maestro-cli call.
 */
export type CueCommand =
	| { mode: 'shell'; shell: string; shell_arg_mode?: CueShellArgMode }
	| { mode: 'cli'; cli: CueCommandCliCall };

/**
 * A Cue subscription defines a trigger-action pairing.
 *
 * `action` defaults to `'prompt'` (run an AI agent with the substituted
 * `prompt`). When `action` is `'command'`, the subscription instead spawns a
 * shell command or invokes maestro-cli - see {@link CueCommand}.
 *
 * Note: prompt content is always materialized at config-load time. The raw YAML
 * `prompt_file` / `output_prompt_file` fields are resolved by the normalizer and
 * are NOT part of the runtime contract. See `CueSubscriptionDocument` in the
 * config normalizer if you need to know whether the prompt came from a file.
 */
export interface CuePluginSource {
	pluginId: string;
	topic: string;
	config: PluginJson;
}
export interface CuePluginEnvelope {
	/** Host-owned durable admission identity, bound by the event proof. */
	receiptId?: string;
	receiptKey?: string;
	recordRevision: string;
	pluginId: string;
	topic: string;
	consumerId: string;
	ownerAgentId: string;
	sourceGeneration: string;
	eventId: string;
	proof: string;
}
export interface CueSubscription {
	plugin?: CuePluginSource;
	name: string;
	event: CueEventType;
	enabled: boolean;
	prompt: string;
	output_prompt?: string;
	/** Action type - defaults to `'prompt'` when omitted. */
	action?: CueAction;
	/** Required when `action === 'command'`. */
	command?: CueCommand;
	/**
	 * How `{{CUE_*}}` values are delivered to `action: command` (`mode: 'shell'`).
	 * Default `'env-only'`. `'posix-quoted'` is forbidden on Windows `cmd.exe`.
	 */
	shell_arg_mode?: CueShellArgMode;
	interval_minutes?: number;
	schedule_times?: string[];
	schedule_days?: CueScheduleDay[];
	/** ISO-8601 timestamp at which a `time.once` subscription should fire.
	 *  Required for `time.once` events; ignored for all other event types.
	 *  Must include a timezone offset (Z or ±HH:MM) - the engine parses with
	 *  `Date.parse` and naive local-time strings produce surprising behavior
	 *  across DST boundaries and SSH-spawned remote runs. */
	fire_at?: string;
	/** Grace window (in minutes) for `time.once` subscriptions whose `fire_at`
	 *  has already passed when the engine starts (or hot-reloads cue.yaml).
	 *  If `now - fire_at <= grace_minutes`, the subscription fires immediately
	 *  on first poll; otherwise it self-destructs without firing and logs a
	 *  "missed" entry. Defaults to 360 (6h). Set to 0 to disable missed-fire
	 *  rescue entirely. Only meaningful for `time.once`. */
	grace_minutes?: number;
	/** Whether a `time.once` subscription should self-destruct (delete itself
	 *  from cue.yaml) after a failed or timed-out run. Default `true`:
	 *  one-shot tasks are consumed on every terminal status. Set `false` to
	 *  keep the subscription around for inspection / manual re-trigger after
	 *  a failure. Completed runs always self-destruct regardless of this flag.
	 *  Only meaningful for `time.once`. */
	self_destruct_on_failure?: boolean;
	/** How long the user must have been away from the machine for a
	 *  `presence.*` subscription to count it as an absence. For
	 *  `presence.return` it is the minimum absence that fires on return (so a
	 *  coffee break does not); for `presence.leave` it is how long after the
	 *  user stops using the machine the event fires. Minutes, >= 1. Defaults
	 *  to {@link DEFAULT_PRESENCE_AWAY_MINUTES}. Ignored by other event types. */
	away_minutes?: number;
	/** `presence.return` only. `0` / omitted fires on the very first sign of
	 *  use after the absence. A positive value waits that many minutes after
	 *  the return and fires only if the user is still there, so a quick
	 *  unlock-glance-lock does not fire and bursty return activity collapses
	 *  into one event. Minutes, >= 0. */
	settle_minutes?: number;
	/** `system.wake` only: the shortest sleep that fires, so closing the lid for
	 *  a moment does not. Minutes, >= 1. Defaults to
	 *  {@link DEFAULT_WAKE_SLEEP_MINUTES}. */
	min_sleep_minutes?: number;
	/** `agent.idle` only: how long the owning agent must have had nothing running
	 *  and nothing waiting. Minutes, >= 1. Defaults to
	 *  {@link DEFAULT_IDLE_MINUTES}. */
	idle_minutes?: number;
	/** Toast notification config for `action: 'notify'` subscriptions.
	 *  Required when `action === 'notify'`. See {@link CueNotifyConfig}. */
	notify?: CueNotifyConfig;
	/** Auto Run payload for `action: 'autorun'` subscriptions.
	 *  Required when `action === 'autorun'`. See {@link CueAutoRunConfig}. */
	auto_run?: CueAutoRunConfig;
	watch?: string;
	source_session?: string | string[];
	/** Stable session ID(s) for chain subscriptions (event === 'agent.completed').
	 *  Dual-written alongside `source_session` (session names) for backward
	 *  compatibility. On load, IDs are preferred; names are consulted only
	 *  when IDs are absent OR reference a deleted session. Using stable IDs
	 *  protects chain edges from breaking when an upstream agent is renamed.
	 *
	 *  `autorun.completed` reads both at run time: a finished Auto Run matches
	 *  when its agent is in `source_session_ids`, or when `source_session`
	 *  names it (by name or id). */
	source_session_ids?: string | string[];
	/** Subscription name(s) whose completion should fire this chain. Narrows
	 *  `source_session` matching by `event.payload.triggeredBy` so a chain sub
	 *  fires ONLY on completions produced by the listed upstream subs.
	 *
	 *  Why: `source_session` alone matches any run in that session. When a
	 *  command node shares a session with its downstream agent (`Schedule →
	 *  Cmd1(owner S1) → Agent1(S1)`), both Cmd1's and Agent1's completions
	 *  emit `agent.completed` for S1 - without this filter the chain
	 *  self-triggers on Agent1's own completion, and downstream fan-in subs
	 *  cross-fire on Cmd1's completion before Agent1 has run.
	 *
	 *  When omitted, falls back to session-only matching (legacy behavior).
	 *  The pipeline-editor serializer sets this on every chain sub so the
	 *  runtime can distinguish "this agent's upstream completed" from
	 *  "something else in the same session completed." */
	source_sub?: string | string[];
	fan_out?: string[];
	/** Stable session-id parallel to `fan_out`, one entry per fan-out target.
	 *  Mirrors the `source_session` / `source_session_ids` pair: ids survive
	 *  display-name renames, so the dispatcher prefers `fan_out_ids[i]` over
	 *  `fan_out[i]` when resolving a target. Without this, renaming a fan-out
	 *  target silently drops it from dispatch (the name in YAML no longer
	 *  matches any live session). Optional for backward compat with legacy
	 *  YAML; new writes always emit it alongside `fan_out`. */
	fan_out_ids?: string[];
	/** Per-target prompts for a fan-out subscription, one string per entry in
	 *  `fan_out`. Legacy inline shape - kept for round-tripping YAML written
	 *  by older versions or edited by hand. New writes prefer
	 *  `fan_out_prompt_files` so each agent's prompt lives in its own `.md`
	 *  file, mirroring what the UI shows per-agent. The normalizer resolves
	 *  `fan_out_prompt_files` into this field at load time so the runtime
	 *  dispatch path keeps reading one authoritative place. */
	fan_out_prompts?: string[];
	/** External `.md` file paths for per-agent fan-out prompts, one entry
	 *  per `fan_out` target (positional). Takes precedence over
	 *  `fan_out_prompts` on read: the normalizer resolves each file into the
	 *  corresponding `fan_out_prompts[i]` slot. Emitted by the editor when
	 *  fan-out targets have different prompts so each agent's prompt lives
	 *  in its own file instead of bloating the YAML. */
	fan_out_prompt_files?: string[];
	filter?: Record<string, string | number | boolean>;
	/** A condition in plain language that the event must meet before a run
	 *  starts, such as "the comment asks for a code change or reports a bug".
	 *  The `cue-gate` Local Models task answers it against the event payload;
	 *  a "no" skips the run and records a `gated` event with the reason.
	 *  Unlike `filter`, which drops an event before anything sees it, a gated
	 *  event is kept in the activity log. Manual triggers are not gated. A cost
	 *  control, not a security control: see `src/shared/cue/gate.ts`. */
	gate?: string;
	/** What a `gate` does when its model cannot answer (the task is off, the
	 *  model is not installed, the server is down). `'run'` (the default)
	 *  starts the run and warns the user; `'skip'` records a `gated` event
	 *  instead. Ignored without a `gate`. */
	gate_on_unavailable?: CueGateOnUnavailable;
	/** Whether the `injection-screen` Local Models task scores the untrusted
	 *  text of an event (an issue, its comments, a webhook payload) before a
	 *  run starts. A value at or above `injection_threshold` blocks the run and
	 *  records a `blocked-injection` event. Absent means the default: every
	 *  GitHub and webhook event is screened, and so is an `action: command`
	 *  subscription that substitutes an untrusted variable. See
	 *  `src/shared/cue/injection-screen.ts` for the failure policy. */
	screen_injection?: boolean;
	/** The score (above 0, at most 1) at or above which a screened value
	 *  blocks the run. Absent means 0.8. */
	injection_threshold?: number;
	/** Whether this subscription waits for power while the computer runs on
	 *  battery. Absent means it follows the app's Save battery setting, which
	 *  holds agent work on a clock or a GitHub poll. `'run'` starts it on
	 *  battery anyway (work with a deadline); `'hold'` makes it wait whatever
	 *  the setting says (a heavy shell command). A manual run never waits. Not
	 *  accepted on `time.once`, `cli.trigger` or `plugin.event`. See
	 *  `src/shared/cue/battery-hold.ts`. */
	on_battery?: CueOnBattery;
	repo?: string;
	poll_minutes?: number;
	gh_state?: CueGitHubState;
	/** Which kind of item a `github.label` subscription watches: pull requests
	 *  only, issues only, or both. Defaults to `'both'`. Ignored by every
	 *  other event type. */
	gh_label_target?: CueGitHubLabelTarget;
	/** Labels a `github.label` subscription fires on. Matched case-insensitively
	 *  against the label that was just added. Empty / omitted = fire on ANY
	 *  label being added. Ignored by every other event type. */
	gh_labels?: string[];
	/** Re-fire this subscription when a tracked PR/issue receives new activity
	 *  (comments, edits, reviews, label changes) after its initial discovery.
	 *  Default `false` (legacy behavior: fire once per item on creation).
	 *  Only meaningful for `github.pull_request` and `github.issue` events. */
	retrigger_on_comments?: boolean;
	/** Per-item cap on re-trigger fires when `retrigger_on_comments` is true.
	 *  Counts re-fires only - the initial discovery fire is always allowed.
	 *  Omitted = default 10. Positive integer = explicit cap.
	 *  `0` = unlimited (sentinel chosen over `null` so the field is a single
	 *  numeric type for validation). Once a PR/issue hits its cap the poller
	 *  freezes its tracked revision so raising the cap later resumes from
	 *  the right point instead of replaying stale activity. */
	max_notifications?: number;
	/** Listener config for `webhook.received` events. Required for that event
	 *  type; ignored for all others. See {@link CueWebhookConfig}. */
	webhook?: CueWebhookConfig;
	agent_id?: string;
	label?: string;
	fan_in_timeout_minutes?: number;
	fan_in_timeout_on_fail?: 'break' | 'continue';
	/** Subset of `source_session` whose output to include in {{CUE_SOURCE_OUTPUT}}.
	 *  When omitted, all sources' outputs are included (backward-compatible default).
	 *  Set by the pipeline editor for "passthrough" edges where the source must
	 *  complete before the target fires but its output should NOT be injected. */
	include_output_from?: string[];
	/** Sources whose output should be forwarded through this agent to downstream
	 *  agents. The output is attached to this agent's completion event payload so
	 *  agents later in the chain can access it via per-source template variables
	 *  like {{CUE_OUTPUT_<NAME>}}. */
	forward_output_from?: string[];
	/** Model tier for the agent run (`low | medium | high`), mapped per provider
	 *  by `resolveTierModel` (Claude: `high` -> `opus`). Mutually exclusive with
	 *  `model`. Omitted = the agent's configured model. Fan-out targets share it.
	 *  Ignored by `action: command` and `action: notify`. */
	tier?: ModelTier;
	/** Exact model id handed to the agent verbatim. For a model a tier cannot
	 *  name, or a provider with no tier table (Codex, OpenCode). Mutually
	 *  exclusive with `tier`. */
	model?: string;
	/** Effort level (`low | medium | high`), mapped to the provider's own ladder
	 *  by `resolveEffortLevel` (Claude: `high` -> `max`). Omitted = the agent's
	 *  configured effort. */
	effort?: EffortLevel;
	/**
	 * @deprecated Replaced by a downstream `action: command` subscription with
	 * `command: { mode: 'cli', cli: { command: 'send', target } }`. The
	 * normalizer migrates legacy YAML automatically; new code should not write
	 * this field.
	 */
	cli_output?: {
		target: string;
	};
	/** Hex color of the visual pipeline this subscription belongs to
	 *  (e.g. `#06b6d4`). All subscriptions in the same pipeline share this
	 *  value. When absent on load, the renderer falls back to palette-order
	 *  derivation; the next save re-stamps a value. Persisting this in YAML
	 *  keeps colors stable across Dashboard tab switches, modal reopens, and
	 *  app restarts. Must be a 7-character hex string (`#RRGGBB`). */
	pipeline_color?: string;
	/** Name of the visual pipeline this subscription belongs to.
	 *  Authoritative for grouping subscriptions into pipelines on load.
	 *  All subscriptions in one pipeline share the same value. Decouples
	 *  pipeline membership from the subscription-name convention
	 *  (`<name>`, `<name>-chain-N`), so editing a single subscription's
	 *  `name` no longer splits a pipeline or loses its chain links. When
	 *  absent on load (legacy YAML), the loader falls back to parsing the
	 *  `-chain-N` suffix off subscription names. */
	pipeline_name?: string;
	/** Stable visual-node identifier for the subscription's target node
	 *  (single-target subs only - fan-out uses `fan_out_node_keys`).
	 *  Lets the loader distinguish "two separate visual nodes pointing at
	 *  the same agent_id" from "one shared node with multiple inputs":
	 *  subs sharing an `agent_id` but different `target_node_key` values
	 *  emit separate visual nodes; sharing the same key collapses to one
	 *  node (explicit user-drawn fan-in). Absent on legacy YAML - the
	 *  loader falls back to dedup-by-sessionName behavior so legacy
	 *  pipelines keep loading. */
	target_node_key?: string;
	/** Stable visual-node identifiers parallel to `fan_out`, one per
	 *  position. Same dedup semantics as `target_node_key`: positions
	 *  carrying distinct keys render as separate visual nodes. */
	fan_out_node_keys?: string[];
	/** Execution permission level for prompt runs. External triggers default
	 *  to `'standard'` (`'readonly'` under `strict`); `'full'` requires a Tier 3 waiver. */
	permission_mode?: CuePermissionMode;
	/** Per-subscription override for upstream source output char cap (default 5000, max 100000). */
	source_output_max_chars?: number;
	/** Per-subscription override for run output char cap (companion to `source_output_max_chars`). */
	max_output_chars?: number;
	/** Per-subscription override for raw webhook body cap (default 10000, max 100000). */
	webhook_body_max_chars?: number;
	/** Per-subscription CLI send timeout in ms (default 30000, range 5000..120000). */
	cli_send_timeout_ms?: number;
	/** Per-subscription file watcher debounce in ms (default 5000, range 500..60000). */
	file_debounce_ms?: number;
	/** Per-subscription debounce override in ms (companion to `file_debounce_ms`). */
	debounce_ms?: number;
	/** Additional ignore globs merged with default ignores (.git/**, node_modules/**, .maestro/**). */
	watch_ignore?: string[];
	/** Self-edit suppression window in ms after a Cue run writes files in projectRoot (default 3000). */
	self_edit_cooldown_ms?: number;
	/** Explicitly opt into allowing a file.changed subscription to retrigger on Cue-initiated edits (Tier 2). */
	allow_self_retrigger?: boolean;
	/** Per-subscription sliding-window rate limit override (runs per hour). */
	max_runs_per_hour?: number;
}

/** Global Cue settings */
export interface CueSettings {
	timeout_minutes: number;
	timeout_on_fail: 'break' | 'continue';
	max_concurrent: number;
	/**
	 * Opt-in separate lane for `action: command` runs (1-10). When set, command
	 * runs are counted against this cap on their own per-agent counter, and
	 * `max_concurrent` covers only the remaining (agent prompt and notify)
	 * runs, so a long agent prompt cannot delay a shell job that must start on
	 * time.
	 *
	 * Unset (the default) keeps commands in the shared `max_concurrent` slots.
	 * In memory the key is ABSENT when off, never `undefined`: the settings
	 * block is dumped back to YAML and js-yaml refuses an `undefined` value.
	 * `0` is accepted in YAML and from the Settings panel as an explicit "off";
	 * the normalizer drops it, and `saveSettings` treats it as a clear.
	 */
	max_concurrent_commands?: number;
	queue_size: number;
	/**
	 * When multiple agents share the same projectRoot, the config is otherwise
	 * loaded N times (once per agent) and every trigger fires N times. Setting
	 * `owner_agent_id` pins execution to a single agent. Accepts either the
	 * agent's internal session id (UUID) or its display name.
	 *
	 * When unset and multiple agents share a projectRoot, the first agent in
	 * the session list wins (deterministic per launch).
	 */
	owner_agent_id?: string;
	/**
	 * Run the 0DIN.ai SusFactor prompt-injection check on GitHub issue/PR bodies
	 * and comments before an agent sees them. Suspicious items are blocked and
	 * the user is notified instead of being processed.
	 *
	 * NOTE ON EGRESS: enabling this POSTs the text of every scored issue body and
	 * comment - including those in private repositories - to defense.0din.ai. The
	 * check also no-ops unless `ODIN_API_TOKEN` is set in the environment.
	 *
	 * Defaults to false: the local prompt-injection screen
	 * (`src/shared/cue/injection-screen.ts`) checks the same text on this machine.
	 * A managed policy can still require it.
	 */
	susfactor_enabled?: boolean;
	/**
	 * Score at or above which an item is blocked, on a 0-1 scale, applied to the
	 * highest-scoring chunk of the content rather than the document as a whole.
	 *
	 * Defaults to 0.95. Measured against the live endpoint, benign engineering
	 * prose topped out around 0.86 while real injections landed at 0.96-0.999,
	 * so 0.95 sits inside that gap. Lowering it below ~0.9 starts blocking
	 * ordinary security-flavored text such as "stop logging the bearer token".
	 */
	susfactor_threshold?: number;
	/**
	 * Consecutive failed (or timed-out) runs of one subscription before it
	 * reads as failing: a red toast names the subscription and agent, and the
	 * dashboard and `cue list` show it as failing until a run succeeds. A
	 * second alert fires at ten times this count; nothing more until recovery.
	 * `0` turns the alert off.
	 *
	 * Defaults to 3 (`DEFAULT_CUE_FAILURE_ALERT_THRESHOLD`).
	 */
	failure_alert_threshold?: number;
	/** Requested boundary preset hint (evaluated against host preset and enterprise ceiling). */
	preset?: CueBoundaryPreset;
	/** Max concurrent Cue runs across all sessions/agents in this Maestro instance. */
	max_global_concurrent?: number;
	/** Max chain hops from root trigger (replaces hardcoded MAX_CHAIN_DEPTH=10). */
	max_chain_depth?: number;
	/** Max total runs spawned within a single chainRootId tree (default 25). */
	max_chain_runs?: number;
	/** Sliding-window cap on runs per hour per subscription (default 60). */
	max_runs_per_hour?: number;
	/** Consecutive failures before tripping subscription circuit breaker (default 5). */
	circuit_breaker_failures?: number;
	/** Cooldown in minutes after circuit breaker trips before half-open probe (default 15). */
	circuit_breaker_cooldown_minutes?: number;
	/** Rolling 24h USD spend cap across Cue runs. Estimated at API list price. Default: the preset's (none outside Strict). */
	max_cost_usd_per_day?: number;
	/** Rolling 24h token cap. Default: the preset's (none outside Strict). */
	max_tokens_per_day?: number;
	/** Behavior when 0DIN SusFactor is unreachable or unconfigured. */
	susfactor_fail_mode?: CueSusFactorFailMode;
	/** Max characters scored and injected for external bodies/comments (default 20000). */
	susfactor_max_chars?: number;
}

/** Highest accepted `settings.max_concurrent_commands`. */
export const MAX_CUE_CONCURRENT_COMMANDS = 10;

/**
 * The command-lane cap a raw `settings.max_concurrent_commands` value turns
 * on, or `undefined` when it leaves the lane off: unset, `0`, or anything that
 * is not an integer in 1..`MAX_CUE_CONCURRENT_COMMANDS`. An invalid value
 * falls back to the shared-slot behavior instead of a lane that never admits.
 */
export function resolveCommandLaneCap(raw: unknown): number | undefined {
	return typeof raw === 'number' &&
		Number.isInteger(raw) &&
		raw >= 1 &&
		raw <= MAX_CUE_CONCURRENT_COMMANDS
		? raw
		: undefined;
}

/** Default Cue settings */
export const DEFAULT_CUE_SETTINGS: CueSettings = {
	timeout_minutes: 30,
	timeout_on_fail: 'break',
	max_concurrent: 1,
	queue_size: 512,
	susfactor_enabled: false,
	susfactor_threshold: 0.95,
	failure_alert_threshold: 3,
};

/**
 * Drop the settings that belong to ONE cue.yaml from a settings object, so the
 * Settings -> Encore Features -> Maestro Cue panel neither reads nor writes
 * them. That panel reads the first agent's settings and saves the whole object
 * into EVERY cue.yaml, so a per-root value carried through it would overwrite
 * every other project's own choice:
 * - `owner_agent_id` names an agent at that root only (a broadcast owner flags
 *   every other project with a bogus ownership warning).
 * - `failure_alert_threshold` is a per-project choice the panel does not show
 *   (a broadcast would replace one project's `0` opt-out with another's `3`).
 */
export function withoutPerRootCueSettings(settings: CueSettings): CueSettings {
	const { owner_agent_id: _owner, failure_alert_threshold: _threshold, ...global } = settings;
	return global;
}

/**
 * Optional global Cue settings that the Settings panel may explicitly clear
 * back to unset (inheriting the active boundary preset or default). Never
 * includes per-root keys (`owner_agent_id`, `failure_alert_threshold`).
 */
export const CLEARABLE_CUE_SETTING_KEYS = [
	'max_concurrent_commands',
	'max_global_concurrent',
	'max_chain_depth',
	'max_chain_runs',
	'max_runs_per_hour',
	'circuit_breaker_failures',
	'circuit_breaker_cooldown_minutes',
	'max_cost_usd_per_day',
	'max_tokens_per_day',
	'susfactor_threshold',
	'susfactor_fail_mode',
	'susfactor_max_chars',
] as const;

export type ClearableCueSettingKey = (typeof CLEARABLE_CUE_SETTING_KEYS)[number];

/**
 * Result of saving the global Cue settings to every known cue.yaml.
 * `writtenRoots` empty and `failedRoots` empty: there was no cue.yaml to write.
 * A root in `failedRoots` kept its old settings on disk and in memory.
 */
export interface CueSaveSettingsResult {
	writtenRoots: string[];
	failedRoots: string[];
}

/** Top-level Cue configuration */
export interface CueConfig {
	subscriptions: CueSubscription[];
	settings: CueSettings;
	/**
	 * When true, a local cue.yaml with `subscriptions: []` will NOT walk to
	 * an ancestor cue.yaml looking for shared pipelines. Lets a sub-project
	 * deliberately opt out of inherited pipelines without having to delete
	 * the file. Defaults to false (legacy fallback behaviour).
	 */
	no_ancestor_fallback?: boolean;
}

/** An event instance produced by a trigger */
export interface CueEvent {
	pluginSource?: CuePluginEnvelope;
	id: string;
	type: CueEventType;
	timestamp: string;
	triggerName: string;
	payload: Record<string, unknown>;
}

/**
 * Status of a Cue run.
 *
 * Two statuses are not runs, because nothing was spawned (see
 * {@link isCueRunSkipped}):
 *
 * - `gated`: the subscription's `gate` said the event does not need a run. It
 *   is recorded so the activity list can show the event and the reason. It is
 *   not a failure.
 * - `blocked-injection`: the prompt-injection screen refused the run, or held it
 *   because nothing could score the text. It IS a failure the user has to see (see {@link isCueRunBlocked}), but it spent no
 *   agent time, so it stays out of run counts and averages.
 */
export type CueRunStatus =
	| 'running'
	| 'completed'
	| 'failed'
	| 'timeout'
	| 'stopped'
	| 'gated'
	| 'blocked-injection'
	| 'paused_policy'
	| 'blocked_policy';

/**
 * Whether a status records an event that was skipped before anything was
 * spawned. Code that counts runs, run time, or tokens leaves these out.
 */
export function isCueRunSkipped(status: CueRunStatus | string): boolean {
	return status === 'gated' || status === 'blocked-injection';
}

/**
 * Whether a status records a run the prompt-injection screen refused. Unlike
 * `gated`, a block is a failure: pipeline health, History, and the group
 * failure count all keep it.
 */
export function isCueRunBlocked(status: CueRunStatus | string): boolean {
	return status === 'blocked-injection';
}

/** Result of a completed (or failed/timed-out) Cue run */
export interface CueRunResult {
	/** False only when the real executor proves no child was launched. */
	executionStarted?: boolean;
	/**
	 * True when the provider finished the turn, and the run is `failed` only
	 * because it refused tool calls nobody could approve. The credentials worked,
	 * so the output of such a run is never read for a sign-in failure.
	 */
	failedOnlyOnRefusedCalls?: boolean;
	runId: string;
	sessionId: string;
	sessionName: string;
	subscriptionName: string;
	/**
	 * Human-friendly pipeline label (e.g. "PR Triage Main") taken from the
	 * subscription's `pipeline_name`. Optional: legacy YAML and ad-hoc subs
	 * without a named pipeline leave this undefined, in which case
	 * `buildCueRunSummary` falls back to stripping the `-chain-N` / `-fanin`
	 * suffix off `subscriptionName` to derive a base label.
	 */
	pipelineName?: string;
	event: CueEvent;
	status: CueRunStatus;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	durationMs: number;
	startedAt: string;
	endedAt: string;
	/**
	 * Provider session id (e.g. Claude's `session_id`) parsed from the agent's
	 * stdout. Distinct from `sessionId`, which is the Maestro agent id. Used by
	 * the Cue stats dashboard to attribute token usage to the on-disk session
	 * file the run actually produced. Undefined for shell/CLI command runs (no
	 * AI session) and for runs whose stdout carried no parseable session id.
	 */
	providerSessionId?: string | null;
	/**
	 * Token usage delta-normalized from the agent's own stdout stream as it
	 * ran (maestro-lib's `BufferedLineReader` + `UsageAccumulator`, the same
	 * primitives desktop chat and the CLI use), NOT read back from the
	 * provider's on-disk session file. `cue-token-accessor.ts`'s post-hoc
	 * lookup is the dashboard's primary source and covers more fields
	 * (cost, precise windows) for local runs, but it cannot resolve token
	 * totals for an SSH-remote Cue run at all - the session file lives on
	 * the remote host - and returns `coverage: 'partial'` with zeros for
	 * every such run. This field is populated from the stream regardless of
	 * where the process ran, so it is the only usage figure available for a
	 * remote pipeline. Undefined for shell/CLI command runs (no AI stream to
	 * parse), for agents with no usage events in-stream, and for runs whose
	 * output never produced one.
	 */
	usage?: UsageStats | null;
	/**
	 * Set when a refusal is what ended the run, so the statistics count it as
	 * refused and not as failed or completed. The run's `status` is unchanged, and
	 * so is everything that follows from it (chains, alerts, History).
	 */
	refusal?: RefusalReason;
	/** Authenticated receipt ID from `policy-receipts.sqlite` when a policy event governed this run. */
	policyReceiptId?: string | null;
	/** Canonical `policyId` associated with a `paused_policy`, `blocked_policy`, or waived run. */
	policyId?: string | null;
}

/** Status summary for a Cue-enabled session */
export interface CueSessionStatus {
	sessionId: string;
	sessionName: string;
	toolType: string;
	projectRoot: string;
	enabled: boolean;
	subscriptionCount: number;
	activeRuns: number;
	lastTriggered?: string;
	nextTrigger?: string;
	/** Populated when this session's unowned subscriptions are suppressed because
	 *  ownership of its cue.yaml is contested (multiple agents in the same
	 *  projectRoot) or unresolvable (owner_agent_id matches no agent). The
	 *  dashboard renders a red indicator with this text as the tooltip. */
	ownershipWarning?: string;
	/** Subscriptions on this agent whose consecutive-failure streak reached the
	 *  alert threshold. Omitted when none are failing. The dashboard shows the
	 *  agent as Failing (red) instead of Active while this is non-empty. */
	failingSubscriptions?: CueFailureStreak[];
	/** Subscriptions on this agent with work waiting for power. Omitted when
	 *  none are. */
	batteryWaiting?: CueBatteryWaitingSubscription[];
}

/** Session data with subscriptions for the Cue graph visualization */
export interface CueGraphSession {
	sessionId: string;
	sessionName: string;
	toolType: string;
	subscriptions: CueSubscription[];
	/**
	 * When this install first saw each pipeline the subscriptions above belong
	 * to, epoch ms by pipeline name. A pipeline the engine has not loaded yet has
	 * no entry. See `src/main/cue/cue-pipeline-first-seen.ts`.
	 */
	pipelineFirstSeenAt?: Record<string, number>;
}
