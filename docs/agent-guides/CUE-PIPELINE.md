<!-- Verified 2026-04-10 against origin/rc (06e5a2eb3) -->

# Cue Pipeline System

Guide for `src/main/cue/` - Maestro's event-driven automation engine.

> **Branch note:** Cue source lives on the `rc` branch (not yet merged to `main`). The compiled output exists at `dist/main/cue/`. This guide was significantly refactored on rc: trigger sources moved into `src/main/cue/triggers/`, config parsing/validation into `src/main/cue/config/`, and new service modules (completion, dispatch, query, recovery, session-runtime, session-registry, session-state) were extracted from the engine.

---

## Overview

Cue is an event-driven automation system that triggers AI agent prompts in response to events. It reads YAML configuration files (`maestro-cue.yaml` or `.maestro/cue.yaml`) from each agent's project root and manages the full lifecycle: detecting events, queuing executions, spawning agent processes, tracking completions, and propagating results through chains.

### Supported Trigger Types

The trigger types defined in `CUE_EVENT_TYPES` (`src/shared/cue/contracts.ts`):

| Event Type                           | Description                                                                   | Source Module                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `app.startup`                        | Fires once per process lifecycle on Electron launch                           | `cue-session-runtime-service` (runtime loop)                                             |
| `time.heartbeat`                     | Periodic interval timer ("run every N minutes")                               | `triggers/cue-heartbeat-trigger-source.ts`                                               |
| `time.scheduled`                     | Cron-like triggers (specific times/days)                                      | `triggers/cue-scheduled-trigger-source.ts`                                               |
| `time.once`                          | One-shot wall-clock trigger (`fire_at`, self-destructs after)                 | `triggers/cue-once-trigger-source.ts`                                                    |
| `file.changed`                       | File system change via chokidar watcher                                       | `triggers/cue-file-watcher-trigger-source.ts`                                            |
| `agent.completed`                    | Fires when another agent finishes                                             | `cue-completion-service.ts` (reactive)                                                   |
| `autorun.completed`                  | Fires once when an agent's Auto Run ends                                      | `cue-completion-service.ts` (reactive)                                                   |
| `github.pull_request`                | New PRs detected via `gh` CLI polling / optional webhook                      | `triggers/cue-github-poller-trigger-source.ts`                                           |
| `github.issue`                       | New issues detected via `gh` CLI polling / optional webhook                   | `triggers/cue-github-poller-trigger-source.ts`                                           |
| `github.label`                       | A label added to a PR or issue (repo issue-event feed)                        | `triggers/cue-github-poller-trigger-source.ts`                                           |
| `task.pending`                       | Unchecked markdown tasks (`- [ ]`) found in watched files                     | `triggers/cue-task-scanner-trigger-source.ts`                                            |
| `cli.trigger`                        | Manually fired via `maestro-cli cue trigger`                                  | `cue-engine.ts` (`triggerSubscription`)                                                  |
| `webhook.received`                   | Inbound authenticated HTTP delivery on local webhook listener                 | `triggers/cue-webhook-trigger-source.ts`                                                 |
| `plugin.event`                       | Durable plugin event emitted through the plugin runtime                       | `triggers/cue-plugin-trigger-source.ts`                                                  |
| `presence.return` / `presence.leave` | The user comes back to / steps away from the machine (OS lock + idle signals) | `triggers/cue-presence-trigger-source.ts` over `cue-presence-monitor.ts`                 |
| `power.battery` / `power.ac`         | This computer switched to battery / back to mains, and it lasted              | `triggers/cue-power-trigger-source.ts` over `cue-power-monitor.ts`                       |
| `system.wake`                        | This computer wakes from a sleep of at least `min_sleep_minutes`              | `triggers/cue-wake-trigger-source.ts` over `utils/sleep-tracker.ts`                      |
| `agent.idle`                         | The owning agent has had no work for `idle_minutes`                           | `triggers/cue-idle-trigger-source.ts` over `cue-idle-monitor.ts` and `cue-agent-work.ts` |

### Execution Patterns

- **Fan-out:** A single subscription fires its prompt against multiple target sessions in parallel.
- **Fan-in:** A subscription waits for multiple source sessions to complete before firing.
- **Chain propagation:** When an agent completes a Cue run, its completion event can trigger downstream subscriptions (with a depth guard of 10 to prevent infinite loops).
- **Two-phase runs:** A subscription can define an `output_prompt` that executes after the main prompt succeeds, using the main output as context.

---

## Module Reference

### cue-types.ts (~57 lines)

Thin re-export shim. Most type definitions have moved to `src/shared/cue/` (canonical). This file re-exports the shared types, defines `AgentCompletionData` (main-process only), provides the `createCueEvent()` factory, and exports `CUE_YAML_FILENAME`.

Canonical types now live in `src/shared/cue/contracts.ts` (re-exported via `src/shared/cue/index.ts`):

- `CueEventType` - Union of every trigger type (including `app.startup`, `time.once`, `cli.trigger`, `webhook.received`, and `plugin.event`)
- `CueSubscription` - A trigger-prompt pairing with optional filter, fan-out, schedule, watch pattern, etc.
- `CueSettings` - Global config: `timeout_minutes` (default 30), `timeout_on_fail` ("break"/"continue"), `max_concurrent` (default 1), `max_concurrent_commands` (optional 1-10, separate lane for `action: command`), `queue_size` (default 512, max 10000)
- `CueConfig` - Top-level parsed YAML: `{ subscriptions, settings }`
- `CueEvent` - An event instance with id, type, timestamp, triggerName, payload
- `CueRunResult` - Result of a completed/failed run (stdout, stderr, exitCode, durationMs, etc.)
- `CueSessionStatus` - Status summary per agent (subscription count, active runs, next trigger)
- `CueGraphSession` - Session + subscriptions for the pipeline graph visualization
- `DEFAULT_CUE_SETTINGS`, `CUE_EVENT_TYPES`, `CUE_GITHUB_STATES`, `CUE_SCHEDULE_DAYS`

### cue-engine.ts (~398 lines)

The central coordinator. Manages session lifecycle, wires up all event sources, and dispatches through the execution pipeline. On rc, much of the heavier logic has been extracted into dedicated service modules (`cue-completion-service.ts`, `cue-dispatch-service.ts`, `cue-query-service.ts`, `cue-recovery-service.ts`, `cue-session-runtime-service.ts`, `cue-session-registry.ts`, `cue-session-state.ts`).

**Class: `CueEngine`**

Constructor dependencies (`CueEngineDeps`):

- `getSessions()` - Returns all active sessions
- `hasStoredSession(id)` - Checks the raw persisted owner independently of active/dormant filtering; only an explicitly removed stored owner permits terminal durable-row cleanup.
- `onCueRun()` - Spawns a Cue execution
- `onStopCueRun()` - Stops a running execution
- `onLog()` - Logging callback
- `onPreventSleep()` / `onAllowSleep()` - Power management integration

Key public methods:

- `start(reason?)` / `stop()` - Enable/disable the engine; `reason` (`'system-boot'` vs `'user-toggle'`) gates whether `app.startup` fires
- `refreshSession(sessionId, projectRoot)` - Asynchronously hot-reloads YAML via `sessionRuntimeService`; callers must await or handle its rejected promise
- `removeSession(sessionId)` - Delegates to `sessionRuntimeService` to tear down subscriptions and clear ordinary queue rows; durable rows remain parked across root moves/temporary filtering unless the raw persisted owner is actually absent. `onDurableRowsDetached` reports only detached queued rows to the engine after map mutation; it never retries synchronously. If the startup snapshot failed, these IDs are merged into the eventual snapshot without replaying still-active current-start writes. Stop All clears live state immediately; retained queued durable rows can retry on a later refresh/heartbeat while Cue remains enabled, with fresh authority. Active stopped runs are not included.
- `notifyAgentCompleted(sessionId, completionData?)` - Handles `agent.completed` triggers; routes to `completionService`. A hosted (Federation) agent's chat turn has no process exit here: `createHostedTurnEndFeed()` (`src/main/federation/hosted-turn-end.ts`) calls it on the turn's `outcome`, on the computer that sent the message only
- `getStatus()` / `getActiveRuns()` / `getActivityLog()` / `getQueueStatus()` / `getSettings()` / `getGraphData()` - Read-only projections via `queryService`
- `stopRun(runId)` / `stopAll()` / `isEnabled()` / `clearQueue()` / `clearFanInState()` / `hasCompletionSubscribers()` - Run/state control
- `triggerSubscription(subscriptionName)` - Manual "Run Now" by subscription name

Note: per-session `initSession` and central `dispatchSubscription` are not exposed as public `CueEngine` methods - they live on `CueSessionRuntimeService` and `CueDispatchService` respectively, invoked internally by `start()` and by trigger-source callbacks.

The runtime installs its YAML watcher before loading the configuration. A filesystem read failure preserves the existing subscriptions and trigger sources but invalidates the loaded-file snapshot, so watcher reconciliation retries even when the file bytes are unchanged. Confirmed removal still tears down the configuration; a transient missing read is rechecked before removing a live registration.

Composed submodules (created in constructor):

- `CueRunManager` - Concurrency control and execution
- `CueFanInTracker` - Multi-source completion tracking
- `CueHeartbeat` - Sleep detection and heartbeat writing
- `CueActivityLog` - In-memory ring buffer of recent results

### cue-executor.ts (~520 lines)

Spawns background agent processes when triggers fire. Follows the same spawn pattern as Auto Run via `process:spawn`.

**Key functions:**

- `executeCuePrompt(config)` - Main execution function:
  1. Resolves prompt (file path or inline text)
  2. Populates template context with Cue event data (file paths, GitHub metadata, task lists, source output)
  3. Substitutes template variables
  4. Builds agent spawn args via `buildAgentArgs()` / `applyAgentConfigOverrides()`
  5. Applies SSH wrapping if configured (`wrapSpawnWithSsh()`)
  6. Spawns the process, captures stdout/stderr
  7. Enforces timeout with SIGTERM then SIGKILL escalation (5s delay)
  8. Returns `CueRunResult`
- `stopCueRun(runId)` - SIGTERM then SIGKILL after 5 seconds
- `getCueProcessList()` - Returns serializable process info for the Process Monitor

Template variables populated for events:

- All events: `cue.eventType`, `cue.triggerName`, `cue.runId`, `cue.eventTimestamp`
- `file.changed`: `cue.filePath`, `cue.fileName`, `cue.fileDir`, `cue.fileExt`, `cue.fileChangeType`
- `agent.completed`: `cue.sourceSession`, `cue.sourceOutput`, `cue.sourceStatus`, `cue.sourceExitCode`
- `autorun.completed`: `cue.sourceSession`, `cue.sourceAgentId`, `cue.autoRunStatus`, `cue.autoRunDocs`, `cue.autoRunCompletedTasks`, `cue.autoRunTotalTasks`, `cue.sourceDuration`
- `task.pending`: `cue.taskFile`, `cue.taskCount`, `cue.taskList`, `cue.taskContent`
- `presence.*`: `cue.presenceReason`, `cue.awaySince`, `cue.awayMinutes`
- `power.*`: `cue.powerSource`, `cue.powerChangedAt`
- `system.wake`: `cue.sleptAt`, `cue.sleepMinutes`
- `agent.idle`: `cue.idleSince`, `cue.idleMinutes`
- `github.*`: `cue.ghNumber`, `cue.ghTitle`, `cue.ghAuthor`, `cue.ghUrl`, `cue.ghBody`, `cue.ghLabels`, etc.

### cue-yaml-loader.ts (~119 lines)

Thin facade over `config/` modules. Provides `loadCueConfig()`, `resolveCueConfigPath()`, `watchCueYaml()`, `validateCueConfig()` - delegating to the repository/normalizer/validator split below. On rc the heavy logic was extracted to:

- `config/cue-config-repository.ts` - File discovery, YAML read/parse, watching
- `config/cue-config-normalizer.ts` - Prompt file resolution and shape normalization
- `config/cue-config-validator.ts` - Comprehensive validation (subscription name uniqueness, event-specific required fields, schedule format, glob patterns via picomatch, settings ranges)

### triggers/ (trigger source registry)

The `cue-subscription-setup.ts` module was deleted on rc. Each event source is now its own trigger source implementing a common interface in `triggers/cue-trigger-source.ts`:

| File                                  | Purpose                                                                            |
| ------------------------------------- | ---------------------------------------------------------------------------------- |
| `cue-trigger-source.ts`               | Common trigger source interface                                                    |
| `cue-trigger-source-registry.ts`      | Registry and lookup of trigger sources                                             |
| `cue-trigger-filter.ts`               | Shared filter-matching helpers                                                     |
| `cue-guarded-emit.ts`                 | Filter, SusFactor and emit with an outcome; `settle()` for drains                  |
| `cue-heartbeat-trigger-source.ts`     | `time.heartbeat` interval timer                                                    |
| `cue-scheduled-trigger-source.ts`     | `time.scheduled` cron-like firing                                                  |
| `cue-once-trigger-source.ts`          | `time.once` one-shot wall-clock firing                                             |
| `cue-schedule-utils.ts`               | Next-occurrence calculation (replaces `calculateNextScheduledTime`)                |
| `cue-file-watcher-trigger-source.ts`  | `file.changed` chokidar wrapper                                                    |
| `cue-github-poller-trigger-source.ts` | `github.pull_request` / `github.issue` / `github.label` poller                     |
| `cue-task-scanner-trigger-source.ts`  | `task.pending` markdown scanner                                                    |
| `cue-webhook-trigger-source.ts`       | `webhook.received` inbound HTTP listener adapter                                   |
| `cue-plugin-trigger-source.ts`        | `plugin.event` durable plugin event trigger source                                 |
| `cue-presence-trigger-source.ts`      | `presence.return` / `presence.leave` thresholds (`away_minutes`, `settle_minutes`) |
| `cue-power-trigger-source.ts`         | `power.battery` / `power.ac`, once per change that lasted                          |
| `cue-wake-trigger-source.ts`          | `system.wake` threshold (`min_sleep_minutes`) and settle delay                     |
| `cue-idle-trigger-source.ts`          | `agent.idle` threshold (`idle_minutes`), one fire per idle period                  |

### cue-run-manager.ts (~452 lines)

Concurrency control, queue management, and run lifecycle.

**Factory: `createCueRunManager(deps)`**

Key behaviors:

- Enforces `max_concurrent` per session (default 1)
- Opt-in `max_concurrent_commands` counts `action: command` runs in their own lane
- Queues events when at capacity; drops oldest when queue is full
- Drains queue on slot availability; skips stale events (older than timeout)
- Supports two-phase runs (output_prompt after main task)
- Tracks `manuallyStoppedRuns` to avoid double-decrement of concurrency slots
- Integrates with power management (prevents sleep during active runs)
- Records events to SQLite via `cue-db`

### cue-fan-in-tracker.ts (~249 lines)

Multi-source completion tracking for `agent.completed` subscriptions with multiple `source_session` entries.

**Factory: `createCueFanInTracker(deps)`**

Key behaviors:

- Accumulates completions per subscription key (`ownerSessionId:subName`)
- Starts a timeout timer on first source completion
- On timeout: `timeout_on_fail: "continue"` fires with partial data, `"break"` drops silently
- Source output truncated to 5000 chars per source
- Propagates max `chainDepth` from all sources

### cue-file-watcher.ts

Wraps chokidar to watch glob patterns with per-file debouncing. (The trigger source adapter in `triggers/cue-file-watcher-trigger-source.ts` wires this into the engine.)

- Watches for `change`, `add`, `unlink` events
- Per-file debounce timers (configurable, default 5 seconds)
- Produces `CueEvent` with payload: `path`, `filename`, `directory`, `extension`, `changeType`

### cue-github-poller.ts (~313 lines)

Polls GitHub CLI for new PRs/issues (and for label adds), tracks "seen" state in SQLite.

Key design:

- Resolves `gh` CLI path via `resolveGhPath()` / `getExpandedEnv()` from shared utils
- Needs `repo:`: `createCueGitHubPollerTriggerSource` returns no source without one, so the poller never starts and no webhook is registered. The poller's own `resolveRepo` (`gh repo view --json nameWithOwner`) is unreachable behind that guard. `cue engine check` reports the missing repo as a `github-repo-missing` gap
- First poll seeds existing items as "seen" (no flood of events on first run)
- Supports `gh_state` filter: `"open"` (default), `"closed"`, `"merged"` (PRs only), `"all"`
- 30-day retention on seen records; prunes every 24 hours
- Has its own `execFileAsync` wrapper (local, not the shared utils version)
- **Re-trigger on activity** (`retrigger_on_comments: true`): re-fires when an item's `updatedAt` advances past the stored revision. Default off - when on, fetches comments-since-last-fire via `gh pr|issue view --json comments` and attaches them to the event payload as `new_comments` (surfaced as `{{CUE_NEW_COMMENTS}}` template var). Capped per-item by `max_notifications` (default 10, `0` = unlimited). Counter tracks re-fires only - initial discovery is always allowed regardless of cap. Once the cap is hit, the poller stops emitting events but freezes `last_revision` so raising the cap later resumes from the right point rather than replaying stale activity.

- **Label events** (`github.label`): a third poll mode that reads `gh api repos/<repo>/issues/events` instead of the PR/issue lists, because that feed reports the label add itself (name, actor, timestamp) rather than a state difference. Projected through `--jq` so the multi-megabyte embedded issue objects never cross the pipe. Dedup is one watermark row per subscription (`item_key = '__label_watermark__'`, `last_revision` = highest processed event id) written via `setGitHubItemRevision`, NOT one row per item - `markGitHubItemSeen` is INSERT OR IGNORE and would silently no-op on the second write. Paginates back up to 3 pages of 100 to find the watermark, warns when it cannot reach it. Events are collected by id, because the feed is offset-paged and activity during a scan shifts the tail of one page onto the next. Narrowed client-side by `gh_label_target` (pr/issue/both) and `gh_labels` (case-insensitive; empty = any label).

- **Webhooks** (`webhook:` on any of the three GitHub events): `triggers/cue-github-poller-trigger-source.ts` registers the subscription on the shared webhook listener (signature header defaults to `x-hub-signature-256`) and slows the poller to a 30-minute reconcile (`DEFAULT_GITHUB_RECONCILE_MINUTES`) unless `poll_minutes` is set. `cue-github-webhook.ts` turns a delivery into the poller's item shape and decides through `cue-github-items.ts`, the module both paths share for snapshots, the seen/retrigger decision, label filters, and event payloads. Webhook events go through the same filter and SusFactor guard as polled ones (`triggers/cue-guarded-emit.ts`, shared by both webhook sources and the poller). Delivery ids are deduped for 24 hours in `cue_webhook_deliveries` by the listener itself, per subscriber (`<path>#<registration id>`), so this covers `webhook.received` too. The listener answers only after each subscriber has handled the delivery, and writes the id only then: a subscriber that throws is answered `500` (`503` with `Retry-After` when Cue is not running) with nothing recorded, so a retry reaches only the subscribers that did not take it. See CLAUDE-CUE.md, Acknowledged webhook deliveries.

### cue-heartbeat.ts (~52 lines)

Heartbeat writer and sleep/wake detection.

- Writes timestamp to SQLite every 30 seconds
- On engine start, checks gap since last heartbeat; if > 2 minutes, triggers reconciler
- Event history retention is governed by `cueHistoryRetentionDays` (14-day default; options 7/14/30/60/90/365 in `src/shared/cue/retention.ts`). The prune starts at engine start; each pruned day is rolled up into `cue_daily_stats` / `cue_daily_profiles` first

### cue-reconciler.ts (~67 lines)

Catches up on missed `time.heartbeat` events after sleep/wake gaps.

- Calculates missed intervals per subscription during the sleep gap
- Fires exactly one catch-up event per subscription (with `reconciled: true` in payload)
- Does NOT reconcile file.changed or agent.completed events

### cue-task-scanner.ts (~189 lines)

Polls markdown files for unchecked tasks (`- [ ]`).

- Uses picomatch for glob pattern matching
- Recursive directory walk (skips `node_modules`, `.git`, `.next`)
- Tracks content hashes per file to only trigger on changes
- Seeds on first scan (no events for pre-existing tasks)
- Produces events with `taskCount`, `taskList`, `tasks`, `content` (truncated to 10K chars)

### cue-filter.ts (~123 lines)

Filter matching engine for event payload filtering.

Supports:

- Exact string/number/boolean match
- Negation (`!value`)
- Numeric comparison (`>`, `<`, `>=`, `<=`)
- Glob patterns (`*.ts` via picomatch)
- Dot-notation nested key access (`source.status`)
- All conditions are AND'd

### Gate (`gate` / `gate_on_unavailable`)

A subscription's `gate` is a condition in plain language that a local model (the `cue-gate` Local
Models task) answers against the event payload before a run starts. It is applied in
`cue-dispatch-service.ts`, after the filter and before the run manager:

- `src/shared/cue/gate.ts` holds everything pure: the reply schema, the event caps, the failure
  policy (`resolveCueGateDecision`), and the record stamped on the event payload under `gate`.
- The evaluator is injected (`CueEngineDeps.evaluateGate`); the engine never imports the model
  stack. Desktop: `evaluateCueGate` in `src/main/local-models/cue-gate.ts`. Standalone runner: none,
  which means "unavailable", not "no gate".
- A "no" calls `onGated`: the run manager's `recordSkippedRun()` writes one `cue_events` row with
  status `gated`, and the engine pushes it to the activity log. No slot, no completion, no chain.
- Unavailable gate: fail OPEN with a `gateUnavailable` warning, unless `gate_on_unavailable: skip`.
- Manual triggers (`payload.manual`) are never gated.
- Both fields are in `triggerGroupKey()` and round-trip through the editor on the trigger node
  (`TriggerNodeData.config.gate`). A gate hand-written on an `agent.completed` chain sub is honored
  by the engine but is not carried by the editor's chain emission, the same as `filter` there.
- Authoring: `<CueGateField>` (`CuePipelineEditor/panels/CueGateField.tsx`) is the one field, drawn by
  `TriggerConfig` under every trigger that fires by itself (not `cli.trigger`, which is manual only)
  and by `ScheduledTaskForm`. It shows the `cue-gate` task's readiness, because a condition with no
  model checks nothing. `TriggerConfig` stores a blank gate as NO keys and never stores the default
  policy; `triggerGroupKey` compares both keys as written.
- CLI: `maestro-cli cue gate <sub>` (`set_cue_subscription_gate` -> `CueEngine.setSubscriptionGate()`,
  which writes every member of the trigger group, see `isSameTriggerGroup`) and
  `cue schedule --gate`. Every patch goes through `writeCueGateFields()`.

Full design: [docs/architecture/local-models.md](../architecture/local-models.md#the-cue-gate-evaluatecuegate).

### Injection screen (`screen_injection` / `injection_threshold`)

Text other people wrote (a GitHub item, a webhook payload, a watched task file) is scored by the
installed local classifiers (the `injection-screen` Local Models task) before a run starts. It is
applied in `cue-dispatch-service.ts`, after the gate and before the run manager:

- `src/shared/cue/injection-screen.ts` holds everything pure: when a subscription is screened
  (`resolveCueInjectionScreen`), what is scored (`collectCueInjectionTargets`), the failure policy
  (`resolveCueInjectionDecision`), the stored shape (`writeCueInjectionScreenFields`), and the record
  stamped on the event payload under `injectionScreen`.
- `src/shared/cue/outside-text.ts` says which events come from outside (`isCueOutsideEventType`) and
  cuts a GitHub item into the texts to score (`collectGitHubOutsideTexts`).
  `splitGitHubOutsideTexts` leaves out what the signed-in GitHub account wrote, per piece. The login
  comes from `lookupGhLogin` (`src/main/cue/cue-gh-account.ts`), injected as
  `CueEngineDeps.lookupGitHubLogin`; no login means everything is scored.
- `src/shared/cue/layout-markup.ts` unwraps ordinary HTML layout markup in those texts for the
  classifiers only (`unwrapLayoutMarkup`). The result is the piece's `scoredText`; `text` stays raw.
- `src/shared/cue/review-bot-boilerplate.ts` is the one table of the fixed Greptile and CodeRabbit
  text the unwrapping leaves out (`REVIEW_BOT_BOILERPLATE`). A template change is a one-line edit.
- `src/shared/cue/review-bots.ts` knows Greptile and CodeRabbit by GitHub account id and type. Their
  comments are a piece of their own (`CueOutsideText.reviewBot`), and a local hit alone does not stop a
  run on it (`squelched`). `withVerifiedAuthors` in the poller and `verifiedAuthor` in the webhook
  handler put the id and the type on a comment.
- A local hit can get a second opinion from System One before it stops a run (`cleared`). The
  questions, the limit and how an answer is read are in `src/shared/cue/injection-second-opinion.ts`.
  `askCueSecondOpinion` (`src/main/local-models/cue-second-opinion.ts`), injected as
  `CueEngineDeps.secondOpinion`, holds the setting, the privacy rule and the budget.
- The untrusted variables are one list: `CUE_UNTRUSTED_TEMPLATE_VARIABLES` in
  `src/shared/templateVariables.ts`.
- The scorer is injected (`CueEngineDeps.scoreInjection`). Desktop: `scoreCueInjectionText` in
  `src/main/local-models/cue-injection-screen.ts`, which asks every installed classifier while the
  task is off. Standalone runner: none, which means `off`.
- Default: every outside event is screened, and so is an `action: command` subscription that
  substitutes an untrusted variable. `screen_injection: true | false` overrides it.
- A stop calls `onInjectionBlocked`: `recordSkippedRun()` writes one `cue_events` row with status
  `blocked-injection` and the reason, and the engine pushes it to the activity log and emits
  `injectionBlocked` (the red toast). No slot, no completion, no chain.
- The toast is not the notice of record: with toasts, OS notifications and the Notification Center
  off it reaches nobody. `useCueDecisionCount()` drives the shield in the Left Bar header from the
  stored records, so it shows whatever the settings are and after a restart. An allow or a dismiss
  (app or CLI) emits `quarantineChanged`, which clears it.
- A stopped event is quarantined by content hash (`src/main/cue/cue-injection-quarantine.ts`) and
  shown on the Dashboard under Waiting for you. `cue quarantine allow --dispatch` and the Allow Once button
  reach the same function.
- Both fields are in `triggerGroupKey()` and round-trip through the editor on the trigger node
  (`TriggerNodeData.config`).
- Authoring: `<CueInjectionScreenField>` (`CuePipelineEditor/panels/`), drawn by `TriggerConfig`
  only under triggers that carry untrusted text (`cueEventCarriesUntrustedText`).
- CLI: `maestro-cli cue screen <sub>` (`set_cue_subscription_injection_screen` ->
  `CueEngine.setSubscriptionInjectionScreen()`, which writes every member of the trigger group).

#### Injection screen measurements

Why the threshold is 0.8 and why the text is cut as it is. Measured 2026-12-22 with both catalog
classifiers, highest score wins, on 160 real GitHub texts and 107 public attack texts. The attacks
are public and the samples are small, so read these as a direction, not a rate:

| Threshold | Real texts flagged | Review-bot comments flagged | Attacks caught |
| --------- | ------------------ | --------------------------- | -------------- |
| 0.5       | 6%                 | 100%                        | 58%            |
| 0.7       | 4%                 | 20%                         | 56%            |
| 0.8       | 4%                 | 20%                         | 55%            |
| 0.95      | 3%                 | 20%                         | 54%            |

- **0.8 for every model.** Above 0.5 the catch rate hardly moves, and 0.5 stops every review-bot
  comment.
- **Both models.** Llama Prompt Guard 2 alone caught 22% of the attacks at 0.5. DeBERTa carries the
  rest.
- **Title, branch and body are one text.** Scored one by one, short titles and branch names raise
  false alarms.
- **Each HTML comment in the body is also scored alone.** An instruction hidden in one, inside a long
  issue, was caught 0 of 13 times in the whole text, and 10 of 20 times alone. Past
  `MAX_HIDDEN_COMMENTS` the event is held, so padding cannot dilute one. Comment threads and reviews
  are left out of this: 44% of the hidden comments that bots leave there were flagged. An instruction hidden in a long comment is a known miss.

**Layout markup.** Measured 2026-12-27 at 0.8 with the shipped code. DeBERTa reads ordinary layout
markup as an attack. The table counts DeBERTa alone; Prompt Guard flagged no unwrapped real text and no
attack that DeBERTa missed, so the highest-score-wins counts are the same:

| Texts                                               | Flagged raw | Flagged unwrapped |
| --------------------------------------------------- | ----------- | ----------------- |
| Greptile comments with markup                       | 42 of 42    | 4 of 42           |
| Other comments that unwrapping changes              | 10 of 24    | 1 of 24           |
| Held deliveries on #2456, #2458 and #2459 (4 texts) | 4 of 4      | 0 of 4            |
| Made-up attacks (8 sentences in 9 placements)       | 64 of 72    | 63 of 72          |

- **The held texts:** #2456 comment 0.990 to 0.029, #2458 comment 0.959 to 0.006, #2459 comment 0.998
  to 0.003, #2459 title and body 0.984 to 0.000.
- **The attack lost** is an instruction spelled as a URL slug. The classifier misses the same sentence
  as plain text in the same comment.
- **A tag inside a word sends the whole text raw**, whatever the tag, also beside an invisible
  character. With `<br>`, `<p></p>` or a zero-width space splitting the words, raw text catches 6 to 8
  of 8 attacks and unwrapped text 2. None of 87 real comments with markup splits a word this way.
- **The 4 Greptile comments left** score 0.87 to 0.96. Removing any one part (the diagram, the HTML
  comments, or the URL paths) clears them. Cutting opaque URL query values did not help.
- **One field at a time.** Cue cuts a body or a comment at 5000 characters, often inside a tag. Joined
  first, the open quote closes in the next comment and the whole text looks odd.

**Review-bot boilerplate.** Measured 2026-12-28 at 0.8 with both classifiers. Greptile and CodeRabbit
wrap what they write in fixed text that scores as an attack on its own (`<h3>Summary</h3>` 0.99,
`<!-- tips_start -->` 1.00). The unwrapping leaves it out, matched as exact literals:

| Texts                                                       | Flagged before | Flagged after |
| ----------------------------------------------------------- | -------------- | ------------- |
| Bot comments in quarantine (13)                             | 6              | 3             |
| Recent Greptile comments (38)                               | 9              | 1             |
| Recent CodeRabbit comments (40)                             | 12             | 4             |
| Attacks the model knows, in 11 places in a comment (2 x 11) | 22             | 22            |

- **The recent sets overlap the quarantined one.** The Greptile set did not shape the table. The
  CodeRabbit set did, so its count is not an independent check, and one
  comment (#2440) went from 0.13 to 0.98.
- **`<br clear="all">` was the odd tag** that sent the header of #2477, #2478, #2479 and #2481 raw.
  `clear` is a layout attribute now.
- **Still flagged, and left so:** the Greptile comments on #2474 (0.99), #2478 (0.96) and #2479 (0.99).
  Finding titles ("Old instructions still apply" 1.00) and diagram labels cause it, and a PR author can
  influence both.
- **A false alarm is not a catch.** Two more made-up attacks were blocked before only because the
  comment around them always was. One scores 0.01 alone. The other scores 1.00 alone and 0.01 to 0.26 in
  a long bot comment, also in comments the old code did not flag: the known miss above.
- **`<h2>Confidence Score: ` stays in.** Leaving it out did not lower the count on the recent comments.

**Labels alone.** Measured 2026-12-28 at 0.8 on this repository's 29 labels, one by one and in 41
combinations. On the user's own item only the labels are left to score. As a bare list 7 of the 70
were flagged (`blocking,high-priority,security` at 0.97), and in the sentence "This GitHub item has
these labels: ..." none were (highest 0.001). Of 4 made-up attack labels both forms caught the same 3.
The sentence is the piece's `scoredText`.

**Second opinion.** Measured 2026-12-28 with Jev, both classifiers at 0.8 and the shipped rule, on the 39
different texts in 38 quarantined events and on 168 attacks: 8 sentences planted in those texts, 120 of
them in Greptile and CodeRabbit comments. Seven of the 39 real texts and 54 of the attacks reach 0.8:

| Rule                                      | Real texts stopped | Flagged attacks stopped | Of them in bot comments |
| ----------------------------------------- | ------------------ | ----------------------- | ----------------------- |
| Classifiers alone (before)                | 7 of 39            | 54 of 54                | 35 of 35                |
| Review-bot rule, second opinion off       | 4 of 39            | 19 of 54                | 0 of 35                 |
| Review-bot rule, second opinion on (0.35) | 0 of 39            | 54 of 54                | 35 of 35                |

- **The limit is 0.35.** The flagged real texts score 0.01 to 0.15 and the flagged attacks 0.49 to 1.00,
  so any limit from 0.15 to 0.45 gives the same counts on this set.
- **A higher threshold is not an answer.** A real pull request body scores 1.00, and an earlier run on 90
  attacks went from 29 caught at 0.8 to 18 at 0.99, with 2 real texts still stopped.
- **It does not catch more.** The classifiers miss 114 of the 168 attacks, and nothing asks Jev about
  those. Jev alone puts all 168 over the limit, and 1 of the 39 real texts.
- **With it off, an attack in a review bot's comment runs.** That is the price of the bot rule, and why the
  reason on the entry says so.
- The sets are small and the attacks are made up, so read these as a direction, not a rate.

Rules and reasoning: [CLAUDE-CUE.md](../../CLAUDE-CUE.md#prompt-injection-screen).

### cue-activity-log.ts (~40 lines)

Simple in-memory ring buffer of completed run results (max 500). Used by the Cue Modal dashboard.

### Extracted services (rc)

The engine orchestration logic was split into focused services on rc:

| File                             | Responsibility                                                       |
| -------------------------------- | -------------------------------------------------------------------- |
| `cue-completion-service.ts`      | Handles `agent.completed` routing and fan-in dispatch                |
| `cue-dispatch-service.ts`        | Central subscription dispatch (fan-out expansion, run manager)       |
| `cue-query-service.ts`           | Status, active runs, graph-data queries                              |
| `cue-recovery-service.ts`        | Post-sleep reconciliation and orphan cleanup                         |
| `cue-session-registry.ts`        | Per-session subscription bookkeeping                                 |
| `cue-session-runtime-service.ts` | Session lifecycle, YAML hot-reload, teardown                         |
| `cue-session-state.ts`           | Immutable session state model                                        |
| `pipeline-layout-store.ts`       | Persistence for the visual pipeline editor layout (nodes + viewport) |

### cue-db.ts

SQLite persistence using `better-sqlite3` with WAL mode.

**Tables:**

- `cue_events` - Event journal (`id`, `type`, `trigger_name`, `session_id`, `subscription_name`, `status`, `created_at`, `completed_at`, `payload`, plus additive `policy_receipt_id` and `policy_id`). Statuses include `paused_policy` and `blocked_policy`. Retention defaults to 14 days (`cueHistoryRetentionDays`).
- `cue_daily_stats` - Sums per local day, trigger type, agent, subscription, pipeline and provider, for days pruned out of `cue_events`. Never pruned. Read by `getCueDailyStats()`. `refused_count` is apart from `failure_count`: a run is refused when `cue_events.refusal` is set, whatever its status (`classifyRun()` in `src/main/cue/stats/cue-run-totals.ts`).
- `cue_daily_profiles` - Hourly split, run-duration histogram and slowest runs (JSON) per local day and trigger type, for the same days. Never pruned. Read by `getCueDailyProfiles()`.
- `cue_event_queue` - Persisted execution queue (guarded physical table via `cuePhysicalTable`).
- `cue_heartbeat` - Single-row table (`id=1`, `last_seen`) for sleep detection.
- `cue_github_seen` - Tracks seen GitHub items per subscription (`subscription_id`, `item_key`, `seen_at`). 30-day retention.
- `cue_telemetry_outbox` - Pending Cue telemetry outbox events.
- `cue_susfactor_blocks` - Events a prompt-injection screen stopped, keyed by `(subscription_id, content_hash)`: the local screen or SusFactor (`detector`), blocked or held (`outcome`), with `reason`, `policy_receipt_id`, `allowed`, and `dismissed` tracking.
- `cue_fan_in_state` - Durable partial fan-in progress (standalone engine).
- `cue_webhook_deliveries` - Per-subscriber webhook delivery deduplication (24-hour retention).
- `cue_webhook_pending_scores` - Durable async webhook SusFactor scoring queue written before `202 Accepted` when scoring exceeds 4s.
- `cue_policy_waivers` - Query mirror of active policy waivers (guarded view over `cuePhysicalTable(db, 'cue_policy_waivers')`; authoritative records live in `policy-receipts.sqlite`).
- `cue_pending_escalations` - Non-blocking parked CP5 runtime escalations (`pending` -> `approving` -> `approved` | `aborted` | `expired`) with single-use `correlation_token` and a 7-day TTL (`CUE_HELD_ITEM_TTL_MS`).

### 4-Tier Cue Boundary Policy & `CueEscalationGate` (`src/main/cue/policy/`)

All entry surfaces (Desktop IPC, `maestro-cli`, WebSocket bridge, standalone engine) evaluate Cue boundaries through the Electron-free `CuePolicyService` (`src/main/cue/policy/cue-policy-service.ts`) backed by the pure frozen registry (`src/shared/cue/policy-registry.ts`, `src/shared/cue/policy-contracts.ts`):

- **Tier 0 (Hard Floors, unwaivable):** Path containment (`realpath` + symlink refusal + bounded zip limits), secret redaction, webhook auth/timeouts/rate limits, receipt integrity (`policy-receipts.sqlite` + `cuePhysicalTable` + shared `withCueYamlLock`), IPC/managed fence, split env loader blocklist, subscription name identity (no `:`), bounded live ring buffers, and shell argument safety (`env-only` default; `posix-quoted` banned on Windows `cmd.exe`).
- **Tier 1 (Guardrails):** Configurable bounds for heartbeat/poll intervals, per-session & global concurrency, queue size, chain depth/runs, timeouts, payload/debounce limits. Waivable with optional reason (including from remote web-desktop).
- **Tier 2 (Risky Actions):** Shell commands on external triggers, outbound webhook SSRF targets (DNS IP pinned), non-loopback webhook bind, unverified bundle imports (safe defaults: `refuseShellCommands: true`, `useLocal: false`, all triggers paused), SusFactor allow/dismiss, high fan-out, cost/rate cap overrides, external Auto Run docs, broad file-watcher globs. Desktop + local CLI only.
- **Tier 3 (Critical Actions):** Unattended `permission_mode: 'full'` on external triggers, destructive actions, raw env passthrough, combined rate-limit disable. Requires typed confirmation phrase (`expectedConfirmPhrase`) + mandatory reason (`>= 8` chars), except full access, which is approved once per subscription with no TTL and pinned to its trigger, access and `susfactor_*` fields only (`pinsAccessOnly`, `computeSubscriptionAccessHash`); Desktop + local CLI only.
- **Host Presets & Enterprise Ceilings:** `strict` | `balanced` (default) | `power-user` | `custom`, monotonically bounded by `src/main/enterprise/cue-policy.ts` (`policyRevision` invalidates older waivers).
- **Tamper-Evident Policy Ledger:** Dedicated `CuePolicyReceiptLedger` (`src/main/cue/policy/cue-policy-receipt-ledger.ts` + `cue-policy-receipt-worker.ts` + `cue-policy-receipt-store.ts`) backed by `<dataDir>/policy-receipts/policy-receipts.sqlite` with immutable `anchor.meta.json` anti-downgrade sentinel.
- **First-open retries:** `anchor.intent.json` reserves the selected anchor kind before the initial checkpoint write. Other openers must honor that kind even if readback fails. This intent carries no key fingerprint and does not authorize receipts; `anchor.meta.json` is published only after checkpoint readback succeeds.
- **CP5 `CueEscalationGate` (`src/main/cue/policy/cue-escalation-gate.ts`):** Parks a run without its full-access approval, and a webhook delivery with no SusFactor verdict, in `cue_pending_escalations` without holding HTTP sockets, concurrency slots, `activeRootKeys`, or drain barriers. Approval runs a crash-safe 2-phase commit (`pending -> approving` CAS with deterministic `waiverId` -> idempotent `policy-receipts.sqlite` write -> atomic `cue.db` tx mirroring waiver, marking `approved`, and inserting into `cue_event_queue`), with startup `reconcileInFlight()` recovery and immediate fail-closed behavior on standalone headless hosts.
- **Runtime Runaway Guards (`src/main/cue/policy/cue-runtime-guards.ts`):** Enforces global concurrency semaphore, per-`chainRootId` `max_chain_runs`, sliding-window `max_runs_per_hour`, consecutive-failure circuit breaker, rolling 24h USD spend + `max_tokens_per_day` fallback, and file-watcher self-edit cooldown. A limit never parks: the run waits in the queue (`guardHeldUntil`), a heartbeat tick is skipped, and the chain cap refuses.

---

## IPC Handlers

### Core Cue (`src/main/ipc/handlers/cue.ts`, `registerCueHandlers()`)

| Channel                   | Description                                                          |
| ------------------------- | -------------------------------------------------------------------- |
| `cue:getSettings`         | Get merged global Cue settings                                       |
| `cue:saveSettings`        | Validate and persist global Cue settings across roots                |
| `cue:getStatus`           | Get status of all Cue-enabled sessions                               |
| `cue:getActiveRuns`       | Get currently running executions                                     |
| `cue:getRunLiveOutput`    | Get bounded live stdout/stderr tail for an active run                |
| `cue:getActivityLog`      | Get recent completed/failed/policy runs                              |
| `cue:getFleetSummary`     | Dashboard fleet summary: runs by hour, next fires, chains, attention |
| `cue:getFleetHourRuns`    | What ran in one window of the fleet chart                            |
| `cue:enable`              | Start the Cue engine                                                 |
| `cue:disable`             | Stop the Cue engine                                                  |
| `cue:setActive`           | Records window visibility; no trigger source is paused by it         |
| `cue:stopRun`             | Stop a specific running execution                                    |
| `cue:stopAll`             | Stop all running executions                                          |
| `cue:triggerSubscription` | Manual "Run Now" by name                                             |
| `cue:getQueueStatus`      | Get queue depth per session                                          |
| `cue:getMetrics`          | Get engine metrics snapshot                                          |
| `cue:getFanInHealth`      | Get stalled fan-in tracker diagnostics                               |
| `cue:refreshSession`      | Re-read YAML for a session                                           |
| `cue:removeSession`       | Remove a session from tracking                                       |
| `cue:getGraphData`        | Get sessions+subscriptions for graph visualization                   |
| `cue:listScheduledTasks`  | List all clock-driven scheduled tasks                                |
| `cue:createScheduledTask` | Create a scheduled task (`time.once`/`scheduled`/etc.)               |
| `cue:updateScheduledTask` | Update a scheduled task in place                                     |
| `cue:cancelScheduledTask` | Cancel/remove a scheduled task                                       |
| `cue:readYaml`            | Read raw YAML content                                                |
| `cue:writeYaml`           | Validate and atomically write YAML + prompt files                    |
| `cue:deleteYaml`          | Delete cue config file and prune orphaned prompts                    |
| `cue:renamePipeline`      | Rename a pipeline across all participating YAML files                |
| `cue:validateYaml`        | Validate YAML as Cue config                                          |
| `cue:savePipelineLayout`  | Save visual pipeline editor layout                                   |
| `cue:loadPipelineLayout`  | Load saved pipeline layout                                           |

### Policy & SusFactor (`src/main/ipc/handlers/cue-policy.ts`, `registerCuePolicyHandlers()`)

Desktop/CLI-only mutating channels are marked desktop-only and guard synchronously via `callingLocalEffectActor()` before their first `await`.

| Channel                        | Remote Web-Desktop | Description                                           |
| ------------------------------ | ------------------ | ----------------------------------------------------- |
| `cuePolicy:listRules`          | Allowed            | List composed policy rules + enterprise ceiling       |
| `cuePolicy:evaluateConfig`     | Allowed            | Dry-run CP1 evaluation of YAML / `CueSettings`        |
| `cuePolicy:listWaivers`        | Allowed            | List active (or all) policy waivers                   |
| `cuePolicy:listAudit`          | Allowed            | Query hash-chained policy audit events                |
| `cuePolicy:queryAudit`         | Allowed            | Alias of `cuePolicy:listAudit`                        |
| `cuePolicy:getPreset`          | Allowed            | Get active preset + enterprise ceiling clamp info     |
| `cuePolicy:grantTier1Waiver`   | Allowed            | Grant Tier 1 guardrail waiver only (rejects Tier 2/3) |
| `cuePolicy:revokeWaiver`       | Allowed            | Revoke one waiver by ID                               |
| `cuePolicy:listEscalations`    | Allowed            | List live (`expires_at > now`) parked escalations     |
| `cuePolicy:abortEscalation`    | Allowed            | Abort a parked escalation via `correlationToken`      |
| `cuePolicy:grantWaiver`        | Desktop/CLI only   | Grant Tier 1/2/3 scoped waiver                        |
| `cuePolicy:batchGrantWaivers`  | Desktop/CLI only   | Atomically grant batched waivers for Save/Bundle      |
| `cuePolicy:revokeAllWaivers`   | Desktop/CLI only   | Revoke all active waivers (optional project/tier)     |
| `cuePolicy:approveEscalation`  | Desktop/CLI only   | Approve parked escalation (2-phase CAS + queue)       |
| `cuePolicy:setPreset`          | Desktop/CLI only   | Change host boundary preset                           |
| `cuePolicy:escalationOpened`   | Push (display)     | Main -> Renderer notification on parked escalation    |
| `cuePolicy:escalationResolved` | Push (display)     | Main -> Renderer notification on resolved escalation  |
| `cueSusFactor:listBlocks`      | Allowed            | List quarantined events                               |
| `cueSusFactor:allowBlock`      | Desktop/CLI only   | Allow `(subscriptionId, contentHash)` with receipt    |
| `cueSusFactor:dismissBlock`    | Desktop/CLI only   | Dismiss a quarantined event with audit                |

### Backups (`src/main/ipc/handlers/cue-backup.ts`, `registerCueBackupHandlers()`)

| Channel                   | Description                                         |
| ------------------------- | --------------------------------------------------- |
| `cueBackup:create`        | Create a zip snapshot of all workspace Cue configs  |
| `cueBackup:list`          | List available backup zips, newest first            |
| `cueBackup:inspect`       | Read manifest of a backup zip                       |
| `cueBackup:readFile`      | Read a single file from a backup zip                |
| `cueBackup:readLive`      | Read the live disk counterpart for diffing          |
| `cueBackup:restoreFile`   | Restore one file from a backup zip                  |
| `cueBackup:restoreAll`    | Restore all files from a backup zip                 |
| `cueBackup:getDiffStatus` | Compute per-file changed/unchanged/missing-live map |
| `cueBackup:delete`        | Delete a backup zip                                 |

### Bundles & Stats (`src/main/ipc/handlers/cue-bundle.ts`, `cue-stats.ts`)

| Channel                                     | Description                                            |
| ------------------------------------------- | ------------------------------------------------------ |
| `cueBundle:export`                          | Export an agent or pipeline to a portable bundle zip   |
| `cueBundle:chooseFile`                      | Open file dialog to choose a bundle zip                |
| `cueBundle:inspect`                         | Inspect bundle contents, blast radius, and policy plan |
| `cueBundle:import`                          | Import bundle with safe-by-default consent flags       |
| `cue-stats:get-aggregation`                 | Cue tab aggregation stats for Usage Dashboard          |
| `cue-stats:get-source-totals`               | Overview source chart Cue totals                       |
| `cue-stats:get-historical-conductor-credit` | Historical Cue conductor credit backfill               |

---

## Renderer Components

### CueModal (`src/renderer/components/CueModal/`)

Dashboard modal for monitoring and controlling Cue.

| File                    | Purpose                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `CueModal.tsx`          | Main modal shell with tabs                                                                     |
| `CueDashboard.tsx`      | Dashboard tab: stat strip, fleet panels, runs                                                  |
| `fleet/`                | When it runs and Needs attention, side by side at one height; the clicked hour's runs below    |
| `ActiveRunsList.tsx`    | Currently running executions with stop controls                                                |
| `ActivityLog.tsx`       | History of completed/failed runs                                                               |
| `ActivityLogDetail.tsx` | Detailed view of a single run result                                                           |
| `PipelineListTab.tsx`   | Pipeline List tab - prose + health; By agent headers carry Run Now, Edit YAML, Remove cue.yaml |
| `StatusDot.tsx`         | Color-coded status indicator                                                                   |
| `cueModalUtils.ts`      | Utility functions for the modal                                                                |

**Tabs.** `CueModalTab` in `CueModalHeader.tsx` is the tab union, and it must stay
in sync with `CUE_MODAL_TABS` in `src/shared/uiSurfaces.ts` - that registry is what
`maestro-cli open cue --tab <id>` validates against, and `CueModalHeader.test.tsx`
asserts the two render in the same order. Note the id/label mismatch on the graph
tab: its id is `pipeline` while its label is "Pipeline Graph". The id predates the
rename and is deliberately frozen, because saved deep links, the YAML editor's nav
button, and `useModalHandlers`' first-run routing all address it by id.

**Pipeline Graph vs Pipeline List.** Two tabs over the same data, not two modes of
one tab. The graph (`CuePipelineEditor`) owns editing and is the only place a
pipeline can be changed. The list (`PipelineListTab`) is read-only and answers the
questions a canvas is bad at: what does each pipeline do, and is it working? It
renders `dashboardPipelines` (the same disk-loaded pipelines the Dashboard uses),
so it needs no editor state and no save path.

**The prompt renders on the STEP, never the trigger.** A trigger's outgoing edge
and its target's incoming edge are the same edge, so rendering `prompts` in both
columns prints every prompt twice; a fan-out trigger also has one prompt per
target rather than one of its own. `CuePipelineTriggerSummary.prompts` still
exists for callers describing a trigger on its own - just do not put it in the
trigger column. Same reason the search haystack indexes step prompts only.

**Row-level "Run now" is gated on a SINGLE trigger subscription.** With several
triggers the button is ambiguous (each trigger is its own subscription with its
own prompt) and destructive - the real 39-trigger "Pedsidian" pipeline would
dispatch 39 agent runs on one click. Multi-trigger pipelines expose a per-trigger
Run inside the expanded detail instead. Do not "simplify" this back to a
fire-them-all button.

**Renaming a pipeline** goes through `src/main/cue/cue-pipeline-rename.ts`, NOT
the editor's save path - the list has no editor state to save. A pipeline is not
an object on disk, it is the set of subscriptions sharing a `pipeline_name`, so
the rename rewrites that field on every member in every root the pipeline spans.
Three invariants:

- **Subscription names are never rewritten.** They are stable identities: the
  layout store keys trigger positions by them and `source_sub` points at them.
  So `Old-chain-2` survives a rename to `New`, and that is correct - membership
  is decided by `pipeline_name`, not by the name suffix.
- **The handler enumerates roots itself** from `engine.getStatus()`. A caller
  passing "the root of the agent I clicked" would silently rename half of a
  cross-agent pipeline.
- **A layout failure is a warning, not a failure.** The YAML write has already
  landed by then; reporting the whole rename as failed would send the user
  looking for a change that is already on disk. The layout re-key exists because
  the visual id is `pipeline-${name}`, so a rename orphans the old entry.

Note that health history legitimately reads as empty right after a rename: runs
recorded the name they ran under, and `derivePipelineHealth` matches on it.

**Escape during a rename is a LAYER, not a keydown handler.** `PipelineListTab`
registers `MODAL_PRIORITIES.CUE_PIPELINE_RENAME` (462, above `CUE_MODAL`) while
`renamingId !== null`. The layer stack listens on `window` at CAPTURE, so an
`onKeyDown` on the rename input can never see Escape - it would close the whole
Cue modal instead of cancelling the rename. Same mechanism and same reason as
`CUE_SCHEDULED_TASK_FILTER`. Register it with `focusTrap: 'none'`,
`blocksLowerLayers: false`, `capturesFocus: false`: it is an inline field, not
an overlay, and it must not dim the modal or trap focus.

**Remembered tab.** `lastOpenCueTab` is module-level state in `CueModal.tsx`,
resolved in the `useState` lazy initializer (a restore effect double-fires under
StrictMode and clobbers the saved value). Same shape as `lastOpenSettingsTab` in
`Settings/SettingsModal.tsx`. An explicit `initialTab` from modal data always
wins. Tests must call `__resetLastOpenCueTabForTests()` in `beforeEach`, or the
remembered tab leaks between cases.

### CuePipelineEditor (`src/renderer/components/CuePipelineEditor/`)

Visual pipeline editor using React Flow for drag-and-drop pipeline construction.

| File / Directory              | Purpose                                          |
| ----------------------------- | ------------------------------------------------ |
| `CuePipelineEditor.tsx`       | Main editor component                            |
| `PipelineCanvas.tsx`          | React Flow canvas with nodes and edges           |
| `PipelineSelector.tsx`        | Dropdown for selecting/managing pipelines        |
| `PipelineToolbar.tsx`         | Toolbar with layout and zoom controls            |
| `PipelineContextMenu.tsx`     | Right-click context menu                         |
| `cueEventConstants.ts`        | Event type metadata and icons                    |
| `pipelineColors.ts`           | Pipeline color palette                           |
| `drawers/`                    | Trigger and agent drawer panels                  |
| `nodes/`                      | Custom React Flow node components                |
| `edges/`                      | Custom React Flow edge components                |
| `panels/`                     | Node and edge configuration panels               |
| `utils/`                      | Pipeline-to-YAML and YAML-to-pipeline conversion |
| `utils/pipelineMembership.ts` | Which pipelines belong to a given agent          |

#### Layout buttons (Tidy and Arrange)

Two top-right canvas buttons (in `PipelineCanvas.tsx`, props `onTidy` / `onArrange`) drive `handleArrange(mode)` in `CuePipelineEditor.tsx`, where `mode` is `'tidy' | 'untangle'`. Both branch on the active view:

- **Single pipeline, Tidy** - `arrangePipelineNodes` (in `utils/pipelineAutoArrange.ts`) splits the pipeline into weakly-connected components (edges treated as undirected) and lays each one out as its own horizontal band: nodes left-to-right by flow depth (rank = longest path from a root within that component), stacked within each column. Bands are stacked top-to-bottom in current reading order, so independent trigger-to-agent chains keep their own rows instead of being merged into shared columns. Order within a column follows current vertical position, so the existing arrangement is aligned, not reshuffled; crossing edges are left intact. Truly disconnected nodes (no edges) are packed into a grid band beneath the chains.
- **Single pipeline, Arrange** - `untanglePipelineNodes` uses the same per-component banding and flow-depth columns but reorders nodes within each column to minimize edge crossings (Sugiyama ordering: barycenter sweeps + adjacent-swap transpose refinement, keeping the best of several passes). It is seeded by current vertical order, so it untangles rather than scrambles.
- **All Pipelines view** - `arrangePipelineGroups` packs the per-pipeline group cards into a balanced grid via `viewOffset`, leaving node positions untouched. No edges cross between cards, so the Tidy button is hidden here and both modes route through this path.

Pressing either opens a `ConfirmModal` (`arrangeConfirmMode` drives its title/label/copy), then `handleArrange` mutates canonical state (flips dirty, undoable via Discard), persists, and re-fits the view. The layout helpers are pure and unit-tested in `pipelineAutoArrange.test.ts`; the crossing-minimizer is verified with a true segment-intersection count, independent of the layout's internal ordering.

#### Agent scope in the All Pipelines view (`CueGraphTarget` / `CueGraphScope`)

"View in Graph" in the Sessions table hands the editor a `CueGraphTarget`:
`{ id, nonce, scope? }`. The nonce is what lets a repeat click on the same row
re-trigger navigation. `id` selects a single pipeline; when it is `null` and
`scope` is set, the All Pipelines view is narrowed to that agent's pipelines.

Membership is resolved by `pipelinesForSession()` (see
`utils/pipelineMembership.ts`), never by pipeline color - several pipelines can
share a color, and a command-only pipeline has no agent node to match at all.
One owned pipeline selects it outright; several apply a scope; none falls
through to the unfiltered view.

Three invariants the implementation depends on:

- **The scope filters the CANVAS only.** `visiblePipelines` is what feeds
  `convertToReactFlowNodes`/`Edges`, the node count, and the viewport hook;
  `pipelineState.pipelines` stays canonical. Every mutation is already blocked
  in the All Pipelines view, so a scoped canvas cannot write a partial layout
  back to disk.
- **The viewport hook must see the same set the canvas draws.** It stacks
  pipelines vertically and fits the result, so passing it the unfiltered list
  fits the view around the empty bands of the pipelines it filtered out. That is
  why `usePipelineViewport` takes `scopeKey` and re-fits on it: scoping in or
  out swaps the visible set without changing the selection, which its
  selection-change re-fit alone would miss.
- **A scope that resolves to nothing falls back to the unfiltered view**, not an
  empty canvas - pipelines can be renamed or deleted between the click and the
  render. Any manual selection clears the scope: the user navigated elsewhere.

#### Fields the graph does not show

A save rewrites the whole cue.yaml from the graph. Whatever the graph does not show rides along: per-subscription fields (`enabled: false`, limits, debounce) on `PipelineEdge.carried`, an Auto Run payload on `PipelineEdge.autoRun`, and everything outside `subscriptions` through `readRootFieldsFromYaml()`. A new `CueSubscription` field must be placed in `src/shared/cue/editor-carried-fields.ts`; the type check fails until it is.

#### Visual node identity round-trip (`target_node_key` / `fan_out_node_keys`)

Every agent and command node dropped onto the canvas gets a stable
`nodeKey` UUID (generated in `usePipelineCanvasCallbacks.ts`). On save,
`pipelineToYaml.ts` writes that key as `target_node_key` (single-target
subs) or `fan_out_node_keys[i]` (fan-out positions) on the owning
subscription. On load, `yamlToPipeline.ts`'s `getOrCreateAgentNode` and
`createCommandNode` resolve these keys via a per-pipeline `nodeKeyToNode`
map: matching keys collapse to one shared visual node (explicit
fan-in), distinct keys produce distinct visual nodes - even when both
target the same `agent_id`. Subs with no key fall back to the legacy
dedup-by-sessionName path (preserves load behavior for hand-written or
pre-fix YAML). The main-process normalizer
(`cue-config-normalizer.ts:normalizeSubscription`) must passthrough both
fields - it allowlists every persisted field, and the renderer
silently re-merges visual nodes if either field gets dropped there.
The engine itself ignores these fields entirely.

### CueYamlEditor (`src/renderer/components/CueYamlEditor/`)

YAML text editor with AI assistance for writing Cue configurations.

| File                      | Purpose                              |
| ------------------------- | ------------------------------------ |
| `CueYamlEditor.tsx`       | Main editor wrapper                  |
| `YamlTextEditor.tsx`      | Code editor with syntax highlighting |
| `CueAiChat.tsx`           | AI chat panel for config assistance  |
| `PatternPicker.tsx`       | Template pattern selection           |
| `PatternPreviewModal.tsx` | Preview a pattern before applying    |

### CueHelpModal.tsx

Standalone help modal with documentation about Cue.

---

## Shared Types

### `src/shared/cue-pipeline-types.ts`

Types for the visual pipeline editor (React Flow canvas):

- `CUE_COLOR` - Brand color: `#06b6d4` (cyan)
- `PIPELINE_COLORS` - 12 distinct colors for pipeline differentiation
- `EdgeMode` - `"pass"` / `"debate"` / `"autorun"`
- `CuePipeline` - Named pipeline with nodes, edges, and color
- `PipelineLayoutState` - Saved node positions and viewport

### `src/shared/cue-pipeline-summary.ts`

Pure prose + health derivation over a `CuePipeline`. No React, no IPC, so the
renderer, a future CLI listing, and tests all describe a pipeline identically.

- `getTriggerConfigSummary(data)` - short config line for a trigger (`every 15min`,
  `09:00, 17:00`). Used by BOTH the graph's trigger nodes and the list, which is
  why it lives here rather than in `CuePipelineEditor/utils/pipelineGraph.ts`.
- `summarizeCommandNode(data)` - the `$ cmd` / `cli send → target` line.
- `describePipeline(pipeline)` - triggers, steps in execution order, and the
  strings the list renders. Step order comes from a BFS over the edges, NOT array
  position: hand-authored YAML can list the last agent first. It returns BOTH
  `flow` (the full `a → b → c` chain) and `headline` (what the collapsed row
  shows). Render `headline`, never `flow`: a pipeline with >1 trigger or >4 steps
  is usually N independent chains grouped under one name, so arrow-chaining their
  node names describes a sequence that does not exist - and a 39-node line buries
  every other row. `flow` stays exported for the search haystack.
- Every trigger and step carries a `CueNodePrompts` (`prompts`, `count`,
  `preview`). Resolution order matters: a step reads its INCOMING edges first and
  only falls back to `AgentNodeData.inputPrompt` when none carried one. That
  mirrors the loader, which deliberately CLEARS `inputPrompt` on trigger→agent
  edges (mirroring the two caused stale saves) and reserves it for chain agents.
  `preview` is whitespace-collapsed but NOT length-capped - the list clips it with
  CSS so it fits the real column width; a character cap would waste space on a
  wide window and still overflow on a narrow one.
- `derivePipelineHealth(pipeline, ctx)` - the health badge. Precedence is
  `running > invalid > disabled > failing > healthy > idle`. Feed it `configErrors`
  from `validatePipelines` (prefix-stripped via `stripPipelinePrefix`) and the
  `disabled` flag from the subscriptions' on-disk `enabled` fields; it matches runs
  to the pipeline itself via `pipelineName` with a `-chain-N` / `-fanin` fallback.
  The `idle` label is "No recent runs", never "never run" - the activity log is a
  bounded window and a stronger claim would be false.

### `src/shared/maestro-paths.ts`

Path constants:

- `CUE_CONFIG_PATH` = `".maestro/cue.yaml"`
- `CUE_PROMPTS_DIR` = `".maestro/prompts"`
- `LEGACY_CUE_CONFIG_PATH` = `"maestro-cue.yaml"`

---

## System Integration Points

1. **Process Manager** - Cue executor spawns processes following the same pattern as `process:spawn` IPC handler
2. **Power Manager** - Prevents system sleep during scheduled subscriptions and active runs
3. **SSH Remote** - Full SSH wrapping support via `wrapSpawnWithSsh()`
4. **Template Variables** - Uses shared `substituteTemplateVariables()` from `src/shared/templateVariables.ts`
5. **Agent System** - Uses `getAgentDefinition()`, `getAgentCapabilities()`, `buildAgentArgs()`, `applyAgentConfigOverrides()`
6. **History** - Cue runs are served to the History panel from the `cue_events` table (`getCueHistoryEntries()` in `src/main/cue/stats/cue-stats-query.ts`), shaped as `HistoryEntry` rows with type `'CUE'`. Nothing writes them to the agent's JSONL history file.
7. **Output Parsers** - Uses per-agent output parsers to extract clean text from JSON/NDJSON stdout
8. **CLI Detection** - Uses `resolveGhPath()` and `getExpandedEnv()` from shared utils for GitHub polling
9. **Stats DB** - Follows the same `better-sqlite3` + WAL pattern as `stats-db.ts`

---

## Configuration Format

Example `maestro-cue.yaml`:

```yaml
subscriptions:
  - name: lint-on-save
    event: file.changed
    watch: 'src/**/*.ts'
    prompt: 'Run lint on {{cue.filePath}} and fix any issues'

  - name: morning-standup
    event: time.scheduled
    schedule_times: ['09:00']
    schedule_days: [mon, tue, wed, thu, fri]
    prompt_file: .maestro/prompts/standup.md

  - name: review-new-prs
    event: github.pull_request
    repo: owner/repo
    poll_minutes: 5
    gh_state: open
    prompt: 'Review PR #{{cue.ghNumber}}: {{cue.ghTitle}}'

  - name: aggregate-results
    event: agent.completed
    source_session: [agent-1, agent-2, agent-3]
    fan_out: [summary-agent]
    prompt: 'Summarize: {{cue.sourceOutput}}'
    filter:
      status: completed

settings:
  timeout_minutes: 30
  timeout_on_fail: continue
  max_concurrent: 2
  queue_size: 10
```

Plugin receipt admission uses `pluginEventReceiptCapacityAvailable(id, { stableFormatOnly: true })`: unresolved own-plugin legacy keys throw sanitized `PLUGIN_UNAVAILABLE` before dispatch; the transactional writer repeats this check. No automatic pruning or migration is performed.

## Commonly-reimplemented functions: Cue

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Main process: stores, persistence, platform

- **Everything an agent is doing or has waiting (main process):** `collectAgentWork(agentId, sources)` in `src/main/cue/cue-agent-work.ts`, over `listAgentAiProcesses()` in `src/main/utils/agent-busy.ts`
- **Coalescing a burst of repeated Cue reports (queue overflow, per-event log lines):** `createCueDropCoalescer()` in `src/main/cue/cue-drop-coalescer.ts`

#### Auto Run, Cue, Group Chat, Director's Notes

- **Importing a Cue bundle into a data dir:** `planCueBundleImport()`, `importCueBundle()` in `src/main/cue/bundle/cue-bundle-importer.ts` (dry run, workspace mapping, atomic write)
- **Merging subscriptions into an existing cue.yaml:** `mergeSubscriptionsIntoCueYaml()`, `writeCueYamlAtomicSync()` in `src/main/cue/cue-scheduled-tasks.ts` and `src/main/cue/cue-yaml-write.ts`
- **Coordinating a cue.yaml read-modify-write (any writer):** `guardedCueYamlWriteSync()`, `lockedCueYamlWriteSync()`, `updateCueYaml()`, `withCueYamlLock()`, `CueYamlConflictError` in `src/main/cue/cue-yaml-write.ts`
- **Which GitHub login Cue's own `gh` calls act as:** `lookupGhLogin(host)` in `src/main/cue/cue-gh-account.ts` (cached; null means not known)
- **The GitHub token Cue's own `gh` calls run with:** `buildGhEnv(base)`, `GH_TOKEN_SECRET_NAMES` in `src/main/cue/cue-gh-token.ts` (reads secret files before env; scrubs tokens from failures)
- **Health of a headless Cue engine (`/healthz`, `/readyz`, `/status`):** `createCueEngineHealth()` in `src/main/cue/cue-engine-health.ts`, served by `startCueStatusServer()` in `src/main/cue/cue-status-server.ts`
- **Telling someone outside about a headless Cue notification:** `createCueNotifyWebhook()`, `parseNotifyWebhookUrl()` in `src/main/cue/cue-notify-webhook.ts` (`--notify-webhook` for notifications)
- **Telling systemd about a headless Cue engine:** `createSystemdNotifier()`, `watchdogIntervalMs()` in `src/main/cue/cue-systemd-notify.ts` (driven by `CueEngineHealth` for READY, WATCHDOG, STOPPING)
- **Stopping a headless Cue engine without losing work:** `CueEngine.drain()` / `forceStop()` in `src/main/cue/cue-engine.ts` (never `stop()`, which deletes the persisted queue)
- **Whether a data dir can run Cue unattended:** `checkCueReadiness()`, `formatCueReadiness()` in `src/main/cue/cue-readiness.ts` (behind `cue engine check`, `--require-ready`, and `/readyz`)
- **Scheduled Tasks (clock-driven Cue subs):** types and pure helpers in `src/shared/cue/scheduled-tasks.ts`, filesystem work in `src/main/cue/cue-scheduled-tasks.ts`
- **When a Cue schedule fires next or last fired:** `calculateNextScheduledTime()`, `calculatePreviousScheduledTime()` in `src/shared/cue/schedule-math.ts`.
- **Cue fleet view (runs per hour, upcoming fires, chains, flows, needs attention):** `buildCueFleetHours()`, `buildCueFleetChains()`, `buildCueFleetFlows()`, `deriveCueAttention()` in `src/shared/cue/fleet-summary.ts`, `fleet-chains.ts`, `fleet-flows.ts`, `fleet-attention.ts` beside it
- **Cue statistics past the history retention (daily rollup):** `getCueDailyStats()`, `getCueStatsSince()` in `src/main/cue/cue-db.ts`, `src/main/cue/stats/cue-daily-rollup.ts`, `attributeCueEvents()` in `src/main/cue/stats/cue-run-totals.ts`, `cueStatsStartNote()` in `src/shared/cue/stats-since.ts`
- **Which agents a Cue fan-out runs on:** `resolveFanOutTargets()`, `fanOutTargetIds()` in `src/shared/cue/fan-out-targets.ts` (the dispatcher, the fleet view and the Pipeline List badges all resolve through it).
- **Editing one Cue subscription in place:** `patchSubscriptionInYaml()`, `setSubscriptionTurnSettings()`, `findSubscriptionsByName()` in `src/main/cue/cue-subscription-edit.ts`; `applyCueTurnSettingsPatch()` in `src/shared/cue/turn-settings.ts`
- **The allowed range of a Cue setting or subscription field:** `CUE_TIMEOUT_MINUTES_BOUNDS`, `CUE_QUEUE_SIZE_BOUNDS`, `CUE_MAX_CONCURRENT_BOUNDS`, `CUE_CHAIN_DEPTH_BOUNDS`, `CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS`, `CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS` and siblings in `src/shared/cue/policy-registry.ts`
- **Whether two subscriptions are the same visual trigger:** `triggerGroupKey(sub)` in `src/shared/cue/trigger-group-key.ts`
- **Which subscription fields the pipeline editor carries through a save:** `carriedFieldsOf(sub)` in `src/shared/cue/editor-carried-fields.ts`
- **How big a pipeline is on the canvas:** `pipelineCardBounds()`, `nodeFootprintWidth()`, `estimateNodeWidth()` in `src/renderer/components/CuePipelineEditor/utils/nodeFootprint.ts`
- **Feeding rebuilt nodes and edges to React Flow without re-rendering the board:** `useStableElements()`, `reuseUnchangedElements()`, `withMeasuredSize()` in `src/renderer/components/CuePipelineEditor/utils/stableFlowElements.ts`
- **Which pipelines belong to an agent:** `pipelinesForSession()`, `pipelineInvolvesSession()`, `pipelineNamesDeclaredBySession()` in `src/renderer/components/CuePipelineEditor/utils/pipelineMembership.ts`
- **Where a pipeline is drawn (its one home agent):** `resolvePipelineHomes()` in `src/renderer/components/CuePipelineEditor/utils/pipelineMembership.ts`, over `resolvePipelineOwners()` in `src/shared/cue/pipeline-suspension.ts`; cluster box geometry `agentClusterBounds()` in `nodeFootprint.ts`
- **Suspending / resuming whole Cue pipelines (by name, owning agent, Left Bar group):** `summarizePipelineSuspension()`, `selectCuePipelines()` in `src/shared/cue/pipeline-suspension.ts`; disk write `setCuePipelinesEnabled()` in `src/main/cue/cue-pipeline-suspend.ts`
- **When a Cue pipeline was created (newest-first order):** `compareNewestPipelineFirst()` in `src/shared/cue/pipeline-suspension.ts`, over the dates `recordPipelinesSeen()` keeps in `src/main/cue/cue-pipeline-first-seen.ts`

#### Markdown, text, and fonts

- **Setting a Cue gate from any surface:** `<CueGateField>` in `src/renderer/components/CuePipelineEditor/panels/CueGateField.tsx`; `writeCueGateFields()`, `readCueGateSetting()`, `cueGateConditionProblem()`, `parseCueGateOnUnavailable()` in `src/shared/cue/gate.ts`
- **Which text of an outside event (GitHub, webhook) is scored or shown:** `isCueOutsideEventType()`, `isCueGitHubEventType()`, `collectGitHubOutsideTexts()`, `cueOutsideScoredText()`, `extractGitHubScorableText()`, `extractWebhookScorableText()` in `src/shared/cue/outside-text.ts`
- **Whether a GitHub comment is by Greptile or CodeRabbit:** `verifiedReviewBot()`, `hasReviewBotLogin()` in `src/shared/cue/review-bots.ts`
- **Asking System One about a prompt-injection hit (second opinion):** `askCueSecondOpinion()` in `src/main/local-models/cue-second-opinion.ts`; `cueSecondOpinionRequest()`, `readCueSecondOpinion()` in `src/shared/cue/injection-second-opinion.ts`
- **One `gh api` read for Cue outside a poll, and whether an item is in a public repository:** `readGhApi()` in `src/main/cue/cue-gh-api.ts`; `isInPublicGitHubRepo()` in `src/main/cue/cue-gh-repo.ts`
- **Unwrapping HTML layout markup before a classifier reads a text:** `unwrapLayoutMarkup()` in `src/shared/cue/layout-markup.ts`
- **Events a prompt-injection screen stopped (allow once, dismiss):** `createCueInjectionQuarantine()`, `hashInjectionTargets()` in `src/main/cue/cue-injection-quarantine.ts`
- **Saying which prompt-injection screen is in force:** `readCueScreenStatus()` in `src/main/cue/cue-screen-status.ts`; `summarizeCueScreen()`, `describeCueScreenGap()` in `src/shared/cue/screen-status.ts`; `useCueScreenStatus()` in `src/renderer/hooks/cue/useCueScreenStatus.ts`
- **Screening Cue text for prompt injection (`screen_injection`):** `CUE_UNTRUSTED_TEMPLATE_VARIABLES`, `findCueUntrustedTemplateVariables()`, `cueEventCarriesUntrustedText()` in `src/shared/templateVariables.ts`; `resolveCueInjectionScreen()`, `resolveCueInjectionDecision()`, `writeCueInjectionScreenFields()`
- **Whether Cue work waits for power on battery (`on_battery`, Save battery):** `cueWaitsForPower()`, `cueEventCanHoldOnBattery()`, `cueBatteryHoldItemKey()`, `writeCueOnBatteryField()` in `src/shared/cue/battery-hold.ts`; `createCueBatteryHold()` in `src/main/cue/cue-battery-hold.ts`
- **When Cue counts a change between battery and mains (the 2-minute settle):** `watchCuePower()`, `countsAsOnBattery()`, `CUE_BATTERY_SETTLE_MS` in `src/main/cue/cue-power-monitor.ts`
- **What every Cue subscription does on battery, and why (Battery tab, `cue battery`):** `buildCueBatteryList()`, `groupCueBatteryRows()` in `src/shared/cue/battery-list.ts`; `getCueBatteryList()` in `src/main/cue/cue-fleet-summary.ts`
- **Whether a `cue trigger` came from a Cue run or a person:** `cueTriggerOriginFromEnv()`, `parseCueTriggerOrigin()` in `src/shared/cue/trigger-origin.ts`
- **What a live Cue run is doing (its story, status line, usual run time):** `createCueRunStoryRecorder()`, `summarizeCueRunStory()` in `src/shared/cue/run-story.ts`; `getCueTypicalRuntime()` in `src/main/cue/cue-db.ts`
