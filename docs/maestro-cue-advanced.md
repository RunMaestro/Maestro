---
title: Cue Advanced Patterns
description: Fan-in/fan-out, payload filtering, agent chaining, command nodes, template variables, and concurrency control.
icon: diagram-project
---

Cue supports sophisticated automation patterns beyond simple trigger-prompt pairings. This guide covers the advanced features that enable complex multi-agent workflows.

## Fan-Out

Fan-out sends a single trigger's prompt to multiple target agents simultaneously. Use this when one event should kick off parallel work across several agents.

**How it works:** Add a `fan_out` field with a list of agent names. When the trigger fires, Cue spawns a run against each target agent.

```yaml
subscriptions:
  - name: parallel-deploy
    event: agent.completed
    source_session: 'build-agent'
    fan_out:
      - 'deploy-staging'
      - 'deploy-production'
      - 'deploy-docs'
    prompt: |
      Build completed. Deploy the latest artifacts.
      Source output: {{CUE_SOURCE_OUTPUT}}
```

In this example, when `build-agent` finishes, Cue sends the same prompt to three different agents in parallel.

**Notes:**

- Each fan-out target runs independently - failures in one don't affect others
- All targets receive the same prompt with the same template variable values
- Fan-out targets must be agent names visible in the Left Bar
- Fan-out respects `max_concurrent` - if slots are full, excess runs are queued
- One subscription can fan out to 25 agents at most. More than 5 targets is a risk: Cue asks you to approve it when you save (see [Cue Safety and Limits](./maestro-cue-safety))

## Fan-In

Fan-in waits for **multiple** source agents to complete before firing a single trigger. Use this to coordinate work that depends on several agents finishing first.

**How it works:** Set `source_session` to a list of agent names. Cue waits for all of them to complete before firing the subscription.

```yaml
subscriptions:
  - name: integration-tests
    event: agent.completed
    source_session:
      - 'backend-build'
      - 'frontend-build'
      - 'api-tests'
    prompt: |
      All prerequisite agents have completed.
      Run the full integration test suite with `npm run test:integration`.

settings:
  timeout_minutes: 60 # Wait up to 60 minutes for all sources
  timeout_on_fail: continue # Fire anyway if timeout is reached
```

**Behavior:**

- Cue tracks completions from each source agent independently
- The subscription fires only when **all** listed sources have completed
- If `timeout_on_fail` is `'continue'`, the subscription fires with partial data after the timeout
- `fan_in_timeout_minutes` on the subscription sets this fan-in's wait on its own (1-10080 minutes; above 1440 shows a warning when you save), and `fan_in_timeout_on_fail` its `break` or `continue`
- If `timeout_on_fail` is `'break'` (default), the subscription is marked as timed out and does not fire
- Completion tracking resets after the subscription fires

## Filtering

Filters let you conditionally trigger subscriptions based on event payload data. All filter conditions are AND'd - every condition must pass for the subscription to fire.

### Filter Syntax

Filters are key-value pairs where the key is a payload field name and the value is an expression:

```yaml
filter:
  field_name: expression
```

### Expression Types

| Expression     | Meaning               | Example                |
| -------------- | --------------------- | ---------------------- |
| `"value"`      | Exact string match    | `extension: ".ts"`     |
| `123`          | Exact numeric match   | `exitCode: 0`          |
| `true`/`false` | Exact boolean match   | `draft: false`         |
| `"!value"`     | Negation (not equal)  | `status: "!failed"`    |
| `">=N"`        | Greater than or equal | `taskCount: ">=3"`     |
| `">N"`         | Greater than          | `durationMs: ">60000"` |
| `"<=N"`        | Less than or equal    | `exitCode: "<=1"`      |
| `"<N"`         | Less than             | `poll_minutes: "<10"`  |
| `"*pattern*"`  | Glob pattern match    | `path: "**/src/**"`    |

### Dot Notation

Access nested payload fields using dot notation:

```yaml
filter:
  source.status: completed
  source.exitCode: 0
```

### Examples

**Only trigger on TypeScript file changes:**

```yaml
- name: ts-linter
  event: file.changed
  watch: 'src/**/*'
  filter:
    extension: '.ts'
  prompt: Lint {{CUE_FILE_PATH}}.
```

**Only trigger on non-draft PRs targeting main:**

```yaml
- name: pr-review
  event: github.pull_request
  repo: owner/name
  filter:
    draft: false
    base_branch: main
  prompt: Review PR #{{CUE_GH_NUMBER}}.
```

**Only chain when the source agent succeeded:**

```yaml
- name: deploy
  event: agent.completed
  source_session: 'builder'
  filter:
    status: completed
    exitCode: 0
  prompt: Build succeeded. Deploy now.
```

**Only chain from a specific subscription** (when the source agent has multiple subscriptions):

```yaml
- name: review-feature
  event: agent.completed
  source_session: 'worker'
  filter:
    triggeredBy: 'implement-feature' # Ignores completions from other subscriptions
  prompt: Review the feature implementation.
```

The `triggeredBy` field contains the subscription name that triggered the completing run. It supports glob patterns (e.g., `triggeredBy: "deploy-*"`). See [Selective Chaining](./maestro-cue-examples#selective-chaining-with-triggeredby) for a full walkthrough.

**Trigger when there are 3 or more pending tasks:**

```yaml
- name: batch-tasks
  event: task.pending
  watch: 'TODO.md'
  filter:
    taskCount: '>=3'
  prompt: |
    {{CUE_TASK_COUNT}} tasks are pending. Work through them in priority order.
```

**Skip files in test directories:**

```yaml
- name: lint-src-only
  event: file.changed
  watch: '**/*.ts'
  filter:
    path: '!**/test/**'
  prompt: Lint {{CUE_FILE_PATH}}.
```

## Gating with a local model

A `filter` matches fields. A `gate` asks a question. Write the condition in plain language, and a local model reads the event and answers yes or no before Cue starts a run:

```yaml
- name: triage-comments
  event: github.issue
  retrigger_on_comments: true
  gate: the newest comment asks for a code change or reports a bug
  prompt: Handle the request in issue {{CUE_GH_NUMBER}}.
```

A "no" starts nothing. The event is recorded as **gated** in the Cue modal's Activity Log, with the model's one-sentence reason, so you can see what was skipped and why. A gated event does not appear in History, does not count as a run or a failure, and does not fire downstream chain steps.

The point is cost. Most events a busy subscription sees do not need an agent turn, and a small model on your own machine can tell which ones do.

**Setup.** The gate runs on the **Cue gate** task in Settings > Models > System One. Assign it a local model, an endpoint (Ollama, LM Studio), or [System One](./local-models#system-one). The task is off by default. From the command line: `maestro-cli models assign cue-gate <source>`.

**Where to set it.** You do not have to edit YAML:

| Surface                           | How                                                                                               |
| --------------------------------- | ------------------------------------------------------------------------------------------------- |
| Pipeline editor                   | Select the trigger node. The **Gate (optional)** field is under the trigger's own settings.       |
| Scheduled Tasks tab               | **New Task**, or the edit button on a task. The **Gate (optional)** field is at the bottom.       |
| `maestro-cli cue gate <sub>`      | `--set "<condition>"`, `--on-unavailable run\|skip`, `--clear`. With no flag, it prints the gate. |
| `maestro-cli cue schedule --gate` | Sets the gate when the scheduled task is created.                                                 |

Under the field, **If no model can answer** sets `gate_on_unavailable`: **Start the run and warn me** or **Skip the event**. Below it the editor tells you if the Cue gate task is ready ("Checked by" and the model). If it is not, it tells you what is missing and what happens to events until it is. `maestro-cli cue gate` prints the same note after a write.

A trigger that fans out to several agents or commands is several subscriptions in `cue.yaml`. The Gate field and `maestro-cli cue gate` both set the gate on all of them, so every branch is gated together. A CLI trigger has no Gate field, because it only fires from a manual run and manual runs are not gated.

When the model cannot answer (the task is off, the model is not downloaded, the server is down, the reply is not a yes or no), the default is to start the run anyway and warn you with a sticky notice, **Cue gate not checked** (or **Cue gate skipped a run** under `skip`), at most once per agent every 30 minutes. A missing gate model must not silently stop your automation. To skip instead, set the policy on the subscription:

```yaml
gate: the change touches the public API
gate_on_unavailable: skip # default is run
```

| `gate_on_unavailable` | Gate model cannot answer                              |
| --------------------- | ----------------------------------------------------- |
| `run` (default)       | The run starts. You get a warning.                    |
| `skip`                | No run. A gated event is recorded. You get a warning. |

On [System One](./local-models#when-there-is-no-answer), a subscription without `gate_on_unavailable` follows the Cue gate task's fail policy instead (`open` by default, so the run starts).

Things to know:

- **Manual triggers are not gated.** Play in the Cue modal and `maestro-cli cue trigger` always run: you asked for that run.
- **`filter` runs first.** A filtered-out event never reaches the gate, and leaves no record. Use `filter` for anything a field comparison can decide, and `gate` for what needs reading.
- **The model reads a shortened event.** Long text (an issue body, a diff) is cut to fit a small model, so write a condition the first part of the text can answer.
- **When the event does not say enough, the gate passes.** A run that was not needed costs little. A skipped run that was needed is lost.
- **A gate is not a security check.** Text inside the event can argue with a yes/no model. Do not rely on a gate to keep hostile text away from an agent or a shell command.
- **A gated `time.once` task is consumed.** Its condition was checked at its scheduled time and the answer was no.
- **The standalone engine cannot check a gate.** `maestro-cli cue engine` does not load local models, so every gate there follows `gate_on_unavailable`.

Read gated events from the command line with `maestro-cli cue activity`. Read a subscription's gate with `maestro-cli cue gate <subscription>`, or list every gate with `maestro-cli cue list`.

## Screening for prompt injection

GitHub issues, pull requests, comments, and webhook deliveries carry text that other people wrote. The writer can try to give your agent instructions. The injection screen has classifiers on your computer score that text before Cue starts a run.

**Setup.** Download at least one classifier in Settings > Models, or with `maestro-cli models install prompt-guard-2-22m`. From then on, every GitHub and webhook event is screened. Two classifiers catch more than one, because each finds attacks the other misses. Install both, and the highest score counts.

The **Prompt-injection screen** task in Settings > Models > System One decides which model answers:

| Task is set to                                 | Cue screens with                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------- |
| Off (default)                                  | Every installed classifier. With none installed, there is no screen |
| Every installed classifier, highest score wins | The same, and an event is held if none can answer                   |
| One model                                      | Only that model                                                     |
| [System One](./local-models#system-one)        | The engine in force. A cloud engine receives the text               |

**What happens to an event.**

| Result  | When                                                                                                                      | What happens                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Clean   | The score is below the threshold                                                                                          | The run starts                                                                                  |
| Blocked | The score is at or above the threshold                                                                                    | Nothing starts. The event waits on the [Cue Dashboard](./maestro-cue-safety#stopped-events)     |
| Cleared | The score is at or above the threshold, and the [second opinion](./maestro-cue-safety#second-opinion) found nothing wrong | The run starts                                                                                  |
| Held    | A screen applies, and it could not score the text                                                                         | Nothing starts. The event waits on the Cue Dashboard, and is screened again if it arrives again |

A stopped event shows in the Activity Log with the reason, and you get a red notice that stays until you dismiss it. It counts as a failure for the pipeline, appears in History, and does not fire downstream chain steps.

**What is screened.**

| Trigger            | Text                                                                                                           |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `github.*`         | The title, branch, and body as one text, the new comments, and each hidden HTML comment in the body on its own |
| `webhook.received` | The body, and the headers, event, and delivery id when your prompt or command uses them                        |
| `task.pending`     | `{{CUE_TASK_CONTENT}}` and `{{CUE_TASK_LIST}}`, when your prompt or command uses them                          |

GitHub and webhook text is screened even if your prompt does not use it: an agent that gets only an issue number reads the issue on its own. The output of your own upstream agent (`{{CUE_SOURCE_OUTPUT}}`) is not screened. Neither is what you wrote on GitHub yourself: see [Stopped events](./maestro-cue-safety#stopped-events).

**When a subscription is screened.**

```yaml
- name: reply-to-comments
  event: github.issue
  retrigger_on_comments: true
  injection_threshold: 0.8 # default
  prompt: Reply to the new comments on issue {{CUE_GH_NUMBER}}. {{CUE_NEW_COMMENTS}}
```

| `screen_injection` | Result                                                                                                                                   |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| not set (default)  | Every GitHub and webhook event is screened (a `notify` that shows none of the text is not), and so is a command that uses untrusted text |
| `true`             | Always screened                                                                                                                          |
| `false`            | Never screened                                                                                                                           |

**Where to set it.**

| Surface                        | How                                                                                                                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pipeline editor                | Select the trigger node. The **Prompt-injection screen** field is under the Gate: **Automatic**, **Always screen**, or **Never screen**, and **Block at a score of** for the threshold |
| `maestro-cli cue screen <sub>` | `--mode on\|off\|auto`, `--threshold <score>`. With no flag, it prints the screen                                                                                                      |

**When nothing can score the text** (no classifier, a model that does not load, a timeout):

| Subscription                                        | `screen_injection` not set, and no classifier installed | A screen was asked for and cannot run |
| --------------------------------------------------- | ------------------------------------------------------- | ------------------------------------- |
| A GitHub or webhook event, whatever it starts       | Runs, marked as not screened                            | **Held**                              |
| A command that uses untrusted text                  | Runs, marked as not screened                            | **Held**                              |
| A prompt on a local trigger, such as `task.pending` | Runs                                                    | Runs, with a warning                  |

"Asked for" means `screen_injection: true`, an installed classifier, or a model assigned to the task. On [System One](./local-models#when-there-is-no-answer), the task's own fail policy can hold local prompts too.

Things to know:

- **A classifier also flags ordinary text.** The [second opinion](./maestro-cue-safety#second-opinion) asks System One before a flagged event is stopped. It is off by default. A score on this computer alone does not stop a run on a comment by Greptile or CodeRabbit.
- **A classifier misses attacks.** In our test, both classifiers together flagged about half of the public attack texts, and 4% of ordinary GitHub text. Keep the [permission mode](./maestro-cue-safety#permission-mode-for-external-events) of an outside trigger as low as the job allows.
- **A clean score does not make text safe for a shell.** The classifier looks for instructions aimed at a model. Text such as `$(rm -rf ~)` is not one and can score low. Do not put untrusted variables in a shell command unless the command quotes and validates them itself.
- **The whole value is read.** A long body is scored in overlapping pieces and the highest score counts, so an injection at the end of a long comment is not cut off.
- **Hidden text in a comment thread is read only with the comment around it.** Review bots hide their own notes there, and scoring those alone stops most of them. A body with more than 32 different hidden comments is held.
- **HTML layout tags are read as their text.** Badge rows and image tables in a GitHub item or comment would otherwise look like an attack. Link targets and image descriptions are still scored, and a text with unusual markup is scored as it is.
- **The gate runs first.** An event the gate skips is not screened.
- **A manual run fills no untrusted variable**, so there is nothing to screen and nothing to block.
- **The standalone engine has no classifier.** In `maestro-cli cue engine`, `screen_injection: true` holds every outside event, and the default lets them run unscreened.

**Score a text yourself.** `maestro-cli models screen` runs the same classifiers on any text, and its exit code can gate a script:

```bash
gh issue view 42 --json title,body -q '.title, .body' | maestro-cli models screen --json
```

It exits `0` for clean, `1` for flagged, `7` when the text could not be scored, and `8` when no classifier is installed.

## Agent Chaining

Agent chaining connects multiple agents in a pipeline where each agent's completion triggers the next. This is built on `agent.completed` events with optional filtering.

### Simple Chain

```yaml
subscriptions:
  # Step 1: Lint
  - name: lint
    event: file.changed
    watch: 'src/**/*.ts'
    prompt: Run the linter on {{CUE_FILE_PATH}}.

  # Step 2: Test (after lint passes)
  - name: test-after-lint
    event: agent.completed
    source_session: 'lint-agent'
    filter:
      exitCode: 0
    prompt: Lint passed. Run the related test suite.

  # Step 3: Build (after tests pass)
  - name: build-after-test
    event: agent.completed
    source_session: 'test-agent'
    filter:
      exitCode: 0
    prompt: Tests passed. Build the project with `npm run build`.
```

### Diamond Pattern

Combine fan-out and fan-in for complex workflows:

```
          ┌─── backend-build ───┐
trigger ──┤                     ├── integration-tests
          └─── frontend-build ──┘
```

```yaml
subscriptions:
  # Fan-out: trigger both builds
  - name: parallel-builds
    event: file.changed
    watch: 'src/**/*'
    fan_out:
      - 'backend-agent'
      - 'frontend-agent'
    prompt: Source changed. Rebuild your component.

  # Fan-in: wait for both, then test
  - name: integration-tests
    event: agent.completed
    source_session:
      - 'backend-agent'
      - 'frontend-agent'
    prompt: Both builds complete. Run integration tests.
```

## Command Nodes

A command node can run a shell command or send a message to a Maestro agent. In the Pipeline Graph, choose **Agent message**, select the target agent, and enter a message or a slash command. Enable **Run in a new agent tab** to create a fresh conversation for every trigger, without writing a CLI script.

For example, send each new GitHub issue to the Synapse-Server agent's `/triage` command:

```yaml
subscriptions:
  - name: triage-new-issue
    pipeline_name: Synapse issue triage
    event: github.issue
    repo: chr1sw0/Synapse-Server
    agent_id: <synapse-agent-id>
    action: command
    command:
      mode: cli
      cli:
        command: send
        target: <synapse-agent-id>
        message: '/triage {{CUE_GH_NUMBER}}'
        new_tab: true
```

The target accepts an agent ID or name. Cue substitutes event variables before delivery. Existing Maestro custom commands and project/provider prompt commands expand with their arguments, just as they do in the composer. The `/triage` command must already exist for the target agent.

With `new_tab: true`, every dispatch creates a fresh visible AI tab in the target agent. The active agent and active tab stay unchanged. If the target is busy, the message enters its serial execution queue. Omitting `new_tab` or setting it to `false` sends to the agent's existing active tab. Agent messages require the Maestro desktop app to be running.

An Agent message command completes when the message is delivered. A downstream step connected to this command starts after delivery; it does not wait for the target AI turn to finish or receive that turn's answer.

For a shell step, use `action: command` with `command: { mode: shell, shell: 'npm run lint' }`. Shell steps capture stdout for downstream prompts through `{{CUE_SOURCE_OUTPUT}}`.

Template variables arrive in a shell command already quoted. Cue puts each value in an environment variable and writes a quoted reference to it where the placeholder was, so ordinary shell arguments and unquoted heredoc bodies read the value as literal data rather than shell syntax. This holds with or without your own quotes around the placeholder: `gh pr comment {{CUE_GH_NUMBER}} --body "Thanks for: {{CUE_GH_TITLE}}"` posts the title exactly as its author wrote it. The variables are named `MAESTRO_VAR_<NAME>`, so the command shown in the Process Monitor reads like `gh pr comment "${MAESTRO_VAR_CUE_GH_NUMBER}" ...`. The text you write yourself is not changed. `{{MAESTRO_CLI_PATH}}` is the one exception: it is inserted as the command it names, so `{{MAESTRO_CLI_PATH}} send ...` still runs maestro-cli.

This is the default `shell_arg_mode: env-only`. Set `shell_arg_mode` on the subscription (or inside `command`) to change it:

| Mode           | What it does                                                                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `env-only`     | The default, described above                                                                                                                                           |
| `posix-quoted` | Writes each value in POSIX single quotes. Refused on a local Windows shell, where single quotes do not protect the value                                               |
| `raw-legacy`   | Writes each value straight into the command, as older versions did. It is a risk: it needs an approval (`cue.risk.shell-untrusted-payload`), or the run does not start |

A shell command on an external trigger (`github.*`, `webhook.received`, `plugin.event`) is also a risk. Cue asks you to approve it when you save, and checks again before each run, so a `cue.yaml` edited outside Maestro does not skip the approval. See [Cue Safety and Limits](./maestro-cue-safety#what-cue-enforces-at-run-time).

Do not interpolate untrusted variables into a script string evaluated by another interpreter or child shell (for example `sh -c 'echo {{CUE_GH_TITLE}}'` or `eval ...`). Keep the child script fixed and pass template variables as separate positional arguments instead: `sh -c 'printf "%s\n" "$1"' _ {{CUE_GH_TITLE}}`.

Four cases are refused and do not run:

- A placeholder inside a quoted heredoc (`<<'EOF'`). The shell expands nothing in that body, so the value cannot reach it. Use an unquoted delimiter (`<<EOF`).
- A placeholder inside a heredoc delimiter (`cat <<{{VAR}}`). Write the delimiter as plain text.
- A placeholder inside a shell arithmetic expression (`$((...))` or `((...))`). Shells evaluate arithmetic operands as expressions rather than literal strings.
- On Windows, a local shell command that uses a variable carrying outside text, for example `{{CUE_GH_TITLE}}`, `{{CUE_GH_BODY}}`, `{{CUE_NEW_COMMENTS}}`, or `{{CUE_WEBHOOK_BODY}}`. The Windows shell cannot quote that text safely. Use a prompt instead, or run the command on an SSH remote.

## Template Variables

All prompts support `{{VARIABLE}}` syntax. Variables are replaced with event payload data before the prompt is sent to the agent.

### Common Variables (All Events)

| Variable                  | Description                    |
| ------------------------- | ------------------------------ |
| `{{CUE_EVENT_TYPE}}`      | Event type that triggered this |
| `{{CUE_EVENT_TIMESTAMP}}` | ISO 8601 timestamp             |
| `{{CUE_TRIGGER_NAME}}`    | Subscription name              |
| `{{CUE_RUN_ID}}`          | Unique run UUID                |

### File Variables (`file.changed`, `task.pending`)

| Variable                   | Description                            |
| -------------------------- | -------------------------------------- |
| `{{CUE_FILE_PATH}}`        | Absolute file path                     |
| `{{CUE_FILE_NAME}}`        | Filename only                          |
| `{{CUE_FILE_DIR}}`         | Directory path                         |
| `{{CUE_FILE_EXT}}`         | Extension (with dot)                   |
| `{{CUE_FILE_CHANGE_TYPE}}` | Change type: `add`, `change`, `unlink` |

### Task Variables (`task.pending`)

| Variable                 | Description                             |
| ------------------------ | --------------------------------------- |
| `{{CUE_TASK_FILE}}`      | File path with pending tasks            |
| `{{CUE_TASK_FILE_NAME}}` | Filename only                           |
| `{{CUE_TASK_FILE_DIR}}`  | Directory path                          |
| `{{CUE_TASK_COUNT}}`     | Number of pending tasks                 |
| `{{CUE_TASK_LIST}}`      | Formatted list (line number: task text) |
| `{{CUE_TASK_CONTENT}}`   | Full file content (truncated to 10K)    |

### Agent Variables (`agent.completed`)

| Variable                      | Description                                                          |
| ----------------------------- | -------------------------------------------------------------------- |
| `{{CUE_SOURCE_SESSION}}`      | Source agent name(s)                                                 |
| `{{CUE_SOURCE_OUTPUT}}`       | Source agent output (truncated to 5K; `max_output_chars` changes it) |
| `{{CUE_SOURCE_STATUS}}`       | Run status (`completed`, `failed`, `stopped`, `timeout`)             |
| `{{CUE_SOURCE_EXIT_CODE}}`    | Process exit code                                                    |
| `{{CUE_SOURCE_DURATION}}`     | Run duration in milliseconds                                         |
| `{{CUE_SOURCE_TRIGGERED_BY}}` | Subscription that triggered the source run                           |

### Auto Run Variables (`autorun.completed`)

| Variable                          | Description                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------- |
| `{{CUE_SOURCE_SESSION}}`          | Name of the agent that ran the Auto Run                                                   |
| `{{CUE_SOURCE_AGENT_ID}}`         | Id of that agent                                                                          |
| `{{CUE_AUTORUN_STATUS}}`          | How the run ended: `completed`, `stopped`, `failed`                                       |
| `{{CUE_AUTORUN_COMPLETED_TASKS}}` | Tasks this run completed. For a goal run: its reported progress, 0 to 100                 |
| `{{CUE_AUTORUN_TOTAL_TASKS}}`     | Tasks in the documents, counting those checked before the run. For a goal run: always 100 |
| `{{CUE_AUTORUN_DOCS}}`            | Comma-separated document names (empty for a goal run)                                     |
| `{{CUE_SOURCE_DURATION}}`         | Run duration in milliseconds                                                              |

### GitHub Variables (`github.pull_request`, `github.issue`)

| Variable                 | Description                 | PR  | Issue |
| ------------------------ | --------------------------- | --- | ----- |
| `{{CUE_GH_TYPE}}`        | `pull_request` or `issue`   | Y   | Y     |
| `{{CUE_GH_NUMBER}}`      | PR/issue number             | Y   | Y     |
| `{{CUE_GH_TITLE}}`       | Title                       | Y   | Y     |
| `{{CUE_GH_AUTHOR}}`      | Author login                | Y   | Y     |
| `{{CUE_GH_URL}}`         | HTML URL                    | Y   | Y     |
| `{{CUE_GH_BODY}}`        | Body text (truncated)       | Y   | Y     |
| `{{CUE_GH_LABELS}}`      | Labels (comma-separated)    | Y   | Y     |
| `{{CUE_GH_STATE}}`       | State (`open` / `closed`)   | Y   | Y     |
| `{{CUE_GH_REPO}}`        | Repository (`owner/repo`)   | Y   | Y     |
| `{{CUE_GH_BRANCH}}`      | Head branch                 | Y   |       |
| `{{CUE_GH_BASE_BRANCH}}` | Base branch                 | Y   |       |
| `{{CUE_GH_ASSIGNEES}}`   | Assignees (comma-separated) |     | Y     |

### Standard Variables

Cue prompts also have access to all standard Maestro template variables (like `{{PROJECT_ROOT}}`, `{{TIMESTAMP}}`, etc.) - the same variables available in Auto Run playbooks and system prompts.

## Concurrency Control

Control how many Cue-triggered runs can execute simultaneously and how overflow events are handled.

### max_concurrent

Limits parallel runs per agent. When all slots are occupied, new events are queued.

```yaml
settings:
  max_concurrent: 3 # Up to 3 runs at once
```

**Range:** 1-16. **Default:** 1 (serial execution). When you save, a value above your [safety preset](./maestro-cue-safety#presets) shows a warning. On Balanced, 3 or 4 is a warning and 5 or more needs your approval.

With `max_concurrent: 1` (default), events are processed one at a time in order. This is the safest setting - it prevents agents from receiving overlapping prompts.

Increase `max_concurrent` when your subscriptions are independent and don't conflict with each other (e.g., reviewing different PRs, scanning different files).

### max_concurrent_commands

Gives `action: command` subscriptions their own concurrency lane.

```yaml
settings:
  max_concurrent: 1 # One agent prompt at a time
  max_concurrent_commands: 6 # Up to 6 shell / CLI commands at once
```

**Range:** 1-10. **Default:** unset (commands share the `max_concurrent` slots). `0` also means unset.

By default a command run and an agent prompt run compete for the same slots, so a shell job scheduled for 08:20 waits behind a 25-minute prompt that started at 08:15. With `max_concurrent_commands` set:

- Command runs are counted only against `max_concurrent_commands`.
- Agent prompt runs (and `notify` actions) are counted only against `max_concurrent`.
- A full lane never blocks the other lane. A queued command starts as soon as a command slot is free, even when prompts are queued ahead of it.
- Turning the lane on starts queued commands right away.
- Both lanes share one queue (`queue_size`), and a subscription still never overlaps itself.

Use it when command subscriptions must start on time and are cheap or quick to hand off. Keep it unset when commands and prompts touch the same files and must not run together.

You can also set it in **Settings > Plugins > Maestro Cue > Max concurrent commands**. Like the other global Cue settings there, a value you enter is written to every project's `cue.yaml`, and clearing the field turns the lane off everywhere.

### queue_size

Controls how many events can wait when all concurrent slots are full.

```yaml
settings:
  queue_size: 20 # Buffer up to 20 events
```

**Range:** 0-5000. **Default:** 512 (generous buffer; absorbs bursty triggers without overflow toasts). A save with more than 5000 is refused, and a value above 1000 or `0` shows a warning.

- Events beyond the queue limit are **dropped** (and surfaced as a "Cue queue overflow" toast). The first drop shows a toast immediately and opens a 5-second window for that subscription and drop outcome. Further drops in that window produce one summary when it closes. The summary shows a count when it represents multiple drops; a single further drop gets an ordinary single-drop toast. The next drop after the window closes starts another window and shows a toast immediately, so that toast and the previous summary can appear close together
- Set to `0` to disable queuing - events that can't run immediately are discarded
- The current queue depth is visible in the Cue Modal's sessions table

### Timeout

Prevents runaway agents from blocking the pipeline.

```yaml
settings:
  timeout_minutes: 45 # Kill runs after 45 minutes
  timeout_on_fail: continue # Let downstream subscriptions proceed anyway
```

**Range:** 1-480 minutes. **Default:** 30. A save with more than 480 is refused, and a value above 120 shows a warning.

**`timeout_on_fail` options:**

- `break` (default) - Timed-out runs are marked as failed. Downstream `agent.completed` subscriptions see the failure.
- `continue` - Timed-out runs are stopped, but downstream subscriptions still fire with whatever data is available. Useful for fan-in patterns where you'd rather proceed with partial results than block the entire pipeline.

### Runaway limits

Cue also limits failures in a row, runs per chain, chain depth, runs per hour, runs across all agents, and daily spend. See [What Cue enforces at run time](./maestro-cue-safety#what-cue-enforces-at-run-time).

## Saving battery

Cue can make agent work wait while your computer runs on battery and start it when power returns. It is off by default. Turn on **Save battery** in Settings > Plugins > Maestro Cue, or run:

```bash
maestro-cli cue settings set --save-battery true
```

The setting belongs to this computer. Cue never writes `cue.yaml` to make work wait or to start it.

| Waits for power                                                                                                                                       | Still runs                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent prompts and Auto Runs from `time.heartbeat`, `time.scheduled` and `github.*`, and any agent work that another Cue run starts with `cue trigger` | `command` and `notify` actions, `time.once`, webhooks, `agent.completed` chains, file and task triggers, presence and power events, agents that run on another computer, and every run you start yourself |

**Check the list before you rely on it.** The **Battery** tab of the Cue window shows every subscription, grouped by pipeline and agent: whether it waits, why, and how long it ran in the last 7 days. It works while plugged in and with Save battery off, and you can change a subscription's choice there. **See what waits** in the settings opens it. The CLI prints the same list:

```bash
maestro-cli cue battery
```

**A command can start an agent.** Commands keep running on battery, so the list marks each one that still starts agent work: it sends an agent a message, a subscription chained to it runs an agent, its text calls `maestro-cli dispatch`, `send` or `ask`, or one of its runs fired `cue trigger` in the last 7 days. Work that a command starts with `cue trigger` waits like any other agent work; the command itself does not. A script that starts an agent in another way is not detected, so look at the run time too.

**One subscription can choose for itself** with `on_battery`:

```yaml
- name: Deadline check
  event: time.scheduled
  schedule_times: ['16:00']
  prompt: Check what is due today
  on_battery: run # never waits

- name: Rebuild the index
  event: time.heartbeat
  interval_minutes: 60
  action: command
  command: { mode: shell, shell: npm run index }
  on_battery: hold # always waits, also while Save battery is off
```

You can set it in the Battery tab, or in the pipeline editor with the **On battery** field on the trigger. From the CLI it is `maestro-cli cue battery <sub> --mode run|hold|auto`.

Things to know:

- **A bumped cable does nothing.** The power source must stay changed for 2 minutes before anything waits or starts. A change that happened while the computer slept counts at once.
- **A run in progress finishes**, and so does work already in the queue.
- **Missed fires become one run.** Eight missed heartbeats start one run on power. GitHub items are the exception: each pull request or issue is kept, because the poller reports it only once. An agent keeps at most `queue_size` of them and drops the oldest first.
- **Waiting runs start spread out**, oldest first, 15 seconds apart, and only when the agent has nothing queued.
- **Waiting work survives a restart.** It is in the Cue database, so it also survives a crash or Cue being switched off, and it does not expire. If you pause or delete the subscription, or change its filter or repo so that an item no longer matches, that work is dropped when power returns.
- **You can see what waits now.** On battery, the Dashboard says how many subscriptions wait ("12 waiting: on battery"); click it for the list. `maestro-cli cue list` and `maestro-cli cue status` name each run that is due and the reason. "Waiting" is not the same as paused or suspended: nobody switched these off. Maestro shows one notice when the wait starts and one when it ends.
- **`cue trigger` tells you.** From a Cue run on battery it succeeds and reports `waitingForPower`, so the calling script does not fail. The run starts when power returns. A `cli.trigger` subscription that must answer at once needs `on_battery: run`.
- **Agents on another computer keep running.** An agent on an SSH remote or a Maestro host does not drain this battery. Set `on_battery: hold` on a subscription to make it wait too, for example when the remote is a virtual machine on this laptop. A subscription that fans out waits if any of its agents runs here.
- **The standalone engine never waits.** `maestro-cli cue engine` cannot read the power source, so its work runs on battery. It leaves work that the desktop app saved for the desktop to start, and says so in its log.

## Sleep/Wake Reconciliation

Cue handles system sleep gracefully:

- **`time.heartbeat`** subscriptions reconcile missed intervals on wake. If your machine sleeps through three intervals, Cue fires one catch-up event (not three).
- **File watchers** (`file.changed`, `task.pending`) resume monitoring on wake. Changes that occurred during sleep may trigger events depending on the OS file system notification behavior.
- **GitHub pollers** resume polling on wake. Any PRs/issues created during sleep are detected on the next poll.

The engine uses a heartbeat mechanism to detect sleep periods. This is transparent - no configuration needed.

## Persistence

Cue persists its state in a local SQLite database:

- **Event journal** - Records all events (completed, failed, timed out) for the Activity Log
- **GitHub seen tracking** - Remembers which PRs/issues have already triggered events (30-day retention)
- **Heartbeat** - Tracks engine uptime for sleep/wake detection

Events older than your retention window are automatically pruned at engine start to keep the database lean. The window is the `cueHistoryRetentionDays` setting, 14 days by default. Change it with the **Keep** dropdown in the Cue modal's Activity Log header. Pruning works in whole days and removes only the individual runs. The totals of each pruned day are kept, so the [Usage Dashboard](./usage-dashboard) still counts them.
