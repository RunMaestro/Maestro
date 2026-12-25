---
title: Cue Configuration
description: Complete YAML schema reference for .maestro/cue.yaml configuration files.
icon: file-code
---

Cue is configured via a `.maestro/cue.yaml` file placed inside the `.maestro/` directory at your project root. The engine watches this file for changes and hot-reloads automatically.

## File Location

```
your-project/
├── .maestro/
│   └── cue.yaml        # Cue configuration
├── src/
├── package.json
└── ...
```

Maestro discovers this file automatically when the Cue Encore Feature is enabled. Each agent that has a `.maestro/cue.yaml` in its project root gets its own independent Cue engine instance.

<Note>
**One cue.yaml per agent project root.** The engine reads ONLY `<projectRoot>/.maestro/cue.yaml` for each agent - it does not walk parent directories and does not fall back to any ancestor or workspace-wide config. If your fleet has agents at multiple project roots, you maintain one cue.yaml per root. See [Multi-root pipelines](#multi-root-pipelines-agents-in-different-project-roots) below.
</Note>

## Full Schema

```yaml
# Pipeline comment - groups subscriptions into a named pipeline in the UI
# Pipeline: My Pipeline (color: #06b6d4)

# Subscriptions define trigger-prompt pairings
subscriptions:
  - name: string # Required. Unique identifier for this subscription
    event: string # Required. Event type (see Event Types)
    enabled: boolean # Optional. Default: true
    prompt: string # Required (or use prompt_file). Inline prompt text
    prompt_file: string # Required (or use prompt). Path to a .md file
    output_prompt: string # Optional. Follow-up prompt sent after the main run completes
    output_prompt_file: string # Optional. Path to a .md file for the output prompt
    label: string # Optional. Human-readable label displayed in the Cue dashboard
    agent_id: string # Optional. UUID of the target agent
    tier: string # Optional. Model tier for the run: low | medium | high. Not with model
    model: string # Optional. Exact model id for the run. Not with tier
    effort: string # Optional. Effort for the run: low | medium | high

    # Event-specific fields
    interval_minutes: number # Required for time.heartbeat
    schedule_times: list # Required for time.scheduled (HH:MM strings)
    schedule_days: list # Optional for time.scheduled (mon, tue, wed, thu, fri, sat, sun)
    fire_at: string # Required for time.once. ISO-8601 timestamp with timezone offset (Z, ±HH:MM, or ±HHMM)
    grace_minutes: number # Optional for time.once. Missed-fire window in minutes (default 360)
    self_destruct_on_failure: boolean # Optional for time.once. Remove sub on failed/timeout (default true)
    watch: string # Required for file.changed, task.pending (glob pattern)
    source_session: string | list # Required for agent.completed (display name or list of names). autorun.completed needs this or source_session_ids
    source_session_ids: string | list # Optional companion to source_session - agent UUID(s). Preferred at runtime; survives renames
    source_sub: string | list # Optional. Upstream subscription name(s) - required when action is "command". Aligns positionally with source_session arrays
    fan_out: list # Optional. Target agent display names for fan-out
    fan_out_ids: list # Optional companion to fan_out - agent UUIDs (parallel array). Preferred at runtime; survives renames
    filter: object # Optional. Payload field conditions
    gate: string # Optional. A condition in plain language a local model checks before a run starts
    gate_on_unavailable: string # Optional. "run" (default) or "skip": what the gate does when its model cannot answer
    screen_injection: boolean # Optional. Not set: GitHub and webhook events are screened. true: always. false: never
    injection_threshold: number # Optional. Block at or above this score, above 0 and at most 1 (default 0.8)
    on_battery: string # Optional. "run" or "hold" while this computer is on battery. Not set: follows the Save battery setting
    repo: string # Required for github.* (never detected; the trigger does not run without it)
    poll_minutes: number # Optional for github.*, task.pending
    gh_label_target: string # Optional for github.label. "pr" | "issue" | "both" (default "both")
    gh_labels: list # Optional for github.label. Labels to watch (omit to fire on any label)
    retrigger_on_comments: boolean # Optional for github.pull_request, github.issue. Fire again on new activity (default false)
    max_notifications: number # Optional. Re-fires per item with retrigger_on_comments (default 10; 0 = no limit)
    watch_ignore: list # Optional for file.changed. More globs to ignore
    debounce_ms: number # Optional for file.changed. Wait for changes to settle (default 5000)

    # Action-specific fields
    action: string # Optional. One of "prompt" (default), "notify", "command", "autorun"
    notify: object # Optional. Notify payload when action is "notify" (message, sticky, etc.)
    command: object # Optional. Command spec when action is "command" (mode, shell, cli, etc.)
    auto_run: object # Optional. Auto Run payload when action is "autorun" (documents, prompt, etc.)

    # Safety fields (see the Cue Safety and Limits page)
    permission_mode: string # Optional. readonly | standard | full
    shell_arg_mode: string # Optional. env-only (default) | posix-quoted | raw-legacy
    max_runs_per_hour: number # Optional. Runs per hour for this subscription

# Global settings (all optional - sensible defaults applied)
settings:
  timeout_minutes: number # Default: 30. Max run duration before timeout (1-480)
  timeout_on_fail: string # Default: 'break'. What to do on timeout: 'break' or 'continue'
  max_concurrent: number # Default: 1. Simultaneous runs per agent (1-16)
  max_concurrent_commands: number # Optional. Separate limit for "command" actions (1-10). Unset or 0: commands share max_concurrent
  queue_size: number # Default: 512. Max queued events (0-5000; 0 disables buffering)
  failure_alert_threshold: number # Default: 3. Failed runs in a row before a subscription reads as failing (0 turns it off)
  owner_agent_id: string # Optional. Pin this cue.yaml to a single agent (id or name). See "Sharing a workspace".

  # Safety limits (see "Safety limits" below and the Cue Safety and Limits page)
  max_global_concurrent: number # Default: the preset's (6 on Balanced). Runs at once across all agents (1-32)
  max_chain_depth: number # Default: 10. Chain hops from the first trigger (1-15)
  max_chain_runs: number # Default: 25. Runs per chain (1-250)
  max_runs_per_hour: number # Default: the preset's (120 on Balanced). Runs per hour, per subscription (1-10000)
  circuit_breaker_failures: number # Default: 5. Failures in a row before a subscription pauses (1-100)
  circuit_breaker_cooldown_minutes: number # Default: 15. How long that pause lasts (1-1440)
  max_cost_usd_per_day: number # Default: the preset's (none on Balanced, $10 on Strict). Cap on estimated API cost over a rolling 24 hours, in USD
  max_tokens_per_day: number # Default: the preset's (none on Balanced, 500000 on Strict). Token cap over a rolling 24 hours (1000 or more)
  susfactor_enabled: boolean # Default: false. Also check GitHub and webhook text with SusFactor, a hosted service
  susfactor_threshold: number # Default: 0.95. Score that blocks an item (above 0, at most 1)
  susfactor_fail_mode: string # Optional. 'closed', 'escalate', or 'open' when SusFactor gives no score
  susfactor_max_chars: number # Default: 20000. Characters scored and passed to the agent
```

## Sharing a workspace across agents

When two or more agents are registered against the same project directory (for example, one agent using Opus and another using Sonnet, both pointing at the same vault), every _unowned_ subscription (one without an explicit `agent_id`) would otherwise fire once per agent. Maestro resolves this as follows:

- **`settings.owner_agent_id` set and matched by some agent in the root** - that agent is the owner; other agents in the same root skip unowned subscriptions.
- **`settings.owner_agent_id` set but matched by nobody** - the config is dead. Every agent in that project root skips unowned subscriptions, and each row in the Cue dashboard is flagged with a red warning linking to this setting.
- **`settings.owner_agent_id` unset and multiple agents share the root** - the first agent in the session list wins. Non-winner rows in the Cue dashboard are flagged with a red warning naming the winner and pointing to `owner_agent_id` as the override.

Accepted values for `owner_agent_id`: the agent's internal id (UUID) **or** its display name (e.g. `Obsidian`).

Subscriptions with an explicit `agent_id` continue to fan out independently of ownership - useful when a single shared config intentionally targets multiple agents in the same workspace.

## Multi-root pipelines (agents in different project roots)

When a pipeline spans agents that live in **different** project roots, it is physically multiple cue.yaml files - one per participating agent's project root. The engine never aggregates yaml across roots, so a "single root cue.yaml" is not a reliable pattern for a multi-root agent fleet.

**The rule:** Each subscription lives in the `.maestro/cue.yaml` of the agent that owns it. "Owning agent" = the agent whose `agent_id` matches the subscription's `agent_id` field. Cross-agent chains between subscriptions in different files are stitched at runtime via the standard `source_session` / `fan_out` fields plus their UUID-keyed companions (`source_session_ids` / `fan_out_ids`) - no shared file required.

Where each role lives:

| Subscription role                                                      | Lives in cue.yaml under...                                                        |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Trigger consumed by agent A (e.g. `file.changed` that prompts agent A) | Agent A's project root                                                            |
| Fan-out from A to [B, C, D]                                            | Agent A's project root (set `fan_out` + `fan_out_ids`)                            |
| `agent.completed` chain step where upstream is X, downstream is Y      | Agent Y's project root (set `source_session` + `source_session_ids` to X)         |
| Fan-in synthesis where upstreams are A, B, C and downstream is Z       | Agent Z's project root (set `source_session` + `source_session_ids` to [A, B, C]) |
| Command node (`action: command`) attached to agent W's session         | Agent W's project root (it shares W's session and cwd)                            |

**Orchestration "at the root."** If you have an orchestrator agent whose project root sits above the worker agents in the filesystem, the orchestrator's own `.maestro/cue.yaml` is naturally where fan-in / synthesis subscriptions land - because it owns those subscriptions, not because it is "the root." Workers' triggers still live in each worker's own cue.yaml.

**Always set `source_session` / `fan_out`; add the `_ids` companions for rename stability.** The validator requires `source_session` on every `agent.completed` subscription, and `fan_out` is the canonical field for fan-out targets. **Additionally** populate the parallel UUID arrays - `source_session_ids: [<agent-uuid>]` next to `source_session: <agent-name>`, `fan_out_ids: [<uuid>, ...]` next to `fan_out: [<name>, ...]`. The dispatcher prefers ids at lookup time and falls back to names, so cross-root edges survive an upstream agent rename. Omitting the ids works but silently breaks on rename.

**Pipeline grouping across files.** A pipeline that spans roots still appears as one card in the Cue dashboard / Pipeline Graph as long as every participating subscription carries the same `pipeline_name` (and same `# Pipeline: Name (color: #hex)` comment header in each file). The visual editor handles this automatically; if you hand-author, keep the values consistent across every file.

**The visual editor is the easy path.** When you save a multi-root pipeline from the Pipeline Graph, Maestro automatically partitions the subscriptions by owning agent's project root and writes one yaml per participating cwd. If you find yourself authoring a multi-root pipeline by hand and it gets fiddly, building it in the Pipeline Graph and letting it emit the per-cwd files is the supported path.

## Subscriptions

Each subscription is a trigger-prompt pairing. When the trigger fires, Cue sends the prompt to the agent.

### Required Fields

| Field    | Type   | Description                                                                   |
| -------- | ------ | ----------------------------------------------------------------------------- |
| `name`   | string | Unique identifier. Used in logs, history, and as a reference in chains        |
| `event`  | string | One of the fifteen [event types](./maestro-cue-events)                        |
| `prompt` | string | The prompt to send as inline text. Required unless `prompt_file` is specified |

<Note>
Either `prompt` or `prompt_file` must be provided. If both are present, `prompt_file` takes precedence.
</Note>

### Optional Fields

| Field                      | Type              | Default    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ----------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                  | boolean           | `true`     | Set to `false` to pause a subscription without removing it                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `agent_id`                 | string (UUID)     | -          | UUID of the target agent. Auto-assigned by the Pipeline Graph                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `prompt_file`              | string            | -          | Path to a `.md` file containing the prompt (alternative to inline `prompt`)                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `interval_minutes`         | number            | -          | Timer interval. Required for `time.heartbeat`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `schedule_times`           | list of strings   | -          | Times in `HH:MM` format. Required for `time.scheduled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `schedule_days`            | list of strings   | -          | Days of week (`mon`-`sun`). Optional for `time.scheduled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `fire_at`                  | string (ISO-8601) | -          | Wall-clock fire moment with timezone offset. Required for `time.once`. Authored via `maestro-cli cue schedule`                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `grace_minutes`            | number            | `360`      | Missed-fire grace window in minutes. Optional for `time.once`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `self_destruct_on_failure` | boolean           | `true`     | Whether to remove the sub from `cue.yaml` on a `failed` or `timeout` outcome. Optional for `time.once`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `watch`                    | string (glob)     | -          | File glob pattern. Required for `file.changed`, `task.pending`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `source_session`           | string or list    | -          | Source agent display name(s). Required for `agent.completed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `source_session_ids`       | string or list    | -          | Companion UUID(s) for `source_session`. Same shape (string ↔ string, list ↔ list). Preferred by the dispatcher at lookup time; falls back to `source_session` names when absent. Set this alongside `source_session` for rename stability                                                                                                                                                                                                                                                                                       |
| `source_sub`               | string or list    | -          | Upstream subscription name(s) that narrow chain matching. **Required** when `action: command` on `agent.completed`. When `source_session` is an array, `source_sub` must be a same-length array (positional pairing)                                                                                                                                                                                                                                                                                                            |
| `fan_out`                  | list of strings   | -          | Target agent display names to fan out to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fan_out_ids`              | list of strings   | -          | Companion UUID array for `fan_out` (one entry per fan-out target). Preferred by the dispatcher at lookup time; falls back to `fan_out` names when absent. Set this alongside `fan_out` for rename stability                                                                                                                                                                                                                                                                                                                     |
| `filter`                   | object            | -          | Payload conditions (see [Filtering](./maestro-cue-advanced#filtering))                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate`                     | string            | -          | A condition in plain language that the event must meet before a run starts. A local model answers it (see [Gating with a local model](./maestro-cue-advanced#gating-with-a-local-model))                                                                                                                                                                                                                                                                                                                                        |
| `gate_on_unavailable`      | string            | `run`      | What a `gate` does when its model cannot answer: `run` starts the run and warns you, `skip` records a gated event instead                                                                                                                                                                                                                                                                                                                                                                                                       |
| `screen_injection`         | boolean           | see note   | Whether a local classifier scores the untrusted text this subscription uses before a run starts. Not set: every GitHub and webhook event is screened, and so is an `action: command` subscription that uses an untrusted variable (see [Screening for prompt injection](./maestro-cue-advanced#screening-for-prompt-injection))                                                                                                                                                                                                 |
| `injection_threshold`      | number            | `0.8`      | The score, above 0 and at most 1, at or above which a screened value blocks the run                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `on_battery`               | string            | see note   | `run` never waits for power, `hold` always does. Not set: follows the **Save battery** setting (see [Saving battery](./maestro-cue-advanced#saving-battery)). Refused on `time.once`, `cli.trigger` and `plugin.event`, which never wait                                                                                                                                                                                                                                                                                        |
| `repo`                     | string            | -          | GitHub repo (`owner/repo`). Required for `github.*`: without it the trigger never runs (it is not detected from the git remote)                                                                                                                                                                                                                                                                                                                                                                                                 |
| `poll_minutes`             | number            | varies     | Poll interval for `github.*` (default 5) and `task.pending` (default 1)                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `gh_label_target`          | string            | `both`     | `github.label` only. Which kind of item to watch: `pr`, `issue`, or `both`                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `gh_labels`                | list of strings   | -          | `github.label` only. Labels that fire the trigger, matched case-insensitively. Omit to fire on any label                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `output_prompt`            | string            | -          | Follow-up prompt sent after the main run completes successfully                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `output_prompt_file`       | string            | -          | Path to a `.md` file for the output prompt (alternative to inline)                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `label`                    | string            | -          | Human-readable label displayed in the Cue dashboard and pipeline editor                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `action`                   | string            | `prompt`   | Action to dispatch when the event fires: `prompt` (run the agent), `notify` (surface a toast through the owning agent - clicking it jumps there), `command` (shell/cli call), or `autorun` (launch an Auto Run in the owning agent)                                                                                                                                                                                                                                                                                             |
| `notify`                   | object            | -          | Notify payload when `action: notify`. Fields: `message` (string, required), `sticky` (boolean), `level` (`info` \| `success` \| `warning` \| `error`). The toast renders through the owning agent; clicking it jumps there                                                                                                                                                                                                                                                                                                      |
| `command`                  | object            | -          | Command spec when `action: command`. Fields include `mode` (`shell` \| `cli`), `shell`/`cli` invocation, and related options (see [Command Nodes](./maestro-cue-advanced))                                                                                                                                                                                                                                                                                                                                                      |
| `auto_run`                 | object            | -          | Auto Run payload when `action: autorun`. Fields: `documents` (list of absolute `.md` paths, required), `reset_on_completion` (list of booleans, one per document), `prompt`, `loop_enabled`, `max_loops`, `model`, `effort`, `task_selection_mode` (`task` or `document`), `ignore_model_hints`, `auto_resume_on_error`, `auto_resume_after_min`, `max_auto_resumes`, `worktree` (`mode` of `create-new` with `branch`, `existing-open` with `agent_id`, or `existing-closed` with `path`; optional `base_branch`, `create_pr`) |
| `tier`                     | string            | -          | Model tier for the run: `low`, `medium`, or `high`, mapped per provider. Not with `model`. See [Model and Effort](#model-and-effort)                                                                                                                                                                                                                                                                                                                                                                                            |
| `model`                    | string            | -          | Exact model id for the run, passed to the agent as-is. Not with `tier`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `effort`                   | string            | -          | Effort for the run: `low`, `medium`, or `high`, mapped to the provider's own effort ladder                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `retrigger_on_comments`    | boolean           | `false`    | `github.pull_request` and `github.issue` only. Fire again when a tracked item gets new activity (comments, edits, reviews, labels), not only when it is new                                                                                                                                                                                                                                                                                                                                                                     |
| `max_notifications`        | number            | `10`       | With `retrigger_on_comments`, the most re-fires per item. The first fire always counts as free. `0` removes the limit, which is a risk that needs your approval when you save                                                                                                                                                                                                                                                                                                                                                   |
| `permission_mode`          | string            | see note   | `readonly`, `standard`, or `full`. Internal triggers default to `full`. External triggers (`github.*`, `webhook.received`) default to the safety preset's mode, and `full` on them needs a critical approval. See [Permission mode for external events](./maestro-cue-safety#permission-mode-for-external-events)                                                                                                                                                                                                               |
| `shell_arg_mode`           | string            | `env-only` | How template values reach a shell command: `env-only`, `posix-quoted`, or `raw-legacy`. Also accepted inside `command`. See [Command Nodes](./maestro-cue-advanced#command-nodes)                                                                                                                                                                                                                                                                                                                                               |
| `max_runs_per_hour`        | number            | -          | Runs per hour for this subscription (1-10000). Overrides `settings.max_runs_per_hour`                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `max_output_chars`         | number            | `5000`     | Characters of the source run's output passed as `{{CUE_SOURCE_OUTPUT}}` (500-100000). `source_output_max_chars` is the same field                                                                                                                                                                                                                                                                                                                                                                                               |
| `webhook_body_max_chars`   | number            | `10000`    | `webhook.received` only. Characters of the request body passed to the run (1000-100000)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `cli_send_timeout_ms`      | number            | `30000`    | `command.mode: cli` only. How long to wait for the message to be delivered (5000-120000)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `debounce_ms`              | number            | `5000`     | `file.changed` only. Wait this long for changes to settle before the trigger fires (500-60000). `file_debounce_ms` is the same field                                                                                                                                                                                                                                                                                                                                                                                            |
| `watch_ignore`             | list of strings   | -          | `file.changed` only. Globs to ignore, added to the built-in ignores (`.git`, `.maestro`, `.next`, `node_modules` and other dependency and cache folders, unless the `watch` glob names them)                                                                                                                                                                                                                                                                                                                                    |
| `self_edit_cooldown_ms`    | number            | `2000`     | `file.changed` only. How long after a Cue run in the project to ignore changes, so a run does not start itself again. Lower values need your approval                                                                                                                                                                                                                                                                                                                                                                           |
| `allow_self_retrigger`     | boolean           | `false`    | `file.changed` only. Let changes made during or right after a Cue run fire the trigger. Needs your approval                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Prompt Field

Prompts can be provided inline or via a separate file.

**Inline prompt:**

```yaml
prompt: |
  Please lint the file {{CUE_FILE_PATH}} and fix any errors.
```

**File reference (using `prompt_file`):**

```yaml
prompt_file: .maestro/prompts/my-prompt.md
```

File paths are resolved relative to the project root. Prompt files support the same `{{VARIABLE}}` template syntax as inline prompts. Using `prompt_file` keeps your `cue.yaml` clean when prompts are long or complex - the Pipeline Graph uses this approach by default, storing prompt files in `.maestro/prompts/`.

### Output Prompt (Two-Phase Runs)

The `output_prompt` field enables a two-phase execution pattern. When the main `prompt` completes successfully, Cue automatically sends the `output_prompt` as a follow-up - with the first run's output included as context.

This is useful for workflows where one phase generates data and a second phase acts on it:

```yaml
subscriptions:
  - name: test-and-report
    event: time.heartbeat
    interval_minutes: 60
    prompt: |
      Run the full test suite with `npm test` and capture the results.
    output_prompt: |
      Based on the test results above, generate a summary report.
      Include pass/fail counts and highlight any regressions.
```

You can also use `output_prompt_file` to reference a `.md` file instead of inline text:

```yaml
subscriptions:
  - name: analyze-and-summarize
    event: file.changed
    watch: 'src/**/*.ts'
    prompt: Analyze {{CUE_FILE_PATH}} for code quality issues.
    output_prompt_file: prompts/summarize-analysis.md
```

<Note>
The output prompt only fires when the main run completes successfully. If the main run times out or fails, the output phase is skipped.
</Note>

### Model and Effort

By default a subscription runs on the agent's own configured model and effort. Set `tier` (or an exact `model`) and `effort` to give one pipeline step a different model without changing the agent:

```yaml
subscriptions:
  - name: triage-issues
    event: github.issue
    repo: owner/name
    tier: low # cheap, fast model for sorting
    effort: low
    prompt: Label and prioritize {{CUE_GH_URL}}.

  - name: nightly-architecture-review
    event: time.scheduled
    schedule_times: ['02:00']
    tier: high # the provider's top model
    effort: high
    prompt_file: .maestro/prompts/architecture-review.md
```

`tier` and `effort` use one vocabulary for every provider. Maestro maps each level to that provider's own models and effort ladder, using the same tables as Auto Run's `MAESTRO:MODEL` markers:

| Provider      | `tier` low / medium / high             | `effort` low / medium / high |
| ------------- | -------------------------------------- | ---------------------------- |
| Claude Code   | haiku / sonnet / opus                  | low / high / max             |
| Factory Droid | Claude Haiku / Sonnet / Opus model id  | low / medium / high          |
| Codex         | gpt-6-luna / gpt-6.1-sol / gpt-6-astra | low / medium / xhigh         |
| Copilot-CLI   | not mapped: use `model`                | low / medium / xhigh         |
| OpenCode      | not mapped: use `model`                | not supported                |

Rules:

- Set `tier` or `model`, never both. Use `model` for a provider with no tier table, or for a model a tier cannot name.
- If the provider cannot honor a `tier` or `effort`, the run still happens on the agent's own value, and the Cue log records a warning.
- A fan-out subscription applies one setting to every target. In the Pipeline Graph, agents with different settings get their own subscription each.
- An `output_prompt` follow-up runs on the same model as its main run.
- `tier`, `model`, and `effort` apply only to agent runs. The validator rejects them on `action: command` and `action: notify`.

In the Pipeline Graph, set these with the **Model** and **Effort** selectors on an agent node. The Scheduled Tasks form has the same two selectors. From the CLI, `maestro-cli cue model <subscription>` shows or changes them on any subscription, and `maestro-cli cue schedule` accepts `--tier`, `--model`, and `--effort` when it creates a task.

### Pipelines

A **pipeline** groups multiple subscriptions under a single name in the Pipeline Graph. This is useful when you have related automations (e.g., a daily scan and a weekly review) that logically belong together.

**Defining a pipeline:**

Add a pipeline comment at the top of your `cue.yaml`, then use a naming convention to group subscriptions:

```yaml
# Pipeline: My Pipeline (color: #06b6d4)

subscriptions:
  - name: My Pipeline
    event: time.scheduled
    schedule_times:
      - '09:00'
    prompt_file: .maestro/prompts/my-pipeline-daily.md

  - name: My Pipeline-chain-1
    event: time.scheduled
    schedule_times:
      - '17:00'
    prompt_file: .maestro/prompts/my-pipeline-eod.md
```

**How it works:**

1. The `# Pipeline: Name (color: hex)` comment declares the pipeline name and its color in the UI
2. The first subscription's `name` matches the pipeline name exactly
3. Additional subscriptions in the same pipeline use the convention `Name-chain-N` (e.g., `My Pipeline-chain-1`, `My Pipeline-chain-2`)
4. All subscriptions with matching names appear as separate trigger lines within a single pipeline in the Pipeline Graph

**Notes:**

- The `color` in the comment sets the pipeline's dot color in the UI (any valid hex color)
- Each subscription in a pipeline can have its own event type, schedule, and prompt - they don't need to share configuration
- Use the `label` field to give each line a descriptive name (e.g., "Daily Analysis", "Weekly Review")
- The Pipeline Graph creates this structure automatically when you use the visual editor

**Visual-node identity (`target_node_key`, `fan_out_node_keys`):** When you save from the Pipeline Graph, you may see UUID-valued `target_node_key` / `fan_out_node_keys` fields on subscriptions. These are renderer-only - the Cue engine ignores them. They let the editor distinguish "two visual nodes that happen to point at the same agent" (different keys → two nodes on the canvas) from "one shared node with multiple inputs" (same key → explicit fan-in onto a single node). If you hand-edit YAML and want two separate visual instances of the same agent for the same trigger, give each sub a different `target_node_key`; if you want them to merge into one fan-in target, give them the same key. Leave the keys alone when round-tripping through the editor - clearing them silently re-merges your visual nodes by `agent_id` on the next reload.

#### Agent-authored Trigger -> Command -> Agent YAML checklist

If an AI agent writes `cue.yaml` directly (without using the visual editor), include all of the following so Maestro reconstructs the graph correctly:

1. Initial trigger subscription uses `action: command` with a valid `command` object.
2. The downstream `agent.completed` subscription includes `source_sub` pointing to that command subscription name.
3. For fan-in chains, when `source_sub` / `source_session` / `source_session_ids` are arrays, all three must be the **same length and positionally aligned**: index `i` in each array refers to the same upstream source. The validator rejects mismatched lengths.
4. Keep `pipeline_name` consistent across all subs in the pipeline.
5. Keep per-node identity fields (`target_node_key`, `fan_out_node_keys`) stable once created.

Example:

```yaml
subscriptions:
  - name: Build Pipeline-cmd-1
    pipeline_name: Build Pipeline
    event: time.scheduled
    schedule_times: ['09:00']
    action: command
    command:
      mode: shell
      shell: npm run build
    agent_id: AGENT_UUID_A
    target_node_key: node-cmd-1

  - name: Build Pipeline-chain-1
    pipeline_name: Build Pipeline
    event: agent.completed
    source_session: Agent A
    source_session_ids: [AGENT_UUID_A]
    source_sub: Build Pipeline-cmd-1
    prompt: "{{CUE_SOURCE_OUTPUT}}\n\nSummarize build output and next steps."
    agent_id: AGENT_UUID_A
    target_node_key: node-agent-1
```

### Labels

The `label` field provides a human-readable name displayed in the Cue dashboard and pipeline editor. When subscriptions are grouped into a pipeline, the label distinguishes each line within the pipeline.

```yaml
subscriptions:
  - name: pr-review
    label: 'PR Review Bot'
    event: github.pull_request
    repo: owner/name
    prompt: Review the PR at {{CUE_GH_URL}}.
```

### Disabling Subscriptions

Set `enabled: false` to pause a subscription without deleting it:

```yaml
subscriptions:
  - name: nightly-report
    event: time.heartbeat
    interval_minutes: 1440
    enabled: false # Paused - won't fire until re-enabled
    prompt: Generate a daily summary report.
```

## Settings

The optional `settings` block configures global engine behavior. All fields have sensible defaults - you only need to include settings you want to override.

### timeout_minutes

**Default:** `30` | **Type:** integer, 1-480

Maximum duration (in minutes) for a single Cue-triggered run. If an agent takes longer than this, the run is terminated. A save with a value above 480 is refused, and a value above 120 shows a warning. A `cue.yaml` from before the limit, or edited outside Maestro, with a higher value still loads: its runs stop at 480 minutes and the load shows a warning.

```yaml
settings:
  timeout_minutes: 60 # Allow up to 1 hour per run
```

### timeout_on_fail

**Default:** `'break'` | **Type:** `'break'` or `'continue'`

What happens when a run times out:

- **`break`** - Stop the run and mark it as failed. No further processing for this event.
- **`continue`** - Stop the run but allow downstream subscriptions (in fan-in chains) to proceed with partial data.

```yaml
settings:
  timeout_on_fail: continue # Don't block the pipeline on slow agents
```

### max_concurrent

**Default:** `1` | **Type:** integer, 1-16

Maximum number of Cue-triggered runs that can execute simultaneously for this agent. Additional events are queued. A value above your [safety preset](./maestro-cue-safety#presets) shows a warning when you save; on Balanced, 5 or more needs your approval.

```yaml
settings:
  max_concurrent: 3 # Allow up to 3 parallel runs
```

### max_concurrent_commands

**Default:** unset | **Type:** integer, 1-10 (`0` means unset)

Optional separate limit for `action: command` subscriptions (shell and CLI). When set, command runs are counted in their own lane up to this value, and `max_concurrent` applies only to agent prompt runs. When unset, commands share the `max_concurrent` slots. See [Concurrency Control](./maestro-cue-advanced#max_concurrent_commands).

```yaml
settings:
  max_concurrent: 1 # One agent prompt at a time
  max_concurrent_commands: 6 # Up to 6 commands, never blocked by a prompt
```

### queue_size

**Default:** `512` | **Type:** integer, 0-5000

Maximum number of events that can be queued when all concurrent slots are occupied. Events beyond this limit are dropped. A save with a value above 5000 is refused, and a value above 1000 (or `0`) shows a warning. A `cue.yaml` with a higher value still loads with a warning and queues at most 5000.

Default is `512` - generous enough to absorb bursty triggers without surfacing overflow toasts. Lower it to backpressure faster; set to `0` to drop any event that can't run immediately.

```yaml
settings:
  queue_size: 1024 # Buffer up to 1024 events
```

Saving `cue.yaml` while events wait (by hand, from the Pipeline Graph, or with `maestro-cli cue model`) keeps every queued event whose subscription is still in the file and switched on. It runs with the prompt and settings it was fired with. A queued event for a subscription the save removed, renamed or switched off is dropped, logged, and shown in the activity log as never run. A save that fails to parse keeps the queue until the next good save. A heartbeat whose timing changed fires on load, so its waiting tick is dropped the same way.

### failure_alert_threshold

**Default:** `3` | **Type:** integer, 0-1000

How many runs of one subscription must fail (or time out) in a row before Maestro tells you. When a subscription reaches this count on an agent:

- A red toast names the subscription and the agent. It stays until you dismiss it.
- The Cue dashboard shows that agent as **Failing** (red) and lists the failing subscriptions, and the agent's Cue icon in the Left Bar turns red.
- `maestro-cli cue list` marks the subscription `[FAILING]`, and `cue list --json` reports `"health": "failing"` with a `failureStreak` object.

One more toast fires if the streak reaches ten times the threshold. After that Maestro stays quiet until a run of that subscription succeeds, which clears the state and shows a short recovery toast. A run you stop by hand neither counts as a failure nor clears the streak. Set `0` to turn the alert off; failures are still counted in `cue list --json`.

```yaml
settings:
  failure_alert_threshold: 5 # Tell me after 5 failed runs in a row
```

### Safety limits

These settings limit what unattended runs can do. They are optional: a setting you leave out takes your safety preset's value at run time (the defaults below are the Balanced preset's). When you save a value above your safety preset, Cue asks you to approve it. See [Cue Safety and Limits](./maestro-cue-safety) for what each limit does when a run reaches it.

| Setting                            | Default     | Range                        | What it limits                                                                                                              |
| ---------------------------------- | ----------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `max_global_concurrent`            | `6`         | 1-32                         | Runs at once across all agents                                                                                              |
| `max_chain_depth`                  | `10`        | 1-15                         | Chain hops from the first trigger. Above 10 also needs `max_chain_runs`                                                     |
| `max_chain_runs`                   | `25`        | 1-250                        | Runs per chain (one triggering event and every run that follows it)                                                         |
| `max_runs_per_hour`                | `120`       | 1-10000                      | Runs per hour, per subscription                                                                                             |
| `circuit_breaker_failures`         | `5`         | 1-100                        | Failures in a row before the subscription pauses                                                                            |
| `circuit_breaker_cooldown_minutes` | `15`        | 1-1440                       | How long a subscription stays paused after those failures                                                                   |
| `max_cost_usd_per_day`             | none        | above 0                      | Spend over a rolling 24 hours, in USD, estimated at API list price                                                          |
| `max_tokens_per_day`               | none        | 1000 or more                 | Tokens over a rolling 24 hours. The preset's cap counts only runs with no reported cost; a value you set counts every token |
| `susfactor_enabled`                | `false`     | `true` / `false`             | A second, hosted check of GitHub and webhook text by 0DIN.ai                                                                |
| `susfactor_threshold`              | `0.95`      | above 0, at most 1           | Score that blocks an item                                                                                                   |
| `susfactor_fail_mode`              | from preset | `closed`, `escalate`, `open` | What happens when SusFactor gives no score                                                                                  |
| `susfactor_max_chars`              | `20000`     | 1 or more                    | Characters scored and passed to the agent                                                                                   |

When several `cue.yaml` files set `max_global_concurrent`, `max_cost_usd_per_day`, or `max_tokens_per_day`, the lowest value applies to all of Cue.

```yaml
settings:
  max_runs_per_hour: 30
  max_cost_usd_per_day: 20
  circuit_breaker_failures: 3
```

`maestro-cli cue settings get` shows the global settings, and `maestro-cli cue settings set` changes them in every `cue.yaml` (for example `--max-runs-per-hour 30`). A change above the preset exits with code `6` unless you approve it with `--acknowledge-risk` or `--override`.

## Validation

The engine validates your YAML on every load. Common validation errors:

| Error                                       | Fix                                                                                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"name" is required`                        | Every subscription needs a unique `name` field                                                                                                              |
| `"event" is required`                       | Specify one of the fifteen event types                                                                                                                      |
| `"prompt" is required`                      | Provide inline text or a file path                                                                                                                          |
| `"interval_minutes" is required`            | `time.heartbeat` events must specify a positive interval                                                                                                    |
| `"schedule_times" is required`              | `time.scheduled` events must have at least one `HH:MM` time                                                                                                 |
| `"fire_at" is required`                     | `time.once` events need an ISO-8601 timestamp with timezone offset (use `maestro-cli cue schedule`)                                                         |
| `"fire_at" must include a timezone offset`  | `time.once` `fire_at` must end with `Z`, `±HH:MM`, or `±HHMM`                                                                                               |
| `"watch" is required`                       | `file.changed` and `task.pending` events need a glob pattern                                                                                                |
| `"source_session" is required`              | `agent.completed` needs the name of the source agent. `autorun.completed` needs `source_session` (name or id) or `source_session_ids`; either one is enough |
| `"max_concurrent" must be between 1 and 16` | Keep concurrent runs within the allowed range                                                                                                               |
| `"max_concurrent_commands" must be 0-10`    | Use an integer from 1 to 10, or `0` / remove the key to share `max_concurrent`                                                                              |
| `"queue_size" must be between 0 and 5000`   | Keep queue size within the allowed range                                                                                                                    |
| `"failure_alert_threshold" must be 0-1000`  | Use a whole number of failed runs; `0` turns the alert off                                                                                                  |
| `filter key must be string/number/bool`     | Filter values only accept primitive types                                                                                                                   |

| `"gate" must be a non-empty string` | A gate is one sentence in plain language, at most 1000 characters |
| `"gate_on_unavailable" must be one of` | Use `run` or `skip` |
| `"screen_injection" must be true or false` | Use `true` or `false`, or remove the key for the default |
| `"injection_threshold" must be a number` | Use a number above 0 and at most 1, such as `0.8` |
| `"on_battery" must be one of` | Use `run` or `hold`, or remove the key to follow the Save battery setting |
| `"on_battery" is not supported on` | This event never waits for power. Remove the key |

The inline YAML editor in the Cue Modal shows validation errors in real-time as you type. A green **Valid YAML** indicator at the bottom confirms your config parses correctly.

The editor also checks the file against Cue's safety rules. A panel under it counts **Hard Floors** (they block the save), **Risks** (they need your approval on save), and **Guardrails** (advisory), each with a jump to its line and a one-click fix where one exists. See [When you save](./maestro-cue-safety#when-you-save). From the CLI, `maestro-cli cue config validate [path-or-agent]` runs the same schema and safety checks.

![Cue YAML Editor](./screenshots/cue-yaml-editor.png)

## Complete Example

A realistic configuration demonstrating a pipeline with multiple trigger lines, mixed event types, and external prompt files:

```yaml
# Pipeline: DevOps (color: #10b981)

subscriptions:
  # Lint TypeScript files on save
  - name: DevOps
    label: Lint on Save
    event: file.changed
    watch: 'src/**/*.ts'
    filter:
      extension: '.ts'
    prompt: |
      The file {{CUE_FILE_PATH}} was modified.
      Run `npx eslint {{CUE_FILE_PATH}} --fix` and report any remaining issues.

  # Morning standup on weekdays
  - name: DevOps-chain-1
    label: Morning Standup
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
      Generate a standup report from recent git activity.

  # Review new PRs automatically
  - name: DevOps-chain-2
    label: PR Review
    event: github.pull_request
    repo: owner/name
    poll_minutes: 3
    filter:
      draft: false
    prompt: |
      A new PR needs review: {{CUE_GH_TITLE}} (#{{CUE_GH_NUMBER}})
      Author: {{CUE_GH_AUTHOR}}
      Branch: {{CUE_GH_BRANCH}} -> {{CUE_GH_BASE_BRANCH}}
      URL: {{CUE_GH_URL}}

      {{CUE_GH_BODY}}

      Please review this PR for code quality, potential bugs, and style issues.

  # Work on pending tasks from TODO.md
  - name: DevOps-chain-3
    label: Task Worker
    event: task.pending
    watch: 'TODO.md'
    poll_minutes: 5
    prompt: |
      There are {{CUE_TASK_COUNT}} pending tasks in {{CUE_TASK_FILE}}:

      {{CUE_TASK_LIST}}

      Pick the highest priority task and complete it.
      When done, check off the task in the file.

settings:
  timeout_minutes: 45
  max_concurrent: 2
  queue_size: 15
```

All four subscriptions appear as separate trigger lines within a single **DevOps** pipeline in the Pipeline Graph.
