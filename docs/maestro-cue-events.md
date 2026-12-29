---
title: Cue Event Types
description: Detailed reference for all seventeen Maestro Cue event types with configuration, payloads, and examples.
icon: calendar-check
---

Cue supports seventeen event types. Each type watches for a different kind of activity and produces a payload that can be injected into prompts via [template variables](./maestro-cue-advanced#template-variables).

## app.startup

Fires exactly once when the Maestro application launches. Ideal for workspace setup, dependency installation, health checks, or any initialization that should happen once per session.

**Required fields:** None beyond the universal `name`, `event`, and either `prompt` or `prompt_file`.

**Behavior:**

- Fires once per application launch
- Does NOT re-fire when toggling Cue on/off in Settings
- Does not re-fire on YAML hot-reload (deduplication by subscription name)
- Resets on session removal (so re-adding the session fires again on next app launch)
- Not affected by sleep/wake reconciliation
- Works with `fan_out`, `filter`, `output_prompt`, and `prompt_file`

**Example:**

```yaml
subscriptions:
  - name: init-workspace
    event: app.startup
    prompt: |
      Set up the development environment:
      1. Run `npm install` if node_modules is missing
      2. Check that required env vars are set
      3. Report any issues found
```

**Payload fields:**

| Field    | Type   | Description               |
| -------- | ------ | ------------------------- |
| `reason` | string | Always `"system_startup"` |

---

## time.heartbeat

Fires on a periodic timer. The subscription triggers immediately when the engine starts, then repeats at the configured interval.

**Required fields:**

| Field              | Type   | Description                            |
| ------------------ | ------ | -------------------------------------- |
| `interval_minutes` | number | Minutes between triggers (must be > 0) |

**Behavior:**

- Fires immediately on engine start, when Cue is turned on, and when the subscription is first loaded
- Saving or reloading `cue.yaml` does not fire a heartbeat whose name and trigger settings (`interval_minutes`, `filter`, `label`) are unchanged: it keeps its schedule, so the next run stays where it was. Editing only its `prompt` or targets keeps the schedule too, and the next run uses the new prompt. A heartbeat that is new, renamed, turned back on, or has a changed interval, filter or label fires on load. A reload that removes a heartbeat stops it. If a kept heartbeat's next run fell due while the reload was happening (for example right after the machine wakes), it runs once at load
- Reconciles missed intervals after system sleep - if your machine sleeps through one or more intervals, Cue fires a catch-up event on wake
- The interval resets after each trigger, not after each run completes

**Example:**

```yaml
subscriptions:
  - name: hourly-summary
    event: time.heartbeat
    interval_minutes: 60
    prompt: |
      Generate a summary of git activity in the last hour.
      Run `git log --oneline --since="1 hour ago"` and organize by author.
```

**Payload fields:** None specific to this event type. Use common variables like `{{CUE_TRIGGER_NAME}}` and `{{CUE_EVENT_TIMESTAMP}}`.

---

## time.scheduled

Fires at specific times and days of the week - a cron-like trigger for precise scheduling.

**Required fields:**

| Field            | Type     | Description                                      |
| ---------------- | -------- | ------------------------------------------------ |
| `schedule_times` | string[] | Array of times in `HH:MM` format (24-hour clock) |

**Optional fields:**

| Field           | Type     | Default   | Description                                                              |
| --------------- | -------- | --------- | ------------------------------------------------------------------------ |
| `schedule_days` | string[] | every day | Days of the week to run: `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun` |

**Behavior:**

- Checks every 60 seconds if the current time matches any `schedule_times` entry
- If `schedule_days` is set, the current day must also match
- Does **not** fire immediately on engine start (unlike `time.heartbeat`)
- Multiple times per day are supported - add multiple entries to `schedule_times`

**Example - weekday standup:**

```yaml
subscriptions:
  - name: morning-standup
    event: time.scheduled
    schedule_times:
      - '09:00'
    schedule_days:
      - mon
      - tue
      - wed
      - thu
      - fri
    prompt: |
      Generate a standup report:
      1. Run `git log --oneline --since="yesterday"` to find recent changes
      2. Check for any failing tests
      3. Summarize what was accomplished and what's next
```

**Example - multiple times daily:**

```yaml
subscriptions:
  - name: status-check
    event: time.scheduled
    schedule_times:
      - '09:00'
      - '13:00'
      - '17:00'
    prompt: |
      Run a quick health check on all services.
```

**Payload fields:**

| Field          | Description                           | Example |
| -------------- | ------------------------------------- | ------- |
| `matched_time` | The scheduled time that matched       | `09:00` |
| `matched_day`  | The day of the week when it triggered | `mon`   |

---

<Note>
`time.scheduled` and `time.heartbeat` subscriptions are also **Scheduled Tasks**: they appear in the Cue modal's Scheduled Tasks tab and can be created, re-timed, paused, and cancelled with `maestro-cli cue schedule --daily-at` / `--every`, without hand-editing YAML.
</Note>

## time.once

Fires exactly once at a specific wall-clock moment, then deletes itself from `cue.yaml`. This is the subsystem to reach for when a user says "in 20 minutes do X", "tomorrow at 9am email me a summary", "remind me at 4pm to push the rc branch", or "schedule a 1h check-in" - anything that maps to a single action tied to a clock.

**Required fields:**

| Field     | Type              | Description                                                                                                                                                         |
| --------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fire_at` | string (ISO-8601) | The wall-clock moment to fire. **Must include a timezone offset** (`Z`, `±HH:MM`, or the colon-less `±HHMM`). Anything missing the offset is rejected at load time. |

**Optional fields:**

| Field                      | Type    | Default | Description                                                                                                                                                                                                                                                      |
| -------------------------- | ------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `grace_minutes`            | number  | `360`   | Missed-fire grace window in minutes. If Maestro is closed when `fire_at` arrives, the sub fires on next startup as long as the current time is within this window of `fire_at`. Past the window, the sub is logged as expired and self-destructs without firing. |
| `self_destruct_on_failure` | boolean | `true`  | Whether to remove the sub from `cue.yaml` on a `failed` or `timeout` outcome. Set `false` to keep the sub in place for post-mortem inspection.                                                                                                                   |

**Behavior:**

- Poll-based at roughly 30-second granularity
- Fires once when the wall clock crosses `fire_at`
- Self-destructs from `cue.yaml` after a successful run (status `completed`)
- On `failed` or `timeout`, also self-destructs unless `self_destruct_on_failure: false`
- Supports all standard `action` values: `prompt` (default, runs the configured agent with the rendered prompt), `notify` (surfaces a toast through the owning agent - clicking it jumps there), and `command` (shell or CLI invocation)
- The CLI command `maestro-cli cue schedule` is the supported way to create `time.once` subs - it handles ISO formatting, timezone offsets, `target_node_key` generation, and writes directly to the owning agent's `.maestro/cue.yaml`. **Do not hand-author `time.once` subscriptions.**

**Example - notify reminder:**

```yaml
subscriptions:
  - name: tasks-once-push-rc-reminder
    pipeline_name: Tasks
    event: time.once
    enabled: true
    fire_at: '2026-05-22T16:00:00-05:00'
    agent_id: <agent-uuid>
    action: notify
    notify:
      message: 'Push rc branch - review the diff first'
      sticky: true
```

**Example - prompt run:**

```yaml
subscriptions:
  - name: tasks-once-20m-deploy-check
    pipeline_name: Tasks
    event: time.once
    enabled: true
    fire_at: '2026-05-22T14:20:00-05:00'
    agent_id: <agent-uuid>
    prompt: |
      Check the status of the deploy I kicked off and summarize the result.
```

**Payload fields:**

| Variable          | Description                                             | Example                     |
| ----------------- | ------------------------------------------------------- | --------------------------- |
| `{{CUE_FIRE_AT}}` | The originally-scheduled `fire_at` timestamp (ISO-8601) | `2026-05-22T16:00:00-05:00` |

The standard `{{CUE_TRIGGER_NAME}}`, `{{CUE_EVENT_TYPE}}`, `{{CUE_EVENT_TIMESTAMP}}`, and `{{CUE_PIPELINE_NAME}}` variables are also available.

**Creating, listing, and cancelling:**

```bash
# Schedule via relative offset
maestro-cli cue schedule --in 20m --agent <agent-id> --prompt "Check the deploy status."

# Schedule via absolute timestamp + notify-only
maestro-cli cue schedule --at "2026-05-22 16:00" --agent <agent-id> --notify --sticky --message "Push rc branch"

# List every scheduled task across agents (one-shot and repeating)
maestro-cli cue schedule --list

# Only the one-shots
maestro-cli cue schedule --list --kind once

# Move the fire time
maestro-cli cue schedule --reschedule tasks-once-push-rc-reminder --at "2026-05-22 18:00"

# Cancel a pending task by sub name
maestro-cli cue schedule --cancel tasks-once-push-rc-reminder
```

The same tasks are listed and editable in the app under **Maestro Cue → Scheduled Tasks** (`maestro-cli open cue --tab scheduled`). The tab and the CLI share one module, so neither can drift from the YAML.

---

## file.changed

Fires when files matching a glob pattern are created, modified, or deleted.

**Required fields:**

| Field   | Type          | Description                       |
| ------- | ------------- | --------------------------------- |
| `watch` | string (glob) | Glob pattern for files to monitor |

**Behavior:**

- Monitors for `add`, `change`, and `unlink` (delete) events
- Debounces by 5 seconds per file - rapid saves to the same file produce a single event
- The glob is evaluated relative to the project root
- Standard glob syntax: `*` matches within a directory, `**` matches across directories
- `node_modules`, `__pycache__`, `.git`, `.next` and any folder holding a `CACHEDIR.TAG` (a Cargo `target/` or registry, pip, pytest and mypy caches) are not watched, unless the glob names the folder, as in `node_modules/my-dep/**/*.js` or `target/doc/**/*.html`
- If the OS file-watch limit is used up (`EMFILE` or `ENOSPC`, common on busy Linux and Docker hosts), the subscription switches to polling every second and logs a warning. To restore native watching, raise `fs.inotify.max_user_instances` (`EMFILE`) or `fs.inotify.max_user_watches` (`ENOSPC`) on the host

**Example:**

```yaml
subscriptions:
  - name: test-on-change
    event: file.changed
    watch: 'src/**/*.{ts,tsx}'
    filter:
      changeType: '!unlink' # Don't trigger on file deletions
    prompt: |
      The file {{CUE_FILE_PATH}} was {{CUE_EVENT_TYPE}}.
      Run the tests related to this file and report results.
```

**Payload fields:**

| Variable                   | Description                       | Example                   |
| -------------------------- | --------------------------------- | ------------------------- |
| `{{CUE_FILE_PATH}}`        | Absolute path to the changed file | `/project/src/app.ts`     |
| `{{CUE_FILE_NAME}}`        | Filename only                     | `app.ts`                  |
| `{{CUE_FILE_DIR}}`         | Directory containing the file     | `/project/src`            |
| `{{CUE_FILE_EXT}}`         | File extension (with dot)         | `.ts`                     |
| `{{CUE_FILE_CHANGE_TYPE}}` | Change type                       | `add`, `change`, `unlink` |

The `changeType` field is also available in [filters](./maestro-cue-advanced#filtering).

---

## agent.completed

Fires when another Maestro agent finishes a task. This is the foundation for agent chaining - building multi-step pipelines where one agent's completion triggers the next.

**Required fields:**

| Field            | Type           | Description                                     |
| ---------------- | -------------- | ----------------------------------------------- |
| `source_session` | string or list | Name(s) of the agent(s) to watch for completion |

**Behavior:**

- **Single source** (string): Fires immediately when the named agent completes
- **Multiple sources** (list): Waits for **all** named agents to complete before firing (fan-in). See [Fan-In](./maestro-cue-advanced#fan-in)
- Cue-owned runs provide the source agent's output via `{{CUE_SOURCE_OUTPUT}}` (truncated to 5,000 characters). External desktop turns, including `dispatch --new-tab`, report the process outcome without stdout or Cue subscription provenance.
- Matches agent IDs or names as shown in the Left Bar. A desktop AI-tab process is matched to its base agent; a single-source event also carries `sourceProcessId` and `sourceTabId` for correlation and filters. Legacy desktop processes without an explicit tab do not invent a tab ID.
- A chat turn of a [hosted (Federation) agent](./federation) fires it too, as an external desktop turn, when the host reports the turn's end. With several computers on one host, it fires on the computer the message was sent from, so the same subscription on two of them runs once. A turn sent on the host itself fires on no other computer. When the host is too old to name the sender, it fires on every connected computer that has the subscription. A turn whose end this computer missed (the link dropped and the host could not replay it) fires nothing.

A `source_sub` condition requires a completion from that Cue subscription. External Dispatch completions have no `triggeredBy`, so they do not satisfy `source_sub`. Cue's own run-completion path retains the subscription name, output and run lineage. The plugin bus event also named `agent.completed` is a separate channel.

For a single-source subscription, `filter: { sourceTabId: '<worker-tab-id>' }` limits it to one explicit worker tab. Fan-in tracks one arrival per source agent; two tabs belonging to the same agent do not satisfy two sources. Complete and partial fan-in events retain known desktop identities in `perSourceCompletions`, keyed by base agent ID, with each entry carrying `sourceProcessId` and the explicit `sourceTabId` when available. If another tab of the same agent completes before the join fires, that agent's latest arrival replaces the earlier one.

Desktop fan-in progress is held in memory and is lost on desktop restart. Only the standalone engine persists partial fan-in progress; its existing storage schema has no desktop process/tab fields, so restored sources have no invented desktop identities. This is a technical execution outcome, not acceptance of the worker's deliverable. Use an acceptance check before releasing dependent work. A Dispatch `--notify-on-complete` callback is a separate explicit return channel and currently does not survive a desktop restart.

**Example - single source:**

```yaml
subscriptions:
  - name: deploy-after-build
    event: agent.completed
    source_session: 'builder'
    filter:
      status: completed # Only deploy if build succeeded
    prompt: |
      The build agent completed successfully.
      Output: {{CUE_SOURCE_OUTPUT}}

      Deploy to staging with `npm run deploy:staging`.
```

**Example - fan-in (multiple sources):**

```yaml
subscriptions:
  - name: integration-tests
    event: agent.completed
    source_session:
      - 'backend-build'
      - 'frontend-build'
    prompt: |
      Both builds completed. Run the full integration test suite.
```

**Payload fields:**

| Variable                      | Description                                              | Example           |
| ----------------------------- | -------------------------------------------------------- | ----------------- |
| `{{CUE_SOURCE_SESSION}}`      | Name of the completing agent(s)                          | `builder`         |
| `{{CUE_SOURCE_OUTPUT}}`       | Truncated stdout from the source (max 5K chars)          | `Build succeeded` |
| `{{CUE_SOURCE_STATUS}}`       | Run status (`completed`, `failed`, `stopped`, `timeout`) | `completed`       |
| `{{CUE_SOURCE_EXIT_CODE}}`    | Process exit code                                        | `0`               |
| `{{CUE_SOURCE_DURATION}}`     | Run duration in milliseconds                             | `15000`           |
| `{{CUE_SOURCE_TRIGGERED_BY}}` | Name of the subscription that triggered the source run   | `lint-on-save`    |

These fields are also available in [filters](./maestro-cue-advanced#filtering). The `status` field follows the shared turn-completion contract (`completed` when an answer was captured despite a non-zero exit code), while `exitCode` reports the raw process exit code.

The `triggeredBy` field is particularly useful when a source agent has multiple Cue subscriptions but you only want to chain from a specific one. See [Selective Chaining](./maestro-cue-examples#selective-chaining-with-triggeredby) for a complete example.

---

## autorun.completed

Fires once when an agent's Auto Run ends: after the last task of the last document, or when the run is stopped or fails. Use it to have another agent check a playbook's work.

`agent.completed` does not cover this. Auto Run tasks are batch processes that `agent.completed` never matches, and it would fire once per task if it did. `autorun.completed` is one event per run.

**Required fields (at least one of the two):**

| Field                | Type           | Description                                                           |
| -------------------- | -------------- | --------------------------------------------------------------------- |
| `source_session`     | string or list | Name(s) or id(s) of the agent(s) whose Auto Run to wait for (any one) |
| `source_session_ids` | string or list | Stable agent id(s) of the same agents                                 |

Either field alone identifies the source. Give both and an agent that matches either one fires the subscription, so a rename does not break it.

**Optional fields:**

| Field    | Type   | Description                                                                                          |
| -------- | ------ | ---------------------------------------------------------------------------------------------------- |
| `filter` | object | Narrow by `status`, `completedTasks`, `totalTasks` (see [filters](./maestro-cue-advanced#filtering)) |

**Behavior:**

- Fires once per Auto Run, for spec-driven (document) runs and goal-driven runs alike
- Fires however the run ended. Read `{{CUE_AUTORUN_STATUS}}`, or add `filter: { status: completed }`, to ignore stopped and failed runs
- `completed` means the run reached its natural end. It does not mean every task is checked: a document can stall, and a goal can run out of iterations. The two task counts do not settle that either (see the payload fields), so have the subscriber read the documents when it matters
- `stopped` means the run was ended early on purpose: Stop, Kill, or the agent's own halt marker
- `failed` means the run ended on an agent error: it was stopped or killed while paused on one, or it ran out with one still unresolved
- With several agents in `source_session`, any one of them fires the subscription. There is no fan-in wait: unlike `agent.completed`, a list here never waits for all of them
- A Killed run fires the event once its agent processes have exited, so the subscriber does not start while the worker can still write files. Maestro waits up to 10 seconds for the exits; after that it logs the processes it could not confirm and fires the event anyway
- An Auto Run that Cue itself started (`action: autorun`) continues that chain: its `autorun.completed` event is one hop deeper than the run that started it, so `max_chain_depth` stops a pipeline whose trigger starts the next run. A run the user started is a new chain
- That link is held in memory while the run is going, so it does not survive Maestro restarting or Cue being switched off in the meantime: such a run ends as a new chain. A launch that starts no run (every task already checked, the agent busy with another Auto Run) fires no event at all
- A run on a hosted (Federation) agent fires it too, from the desktop that shows the run end. Such a run reports `completed` or `stopped` only: a run that failed, or that its agent halted, reads as `completed` there. It always starts a new chain, and after a Kill on the host it can fire before the host's processes have exited
- The Auto Run must be driven by the Maestro desktop app (or a browser connected to it). A headless `maestro-cli cue engine` has no Auto Run to observe
- A run started with `maestro-cli playbook`, or with `maestro-cli goal-run` without `--visible`, fires no event: those commands run the Auto Run in the CLI process, outside the desktop app, so Cue never sees it end. `maestro-cli auto-run --launch` and `maestro-cli goal-run --visible` start the run in the desktop app, and that run does fire it

**Example:**

```yaml
subscriptions:
  - name: review-after-run
    event: autorun.completed
    source_session: Worker
    source_session_ids: [3f6c1f0e-worker-agent-id]
    agent_id: 9b2d7a41-reviewer-agent-id
    prompt: |
      {{CUE_SOURCE_SESSION}} finished an Auto Run ({{CUE_AUTORUN_STATUS}}, {{CUE_AUTORUN_COMPLETED_TASKS}}/{{CUE_AUTORUN_TOTAL_TASKS}} tasks, docs: {{CUE_AUTORUN_DOCS}}).

      Review the changes it made. If you find issues, send them back with:
      maestro-cli dispatch {{CUE_SOURCE_AGENT_ID}} "<the issues>"
      Stop after 2 review rounds.
```

The reviewer's `dispatch` is an ordinary turn on the worker, not an Auto Run, so it does not fire the subscription again.

**Payload fields:**

| Variable                          | Description                                                                                       | Example            |
| --------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------ |
| `{{CUE_SOURCE_SESSION}}`          | Name of the agent that ran the Auto Run                                                           | `Worker`           |
| `{{CUE_SOURCE_AGENT_ID}}`         | Id of that agent (also `{{CUE_FROM_AGENT}}`)                                                      | `3f6c1f0e-...`     |
| `{{CUE_AUTORUN_STATUS}}`          | How the run ended (`completed`, `stopped`, `failed`)                                              | `completed`        |
| `{{CUE_AUTORUN_COMPLETED_TASKS}}` | Tasks this run completed. For a goal run: the progress it reported, 0 to 100                      | `7`                |
| `{{CUE_AUTORUN_TOTAL_TASKS}}`     | Tasks in the documents, counting those already checked before the run. For a goal run: always 100 | `9`                |
| `{{CUE_AUTORUN_DOCS}}`            | Comma-separated document names (empty for a goal run)                                             | `phase-1, phase-2` |
| `{{CUE_SOURCE_DURATION}}`         | Run duration in milliseconds                                                                      | `610000`           |

`{{CUE_SOURCE_STATUS}}` carries the same value as `{{CUE_AUTORUN_STATUS}}`. There is no `{{CUE_SOURCE_OUTPUT}}` for this event: it reports what the run did, not what its tasks printed.

The two counts measure different things, so their difference is not the number of unchecked tasks. A document with two tasks, one checked before the run, reports `1/2` once the run checks the other. For a goal run they are not task counts at all: `40/100` is 40 percent progress. A Command action reads each variable above from the environment variable of the same name: `$CUE_SOURCE_SESSION`, `$CUE_SOURCE_AGENT_ID`, `$CUE_SOURCE_DURATION`, `$CUE_AUTORUN_STATUS`, `$CUE_AUTORUN_DOCS`, `$CUE_AUTORUN_COMPLETED_TASKS` and `$CUE_AUTORUN_TOTAL_TASKS`. A variable with no value is left unset, so `$CUE_AUTORUN_DOCS` is not defined for a goal run.

---

## task.pending

Watches markdown files for unchecked task items (`- [ ]`) and fires when pending tasks are found.

**Required fields:**

| Field   | Type          | Description                             |
| ------- | ------------- | --------------------------------------- |
| `watch` | string (glob) | Glob pattern for markdown files to scan |

**Optional fields:**

| Field          | Type   | Default | Description                       |
| -------------- | ------ | ------- | --------------------------------- |
| `poll_minutes` | number | 1       | Minutes between scans (minimum 1) |

**Behavior:**

- Scans files matching the glob pattern at the configured interval, starting from the glob's fixed folder (`docs/` for `docs/**/*.md`). Negated patterns start at the project root
- Skips the same folders as `file.changed`, including `.next`, unless the glob explicitly names them
- Seeds existing files without firing during the first successful scan
- After startup, new or returning files with unchecked tasks (`- [ ]`) trigger. Existing files trigger when their contents change and still contain unchecked tasks
- The full task list is formatted and available via `{{CUE_TASK_LIST}}`
- File content (truncated to 10K characters) is available via `{{CUE_TASK_CONTENT}}`

**Example:**

```yaml
subscriptions:
  - name: todo-worker
    event: task.pending
    watch: '**/*.md'
    poll_minutes: 5
    prompt: |
      Found {{CUE_TASK_COUNT}} pending tasks in {{CUE_TASK_FILE}}:

      {{CUE_TASK_LIST}}

      Pick the most important task and complete it.
      When finished, mark it as done by changing `- [ ]` to `- [x]`.
```

**Payload fields:**

| Variable                 | Description                                | Example                |
| ------------------------ | ------------------------------------------ | ---------------------- |
| `{{CUE_TASK_FILE}}`      | Path to the file containing tasks          | `/project/TODO.md`     |
| `{{CUE_TASK_FILE_NAME}}` | Filename only                              | `TODO.md`              |
| `{{CUE_TASK_FILE_DIR}}`  | Directory containing the file              | `/project`             |
| `{{CUE_TASK_COUNT}}`     | Number of pending tasks found              | `3`                    |
| `{{CUE_TASK_LIST}}`      | Formatted list with line numbers           | `L5: Write unit tests` |
| `{{CUE_TASK_CONTENT}}`   | Full file content (truncated to 10K chars) | _(file contents)_      |

---

## github.pull_request

Polls GitHub for new pull requests using the GitHub CLI (`gh`).

**Required fields:**

| Field  | Type   | Description                                                                                                                                                                        |
| ------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo` | string | GitHub repo in `owner/repo` format. Without it the trigger never polls or receives webhooks: the repository is not detected from the git remote, and `cue engine check` reports it |

**Optional fields:**

| Field          | Type   | Default | Description                                                                  |
| -------------- | ------ | ------- | ---------------------------------------------------------------------------- |
| `poll_minutes` | number | 5       | Minutes between polls (minimum 1). 30 when `webhook` is set                  |
| `webhook`      | object | none    | Also take GitHub webhook deliveries. See [GitHub webhooks](#github-webhooks) |

**Behavior:**

- Requires the [GitHub CLI](https://cli.github.com/) (`gh`) to be installed and authenticated
- On first run, seeds the "seen" list with existing PRs - only **new** PRs trigger events. A first poll that finds no matching PRs (a new repository, say) still counts, so the first PR opened after it fires
- Tracks seen PRs in a local database with 30-day retention
- Needs `repo`: the repository is not detected from the git remote, so a subscription without it never runs on its own

**Example:**

```yaml
subscriptions:
  - name: pr-reviewer
    event: github.pull_request
    repo: owner/name
    poll_minutes: 3
    filter:
      draft: false # Skip draft PRs
      base_branch: main # Only PRs targeting main
    prompt: |
      New PR: {{CUE_GH_TITLE}} (#{{CUE_GH_NUMBER}})
      Author: {{CUE_GH_AUTHOR}}
      Branch: {{CUE_GH_BRANCH}} -> {{CUE_GH_BASE_BRANCH}}
      Labels: {{CUE_GH_LABELS}}
      URL: {{CUE_GH_URL}}

      {{CUE_GH_BODY}}

      Review this PR for:
      1. Code quality and style consistency
      2. Potential bugs or edge cases
      3. Test coverage
```

**Payload fields:**

| Variable                 | Description                       | Example                               |
| ------------------------ | --------------------------------- | ------------------------------------- |
| `{{CUE_GH_TYPE}}`        | Always `pull_request`             | `pull_request`                        |
| `{{CUE_GH_NUMBER}}`      | PR number                         | `42`                                  |
| `{{CUE_GH_TITLE}}`       | PR title                          | `Add user authentication`             |
| `{{CUE_GH_AUTHOR}}`      | Author's GitHub login             | `octocat`                             |
| `{{CUE_GH_URL}}`         | HTML URL to the PR                | `https://github.com/org/repo/pull/42` |
| `{{CUE_GH_BODY}}`        | PR description (truncated)        | _(PR body text)_                      |
| `{{CUE_GH_LABELS}}`      | Comma-separated label names       | `bug, priority-high`                  |
| `{{CUE_GH_STATE}}`       | PR state                          | `open`                                |
| `{{CUE_GH_BRANCH}}`      | Head (source) branch              | `feature/auth`                        |
| `{{CUE_GH_BASE_BRANCH}}` | Base (target) branch              | `main`                                |
| `{{CUE_GH_REPO}}`        | Repository in `owner/repo` format | `RunMaestro/Maestro`                  |

---

## github.issue

Polls GitHub for new issues using the GitHub CLI (`gh`). Behaves identically to `github.pull_request` but for issues.

**Required fields:**

| Field  | Type   | Description                                                                                                                                                                        |
| ------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo` | string | GitHub repo in `owner/repo` format. Without it the trigger never polls or receives webhooks: the repository is not detected from the git remote, and `cue engine check` reports it |

**Optional fields:**

| Field          | Type   | Default | Description                                                                  |
| -------------- | ------ | ------- | ---------------------------------------------------------------------------- |
| `poll_minutes` | number | 5       | Minutes between polls (minimum 1). 30 when `webhook` is set                  |
| `webhook`      | object | none    | Also take GitHub webhook deliveries. See [GitHub webhooks](#github-webhooks) |

**Behavior:**

Same as `github.pull_request` - requires GitHub CLI, seeds on first run, tracks seen issues.

**Example:**

```yaml
subscriptions:
  - name: issue-triage
    event: github.issue
    repo: owner/name
    poll_minutes: 5
    filter:
      labels: '!wontfix' # Skip issues labeled wontfix
    prompt: |
      New issue: {{CUE_GH_TITLE}} (#{{CUE_GH_NUMBER}})
      Author: {{CUE_GH_AUTHOR}}
      Assignees: {{CUE_GH_ASSIGNEES}}
      Labels: {{CUE_GH_LABELS}}

      {{CUE_GH_BODY}}

      Triage this issue:
      1. Identify the area of the codebase affected
      2. Estimate complexity (small/medium/large)
      3. Suggest which team member should handle it
```

**Payload fields:**

Same as `github.pull_request`, except:

| Variable               | Description                     | Example      |
| ---------------------- | ------------------------------- | ------------ |
| `{{CUE_GH_TYPE}}`      | Always `issue`                  | `issue`      |
| `{{CUE_GH_ASSIGNEES}}` | Comma-separated assignee logins | `alice, bob` |

The branch-specific variables (`{{CUE_GH_BRANCH}}`, `{{CUE_GH_BASE_BRANCH}}`) are not available for issues.

---

## github.label

Fires the moment a label is added to a pull request or an issue. Applying a label becomes the button that starts the work: label a PR `ready-to-merge` and the agent picks it up on the next poll.

Unlike `github.pull_request` / `github.issue`, which poll item lists and fire on discovery, this event reads GitHub's repo-wide issue-event feed. That feed reports the label add itself, with the label name and who applied it, so a label removed and re-added fires twice, and a label buried in an old issue still fires.

**Required fields:**

| Field  | Type   | Description                                                                                                                                                                        |
| ------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo` | string | GitHub repo in `owner/repo` format. Without it the trigger never polls or receives webhooks: the repository is not detected from the git remote, and `cue engine check` reports it |

**Optional fields:**

| Field             | Type            | Default | Description                                                                  |
| ----------------- | --------------- | ------- | ---------------------------------------------------------------------------- |
| `gh_label_target` | string          | `both`  | Which kind to watch: `pr`, `issue`, or `both`                                |
| `gh_labels`       | string or array | any     | Labels that fire the trigger, matched case-insensitively. Omit for any       |
| `poll_minutes`    | number          | 5       | Minutes between polls (minimum 1). 30 when `webhook` is set                  |
| `gh_state`        | string          | any     | Narrow to items that are `open`, `closed`, or `merged` when labeled          |
| `webhook`         | object          | none    | Also take GitHub webhook deliveries. See [GitHub webhooks](#github-webhooks) |

**Behavior:**

- Requires the GitHub CLI (`gh`), installed and authenticated
- Seeds on first run: labels already present when the subscription is first saved never fire, only labels added afterwards
- Fires once per label add, in the order the labels were applied
- Polls immediately on system wake, so labels applied while the machine slept are picked up within seconds
- Scans up to 300 repo events per poll. On a very busy repo, lower `poll_minutes` so a label add cannot be buried between polls (the log warns when it is at risk)

**Example:**

```yaml
subscriptions:
  - name: work-labeled-prs
    event: github.label
    repo: owner/name
    gh_label_target: pr
    gh_labels:
      - ready-to-merge
      - needs-rebase
    poll_minutes: 2
    prompt: |
      {{CUE_GH_LABEL_ACTOR}} labeled PR #{{CUE_GH_NUMBER}} "{{CUE_GH_LABEL}}".

      {{CUE_GH_TITLE}}
      {{CUE_GH_URL}}

      {{CUE_GH_BODY}}

      Do what that label asks for.
```

**Payload fields:**

The GitHub fields of `github.pull_request` / `github.issue` are all present, plus:

| Variable                 | Description                                      | Example                |
| ------------------------ | ------------------------------------------------ | ---------------------- |
| `{{CUE_GH_LABEL}}`       | The label that was just added                    | `ready-to-merge`       |
| `{{CUE_GH_LABEL_ACTOR}}` | Who applied it                                   | `pedramamini`          |
| `{{CUE_GH_LABELED_AT}}`  | When it was applied (ISO 8601)                   | `2026-09-07T15:28:54Z` |
| `{{CUE_GH_TYPE}}`        | `pull_request` or `issue`, whichever was labeled | `pull_request`         |

The branch variables (`{{CUE_GH_BRANCH}}`, `{{CUE_GH_BASE_BRANCH}}`) are empty for this event: the label feed does not carry branch data. Fetch it in the prompt with `gh pr view {{CUE_GH_NUMBER}}` when you need it.

---

## GitHub webhooks

`github.pull_request`, `github.issue`, and `github.label` poll by default. Add a `webhook` block and the same subscription also takes GitHub's webhook deliveries, so the agent starts within seconds of the change instead of on the next poll. Polling keeps running as a reconcile, every 30 minutes unless `poll_minutes` says otherwise, and catches anything a delivery missed: Maestro was closed, the tunnel was down, or GitHub gave up retrying.

A change seen both ways fires once. Deliveries and polls record what they fired in the same place, so whichever arrives second finds it already handled.

**`webhook` sub-fields:**

| Field              | Type   | Description                                                                      |
| ------------------ | ------ | -------------------------------------------------------------------------------- |
| `path`             | string | URL segment under `/cue/`. Defaults to a slug of the subscription name.          |
| `secret_env`       | string | Name of the secret holding the webhook secret (see below). Preferred.            |
| `secret`           | string | Literal secret. Mutually exclusive with `secret_env`.                            |
| `signature_header` | string | Header carrying the HMAC signature. Defaults to `X-Hub-Signature-256`, GitHub's. |

A secret is required, as for `webhook.received`. `secret_env` is looked up the way every server secret is: `$CREDENTIALS_DIRECTORY/<NAME>` (a systemd credential), then `/run/secrets/<NAME>` (a Docker or Compose secret), then the environment variable `<NAME>`. If none of them has it when the subscription loads, the Cue log says so and the subscription keeps polling.

**Example:**

```yaml
subscriptions:
  - name: pr-reviewer
    event: github.pull_request
    repo: owner/name
    retrigger_on_comments: true
    webhook:
      path: gh-prs
      secret_env: GH_WEBHOOK_SECRET
    prompt: |
      PR #{{CUE_GH_NUMBER}}: {{CUE_GH_TITLE}}
      {{CUE_GH_URL}}

      {{CUE_NEW_COMMENTS}}

      Review the PR, or answer the new comments.
```

**Setting up the webhook on GitHub:**

1. In the repository, open **Settings > Webhooks > Add webhook**.
2. **Payload URL:** a public URL that forwards to `http://127.0.0.1:17997/cue/<path>`. GitHub cannot reach the loopback listener directly, so put a tunnel or a reverse proxy in front of it (see the listener notes under `webhook.received`, and [Webhooks behind a proxy](./maestro-cue-server#webhooks-behind-a-proxy) for nginx, Caddy and tunnel configurations).
3. **Content type:** `application/json`. Form-encoded deliveries are ignored.
4. **Secret:** the value of the secret named in `secret_env`.
5. **Events:** pick individual events, matching the triggers that use this path:

| Trigger               | GitHub events                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `github.pull_request` | Pull requests. With `retrigger_on_comments`, also Pull request reviews, Pull request review comments, Issue comments |
| `github.issue`        | Issues. With `retrigger_on_comments`, also Issue comments                                                            |
| `github.label`        | Pull requests and Issues. Only `labeled` actions fire                                                                |

GitHub sends a ping when the webhook is saved, and the Cue log reports it as connected. Several subscriptions can share one `path` and secret; each one picks out the deliveries that apply to it.

**Behavior:**

- Deliveries for a repository other than the subscription's `repo` are ignored.
- A subscription that has never polled fires the delivery, then polls straight away so the items that already existed are recorded instead of fired.
- A comment on a pull request (`issue_comment`) does not carry the pull request's branches or draft flag, which a `filter` may test. Instead of firing from it, Maestro polls right away, and the poll fires the change with the whole pull request.
- GitHub's retries and its **Redeliver** button reuse the delivery id. Maestro remembers delivery ids for 24 hours and answers a repeat with `200` without firing it again. A delivery that never reached Maestro (the tunnel or proxy was down, so GitHub shows it failed) is not a repeat: redelivering it is answered `202`, and if a poll has fired the change in the meantime it fires nothing. If a subscription fails on a delivery, the answer is `500` and a retry reaches that subscription only. While Cue is off or stopping the answer is `503`.
- The answer comes after the change has been handed on (or dropped on purpose), and the change is recorded as fired in that same step. If Maestro stops before that, nothing is recorded and the next poll fires the change.
- When a webhook and a poll both report a label add, it fires once. Each add is matched on its own, so a label removed and re-added still fires twice, even a minute apart.
- A delivery older than the change already fired (GitHub does not promise order) fires nothing.
- `filter`, `gh_state`, and `max_notifications` apply to deliveries exactly as they do to polls, and the payload fields are the same.

---

## cli.trigger

Fires only when explicitly triggered from the command line via `maestro-cli cue trigger <name>`. Unlike other event types, `cli.trigger` has no background watcher or poller - it waits for a manual invocation.

**No additional fields required** - just `name`, `event`, `prompt`, and optionally `enabled`.

**Behavior:**

- Does nothing on its own - only fires when you run `maestro-cli cue trigger <subscription-name>`
- Supports an optional `--prompt` flag to override or supply the prompt at invocation time
- The override text is available in the prompt template as `{{CUE_CLI_PROMPT}}`
- Ideal for deployment scripts, CI/CD integration, on-demand reviews, or ad-hoc automation

**Example:**

```yaml
subscriptions:
  - name: deploy
    event: cli.trigger
    prompt: |
      Run the deployment pipeline for the current branch.

      Additional instructions: {{CUE_CLI_PROMPT}}
    enabled: true
```

**Triggering from the command line:**

```bash
# Basic trigger - uses the configured prompt as-is
maestro-cli cue trigger deploy

# With a prompt override - {{CUE_CLI_PROMPT}} receives this text
maestro-cli cue trigger deploy --prompt "Deploy to staging only"

# JSON output for scripting
maestro-cli cue trigger deploy --json
```

**Discovering available subscriptions:**

```bash
# List all subscriptions across agents
maestro-cli cue list
```

**Payload fields:**

| Variable               | Description                                 | Example             |
| ---------------------- | ------------------------------------------- | ------------------- |
| `{{CUE_CLI_PROMPT}}`   | Prompt text passed via `--prompt` flag      | `Deploy to staging` |
| `{{CUE_TRIGGER_NAME}}` | Name of the subscription that was triggered | `deploy`            |
| `{{CUE_EVENT_TYPE}}`   | Always `cli.trigger`                        | `cli.trigger`       |

## presence.return and presence.leave

Fire on **you**: `presence.return` when you come back to the machine Maestro runs on, `presence.leave` once you have stepped away from it. Use them for "catch me up when I sit down" routines, an away status when you leave your desk, or resuming work the moment you are back, instead of guessing a fixed clock time.

**Fields:**

| Field            | Type   | Required | Description                                                                                                                                                             |
| ---------------- | ------ | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `away_minutes`   | number | No       | Minimum absence, in minutes (>= 1, default 10). A return from a shorter break does not fire; a leave fires once you have been gone this long.                           |
| `settle_minutes` | number | No       | `presence.return` only. `0` (the default) fires on the very first sign of use. A positive value waits that long after you return and fires only if you are still there. |

**How presence is detected:**

- **Instantly, from the OS:** locking and unlocking the screen, putting the machine to sleep, and switching users. On macOS and Windows these arrive as system notifications, so a return by unlock fires the moment you are back.
- **From idle time:** if you walk away without locking, a minute with no keyboard or mouse input counts as the start of an absence, and your first keystroke afterwards is the return (noticed within a couple of seconds).
- An absence is measured from your **last input**, not from when it was noticed: locking the screen five minutes after you last typed is an absence that began five minutes earlier.
- Waking the machine is not a return on its own: a locked screen still has to be unlocked, and an unlocked one needs a keystroke or mouse move.
- Linux reports no lock or session events, so there presence rests on idle time alone (which some Wayland sessions do not expose).

**Behavior:**

- `presence.leave` is cancelled by a sleep that covers the `away_minutes` mark: the leave is not replayed on wake (you are back by then). A short sleep that starts and ends before the mark does not cancel it, and the leave still fires on time. Two sleeps do not change this: once any sleep has covered the mark, the leave stays cancelled.
- Each absence fires a `presence.leave` at most once per subscription, including across a YAML reload while you are still away.
- With `settle_minutes`, a return that is followed by a lock, sleep, or a minute of idleness inside the window is dropped. The absence carries over: two hours away broken by a ten-second glance still counts as two hours when you come back for real.
- Presence is always measured on the machine running Maestro, even for agents that run on an SSH remote.

**Example:**

```yaml
subscriptions:
  - name: welcome-back
    event: presence.return
    away_minutes: 30
    settle_minutes: 2
    prompt: |
      I was away for {{CUE_AWAY_MINUTES}} minutes (since {{CUE_AWAY_SINCE}}).
      Summarize what changed in this project while I was gone.
  - name: stepped-away
    event: presence.leave
    away_minutes: 15
    prompt: I stepped away. Leave a status note on anything waiting for my review.
```

---

## power.battery and power.ac

Fire on **this computer's power source**: `power.battery` when it switches to battery, `power.ac` when it is back on mains power. Use them to stop a dev server when you unplug, or to start a heavy job when you plug in.

To make work you already have wait for power, use [Save battery](./maestro-cue-advanced#saving-battery) instead: it keeps what was missed and starts it on its own.

**Fields:** None beyond the universal ones.

**Behavior:**

- **A change must last 2 minutes**, so a bumped cable fires nothing. A change that happened while the computer slept counts when it wakes.
- **Each change fires once.** The power source that Maestro starts with is not a change, and neither is saving `cue.yaml`.
- **`power.battery` never waits for power**, also with Save battery on. `on_battery` on it is refused: a run that waited for power could never run on battery.
- **`power.ac` follows the usual battery rules.** They matter only when another Cue run starts the subscription by name while on battery.
- The power source is always that of the computer running Maestro, even for agents that run on an SSH remote.
- Linux reports no power change, so Maestro looks once a minute there and the event can come up to a minute later.
- `maestro-cli cue engine` cannot read the power source. There these subscriptions log a warning and never fire.

**Payload fields:**

| Variable                   | Description                                                                  | Example                    |
| -------------------------- | ---------------------------------------------------------------------------- | -------------------------- |
| `{{CUE_POWER_SOURCE}}`     | The new power source: `battery` or `ac`                                      | `battery`                  |
| `{{CUE_POWER_CHANGED_AT}}` | When it changed, ISO-8601. For a change during sleep, when the computer woke | `2026-12-27T15:04:05.000Z` |

**Example:**

```yaml
subscriptions:
  - name: unplugged
    event: power.battery
    prompt: This computer is on battery since {{CUE_POWER_CHANGED_AT}}. Stop the dev server.
  - name: plugged-in
    event: power.ac
    prompt: Run the full test suite and report what fails.
```

---

## system.wake

Fires when the computer that runs Maestro wakes from sleep. Use it to pull repositories, refresh credentials, or catch up on what arrived while the lid was closed.

**Fields:**

| Field               | Type   | Required | Description                                                                              |
| ------------------- | ------ | -------- | ---------------------------------------------------------------------------------------- |
| `min_sleep_minutes` | number | No       | The shortest sleep that fires, in minutes (>= 1, default 1). A shorter one does nothing. |

**Behavior:**

- Fires once per wake, about five seconds after it, so the network has time to come back
- Is about the machine, not about you. A computer can wake with nobody there. To wait for yourself, use [`presence.return`](#presence-return-and-presence-leave)
- Is separate from the catch-up Cue already does on wake: missed timers are replayed and GitHub is polled with or without this trigger
- Measures the machine that runs Maestro, even for agents on an SSH remote

**Example:**

```yaml
subscriptions:
  - name: sync-after-sleep
    event: system.wake
    min_sleep_minutes: 60
    prompt: |
      This computer slept for {{CUE_SLEEP_MINUTES}} minutes (since {{CUE_SLEPT_AT}}).
      Fetch the remote and tell me what changed on main.
```

**Payload fields:**

| Variable                | Description                                | Example                    |
| ----------------------- | ------------------------------------------ | -------------------------- |
| `{{CUE_SLEEP_MINUTES}}` | Whole minutes the computer slept           | `480`                      |
| `{{CUE_SLEPT_AT}}`      | When the computer went to sleep (ISO-8601) | `2026-12-27T05:00:00.000Z` |

The raw payload also carries `woke_at` and `sleep_duration_ms`.

---

## agent.idle

Fires when the agent that owns the subscription runs out of work. Use it to start the next item of a backlog, tidy up, or tell you the agent is free.

**Fields:**

| Field          | Type   | Required | Description                                                      |
| -------------- | ------ | -------- | ---------------------------------------------------------------- |
| `idle_minutes` | number | No       | How long the agent must stay idle, in minutes (>= 1, default 1). |

**What counts as idle:** none of these for the whole of `idle_minutes`:

- a turn in any of the agent's AI tabs
- an Auto Run, including one paused on an error, or a playbook the CLI runs on the agent
- a queued message
- a running or queued Cue run

**Behavior:**

- Fires once each time the agent goes from working to idle, not again while it stays idle
- **Does not start itself again.** Work that an `agent.idle` trigger starts, and any chain that follows from it, does not count as work. The trigger is ready again after the agent does something else: a message from you, a scheduled run, an Auto Run you start
- A chat turn or an Auto Run does not record what started it, so one that begins on the agent while an `agent.idle` run is active, or within 15 seconds after, is treated as part of that run. If you send a message in that window, the trigger waits for your next one
- Does not fire for an agent that was already idle when Maestro started or when the subscription was added
- Activity is checked every five seconds, so a turn shorter than that can be missed
- To act on another agent when this one goes idle, add [`fan_out`](./maestro-cue-advanced#fan-out)

**Example:**

```yaml
subscriptions:
  - name: next-backlog-item
    event: agent.idle
    idle_minutes: 5
    prompt: |
      You have had no work since {{CUE_IDLE_SINCE}}.
      Take the next open item from BACKLOG.md and finish it.
```

**Payload fields:**

| Variable               | Description                                 | Example                    |
| ---------------------- | ------------------------------------------- | -------------------------- |
| `{{CUE_IDLE_MINUTES}}` | Whole minutes the agent has been idle       | `5`                        |
| `{{CUE_IDLE_SINCE}}`   | When the agent's last work ended (ISO-8601) | `2026-12-27T15:00:00.000Z` |

The raw payload also carries `idle_duration_ms`.

---

## webhook.received

Fires when an external service POSTs to Maestro's local webhook listener. This is the generic escape hatch: anything that can send an HTTP request - GitHub, GitLab, Slack, a CI system, a cron box, your own script - can drive a Cue pipeline, and the filter decides which payloads matter.

**Required fields:**

| Field     | Type   | Description                                |
| --------- | ------ | ------------------------------------------ |
| `webhook` | object | Listener config. See the sub-fields below. |

**`webhook` sub-fields:**

| Field              | Type   | Description                                                                                                                                                                                        |
| ------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`             | string | URL segment under `/cue/`. Defaults to a slug of the subscription name.                                                                                                                            |
| `secret_env`       | string | Name of the secret holding the shared secret: `$CREDENTIALS_DIRECTORY/<NAME>`, then `/run/secrets/<NAME>`, then the environment variable. Preferred - keeps the value out of a committed cue.yaml. |
| `secret`           | string | Literal shared secret. Mutually exclusive with `secret_env`.                                                                                                                                       |
| `signature_header` | string | When set, authenticate by HMAC-SHA256 over the raw body using this header instead of presenting the secret directly.                                                                               |

A secret is mandatory. A webhook path with no authentication is a remote trigger for an AI agent running with your credentials, so a subscription without `secret` or `secret_env` fails config validation rather than quietly starting to listen.

**The listener:**

- One listener serves every webhook subscription across every agent. It starts when the first one loads and stops when the last one unloads.
- Binds to `127.0.0.1:17997` by default. Override with `MAESTRO_CUE_WEBHOOK_PORT` and `MAESTRO_CUE_WEBHOOK_HOST`.
- To take deliveries from the public internet, point a tunnel (ngrok, cloudflared) or a reverse proxy at the loopback port ([configurations](./maestro-cue-server#webhooks-behind-a-proxy)). Binding the listener itself to `0.0.0.0` is possible but puts an agent trigger directly on your network.
- Only `POST` is accepted. Bodies over 1 MiB are rejected with `413`.
- Multiple subscriptions may share a `path`. Each authenticates independently, and every one that passes receives the delivery.
- A delivery is answered `202` only once Maestro has handled it: its run has started or is queued (the queue survives a restart), or it was dropped on purpose (a `filter` that does not match, a SusFactor block). If you turned SusFactor on, its check runs before the answer. The [prompt-injection screen](./maestro-cue-advanced#screening-for-prompt-injection) runs after it, just before the run starts.
- A delivery whose id (`X-GitHub-Delivery`, `X-Request-Id`, or `X-Maestro-Delivery`) a subscription already handled in the last 24 hours is not fired for it again; when every subscription on the path has it, the answer is `200`. Two copies arriving together fire once. If a subscription fails on a delivery, the answer is `500` and a retry reaches only the subscriptions that did not get it. A delivery with no id header is never treated as a repeat.
- While Cue is off or stopping, a delivery is answered `503` with `Retry-After: 30` and is not recorded, so the sender's retry fires once Cue runs.

**Authenticating a delivery:**

Without `signature_header`, the sender presents the secret:

```bash
curl -X POST http://127.0.0.1:17997/cue/gh-pr \
  -H "X-Maestro-Cue-Secret: $GH_WEBHOOK_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"action":"opened","number":42}'
```

`Authorization: Bearer <secret>` works too.

With `signature_header`, the sender signs the raw body with HMAC-SHA256 and sends the digest in that header. Both bare hex and the `sha256=<hex>` form GitHub and GitLab use are accepted - so pointing a GitHub webhook at Maestro with `signature_header: X-Hub-Signature-256` and the same secret works with no glue code.

**Example:**

```yaml
subscriptions:
  - name: pr-opened
    event: webhook.received
    webhook:
      path: gh-pr
      secret_env: GH_WEBHOOK_SECRET
      signature_header: X-Hub-Signature-256
    filter:
      webhook_event: pull_request
      body.action: opened
    prompt: |
      A pull request was just opened. Review it for correctness and test coverage.

      {{CUE_WEBHOOK_BODY}}
```

**Filtering:**

Filters read the event payload with dot-notation, so one endpoint can fan different payloads to different pipelines:

```yaml
filter:
  webhook_event: pull_request # from X-GitHub-Event / X-GitLab-Event
  body.action: opened # any field in the JSON body
  headers.x-custom-source: ci # any request header
```

**Payload fields:**

| Variable                  | Description                                                                                                                       | Example                    |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `{{CUE_AWAY_MINUTES}}`    | Whole minutes you were away                                                                                                       | `45`                       |
| `{{CUE_AWAY_SINCE}}`      | When the absence began (your last input), ISO-8601                                                                                | `2026-10-07T09:00:00.000Z` |
| `{{CUE_PRESENCE_REASON}}` | What marked the transition: `unlock`, `input`, `session-active` (return) or `lock`, `idle`, `suspend`, `session-inactive` (leave) | `unlock`                   |

The raw payload also carries `away_duration_ms` and, on a return, `returned_at`, so a `filter` can narrow a subscription further (for example `filter: { reason: unlock }` to fire only on an unlock, never on a keystroke).

**Webhook payload fields:**

| Field           | Type   | Description                                                     |
| --------------- | ------ | --------------------------------------------------------------- |
| `path`          | string | Path segment the delivery arrived on                            |
| `webhook_event` | string | Vendor event name from `X-GitHub-Event`, `X-GitLab-Event`, etc. |
| `delivery_id`   | string | Vendor delivery id, or a locally generated UUID                 |
| `received_at`   | string | ISO-8601 receipt timestamp                                      |
| `headers`       | object | Request headers, with auth material stripped                    |
| `body`          | object | Parsed JSON body, or `null` when the body was not JSON          |
| `raw_body`      | string | Raw request body, truncated to 64 KB                            |

**Template variables:**

| Variable                      | Description                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------- |
| `{{CUE_WEBHOOK_BODY}}`        | Payload as pretty-printed JSON (raw text if not JSON), truncated to 10K chars |
| `{{CUE_WEBHOOK_EVENT}}`       | Vendor event name                                                             |
| `{{CUE_WEBHOOK_PATH}}`        | Path segment the delivery arrived on                                          |
| `{{CUE_WEBHOOK_DELIVERY_ID}}` | Vendor delivery id                                                            |
| `{{CUE_WEBHOOK_HEADERS}}`     | Request headers as `key: value` lines, secrets redacted                       |

Secrets never reach the payload: the `Authorization`, `Cookie`, `X-Maestro-Cue-Secret`, and configured signature headers are stripped before the event is built, so they cannot leak into a prompt, the activity log, or the Cue database.
