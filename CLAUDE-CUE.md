# CLAUDE-CUE.md

Architectural reference for **Maestro Cue** - the event-driven automation engine in `src/main/cue/`. For module-level reference (every file's purpose, IPC channels, renderer components, YAML examples), see [docs/agent-guides/CUE-PIPELINE.md](docs/agent-guides/CUE-PIPELINE.md). For per-event template variables and YAML schema in user-facing docs, see [src/prompts/\_maestro-cue.md](src/prompts/_maestro-cue.md). This doc is the **why** and the **gotchas** - read it before changing anything in `src/main/cue/`.

## 30-second mental model

Each agent has a project root. Cue looks for `.maestro/cue.yaml` (preferred) or `maestro-cue.yaml` (legacy) under that root and parses it into a list of **subscriptions**. A subscription is a `(event_type, filter, prompt, agent)` tuple - "when X happens, run Y on agent Z." Trigger sources (file watcher, GitHub poller, scheduled clock, heartbeat, task scanner) detect matching events and call the dispatch service, which spawns a background agent process via the same path Auto Run uses. Completions are recorded to SQLite and can chain into other subscriptions (`agent.completed` event). Fan-out runs the same prompt across multiple agents in parallel; fan-in waits for several upstream agents to finish before firing one downstream. Everything is gated by per-session concurrency (`max_concurrent`, default 1) and a persisted queue that survives crashes.

## Architecture

```
                       ┌─────────────────────────────────────────────────┐
  YAML config  ───►    │ CueSessionRuntimeService                        │
  (.maestro/cue.yaml)  │  • initSession / refreshSession / removeSession │
                       │  • per-agent-cwd config (no ancestor walk)       │
                       │  • ownership conflict resolution                │
                       │  • registers trigger sources per subscription   │
                       └────────────┬────────────────────────────────────┘
                                    │
                       ┌────────────┴───────────────────────────────┐
   triggers/*  ───►    │ Trigger sources                            │
                       │  file.changed, github.*, time.*,           │
                       │  task.pending, app.startup, agent.completed│
                       │  webhook.received, presence.* (OS lock/sleep) │
                       │  (runtime-handled, no source: cli.trigger) │
                       └────────────┬───────────────────────────────┘
                                    │  CueEvent (filtered via cue-filter.ts)
                                    ▼
                       ┌─────────────────────────────────┐
                       │ CueDispatchService              │
                       │  fan-out expansion              │  CueCompletionService
                       │  prompt selection (overrides)   │  ◄─── agent.completed
                       └────────────┬────────────────────┘       (chain depth ≤ 10)
                                    │                                    ▲
                                    ▼                                    │
                       ┌─────────────────────────────────┐                │
                       │ CueRunManager                   │   CueFanInTracker
                       │  max_concurrent gate            │   (multi-source merge)
                       │  in-memory + persisted queue    │
                       │  staleness drop, drain, retry   │
                       └────────────┬────────────────────┘
                                    │
         ┌──────────────────┬─────────┴─────────┬────────────────────┐
         ▼                  ▼                   ▼                    ▼
  cue-executor      cue-shell-executor   cue-cli-executor   cue-notify-executor
  (action: prompt)  (action: command,    (action: command,  (action: notify)
                     command.mode: shell) command.mode: cli)
                                    │
                                    ▼  CueRunResult → updateCueEventStatus (cue_events)
                       ┌─────────────────────────────────┐
                       │ cue_events / cue_event_queue    │  cue-db.ts (better-sqlite3, WAL)
                       │ cue_heartbeat / cue_github_seen │
                       │ cue_telemetry_outbox /          │
                       │ cue_susfactor_blocks            │
                       └─────────────────────────────────┘
```

## End-to-end dispatch flow

A `github.pull_request` event for a chained subscription, traced from trigger to history row:

1. **Trigger fires.** `cue-github-poller.ts` decides a new item, reserves it in memory (`reserveGitHubChange`), and emits a `CueEvent` via the trigger source adapter (`triggers/cue-github-poller-trigger-source.ts`), whose shared emitter (`triggers/cue-guarded-emit.ts`) runs the filter and SusFactor and dispatches. The item is written to `cue_github_seen` only once that reaches an outcome (see [Acknowledged webhook deliveries](#acknowledged-webhook-deliveries)).
2. **Filter check.** `passesFilter(subscription, event, onLog)` (`triggers/cue-trigger-filter.ts`) runs the subscription's `filter` block against `event.payload` through `matchesFilter(payload, filter)` (`cue-filter.ts`). All conditions AND'd.
3. **Gate (optional).** When the subscription has a `gate`, `dispatchSubscription` hands the event to the injected evaluator (`CueEngineDeps.evaluateGate`, the `cue-gate` Local Models task) before anything is queued. A "no" records a `gated` event and stops here. An unavailable gate fails open with a warning unless `gate_on_unavailable: skip`. See [Subscription gate](#subscription-gate). After the gate, a screened subscription has the untrusted text it substitutes scored by the injected scorer (`CueEngineDeps.scoreInjection`, the `injection-screen` task). A score at or above the threshold records a `blocked-injection` event and stops here. See [Prompt-injection screen](#prompt-injection-screen).
4. **Dispatch.** `dispatchSubscription` in `cue-dispatch-service.ts` decides single vs fan-out. Fan-out resolves each `fan_out` target through `fan_out_ids[i]` (preferred, stable across rename) or by name match (legacy). For each target it builds a `fanOutEvent` carrying `payload.fanOutSource` + `payload.fanOutIndex` and calls `executeRun(...)`.
5. **Run manager intercepts.** `CueRunManager.execute` (`cue-run-manager.ts`) consults `max_concurrent`. If a slot is open, it calls `doExecuteCueRun` immediately. Otherwise it pushes a `QueuedEvent` into the in-memory queue AND persists it through `deps.queuePersistence.persist(...)`, which wraps `safePersistQueuedEvent` (`cue-queue-persistence.ts`).
6. **Spawn.** `executeCuePrompt` (`cue-executor.ts`) builds template context (`buildCueTemplateContext`), substitutes variables, builds the spawn spec (`buildSpawnSpec` in `cue-spawn-builder.ts`), wraps with SSH if `sshRemoteConfig.enabled`, then launches via `cue-process-lifecycle.ts:runProcess`. **`forceBatchMode: true`** is set so the agent never falls into TUI mode without a stdin (`cue-spawn-builder.ts`).
7. **Output capture.** Stdout is parsed by the per-agent output parser (`getOutputParser`) - Claude Code → result-event extraction from stream-json, others → raw stdout. Truncation cap is 5000 chars for chain-source output (`SOURCE_OUTPUT_MAX_CHARS`).
8. **Result + completion stamp.** `executeCuePrompt` returns a `CueRunResult` with `pipelineName: subscription.pipeline_name` populated. `CueRunManager` stamps the `cue_events` row with `updateCueEventStatus(runId, status, completionInfoFromResult(result))`, which writes `output_excerpt` and `full_output` (`buildCuePersistedOutput` in `cue-text-utils.ts`). **Nothing writes a JSONL history entry.** History and Director's Notes read Cue runs back from `cue_events`: `getCueHistoryEntries()` -> `cueEventToHistoryEntry()` (`stats/cue-stats-query.ts`) builds a `HistoryEntry` on read, calling `buildCueRunSummary` (`src/shared/cue/cue-summary.ts`) only when the row has no excerpt, and `src/main/utils/cue-history-merge.ts` merges those rows into the agent's history (CUE-HISTORY-02).
9. **Chain propagation.** When the agent process exits, the run manager calls `onRunCompleted` which flips through to `notifyAgentCompleted` (`cue-completion-service.ts`). Desktop agent turns exiting through `exit-listener.ts` also resolve their status via `cueStatusForTurn` (the shared turn contract) and notify through the same path. The exit adapter parses AI process IDs with the canonical `parseProcessId`: subscriptions match the base agent, while single-source events retain `sourceProcessId` and an explicit `sourceTabId`. It never looks up the active tab or waits for renderer transcript persistence. External turns have no Cue `triggeredBy`, output or run lineage, so they cannot satisfy `source_sub`. Cue's own child processes use the library lifecycle outside ProcessManager and report their full result once through `onRunCompleted`; do not add a second notification from their visible transcript tabs. Each enabled `agent.completed` subscription whose `source_session` includes the completing agent fires - single-source via `dispatchService`, multi-source via `CueFanInTracker.handleCompletion`. Fan-in keys remain base-agent IDs. Chain depth is incremented and **aborted at 10** (`MAX_CHAIN_DEPTH`, `cue-engine.ts`).

## Engine lifecycle (`CueEngine`, `cue-engine.ts`)

`start(reason)` runs in this order - order matters:

0. `engineLease.acquire()` (when the `engineLease` dep is wired, which `index.ts` always does) - takes `<userData>/cue-engine.lock` so only ONE process runs Cue per data directory. Returns early with a warning if another live Maestro holds it. See [Cross-process engine lease](#cross-process-engine-lease).
1. `recoveryService.init()` - opens the SQLite DB, prunes `cue_events` rows older than the user's `cueHistoryRetentionDays` setting (read fresh on every init; default 14 days, options 7/14/30/60/90/365 in `src/shared/cue/retention.ts`; `EVENT_PRUNE_AGE_MS` in `cue-recovery-service.ts` is only the fallback when the setting is unusable). Returns early if init fails.
2. `hydrateActivityLogFromDb()` - rehydrates the in-memory activity log from `cue_events` so the Cue Modal shows recent runs after a restart. Must run after the DB is open and before live runs push to the log.
3. Set `enabled = true`, reset metrics so uptime reflects this start.
4. Emit `engineStarted` log payload - renderer uses this to clear stale UI.
5. For each session, `sessionRuntimeService.initSession(session, { reason })`. **`app.startup` subscriptions only fire when `reason === 'system-boot'`** (Electron launch, not user toggle).
6. `queuePersistence.restoreAll()` - re-execute every persisted-queue entry through `runManager.execute`, **preserving its original `queuedAt`** so the staleness check measures real wait time, not restart time. Restored entries do NOT carry `pipelineName` (no schema column); summaries fall back to `-chain-N` stripping.
7. `recoveryService.detectSleepAndReconcile()` - see [Sleep/wake](#sleepwake-reconciliation).
8. `heartbeat.start()` - 30s interval writes `cue_heartbeat.last_seen` (`HEARTBEAT_INTERVAL_MS`, `cue-heartbeat.ts`).

`stop()` reverses everything: clears heartbeat timer, tears down trigger sources, stops active runs (via `runManager.reset()`, which calls `queuePersistence.clearAll()`), and releases the engine lease. When stopping because the engine lost the lease (`stopInternal({ preserveSharedQueue: true })`), it skips `clearAll()` so the new owner's shared `cue_event_queue` rows survive.

### Cross-process engine lease

`cue-engine-lease.ts`. Two processes on one data directory (two `npm run dev` windows, which skip the single-instance lock, or `dev:prod-data` beside production) used to each run an engine: every subscription fired twice, and each engine's heartbeat hid the other's sleep gaps. The lease file records `{ pid, startToken, instanceId, acquiredAt, heartbeatAt, version }`.

- Complete records are guaranteed when published via a unique sibling temp file and `fs.linkSync` (no-replace on POSIX and NTFS); where hard links are unavailable, the `wx` fallback creates the file before writing and an abrupt exit can leave an incomplete lease (reclaimed as unparseable). `acquire()`, `renew()`, and `release()` are serialized under a short sibling guard lock (`${lockPath}.guard`: 500ms timeout for `acquire()`/`renew()`, 2,000ms for `release()`). Worst-case main-thread `sleepSync` wait is 500ms on POSIX (650ms with Windows rename retries) for `acquire()`/`renew()`, and 2,000ms on POSIX (2,150ms with Windows unlink retries) for `release()`. If `release()` times out at runtime, it skips the unlink and a verified-token lease blocks other instances until this process exits (while a tokenless lease becomes reclaimable once `leaseTtlMs` expires).
- It is reclaimed only from a holder that cannot be running an engine: proven dead (ESRCH or a recycled pid, via `probeProcess()` in `src/shared/processIdentity.ts`), this same process, an unparseable/corrupt record, or an inconclusive (`'unknown'`) probe when we hold Electron's single-instance lock (`app.hasSingleInstanceLock()`). A verified live holder is **never** reclaimed on heartbeat age, so a long sleep cannot hand the lease away. A live PID without a start token (Windows) falls back to `CUE_ENGINE_LEASE_TTL_MS` regardless of the Electron lock.
- Renewed on every heartbeat tick and at the top of `reconcileAfterWake()`. A renewal that finds another `instanceId` stops this engine, because the peer is the engine now. A renewal that finds the held file empty or partial (left by a crash) writes this engine's record back instead of failing every tick (#2346).
- An I/O error reading an existing lease file returns a retryable blocked result and schedules `scheduleLeaseRetry()`; an unwritable data directory with no lease file logs and fails open (pre-lease behavior).

#### Known limits

- `reclaimStaleLock` (`src/shared/crossProcessLock.ts`) can displace a fresh lock under crash plus three-way contention.
- The `wx` fallback (`src/main/cue/cue-engine-lease.ts`) on filesystems without hard links is safe only while the guard lock holds.
- `reset()` (`src/main/cue/cue-engine.ts`) drops in-flight runs after a lease takeover, and an ordinary `stop()` that runs before the takeover is detected can also clear the new owner's queued rows from `cue_event_queue`.

**Graceful stop: `drain(timeoutMs)` / `forceStop()`.** The standalone runner's SIGTERM path; the desktop still calls `stop()`, unchanged. Disarms every trigger source and yaml watcher (`sessionRuntimeService.disarmAll()`, which keeps the registry so successors still resolve), turns on the run manager's drain gate (`setDraining`: `execute` queues and persists everything past `queue_size`, `drainQueue` starts nothing), waits for runs in flight and for sources to `settle()` the events they accepted (scoring in flight included, see [Acknowledged webhook deliveries](#acknowledged-webhook-deliveries)), stops the rest through the stop ladder (`stopped`, no chain), waits for their processes (`deps.countLiveCueProcesses`) and for stopped launches that have not returned yet (`runManager.getUnsettledStoppedRunCount()`, see Cancelled launches under [Concurrency, queue, and persistence](#concurrency-queue-and-persistence)) and kills leftovers (`deps.killAllCueProcessesNow`), re-persists the queue with a drain stamp (`persistQueueForRestart`), then tears down with `discardInMemory()` instead of `reset()`. `forceStop()` jumps straight to the kill. **`stop()` deletes the persisted queue (`runManager.reset()` -> `clearAll()`); `drain()` must not**, and `teardownSession` deletes queued rows and fan-in state too, which is why the drain empties memory before calling `clearAll()` on the runtime service.

**systemd (`cue-systemd-notify.ts`).** The standalone runner's notifier follows the health object (`subscribe`): READY on `running`, WATCHDOG at `WATCHDOG_USEC / 2` only while `evaluateLiveness` holds, STOPPING at the drain, STATUS per drain phase (`deps.onDrainPhase`). Absent `NOTIFY_SOCKET` it is null and spawns nothing.

**Notify webhook (`cue-notify-webhook.ts`).** `--notify-webhook` on the standalone runner: its `onNotify` and auth-failure hooks hand a `CueExternalNotification` (explicitly picked fields, never prompt, payload, output or env) to a fire-and-forget sender with bounded in-flight and queue, no retries, and once-per-burst logging. The desktop is unchanged.

**Lock heartbeat.** Every `CUE_ENGINE_LOCK_HEARTBEAT_MS` the engine refreshes the cross-process lock (`touchCueEngineLock`). On `'lost'` (another engine took it over while this one was suspended) it calls the optional `deps.onLockLost()` and then `stop()`. The standalone runner wires `onLockLost` to `health.markLockLost()` (`cue-engine-health.ts`), which is what fails its `/healthz` (`cue-status-server.ts`, behind `cue engine start --status-port`); see [CLI-HEADLESS.md -> Status server](docs/agent-guides/CLI-HEADLESS.md#status-server---status-port).

## Session lifecycle and ownership

`initSession` (`cue-session-runtime-service.ts`) is the choke point:

- **YAML discovery.** Calls `loadCueConfigDetailed(projectRoot)` and uses ONLY the file at `<projectRoot>/.maestro/cue.yaml`. There is no parent-directory walk and no ancestor fallback - each session reads its own cue.yaml and nothing else. Cross-agent pipelines are stitched at runtime via `agent_id` references in `source_session_ids` / `fan_out_ids`, not via parent-directory inheritance. The matching writer side is `pipelinesToYamlByOwnerCwd` (`pipelineToYaml.ts`), which emits one yaml per participating agent's cwd.
- **Ownership.** When two sessions resolve to the same effective `cue.yaml` (shared `projectRoot`), `computeOwnershipWarning` (`cue-session-state.ts`) tags the non-owner. Subscriptions without an explicit `agent_id` are **suppressed** for the non-owner - both at trigger-source registration AND in `notifyAgentCompleted` (`cue-completion-service.ts:110, 143`). Without this gate, the same chain would dispatch twice. Tie-breaker is configurable via `settings.owner_agent_id` (UUID or display name) - falls back to first-by-session-list when unset. The Cue dashboard hides ownership-flagged sessions by default (toggle in the header reveals them) so cross-agent shared-cwd noise doesn't crowd the table.
- **Teardown.** `removeSession` stops trigger sources and unregisters from the registry. Queued events are kept unless `clearQueue(sessionId)` is called explicitly. `refreshSession` stops/re-initializes trigger state (used on YAML save and on agent rename), while retaining its config watcher through reloads and transient read failures. A `time.heartbeat` whose name and trigger config are unchanged keeps its schedule across that rebuild (see gotcha 14). Watchers are owned by the runtime service independently of the session registry; removal/engine shutdown closes them.

## Subscription model

Subscriptions live in `CueSubscription` (`src/shared/cue/contracts.ts`). Required: `name` (unique per file), `event`. Common optional: `agent_id`, `prompt`/`prompt_file`, `filter`, `gate`/`gate_on_unavailable`, `enabled`, `source_session`, `source_sub`, `fan_out`/`fan_out_ids`/`fan_out_prompts`, `output_prompt`, `pipeline_name`, `pipeline_color`, `target_node_key`/`fan_out_node_keys`, `interval_minutes`, `schedule_times`/`schedule_days`, `watch`, `repo`/`gh_state`/`poll_minutes`, `action` (`prompt`|`command`|`notify`, the `CueAction` union), `command` (`{ mode: 'shell'|'cli', ... }`), `include_output_from`, `forward_output_from`, `tier`/`model`/`effort`.

Three facts that aren't obvious:

- **`prompt_file` is resolved at config load time, not run time.** `materializeCueConfig` reads the file and replaces it with inline `prompt`. A missing `prompt_file` is a **warning, not an error** - the subscription is kept with `prompt = ''` and fails loudly only when it tries to run (`cue-executor.ts` ⇒ `failedResult('...has no prompt content')`). This is the most common "my sub silently doesn't work" cause.
- **`tier` / `model` / `effort` ride the run, not the subscription lookup.** The dispatcher lifts them with `cueTurnSettingsOf(sub)` and threads them through `executeRun` -> `CueRunManager.execute` -> the persisted queue row (`turn_settings_json`) -> `onCueRun`, where `src/main/index.ts` resolves them against the TARGET agent's provider with `resolveCueTurnSettings` (`src/shared/cue/turn-settings.ts`, built on Auto Run's `resolveTurnSettings`). Resolution happens at spawn because a fan-out sub's targets can be different providers. The `:output` phase reuses them. The Pipeline Graph keeps them on `AgentNodeData`; fan-out targets that disagree are emitted per-branch, since one `fan_out` sub carries one setting. To change them on an existing subscription, call `setSubscriptionTurnSettings()` (`cue-subscription-edit.ts`), which `maestro-cli cue model` and the Scheduled Tasks form share.
- **`pipeline_name` and visual node keys (`target_node_key`, `fan_out_node_keys`) are renderer concerns** that the engine ignores - but the normalizer must allowlist them or the editor's visual round-trip breaks (multiple separate canvas nodes silently collapse into one). See `cue-config-normalizer.ts:normalizeSubscription`.

## Subscription gate

`gate` is a condition in plain language ("the comment asks for a code change or reports a bug") that a local model answers against the event payload before a run starts. It exists for cost: most events do not need a cloud turn. Pure contract and policy in `src/shared/cue/gate.ts`; full design in [docs/architecture/local-models.md](docs/architecture/local-models.md#the-cue-gate-evaluatecuegate).

Rules worth knowing before editing it:

- **Applied in the dispatch service, before the run manager.** A gated event never enters the queue, claims no slot, and holds no self-overlap guard. A queued (or restored) entry has already passed its gate, which is why the gate does not travel on `QueuedEvent` or the persisted queue.
- **The failure policy is fail OPEN.** A gate whose model cannot answer starts the run and raises a `gateUnavailable` warning, because a missing gate model must not silently stop the user's automation. `gate_on_unavailable: skip` is the opt-in to fail closed. `resolveCueGateDecision()` is the one place this lives; do not branch on a check's status anywhere else.
- **The engine never imports the model stack.** The evaluator is `CueEngineDeps.evaluateGate`. The standalone runner passes none, and absent means "unavailable", not "no gate".
- **`gated` is a `CueRunStatus` that is not a run.** `recordSkippedRun()` writes the row born final. Nothing calls `onRunCompleted`, so no chain step fires, no telemetry `run_completed` is sent, and no Conductor time is credited. Anything that counts runs, failures, or "the last run" must skip it (`isCueRunSkipped()`); the History SQL predicate and the stats aggregation already do.
- **`dispatchSubscription` stays synchronous.** A gated dispatch returns 1 ("accepted") and its verdict follows. Checks for one subscription are chained so runs start in arrival order.
- **Manual triggers bypass the gate.** `payload.manual === true` (Play, `maestro-cli cue trigger`) is a person asking for the run, and its synthetic payload has nothing to judge.
- **A gated `time.once` self-destructs.** Its condition was asked at its instant. Left in place it would re-fire on every reload inside its grace window.
- **Not a security control.** The payload is untrusted text. Hostile text is the injection screen's job.
- **Four authoring surfaces, one writer per file path.** The Gate field on a trigger node (`CueGateField` in `CuePipelineEditor/panels/`, stored on `TriggerNodeData.config` and emitted by `pipelineToYaml`), the same field in the Scheduled Task form (`createScheduledTask` / `updateScheduledTask`), `maestro-cli cue schedule --gate`, and `maestro-cli cue gate <sub>` (`set_cue_subscription_gate` -> `CueEngine.setSubscriptionGate()`). Every patch writes the two keys through `writeCueGateFields()` in `src/shared/cue/gate.ts`: the condition is trimmed, `null` removes both keys, and the default policy is NOT written, because `triggerGroupKey` compares the keys as written and a spelled-out `run` would split a trigger from a sibling that left it out.
- **A gate set by name lands on the whole trigger.** `setSubscriptionGate()` patches every subscription `isSameTriggerGroup()` matches (the same rule Play fires by), so a fan-out is gated on every branch and still loads as one trigger node. It shares `patchSubscriptionRecords()` and the per-root write chain with `setSubscriptionEnabled()`.

## Prompt-injection screen

Cue substitutes text other people wrote (a GitHub comment, an issue body, a webhook payload, a watched task file) into a prompt or a shell command. `screen_injection` has the `injection-screen` Local Models task (a classifier) score that text before a run starts; a score at or above `injection_threshold` (default 0.8) blocks the run. Pure contract and policy in `src/shared/cue/injection-screen.ts`.

Rules worth knowing before editing it:

- **One list says what is untrusted.** `CUE_UNTRUSTED_TEMPLATE_VARIABLES` in `src/shared/templateVariables.ts`. A new template variable that carries outside text is added THERE, with the `TemplateContext.cue` key it is substituted from. Agent output (`{{CUE_SOURCE_OUTPUT}}`), labels, file paths, and `{{CUE_CLI_PROMPT}}` are left out on purpose; the comment on the list says why.
- **Only what is substituted is scored.** The screen reads the subscription's templates (`cueSubscriptionTemplates()`: prompt or override, fan-out prompts, output prompt, command), finds the untrusted variables they reference, and scores the ones the event filled. An event that fills none (a manual trigger) is not screened and is never blocked by a screen that cannot run.
- **The default depends on the action.** `screen_injection` absent means "screen when this is an `action: command` subscription that substitutes an untrusted variable". `true` and `false` override it. The normalizer keeps absent as `undefined`; turning it into `false` would switch the default off everywhere. `resolveCueInjectionScreen()` is the one place the default is applied.
- **The failure policy is split by action.** `resolveCueInjectionDecision()` is the one place it lives. A command fails CLOSED (the run is blocked) when the screen was asked for and cannot run: `screen_injection: true`, or a model assigned to the task that will not load. Any other action fails OPEN with an `injectionScreenUnavailable` warning. The one command case that runs unscreened: the key is absent AND the task is off (the default), because nobody asked for a screen and none exists. That run is stamped `ran-unscreened`. Do not make that case block without deciding to break every existing command subscription on upgrade.
- **`off` is not `unavailable`.** The scorer reports them apart for the reason above. An engine with no scorer (the standalone runner) is `off`.
- **`blocked-injection` is a `CueRunStatus` that was not spawned but IS a failure.** `recordSkippedRun()` writes the row with the reason as its `error_message` and the run's `stderr`. `isCueRunSkipped()` is true for it (no run time, no tokens: stats and the average runtime leave it out) and so is `isCueRunBlocked()` (pipeline health, History, and the group failure count keep it). No completion is raised, so no chain step fires.
- **It runs after the gate, on the same per-subscription chain.** An event the gate skipped is not scored. `dispatchSubscription` still returns synchronously.
- **A block raises a red sticky toast** from the `injectionBlocked` log payload (`src/main/index.ts`), with `sourceAgent` set to the owning agent and coalesced per subscription for 5 minutes. Every block is still a row in the activity log.
- **It is not shell escaping.** A classifier scores instructions aimed at a model. `$(rm -rf ~)` is not one. A clean score does not make a value safe to put in a shell command.
- **Separate from SusFactor.** `cue-susfactor.ts` is a hosted check in the GitHub poll path that fails open. This screen is local, runs at dispatch for every event type, and can fail closed.
- **Three authoring surfaces.** `<CueInjectionScreenField>` on a trigger node (drawn only where `cueEventCarriesUntrustedText()` is true), hand-written YAML, and `maestro-cli cue screen <sub>` (`set_cue_subscription_injection_screen` -> `CueEngine.setSubscriptionInjectionScreen()`, which writes the whole trigger group like the gate). Every patch goes through `writeCueInjectionScreenFields()`: the automatic mode and the default threshold are no keys at all.
- **A gate is two halves.** The condition is on the subscription; the model is the `cue-gate` Local Models task, off by default. A surface that writes a gate must say whether a model will check it (`CueGateField` reads `useLocalModelTaskReadiness`, `cue gate` asks `local_models_task_readiness`), or a gate that screens nothing looks live.

## Scheduled Tasks (`cue-scheduled-tasks.ts`)

The three clock events - `time.once`, `time.scheduled`, `time.heartbeat` - are exposed to users as one concept, **Scheduled Tasks**. Two surfaces edit them and both go through `src/main/cue/cue-scheduled-tasks.ts`:

- `maestro-cli cue schedule` (create / `--list` / `--reschedule` / `--pause` / `--resume` / `--cancel`), which works with the desktop app closed.
- The Cue modal's **Scheduled Tasks** tab, over `cue:listScheduledTasks` / `createScheduledTask` / `updateScheduledTask` / `cancelScheduledTask`.

Rules worth knowing before editing it:

- **Wire shapes live in `src/shared/cue/scheduled-tasks.ts`** so the renderer can type against them without importing `main/`. Pure helpers (duration/time parsing, label truncation, schedule description) live there too and are shared with the CLI.
- **Writes never trigger a reload.** They land in `.maestro/cue.yaml` atomically and the engine's YAML watcher picks them up. Forcing a refresh races the watcher.
- **YAML watch health has a fallback.** `watchCueConfigFile` compares YAML bytes at Chokidar `ready` and every 30 seconds against the exact bytes consumed by the runtime loader. A late native notification for already-loaded YAML does not reload it again. This closes the `ignoreInitial` registration race and recovers lost filesystem notifications without relying on mtime/size. Missed config changes are reconciled with an informational system log, without a sticky notice. Watcher/read/reload errors, invalid YAML, subscription/prompt-load warnings for enabled subscriptions, and delayed heartbeat intervals emit `triggerHealthWarning` through the existing sticky Cue toast bridge even with the Cue modal closed. Sticky notices are limited to one per agent per five minutes; all warnings remain in the activity/log stream. Failed reloads retain their watcher and retry. Reconciliation uses the ordinary reload path; enabled heartbeats retain their existing immediate-on-start semantics, so completion relays still need a task-specific receipt/attempt gate. Paused subscriptions never register timers; their subscription/prompt-load warnings remain log-only until enabled. Enabled subscription warnings notify only their explicit `agent_id` target, or the config owner when unowned; discarded invalid subscriptions retain that target too. Whole-file parse/schema errors notify once per projectRoot using the existing owner rules, retaining the last readable owner setting through malformed saves. If no owner resolves (including cold malformed YAML or a removed owner), the first eligible session receives the error notice; every session still logs the error. Remembered ownership is released when the last session leaves the root or the engine stops. Interval `next_fire_at` in the disk-only CLI projection remains `null`.
- **`updateScheduledTask` refuses cross-kind timing patches.** Setting `fire_at` on a `time.scheduled` sub would leave both a `fire_at` and `schedule_times` in the file, which the validator rejects; changing HOW a task repeats means cancel + recreate, which is what the UI offers.
- **Next-fire projection is one-way.** `time.once` reads `fire_at`; `time.scheduled` calls `calculateNextScheduledTime` (the same helper the trigger source uses); `time.heartbeat` returns `null`, because an interval's phase lives in engine run state, not YAML. Don't fake a projection for it.
- **Agent lists come from the sessions store, not `getStatus()`.** Creating a task must work for an agent that has no `cue.yaml` yet, and `getStatus()` only knows agents that already have one.

## Concurrency, queue, and persistence

`CueRunManager` (`cue-run-manager.ts`) owns these rules:

- **`max_concurrent` per session** (default 1). Tracked in `activeRunCount: Map<sessionId, number>`. Decremented in a `finally` block in `doExecuteCueRun` so a thrown exception still releases the slot.
- **Command lane (`max_concurrent_commands`, opt-in, 1-10).** Unset (or `0`), every run counts in `activeRunCount`. Set, `action: command` runs count in `activeCommandRunCount` against that cap and `max_concurrent` covers the rest (prompt and notify). `laneFor()` picks the lane at admit time and it is stored on `ActiveRun.lane`, so the `finally`, `stopRun`, and `reset` paths release the counter the run actually holds even if the setting changed mid-run. `drainQueue` skips an entry whose lane is full instead of stopping, so a queued command is never stuck behind a queued prompt. The key is ABSENT in memory when off (never `undefined`: `saveSettings` dumps the block through js-yaml, which throws on `undefined`). In `saveSettings` an ABSENT key leaves every cue.yaml's own value alone (the panel reads only the first root, so absence must never wipe another root's lane); only an explicit `0` clears it everywhere. `saveSettings` and a config reload both call `runManager.drainAllQueues()`, because turning the lane on (or raising a cap) frees capacity with no run finishing.
- **Self-overlap guard (root triggers never overlap themselves).** `max_concurrent` caps how many _distinct_ subscriptions run at once, NOT how many copies of the _same_ one. `activeRootKeys: Set<"${sessionId} ${subscriptionName}">` holds every in-flight root trigger (chainDepth 0); a root whose key is already active is queued even when a slot is free, then drains when its sibling finishes (`drainQueue` skips past blocked entries to serve a different subscription). Chained runs (chainDepth > 0) are never guarded - they're part of an already-serialized chain. Before this existed, `max_concurrent: 1` accidentally serialized everything; raising it let the same trigger fire concurrently and double its side effects (e.g. a posting pipeline replying twice). If you add a code path that admits or drains runs, honor `activeRootKeys` or you reintroduce the double-fire.
- **`queue_size` enforces a bounded buffer.** When full, the oldest entry is dropped, and `onQueueOverflow` fires so the renderer can surface a toast. `queue_size <= 0` means "no buffering at all" - incoming events are dropped immediately.
- **Drain stamp.** A row persisted by `CueEngine.drain()` carries `maestroDrainedAt` inside `event_json` (stripped on restore; `cue_event_queue` is unchanged). Restore measures its age as `drainedAt - queuedAt`, rebases `queuedAt` so the runtime check agrees, and passes `exemptFromQueueCap` to `execute`, so deferred work survives any downtime and is not trimmed by `queue_size`. Unstamped rows keep the rule below.
- **Staleness.** On drain, an entry older than `timeout_minutes * 60_000` is dropped and recorded in `cue_events` with `status: 'timeout'` and `payload.droppedFromQueue: true` (so the activity log explains _why_ a queued run never fired). Same check runs at `restoreAll()` time before re-enqueueing.
- **Two-phase output_prompt runs.** When `output_prompt` is set, after the main run succeeds the manager kicks off a second spawn whose subscriptionName is `${subscriptionName}:output` - **load-bearing** for activity-log rendering and stop-run targeting (the `:output` sites in `doExecuteCueRun`). If you need to filter chains by sub name elsewhere, normalize the `:output` suffix.
- **Manual stop bookkeeping.** Each `ActiveRun` carries a `phase: RunPhase` (`'running' | 'stopping' | 'finished'`), advanced only through `transitionRun()`. A stop racing a natural completion is resolved by that transition, so the concurrency slot is released exactly once.
- **Cancelled launches.** A run can be stopped before its process exists (the standalone runner loading executors, an agent path probe, `buildSpawnSpec`'s SSH resolution, the shell executor's SSH wrap or PATH probe). `stopRun`, `stopAll`, `reset` and `discardInMemory` abort the run's `AbortController`; its `signal` travels on the `onCueRun` request (both phases of a two-phase run) through `executeCueRunAction` to every executor. Each checks it after its awaits and, last, synchronously right before it spawns (`runProcess` before `startTurn`, the shell executor before `spawn`, the cli executor before `runMaestroCliSend`), returning `stoppedBeforeLaunchResult` (`cue-launch-cancel.ts`): status `stopped`, no output. Any new spawn site must do the same. Until such a launch returns, the run is in neither `getActiveRuns()` nor the process registry, so `getUnsettledStoppedRunCount()` covers it for the drain. `whenIdle()` deliberately ignores it (the run already left `activeRuns`, released its sleep block and its dashboard row).
- **Queue persistence is fail-open.** Every `persist`/`remove` uses safe-wrapper variants; a DB failure degrades to "live only" rather than breaking the live queue. The `persistId` field on `QueuedEvent` is the DB row id.
- **A teardown deletes only its own rows.** `cue.db` is shared by every engine on the data dir, so `stopAll()` and `reset()` remove the persisted queue row by row through `persistId` (`forgetQueue`), never with a table-wide delete. An engine that lost its lock (or a desktop that never got it) would otherwise wipe the queue of the engine holding it. The fan-in tracker's `reset()` follows the same rule per key.

`pipelineName` flows alongside the queue in memory but is **not persisted** (no schema column). Restored runs degrade to legacy `-chain-N` stripping in summaries - acceptable since the user-facing label is recoverable from the subscription's current YAML, just not from the queue row.

## Chain propagation and fan-in

When an agent process exits, `notifyAgentCompleted(sessionId, completionData)` is called (`cue-completion-service.ts`):

1. **Depth guard.** `chainDepth >= MAX_CHAIN_DEPTH (10)` aborts with an error log. Bumping this limit is dangerous - fan-out × chain depth grows multiplicatively.
2. **Per-config scan.** For each session's config, every `agent.completed` subscription is checked:
   - `agent_id` mismatch → skip.
   - Ownership conflict + no explicit `agent_id` → skip (matches trigger-source gate).
   - `source_session` (string or array) is matched against the completing session's id OR display name.
   - **`source_sub` narrows further**: when set, the upstream sub's `triggeredBy` must be in the allowed list. This is the self-loop / cross-fire guard for shared-session fan-out chains (`cue-completion-service.ts`). An undefined `triggeredBy` is rejected when `source_sub` is set - non-Cue completions (user typing, exit-listener) cannot accidentally re-fire chain steps.
3. **Single source** → `dispatchService` directly. **Multi-source** → `fanInTracker.handleCompletion`.

`CueFanInTracker` (`cue-fan-in-tracker.ts`) keeps a `Map<key, Map<sourceId, FanInSourceCompletion>>` keyed by `${ownerSessionId}:${subscriptionName}`. **Subscription names containing `:` will mis-key health lookups** (`getFanInHealth` in `cue-engine.ts` splits on the first `:`) - validation should reject them; for now, just don't.

**Durable progress (standalone engine only).** With `deps.runnerMode === 'standalone'` the tracker gets a `persistence` (`cue-fan-in-persistence.ts`) and writes each completed source to `cue_fan_in_state` as it arrives (same tail-capped output it holds in memory). Rows are deleted BEFORE the dispatch when the fan-in fires (at most once), and on timeout, `clearForSession`, `expireTracker` and `reset` (per key, never a table wipe: `cue.db` is shared by every engine on the data dir). `forgetInMemory()` (the drain's teardown) keeps them. At `start()`, after sessions init and the queue restore, `CueFanInTracker.restore()` rebuilds them against the CURRENT config (`getMatchingSources`, the completion service's own source list): a subscription that is gone, no longer a fan-in, or lost one of the stored sources drops its rows with a warning; the timeout counts from the first source's arrival, wall clock including downtime, so one that ran out while down gets `timeout_on_fail` exactly as a live timeout would. **Not on the desktop:** the renderer re-runs `refreshSession` for every agent at boot, and a refresh's `teardownSession` clears fan-in state, so durable rows there would need a change to what a yaml reload does.

Timeout behavior is governed by the per-config `timeout_on_fail` setting, which a subscription can override with its own `fan_in_timeout_on_fail` (`cue-fan-in-tracker.ts`):

- **`break`** - drop the fan-in silently when not all sources have arrived in time (no chain step fires).
- **`continue`** - fire the chain step with whichever sources DID arrive. Output is filtered through `buildFilteredOutputs` and merged via `mergeUpstreamForwarded`. Per-source caps at `SOURCE_OUTPUT_MAX_CHARS` (5000).

The `FanInHealthEntry` projection (`cue-fan-in-tracker.ts`) lets the dashboard surface stalls before they actually time out (>50% of timeout elapsed).

## Sleep/wake reconciliation

System sleep / app suspension can leave the engine paused mid-day. Handled in four layers:

- **`cue-heartbeat.ts`** - writes `cue_heartbeat.last_seen` every 30s. Three consecutive failures emit `'heartbeatFailure'` for metrics; SQLite-busy errors below threshold are suppressed.
- **`cue-recovery-service.ts:detectSleepAndReconcile`** - at engine start AND on `powerMonitor.on('resume')`, computes `Date.now() - last_seen`. If gap > `SLEEP_THRESHOLD_MS` (120s), calls `reconcileMissedTimeEvents`.
- **`cue-reconciler.ts`** - fires **one** catch-up event per enabled subscription whose missed cadence fell inside the gap:
  - `time.heartbeat`: `{ reconciled: true, missedCount, sleepDurationMs }` based on `Math.floor(gap / interval)`.
  - `time.scheduled`: `{ reconciled: true, missedCount, mostRecentSlotMs, matched_time, matched_day, sleepDurationMs }` for the **most recent** missed slot only - long sleeps don't queue one run per slot.
  - **One run per window, whichever fires first.** The trigger source's own timer can fire right before or right after the catch-up for the same window: SIGSTOP, a VM pause and Windows sleep leave the monotonic timer clock running, so the timer is overdue on resume; a Linux or macOS suspend stops it, so the timer still waits out its remaining delay. Both paths share the session registry (`firedRecord`): a heartbeat records every run (`markHeartbeatFired`), the catch-up is skipped when the sub already ran less than one interval ago and is recorded otherwise, and a heartbeat tick that finds a newer catch-up re-arms for the rest of that window (the interval restarts from the catch-up). A scheduled catch-up for a slot in the wake's own minute claims the same `markScheduledFired` key the 60s poll uses. Never add a second catch-up path; route a new time trigger through the same record.
  - `file.changed` / `agent.completed` / `task.pending` are NOT reconciled (FSEvents survives sleep, partial fan-in progress is not reconciled: it lives in memory, and only the standalone engine persists it in `cue_fan_in_state`; task scanner re-scans on next tick).
- **`cue-engine.ts:reconcileAfterWake`** - the resume-time entry point. Stops the heartbeat (so its 30s tick can't clobber `last_seen` mid-reconcile), runs `detectSleepAndReconcile`, then calls `pollNow()` on every trigger source that exposes it (currently the GitHub poller - fires an immediate `gh pr/issue list` so PRs/issues that appeared during sleep surface within seconds instead of waiting up to `poll_minutes`). Re-starts the heartbeat in a `finally` block. Idempotent against multiple resume events from the same wake.
- **`cue-heartbeat.ts` `onWallClockGap` (standalone only)** - no powerMonitor outside Electron, so each heartbeat tick compares `Date.now()` with the previous tick's and, on a gap of at least `SLEEP_THRESHOLD_MS` (forward only), calls `reconcileAfterWake()` BEFORE writing `last_seen`. Order matters: after a suspend the heartbeat is usually the first timer to fire, and a write first would leave `detectSleepAndReconcile` a gap of about zero. The restart inside `reconcileAfterWake` ends the stale tick. Not wired on the desktop (`runnerMode !== 'standalone'`), where powerMonitor already owns this.

## Timezone changes (laptop crossing zones)

`time.scheduled` matches a local wall clock, so the engine's view of "what time is it" has to follow the laptop. V8 caches the local timezone the first time a `Date` needs it and never re-reads it; Chromium refreshes its **renderers** on an OS timezone change but leaves the **main** process (where the whole engine runs) stale. Without help, a flight from CST to PST would keep firing schedules on the old clock until the app restarted.

- **`utils/timezone-watcher.ts`** - polls every 60s (and on `powerMonitor.on('resume')`) for the real system zone, using two independent signals: the `/etc/localtime` symlink target on POSIX (a live syscall, uncacheable) and, as the cross-platform fallback, ICU's default zone. It also compares ICU's current UTC offset against `getTimezoneOffset()` to catch a stale cache when the zone ID itself did not move. On a change it assigns `process.env.TZ`, which is what makes Node reset V8's `DateCache`. No restart.
- **`cue-engine.ts:handleTimeZoneChange`** - runs after the process has switched zones. Matching needs no repair (each 60s tick re-reads the clock), but every source's cached next-fire projection does, so it calls the optional `onTimeZoneChange()` on each source. Only `time.scheduled` implements it; interval sources and `time.once` are fixed points on the epoch timeline that a zone change does not move.
- **Ordering matters on resume.** `index.ts` calls `timeZoneWatcher.check()` **before** `cueEngine.reconcileAfterWake()` so a laptop that flew while asleep computes its missed local slots in the zone it woke up in.
- **`TZ` set before launch wins.** If the environment pinned `TZ` (containers, `TZ=UTC npm start`), the watcher logs once and stays inert.

## Acknowledged webhook deliveries

**Acknowledged** means the listener answered `2xx`. After that point the event must end in one of: dispatched as a run (a crash mid-run is marked failed at the next start by `failOrphanedRunningEvents`), queued (persisted the moment it is queued), deliberately dropped (a `filter` miss, logged; a SusFactor block, recorded in `cue_susfactor_blocks`), or recoverable on the next start. How that holds:

- **The answer comes last.** `handleCueWebhookRequest` (`cue-webhook-server.ts`) awaits each subscriber's `onDelivery` and answers only when it resolves. The sources resolve once the shared emitter (`triggers/cue-guarded-emit.ts`: enabled check, filter, SusFactor, `ctx.emit`) reports a final outcome. SusFactor scoring therefore runs BEFORE the `2xx`, not after it.
- **"Handled" records are written after dispatch, in the same step.** The delivery claim (`claimWebhookDelivery`) is written through the `accepted()` callback, and the `cue_github_seen` row (or label row) through `GitHubChangeReservation.commit()`, both from the emitter's `onOutcome`, which runs synchronously right after `ctx.emit` returned (the run manager writes its `cue_events` row or persisted queue row before that). Until then nothing is on disk.
- **Duplicate protection lives in process memory while an event is in flight.** The listener keeps `inFlightDeliveries` (a second copy of one delivery id waits for the first, then reads the claim), and `cue-github-items.ts` keeps reserved changes (`decideGitHubItem` skips an item another source is firing; label adds pair with an in-flight add through `claimLabelEventInFlightForOtherSource`). A crash empties both together with the work they stood for, which is exactly right: nothing was recorded and nothing was acknowledged.
- **Not running is not taken.** A delivery that arrives while `ctx.enabled()` is false, or whose scoring finishes after the engine stopped, ends `not-running`: the source throws `CueWebhookUnavailableError` and the listener answers `503` with `Retry-After: 30` (`WEBHOOK_RETRY_AFTER_SECONDS`), recording nothing. In the desktop that is a delivery whose scoring was still in flight when Cue was switched off or the app quit (the path is unregistered right after, so later ones get `404`, and once no webhook path is left the socket closes and the connection is refused). During a standalone drain the engine holds the listener (`holdCueWebhookListener()` in `cue-webhook-server.ts`, released in `runDrain`'s `finally`): each registration the disarm releases is swapped for a stand-in with the same path and secret whose `onDelivery` throws `CueWebhookUnavailableError('Cue is stopping')`, so later deliveries take this same 503 path until the engine exits. Do not add a second 503 path; `stop()` takes no hold.
- **The drain waits for scoring.** Every source with an async guard (`webhook.received`, `github.*`) owns one emitter, whose `settle()` is the source's `settle()`; `runDrain` awaits it with `runManager.whenIdle()`, bounded by `--drain-timeout`, and a second signal (`forceStop`) cuts it short at once. Work that finishes after the drain finished ends `not-running`.
- **The poller's label watermark never passes an add that did not reach an outcome.** `pollLabelEvents` awaits each add it fired (or left to a webhook firing it) and stops the watermark just below the lowest one that did not dispatch; on the re-read, adds that fired are skipped by their own `label-poll:` row (`labelEventHandledBySource`), and pairing with a committed webhook row writes the poll's own row too.

A crash while scoring, per source:

| Source                     | State left on disk                             | After the restart                                                             |
| -------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `webhook.received`         | no `2xx` sent, no `cue_webhook_deliveries` row | the sender's retry fires once                                                 |
| GitHub webhook             | no `2xx`, no claim, no `cue_github_seen` row   | the next poll fires it once (GitHub does not retry; **Redeliver** also works) |
| Poller, pull request/issue | no `cue_github_seen` row                       | the next poll fires it once                                                   |
| Poller, label add          | watermark not moved past it                    | the next poll reads it again; adds that already fired are skipped by row      |

Limits (also in `docs/maestro-cue-server.md`): a sender that times out before scoring finishes sees a failure although the event runs (its retry is a duplicate); `queue_size` overflow or `0`, an empty prompt and a missing fan-out target drop a dispatched event with a log line and still count as handled; a crash between `ctx.emit` and the claim write (two synchronous statements) can let one redelivery fire again; a crash-left queue row older than `timeout_minutes` is dropped as stale at restore (a drain stamps rows to avoid that); the desktop's `stop()` clears the persisted queue, so there a queued delivery does not survive switching Cue off.

## Trigger source contract

Every source implements the interface in `triggers/cue-trigger-source.ts`. They share a registry (`cue-trigger-source-registry.ts`) and a filter helper (`cue-trigger-filter.ts`). Quick reference:

| Event                                | Source file                            | Cadence                                                  | First-run seeds?       | Reconciled on wake?                                             |
| ------------------------------------ | -------------------------------------- | -------------------------------------------------------- | ---------------------- | --------------------------------------------------------------- |
| `app.startup`                        | (runtime service, not a source)        | once per boot                                            | n/a                    | no                                                              |
| `time.heartbeat`                     | `cue-heartbeat-trigger-source.ts`      | `interval_minutes`                                       | n/a                    | **yes** (one catch-up, `missedCount`)                           |
| `time.scheduled`                     | `cue-scheduled-trigger-source.ts`      | wall-clock                                               | n/a                    | **yes** (one catch-up, most recent slot)                        |
| `time.once`                          | `cue-once-trigger-source.ts`           | `fire_at`, once                                          | n/a                    | no (fixed epoch point)                                          |
| `file.changed`                       | `cue-file-watcher-trigger-source.ts`   | chokidar + debounce                                      | no                     | no                                                              |
| `agent.completed`                    | `cue-completion-service.ts` (reactive) | on completion                                            | n/a                    | n/a                                                             |
| `github.pull_request`                | `cue-github-poller-trigger-source.ts`  | `poll_minutes`                                           | **yes**                | **yes** (`pollNow()` on resume; SQLite-deduped)                 |
| `github.issue`                       | same                                   | same                                                     | **yes**                | **yes** (`pollNow()` on resume; SQLite-deduped)                 |
| `github.label`                       | same                                   | same                                                     | **yes**                | **yes** (`pollNow()` on resume; SQLite-deduped)                 |
| `task.pending`                       | `cue-task-scanner-trigger-source.ts`   | 1m default                                               | **yes** (content hash) | no                                                              |
| `presence.return` / `presence.leave` | `cue-presence-trigger-source.ts`       | OS lock/sleep events + idle poll (15s present / 2s away) | n/a                    | no (a leave whose timer slept through its threshold is dropped) |
| `webhook.received`                   | `cue-webhook-trigger-source.ts`        | inbound HTTP                                             | n/a                    | no                                                              |
| `cli.trigger`                        | (not a source; `maestro-cli` fires it) | on command                                               | n/a                    | no                                                              |
| `plugin.event`                       | `cue-plugin-trigger-source.ts`         | plugin runtime                                           | n/a                    | no                                                              |

"Seeds on first run" means the source records existing items as already-seen on its first poll so users don't get a flood when adding a new subscription.

### Presence (`cue-presence-monitor.ts`)

One process-wide `CuePresenceMonitor` serves every presence subscription. It is Electron-free; `index.ts` installs a `powerMonitor` adapter (`createPowerMonitorPresenceProvider`) before the engine starts, the same split as `utils/sleep-tracker.ts`. Without an installed provider the trigger source logs a warning and returns `null`, so a presence sub never fires instead of crashing. Rules worth knowing:

- **It is inert until subscribed.** No `powerMonitor` listeners and no idle polling exist until the first presence sub starts, and both are released one tick after the last one stops. The tick matters: a YAML reload stops every source before starting the new ones, and an immediate release would reset the absence (and the lock flag) under the rebuilt sources, so a `presence.leave` would fire again.
- **Idle readings are ignored while hard-away** (screen locked, suspended, session switched out). Typing a password at the lock screen resets HID idle time on macOS; the unlock event is the return, not the keystroke.
- **`resume` is not a return.** It re-reads idle time; only a drop below the reading taken at suspend (fresh input) or an unlock ends the absence. A scheduled wake nobody touched stays away.
- **An absence starts at the last input** (`now - idle`), so a lock after five idle minutes is a five-minute-old absence, and an idle stretch followed by a lock keeps the earlier start.
- **Every sleep is remembered** (`sleptAcross`, `asleepMsBetween`), not only the last: a leave whose mark any sleep covered stays dropped, and only lateness beyond the time asleep counts against the tolerance.
- **A settle-window drop carries the absence forward** in the trigger source (`carriedAwaySince`), so a glance in the middle of a long absence does not reset it to the glance.

## Filter operators (`cue-filter.ts`)

All conditions AND'd. Field names support **dot-notation** (`source.status`). Each value can be:

| Form       | Example           | Behavior                                    |
| ---------- | ----------------- | ------------------------------------------- |
| Literal    | `"completed"`     | Exact match (string equality after coerce). |
| Negation   | `"!failed"`       | Field must NOT equal value.                 |
| Comparison | `">=5"`, `"<100"` | Numeric. Rejects null/NaN/non-finite.       |
| Glob       | `"*.ts"`          | picomatch pattern match.                    |
| Boolean    | `true`/`false`    | Direct boolean equality.                    |

Filters apply per trigger before emit - a filtered-out event is invisible to the rest of the system (no log, no DB row).

## Persistence (`cue-db.ts`)

Single SQLite database, WAL mode. Tables:

| Table                        | Purpose                                                                                           | Notes                                                                                                                                                                                             |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cue_events`                 | Run journal (`running`/`completed`/`failed`/`timeout`/`stopped`/`paused_policy`/`blocked_policy`) | Retention = `cueHistoryRetentionDays` (default 14). Indexed on `created_at`, `session_id`, `pipeline_id`, `chain_root_id`. Additive `policy_receipt_id`, `policy_id`. Also the History read path. |
| `cue_event_queue`            | Phase 12A persisted queue                                                                         | Guarded via `cuePhysicalTable`. Indexed on `session_id`, `queued_at`. Replayed at engine start.                                                                                                   |
| `cue_heartbeat`              | Single-row `(id=1, last_seen)`                                                                    | Drives sleep detection.                                                                                                                                                                           |
| `cue_github_seen`            | Per-subscription seen-item dedupe                                                                 | 30-day retention; pruned every 24h.                                                                                                                                                               |
| `cue_telemetry_outbox`       | Pending telemetry events (see [Telemetry](#telemetry))                                            | Indexed on `created_at`. Flushed on autorun completion, threshold, or app quit.                                                                                                                   |
| `cue_susfactor_blocks`       | Runs blocked by the 0DIN.ai SusFactor pre-check                                                   | PK `(subscription_id, content_hash)`; indexed on `blocked_at`. Carries `policy_receipt_id`, `allowed_by`, `allowed_reason`, `dismissed`.                                                          |
| `cue_fan_in_state`           | Partial fan-in progress, one row per completed source                                             | Standalone engine only. Written through per completion, deleted when the fan-in fires, times out or is reset. Restored at engine start.                                                           |
| `cue_webhook_deliveries`     | Webhook delivery ids already handled, per subscriber                                              | Written only after the delivery was handled. 24-hour retention; expired rows pruned at most once a minute.                                                                                        |
| `cue_webhook_pending_scores` | Durable async webhook SusFactor scoring queue                                                     | Written in the same tx as `cue_webhook_deliveries` before `202 Accepted` when scoring exceeds 4s; replayed on restart.                                                                            |
| `cue_policy_waivers`         | Query mirror of active Cue policy waivers                                                         | Guarded view over `cuePhysicalTable(db, 'cue_policy_waivers')`; authoritative records live in `policy-receipts.sqlite` (`CuePolicyReceiptLedger`).                                                |
| `cue_pending_escalations`    | Parked CP5 runtime policy escalations                                                             | Non-blocking (`pending -> approving -> approved \| aborted \| expired`) with single-use `correlation_token` and 15m TTL.                                                                          |

`cue_event_queue` does NOT carry `pipelineName` - restored runs degrade to legacy labels.

Restore at start (`cue-queue-persistence.ts` `restoreAll`) drops, records in `cue_events` and logs a row whose agent is no longer registered (`session-missing`), whose subscription is in no registered agent's config (`subscription-missing`: across ALL agents, because a fan-out row runs on a target whose own config lacks the owner's subscription), that is malformed, or that is stale.

Outside the engine process (`maestro-cli cue engine status` / `inspect`), never call `initCueDb()`: it creates, migrates, chmods and sets WAL. Use `readCueDbStatusFigures()`, which opens its own `readonly` handle, reads and closes, and returns a reason instead of throwing when the file, its `-wal`/`-shm` sidecars or permission are missing.

## Process spawning

- **`cue-spawn-builder.ts`** builds the spawn spec: applies agent capabilities (`buildAgentArgs`), agent-config overrides (`applyAgentConfigOverrides`), forces batch mode, threads `customEnvVars` and `customArgs`. SSH wrapping happens here via `wrapSpawnWithSsh`.
- **`cue-process-lifecycle.ts`** owns the actual `spawn()` with `stdio: ['ignore', 'pipe', 'pipe']`, output capture, and shutdown. **SIGTERM → 5s grace → SIGKILL** (`SIGKILL_DELAY_MS`, defined once there). The shell and CLI executors call the shared `killCueProcess()` rather than carrying their own copy.
- **`cue-env-sanitizer.ts`** enforces two split sets: `BLOCKED_CUSTOM_ENV_VARS` for user-supplied `customEnvVars` (blocks `PATH`, `HOME`, `USER`, `SHELL`, `COMSPEC`, `PATHEXT` + all loader vars, case-insensitive) and `BLOCKED_INHERITED_LOADER_VARS` for inherited `process.env` (blocks `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `ELECTRON_RUN_AS_NODE`, `BASH_ENV`, `PYTHONSTARTUP`, `GIT_SSH_COMMAND`, etc., while preserving `PATH`/`HOME`/`COMSPEC`).
- **`cue-ring-buffer.ts`** bounds live stdout/stderr capture across lifecycle, shell, and CLI executors (`512KB` per stream; `64KB` IPC tail).
- **`cue-output-filter.ts`** truncates per-source chain output to `SOURCE_OUTPUT_MAX_CHARS` (5000, configurable per-subscription via `source_output_max_chars`) and applies the optional `include_output_from` / `forward_output_from` filters before injecting into downstream prompts.
- **Shell executor** defaults to `shell_arg_mode: 'env-only'` (passes `CUE_*` values via sanitized env vars instead of raw shell interpolation; `posix-quoted` is POSIX-only and rejected as a Tier 0 floor on Windows `cmd.exe`); CLI executor invokes `maestro-cli dispatch --background -- <target> <message>` preserving `cliScriptPath` as `args[0]` and clamping timeout to `cli_send_timeout_ms` (default 30s).
- **Notify executor** (`cue-notify-executor.ts`) handles `action: notify`: no process is spawned; the toast rides `remote:notifyToast` through `cue-notify-bridge.ts` to the renderer's `notifyToast()`.

## 4-Tier Boundary Policy & CP5 `CueEscalationGate`

Every Cue surface (Electron IPC, WebSocket bridge for `maestro-cli`, remote web-desktop, standalone runner, and offline CLI) evaluates policies through the single Electron-free `CuePolicyService` (`src/main/cue/policy/cue-policy-service.ts`) backed by the pure frozen registry (`src/shared/cue/policy-registry.ts`, `src/shared/cue/policy-contracts.ts`):

- **4 Tiers:** **Tier 0** (unwaivable hard floors: path containment, secret redaction, webhook auth/timeouts/rate limit, receipt integrity, IPC/managed fence, split env blocklist, no `:` in sub names, bounded ring buffers, `env-only` shell arg safety), **Tier 1** (configurable guardrails: intervals, concurrency, queue, chain depth/runs, timeouts, payload/debounce), **Tier 2** (risky actions: external shell, DNS-pinned outbound webhook targets, non-loopback bind, safe-by-default bundle imports, SusFactor quarantine allow/dismiss, high fan-out, cost/rate overrides, external Auto Run docs, broad globs), and **Tier 3** (critical actions: unattended `permission_mode: 'full'` on external triggers, destructive actions, raw env passthrough, disabling rate limits; requires typed `expectedConfirmPhrase` and `>= 8`-char reason).
- **Presets & Enterprise Ceilings:** Host presets (`strict` | `balanced` default | `power-user` | `custom`) are monotonically bounded by `src/main/enterprise/cue-policy.ts`; advancing `policyRevision` invalidates older waivers immediately.
- **Tamper-Evident Receipt Ledger:** Waivers and audit events are written to `<dataDir>/policy-receipts/policy-receipts.sqlite` via `src/main/cue/policy/cue-policy-receipt-ledger.ts`, `src/main/cue/policy/cue-policy-receipt-worker.ts`, and `src/main/cue/policy/cue-policy-receipt-store.ts`, with an immutable `anchor.meta.json` anti-downgrade sentinel and `CueWaiverStore` (`src/main/cue/policy/cue-waiver-store.ts`) verifying canonical equality against guarded `cuePhysicalTable(db, 'cue_policy_waivers')`.
- **CP5 Non-Blocking `CueEscalationGate` (`src/main/cue/policy/cue-escalation-gate.ts`):** Runtime Tier 1/2/3 hits park durably in `cue_pending_escalations` with a single-use `correlationToken` and 15m TTL without holding HTTP sockets, `activeRunCount` slots, `activeRootKeys`, or drain barriers. Approvals execute a crash-safe 2-phase commit (`pending -> approving` CAS with deterministic `waiverId` -> idempotent `policy-receipts.sqlite` write -> atomic `cue.db` tx mirroring waiver, marking `approved`, and inserting into `cuePhysicalTable(db, 'cue_event_queue')`), with startup `reconcileInFlight()` recovery and immediate fail-closed behavior on standalone headless hosts.
- **Runtime Runaway Guards (`src/main/cue/policy/cue-runtime-guards.ts`):** Enforces global concurrency semaphore, per-`chainRootId` `max_chain_runs`, sliding-window `max_runs_per_hour`, consecutive-failure circuit breaker, rolling 24h USD spend + `max_tokens_per_day` fallback, and file-watcher self-edit cooldown.
- **Split IPC/WS Security & CLI Exit Code:** `src/main/ipc/handlers/cue-policy.ts` and `src/main/web-server/handlers/bridgeDenyList.ts` restrict Tier 2/3 grants, preset changes, revoke-all, escalation approvals, and SusFactor allow/dismiss to Desktop and local `maestro-cli` (capturing `callingLocalEffectActor()` synchronously before the first `await`). Policy refusals in `maestro-cli` exit with `ExitCode.PolicyBlocked` (`6`).
- **IPC Handler Modules:** Core Cue (`src/main/ipc/handlers/cue.ts`, including `cue:saveSettings` and `cue:renamePipeline`), Policy & SusFactor (`src/main/ipc/handlers/cue-policy.ts`), Backups (`src/main/ipc/handlers/cue-backup.ts`), Bundles (`src/main/ipc/handlers/cue-bundle.ts`), and Stats (`src/main/ipc/handlers/cue-stats.ts`).

## Auth expiry detection (`cue-auth-detector.ts`)

Because Cue spawns its own agents (above) instead of going through the ProcessManager, none of the streaming error classification that produces `agent:error` ever sees a pipeline run. An expired provider token therefore used to take every pipeline down silently: runs kept failing in the background and the user only found out when they typed a message by hand.

`reportCueAuthFailure(mainWindow, result, toolType, sshRemoteId?)` runs on the completion path in `src/main/index.ts` (the `onCueRun` callback), which then returns the result; History reads the run from `cue_events`, so nothing else is written there. It re-uses the SAME pattern bank as the interactive path (`getErrorPatterns` / `matchErrorPattern` in `src/shared/agentErrorPatterns.ts`, reached via the main-process wrapper `src/main/parsers/error-patterns.ts`) over the head of stderr and both ends of stdout, capped at 4000 chars each.

- On a match it calls `capabilitySnapshots.markAuthRequired(...)` (so the Settings -> Agents pill flips for a pipeline-only failure too) and sends `agent:authExpired` to the renderer, which opens the re-authentication modal.
- **It prompts once per provider**, keyed by `toolType` plus SSH remote id. Expired credentials fail every run, and a busy board can fire several a minute. The key is dropped as soon as a run for that provider completes, which is the only reliable signal that new credentials took. `resetReportedAuthFailures()` is the test seam.
- It never throws: a reporting failure must not take down the run bookkeeping that follows it.

## Telemetry

Telemetry submission to `runmaestro.ai/api/v1/cue/stats` is **gated on both Encore flags** (`encoreFeatures.maestroCue` AND `encoreFeatures.usageStats`) - same predicate as `cue-stats.ts:isCueStatsEnabled`. Older app versions don't have the code path, so back-compat is automatic.

**Two events** cover all server-side rollups:

- `trigger_fired` - emitted from `cue-dispatch-service.ts:dispatchSubscription` ONCE per dispatch (not per fan-out target). Carries the source `event_type`, hashed `subscription_id_hash`, hashed `pipeline_id_hash`, hashed `trigger_id_hash`.
- `run_completed` - emitted from `cue-engine.ts:onRunCompleted` once per natural completion. Carries `task_kind` (`agent_handoff` | `command_node` | `trigger_action`), hashed `subscription_id_hash`, hashed `pipeline_id_hash`, **raw** `chain_root_id`, `parent_run_id`, `duration_ms`, `status`. Server derives "pipelines executed" via `COUNT(DISTINCT pipeline_id_hash)` and "chains executed" via `COUNT(DISTINCT chain_root_id)`.

**Hashing**: `sha256(installationId + ":" + name).slice(0, 16)`. Stable per-install, not cross-correlatable. `chain_root_id` stays raw (already a random UUID, no PII).

**Outbox** (`cue_telemetry_outbox` table in `cue.db`): events recorded synchronously into SQLite from the dispatch / completion hot paths. Failures to insert are non-fatal - at most one missed event per dropped row.

**Submission cadence** (in priority order):

1. **Primary**: autorun completion (`stats:end-autorun` in `src/main/ipc/handlers/stats.ts`) - the user's natural quiet window, fire-and-forget after the existing `broadcastStatsUpdate`.
2. **Threshold fallback**: if the outbox grows past 200 rows without an autorun completing, the next `recordTriggerFired` / `recordRunCompleted` triggers an inline flush.
3. **App-quit flush**: `app-lifecycle/quit-handler.ts:performCleanup` calls `flushTelemetry({ reason: 'app-quit' })` so events captured between the last autorun and shutdown aren't deferred to the next launch.

There is **no timer-based flush** - burning battery on idle installs is not the goal.

**Kill-switches** (both honored):

- `MAESTRO_DISABLE_CUE_TELEMETRY=1` env var → hard local disable.
- `X-Cue-Telemetry-Backoff: <seconds>` response header → server-side throttle. Honored until the deadline expires; subsequent flushes return `{ ok: false, reason: 'backoff' }`.

**Limits**: 500 events / 256 KB per request. Server returns `202` + `{dropped: N}` on overflow; client also pre-checks payload size and drops half the batch (oldest first) on local overflow rather than retrying forever.

**Failure modes**:

- 2xx → delete submitted rows from the outbox.
- 4xx → drop the batch (server thinks it's bad and won't accept on retry).
- 5xx / network error → leave rows in the outbox; next flush retries them.

Hot-path callers (`recordTriggerFired`, `recordRunCompleted`) MUST be non-throwing - telemetry is best-effort and must not break dispatch or completion. The module returns early on any gate failure (no installationId, Encore off, kill-switch on).

## Top gotchas (read before editing)

1. **Ownership tie-breaking is silent.** When two agents share a `projectRoot`, the second-registered one's unowned subs vanish from triggers AND completions with no UI. If you add a session and its automation suddenly stops, check ownership. Fix is `agent_id` on every sub OR `settings.owner_agent_id` to pin.
2. **`prompt_file` failures are warnings, not errors.** A typo'd path produces an empty-prompt sub that fails at run time with `'failed'` and a warning log. Always grep for `[CUE] "<sub>" prompt_file` warnings when debugging "my sub doesn't work."
3. **The `:output` suffix on two-phase runs is load-bearing.** `${subscriptionName}:output` shows up as a separate row in `cue_events` and `activity log`. Anything that name-matches subs (filters, chain routing, manual triggers) must handle or normalize it.
4. **Fan-in keys use `\u0000` (with legacy `:` fallback) and `:` is forbidden in sub names.** Subscription names containing `:` or control chars are rejected as a Tier 0 floor (`cue.floor.sub-name-identity`), and `parseFanInKey()` splits on `\u0000` first before falling back to `:` for legacy rows.
5. **`pipeline_name` and `target_node_key`/`fan_out_node_keys` must round-trip through the normalizer.** They're renderer-only data, but if `cue-config-normalizer.ts:normalizeSubscription` drops them on save, the visual editor silently merges separate canvas nodes into one. The engine itself ignores them - the round-trip is the whole point.
6. **Chain depth and total chain runs are both bounded.** `settings.max_chain_depth` (default `10`, Tier 1 flex `1..15`) is paired with `settings.max_chain_runs` (default `25`, Tier 2 flex up to `250`) in `CueRuntimeGuards` so `fanout^depth` amplification cannot run away.
7. **`ChainDepth` is unique to chain step, not run.** Two parallel fan-out runs at depth 3 each show depth 3, not 3 and 4. The depth guard counts steps from the originating trigger, not total runs in flight.
8. **Sleep catch-up is ONE event, never a burst.** The reconciler computes `missedCount = Math.floor(gapMs / intervalMs)` and fires a single `time.heartbeat` catch-up carrying it (`cue-reconciler.ts`); it never dispatches once per missed interval. Validation accepts any positive `interval_minutes` up to 10080 (`config/cue-config-validator.ts`), so a sub-minute interval simply reports a large `missedCount`. A prompt that loops over `missedCount` is the only way to turn that into mass work.
9. **Sentry `operation` tags are part of the alerting contract.** `cue:heartbeat`, `cue:finalizeOutputRunStatus`, `cue:shell:sshWrap`, `cue:cliExecutor` are referenced by oncall paging rules. Don't refactor away the per-call-site tags.
10. **A timezone change can repeat or skip one `time.scheduled` slot.** Local-time semantics: fly west and the wall clock rewinds past a slot that already fired today, so it fires again; fly east and a slot can be stepped over. This is deliberate - `handleTimeZoneChange` never synthesizes a catch-up for a slot that occurred in neither zone. Sleep-gap catch-ups are unaffected (the zone is applied before the reconciler runs).
11. **Restored queue entries lose `pipelineName`.** This is by design (no schema column). If we ever care to preserve labels across crashes, add a column to `cue_event_queue` and thread it through `PersistableQueueEntry`.
12. **GitHub webhooks and the poller decide through one function.** A GitHub trigger with a `webhook` block takes deliveries (`cue-github-webhook.ts`) and keeps polling as a reconcile. Both build the same item snapshot and call `decideGitHubItem()` in `cue-github-items.ts` against the same `cue_github_seen` rows plus the in-memory reservations of changes still being scored, which is what makes a change seen both ways fire once. The row is written by the reservation's `commit()`, after dispatch, never at decision time. Change the payload or the seen/retrigger rules there, never in one path only. A retrigger fires only for a revision NEWER than the stored one (`isNewerRevision`), because deliveries arrive out of order. Label adds are the exception: each source records every add it fired as its own `label-poll:` / `label-webhook:` row stamped with the second, and an add is skipped only by claiming one unmatched row of the OTHER source within `LABEL_EVENT_MATCH_TOLERANCE_S` (`claimLabelEventFiredByOtherSource`), so each add pairs at most once and a label removed and re-added still fires twice. A comment payload (`issue_comment` on a PR) has no branch or draft data: it never fires or records, it calls `pollNow()`, and the poller runs one poll at a time (a request during a poll runs one more after it). A delivery to a subscription with no seen rows yet fires without recording and calls `pollNow()` to seed; recording it would make the poller's first run fire every existing item.
13. **A `file.changed` glob's static folder is watched separately.** chokidar 3 watches a glob from its static folder (`inbox` for `inbox/*.txt`) and, when that folder is missing, falls back to looking for an entry literally named `*.txt`, so a folder created later never fired. `createCueFileWatcher` therefore also watches the folder chain from the project root down to `staticWatchBase(glob)`, one level each, and re-attaches the glob watcher when the folder appears (with `ignoreInitial: false`, since everything in a new folder is new) or closes it when the folder is deleted. Never widen that chain watcher into a recursive watch of the project tree. On Windows and macOS the chain paths are compared case-folded (a glob written `Inbox/*.txt` must find a folder created as `inbox`, which chokidar reports in its on-disk case), and a match is confirmed with `fs.existsSync` on the glob's own spelling before the glob watcher is re-attached. Globs with no static folder (`**/*.md`) have no chain watcher.
14. **A reload carries an unchanged heartbeat's schedule; do not gate that on the init reason.** `refreshSession` snapshots every running heartbeat's `scheduleCarry()` before teardown and hands it to the replacement source (`ctx.carry`) when `sub.name` + `triggerGroupKey(sub)` still matches, so a cue.yaml save does not re-run it and its next tick stays put; a new, renamed, re-enabled or re-timed one fires on load. The reason is NOT a usable signal here: `CueEngine.refreshSession` passes `startReason ?? 'refresh'`, and `startReason` stays `'system-boot'` for the whole run, so a reload usually arrives as `'system-boot'` (`app.startup` is kept to once by `markStartupFired`, not by the reason). Engine start and Cue toggle fire every heartbeat only because `stop()` clears the runtime, leaving nothing to carry. Three parts must move together: the registry's `heartbeatFiredAt` record travels in the carry (the reload's `unregister` drops it, and the sleep reconciler and the catch-up check in `tick()` depend on it); a carried run that is already due runs once at start through `tick()`, never through `fire()`, so a catch-up that already ran that window still wins; and while carries are pending the teardown holds the queue and `initSession` settles it before any source starts, keeping only the queued `time.heartbeat` runs of carried subscriptions. A field added to `triggerGroupKey` changes what counts as "unchanged" here too. Tests: `cue-heartbeat-reload.test.ts`.

## Common change recipes

| Task                          | Files to touch                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a new event type          | `src/shared/cue/contracts.ts` (`CueEventType` union, `CUE_EVENT_TYPES`), `src/main/cue/triggers/<new>-trigger-source.ts`, register in `cue-trigger-source-registry.ts`, payload extraction in `cue-template-context-builder.ts`, validation in `config/cue-config-validator.ts`.                                                                                                                                                                  |
| Add a subscription field      | `src/shared/cue/contracts.ts` (`CueSubscription`), allowlist in `cue-config-normalizer.ts`, validate in `cue-config-validator.ts`, propagate to result via dispatch → run-manager → executor if it influences runtime.                                                                                                                                                                                                                            |
| Change a runtime constant     | Grep before you change: most are defined once (`SIGKILL_DELAY_MS` lives only in `cue-process-lifecycle.ts`), but check for a second copy anyway.                                                                                                                                                                                                                                                                                                  |
| Add a new run-level field     | `CueRunResult` (`src/shared/cue/contracts.ts`), populate in all four executors (`cue-executor.ts`, `cue-shell-executor.ts`, `cue-cli-executor.ts`, `cue-notify-executor.ts`), thread through the result init in `doExecuteCueRun` (`cue-run-manager.ts`), persist via `completionInfoFromResult` -> `updateCueEventStatus`, and surface in `cueEventToHistoryEntry` / `buildCueRunSummary`. The `pipelineName` plumbing is the canonical example. |
| Change history summary format | `src/shared/cue/cue-summary.ts` (shared with Cue Modal Activity Log).                                                                                                                                                                                                                                                                                                                                                                             |
| Add a template variable       | `src/shared/templateVariables.ts` (renderer + main shared), `src/main/cue/cue-template-context-builder.ts` (per-event extraction), document in `src/prompts/_maestro-cue.md`.                                                                                                                                                                                                                                                                     |
| Add a new IPC handler         | `src/main/ipc/handlers/cue.ts`, expose in `src/main/preload/cue.ts`, type in `src/renderer/global.d.ts`, hook in `src/renderer/hooks/useCue.ts`.                                                                                                                                                                                                                                                                                                  |

## Other subsystems (one line each)

- `cue-webhook-server.ts` - one process-wide local HTTP listener serving every `webhook.received` subscription; no port is opened when none exist.
- `cue-susfactor.ts` - 0DIN.ai SusFactor prompt-injection pre-check on attacker-controllable GitHub text; blocked runs land in `cue_susfactor_blocks`. Not connected (no token, 401/403, unreachable: `isSusFactorUnconnected()`) never holds an event: it runs unscreened with `payload.susfactorUnscreened` set, unless a managed ceiling requires the scan. `susfactor_fail_mode` covers only a connected API that gives no verdict. Token: `ODIN_API_TOKEN` from the environment, else the OS credential store (service `ODIN_API_TOKEN`, account = OS user; desktop opts in via `enableSusFactorKeyringFallback()`; the read is async through `createAsyncKeyringEntry()` so a macOS keychain access prompt never blocks main, and an item created with `security add-generic-password -T /Applications/Maestro.app` reads without a prompt). Fails open, but never silently: a missing token or a fail-open streak raises one sticky toast via `setSusFactorStatusNotifier`.
- `cue-notify-executor.ts` + `cue-notify-bridge.ts` - `action: notify` toasts over `remote:notifyToast`.
- `cue-failure-streak.ts` - consecutive failed runs per (agent, subscription), fed from `onRunCompleted` and re-seeded from the hydrated activity log on start; emits `subscriptionFailing` (at `settings.failure_alert_threshold`, default 3, and once more at 10x) and `subscriptionRecovered`, which `src/main/index.ts` toasts. Surfaces as `CueSessionStatus.failingSubscriptions` and `cue list --json` `health` / `failureStreak`. Rules live in `src/shared/cue/failure-streak.ts`.
- `cue-self-destruct.ts` - removes a finished `time.once` subscription from `cue.yaml` (`removeSubscriptionFromYaml`, called from `onRunCompleted`).
- `stats/cue-stats-query.ts`, `stats/cue-token-accessor.ts` - dashboard stats, agent-agnostic token attribution, and the History read path (`getCueHistoryEntries`).
- `backup/cue-backup-manager.ts` - zip snapshots and restore of every workspace's `cue.yaml` plus `.maestro/prompts/*.md`.
- `cue-pipeline-rename.ts` - renames a pipeline across every participating `cue.yaml`.
- `cue-cleanup-service.ts` - heartbeat-driven sweep of stale fan-in trackers and `time.scheduled` dedup keys.
- `cue-active-state.ts` - pauses scanners while the renderer is hidden (`cue:setActive` IPC).
- `cue-first-party.ts` - first-party plugin supervisor hooks; the engine emits `cue.runStarted` / `cue.runFinished` plugin events.
- `src/shared/maestro-lib/launch/agent-binary.ts` (`resolveAgentBinary()`) - which binary a prompt run executes (same precedence as a tab spawn; shared with the CLI and group chat).
- `cue-metrics.ts`, `cue-query-service.ts`, `cue-yaml-write.ts`, `config/cue-yaml-lock.ts`, `pipeline-layout-store.ts`, `pipeline-layout-mutations.ts` - in-process counters, read-side query projections, shared atomic `cue.yaml` writers + per-root write lock, and the editor's persisted canvas layout plus its CLI mutations.

## Test landmarks

`src/__tests__/main/cue/` has ~85 spec files (including `config/`). The high-coverage entry points:

- `cue-engine.test.ts` - engine boot, session add/remove, dispatch, status projections.
- `cue-run-manager.test.ts` - concurrency, queue, drain, staleness, output_prompt phase, queue persistence, race conditions.
- `cue-executor.test.ts` - spawn, template substitution, SSH wrapping, timeout enforcement, stop, output-parser extraction.
- `cue-completion-chains.test.ts` + `cue-multi-hop-chains.test.ts` - chain propagation, depth guard, source_sub filtering.
- `cue-fan-in-tracker.test.ts` + `cue-fan-in-edge-cases.test.ts` - multi-source completion, partial sources, timeouts.
- `cue-startup.test.ts` - `app.startup` firing rules per `reason`.
- `cue-sleep-prevention.test.ts` + `cue-sleep-wake.test.ts` + `cue-reconciler.test.ts` - sleep/wake, reconciliation. `cue-catch-up-once.test.ts` - catch-up and live timer never both run one window, with the timer overdue on resume and not. `cue-heartbeat-reload.test.ts` - a cue.yaml reload keeps unchanged heartbeats' schedules and queued runs.
- `cue-config-normalizer-fanout.test.ts` + `cue-fanout-vanishing-pipeline.test.ts` - round-trip of `pipeline_name` / `target_node_key` / `fan_out_node_keys` (the round-trip-or-bust contract).
- `cue-security.test.ts` - env sanitization, prompt-file path traversal, SSH-resolution failure modes.
- `cue-engine-gate.test.ts` + the `gate` block in `cue-dispatch-service.test.ts` + `src/__tests__/shared/cue/gate.test.ts` - subscription gate: pass, fail, unavailable under both policies, no spawn for a gated event, manual bypass, arrival order.
- `src/__tests__/shared/cue/cue-summary.test.ts` - `buildCueRunSummary` formatting, chain-N stripping, fan-in tagging, pipeline_name preference.

If you change anything in `src/main/cue/`, run `npx vitest run src/__tests__/main/cue/ src/__tests__/shared/cue/` before pushing - the cue suite is fast and exhaustive.
