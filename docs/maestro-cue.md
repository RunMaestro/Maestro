---
title: Cue Overview
description: Event-driven automation that triggers agent prompts in response to file changes, timers, agent completions, GitHub activity, and pending tasks.
icon: bolt
---

Maestro Cue is an event-driven automation engine that watches for things happening in your projects and automatically sends prompts to your agents in response. Instead of manually kicking off tasks, you define **subscriptions** - trigger-prompt pairings - in a YAML file, and Cue handles the rest.

<Note>
Maestro Cue is an **Encore Feature** and is on by default. Turn it off in **Settings > Plugins** to hide the shortcut and modal and stop the automation engine.
The Settings tab is called **Plugins** in v0.18.x and later. On **v0.17.4** and earlier it is called **Encore Features**.
</Note>

## What Can Cue Do?

A few examples of what you can automate with Cue:

- **Run linting whenever TypeScript files change** - watch `src/**/*.ts` and prompt an agent to lint on every save
- **Generate a morning standup** - schedule at 9:00 AM on weekdays to scan recent git activity and draft a report
- **Chain agents together** - when your build agent finishes, automatically trigger a test agent, then a deploy agent
- **Triage new GitHub PRs** - poll for new pull requests and prompt an agent to review the diff
- **Track TODO progress** - scan markdown files for unchecked tasks and prompt an agent to work on the next one
- **Fan out deployments** - when a build completes, trigger multiple deploy agents simultaneously
- **Trigger from the CLI** - run `maestro-cli cue trigger` to fire a subscription on demand from scripts, CI/CD, or other agents

## Turning Cue On and Off

Cue is on out of the box. Maestro automatically scans all your active agents for `.maestro/cue.yaml` files in their project roots, and the Cue engine starts as soon as it finds one - no restart required. An agent with no `.maestro/cue.yaml` runs nothing.

To turn Cue off entirely:

1. Open **Settings** (`Cmd+,` / `Ctrl+,`)
2. Navigate to the **Plugins** tab
3. Toggle **Maestro Cue** off

## Quick Start

Create a file called `.maestro/cue.yaml` in your project (inside the `.maestro/` directory at the project root):

```yaml
subscriptions:
  - name: lint-on-save
    event: file.changed
    watch: 'src/**/*.ts'
    prompt: |
      The file {{CUE_FILE_PATH}} was just modified.
      Please run the linter and fix any issues.
```

That's it. Whenever a `.ts` file in `src/` changes, Cue sends that prompt to the agent with the file path filled in automatically.

## The Cue Modal

Open the Cue modal to monitor and manage all automation activity.

**Keyboard shortcut:**

- macOS: `Option+Q`
- Windows/Linux: `Alt+Q`

**From Quick Actions:**

- Press `Cmd+K` / `Ctrl+K` and search for "Maestro Cue"

The modal has eight tabs - **Dashboard**, **Scheduled Tasks**, **Pipeline Graph**, **Pipeline List**, **Activity Log**, **Battery**, **Backup**, and **Safety** - plus a **Help** button and an **Enabled** master toggle in the header that starts and stops the engine globally. Press `Cmd+Shift+[` / `Cmd+Shift+]` (`Ctrl+Shift+[` / `Ctrl+Shift+]`) to move to the previous or next tab. The modal opens on the tab you used last.

**From an agent:** ask any Maestro agent to open it and it will run `maestro-cli open cue`, optionally on a tab (`maestro-cli open cue --tab scheduled`, `--tab safety`). See [Opening a surface from the CLI](./cli-reference#maestro-cli-open).

The **Safety** tab shows runs that wait for your approval, quarantined GitHub and webhook items, the overrides in effect, and the limits Cue keeps to. Open it directly with `Opt+Cmd+Shift+S` (`Alt+Ctrl+Shift+S`). See [Cue Safety and Limits](./maestro-cue-safety).

## Dashboard

The Dashboard tab answers one question: is anything wrong right now?

![Cue Dashboard with the run chart, the items that need attention, and the active runs](./screenshots/cue-dashboard.png)

| Section             | Description                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Stat strip**      | Pipelines, agents, runs in the last 24 hours, running now, queued, and how many subscriptions failed their last run or keep failing |
| **When it runs**    | Runs per hour for the last 24 hours, then the next 8 hours. Click an hour to list its runs                                          |
| **Needs attention** | Pipelines that are failing, late, never fired, or switched off. Click a row to see which ones                                       |
| **Active Runs**     | Runs in progress, each with a stop control, and **Stop All** for everything                                                         |

The actions for one agent are on the **Pipeline List** tab. Group the list **By agent**, and each agent's header has four:

- **Run Now** - Run every enabled subscription of that agent now, without waiting for its events. Subscriptions in the same pipeline with the same trigger run as a group. To run one subscription and its group, use `maestro-cli cue trigger <name>`.
- **Edit YAML** - Open the inline YAML editor for that agent.
- **Graph** - Jump to the Pipeline Graph tab, scoped to that agent.
- **Remove** (trash icon) - Delete the `cue.yaml` in that agent's project. Agents that share the project share this file, so their subscriptions go too. This also deletes the prompt files in `.maestro/prompts/`. Subscriptions that belong to another Maestro install are kept, with the prompt files they use.

**Active Runs** lists every run in progress. Each row shows what the agent last said it was doing, and how long the run has gone against the median of its recent completed runs. The bar turns to the warning color past that usual time. It is a pace, not a percent done. Expand a row for one of three views:

- **Story** - Each statement the agent made, with its tool calls folded underneath. The current one is open.
- **Log** - The live output, one row per event.
- **Raw** - The live output exactly as printed.

Shell commands report only their output, so they open on **Log**. From a terminal, `maestro-cli cue run list` and `maestro-cli cue run show <run-id>` report the same.

An agent "owns" a pipeline in either of two senses, and both count for
**Graph**:

- It appears in the pipeline, as an agent node bound to it or as a command node
  that runs in its project root.
- The pipeline is declared in that agent's own `cue.yaml`, even when nothing in
  the pipeline points back at the agent. A fan-out that only dispatches to other
  agents is the usual case, as is an `action: command` pipeline that is nothing
  but a trigger and a shell step.

**Graph** then does one of three things:

| The agent owns... | What you get                                                                                           |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| One pipeline      | That pipeline, selected and fitted                                                                     |
| Several           | The All Pipelines view narrowed to just that agent's, with the selector naming the agent and the count |
| None              | The unfiltered All Pipelines view                                                                      |

Click the `x` beside the selector, or pick **All Pipelines** from it, to widen
back out to every pipeline. Opening one of the agent's pipelines keeps a back
button to the agent's view; picking a pipeline that is not the agent's drops the
scope. The scope only changes what the canvas draws - it never edits a pipeline,
and the narrowed view is read-only like All Pipelines.

Only one Cue engine runs per data directory. When another Maestro window or a [standalone engine](./maestro-cue-server) already runs Cue on the same data directory, this window does not start a second engine. The Dashboard shows a banner with the reason, and the **Enabled** switch stays on. This window takes over on its own when the other process stops. `maestro-cli cue status` reports the same state (`running`, `stopped`, or `blocked` with the reason), and `maestro-cli cue list` prints the reason as a warning.

## Scheduled Tasks

The Scheduled Tasks tab is the clock-driven slice of Cue in one list: every task that fires at a time rather than in response to a file change, a PR, or another agent. Three kinds live here:

| Kind             | YAML event       | Fires                                                     |
| ---------------- | ---------------- | --------------------------------------------------------- |
| **Once**         | `time.once`      | A single time, then the task removes itself from the YAML |
| **At set times** | `time.scheduled` | At chosen `HH:MM` times, optionally only on chosen days   |
| **Interval**     | `time.heartbeat` | Every N minutes                                           |

Each row shows the task label, the subscription name and its pipeline, the agent that runs it, its schedule, and a countdown to the next fire. The pipeline is omitted when it just repeats the agent name. A paused task is dimmed and marked `paused`.

**Sorting.** Click any column header to sort by it; click the active header again to reverse it. Switching columns starts that column in its own natural order rather than inheriting the previous one. The default is **Next**, soonest first. Tasks with no projected next fire (a repeating interval, whose phase lives in engine run state rather than in the YAML) always sort last, in both directions. **Schedule** groups by recurrence first (one-offs, then set times, then intervals) and orders within each group by when it actually fires.

**Filtering.** Two filters, and they stack:

- The **text box** narrows the list as you type. The task label, subscription name, and agent are matched fuzzily, so `wspr` finds "Wispr Sync". The pipeline, schedule text, and action are matched as plain substrings, so `18:00` or `command` pull up exactly what you would expect.
- The **All / Once / At set times / Interval** buttons narrow by recurrence, which is the fast way to separate one-off reminders from standing jobs.

A live count shows how many of the total are showing whenever either filter is narrowing the list, and `Esc` clears the text filter before it closes the modal.

**Reading the schedule.** Day sets are written as compactly as they can be read: all seven days is `Every day`, Monday through Friday is `Weekdays`, Saturday and Sunday is `Weekends`, and anything else uses one- or two-letter days (`M`, `T`, `W`, `Th`, `F`, `Sa`, `Su`) with runs of three or more collapsed into a range. So `06:05 · Every day`, `15:30 · Weekdays`, `08:00 · Su`, `09:00 · M-W, Sa`. A one-off shows its fire time in your own timezone rather than the UTC timestamp stored in the YAML. The icon at the left of the cell is the recurrence, matching the filter buttons above.

Three buttons per row:

- **Pause / Resume** - Flips `enabled` in the YAML. The task stays on disk, it just stops firing. Use this instead of deleting a task you will want back.
- **Edit** - Change when the task fires, its prompt, its notification, or its label. The agent and the recurrence kind are fixed once a task exists: both are identity on disk, so switching either means cancelling and creating a new task.
- **Cancel** - Deletes the task from the agent's `cue.yaml`. This asks for confirmation and cannot be undone.

**New Task** opens a form: pick the agent, pick how it repeats, set the time (a one-shot offers `15m` / `1h` / `4h` / `1d` quick picks), and give it a prompt, a toast notification, or both. A notification can be made sticky so it waits for you to dismiss it.

Tasks created here and tasks created with `maestro-cli cue schedule` are the same objects in the same file - both surfaces read and write through one module, so the list is always the whole truth. That also means an agent can schedule work for you and you can see, re-time, or cancel it here:

```bash
maestro-cli cue schedule --in 20m --agent "Cyber Stocks" --prompt "Check the deploy status."
maestro-cli cue schedule --daily-at 09:00 --days mon,tue,wed,thu,fri --agent Pedsidian --prompt "Draft the standup notes."
maestro-cli cue schedule --list
```

## Pipeline Graph

The Pipeline Graph tab visualizes your Cue subscriptions as a node graph - triggers on the left, agents on the right, with edges showing how events flow through your automation.

![All Pipelines](./screenshots/cue-pipelines.png)

Each pipeline is color-coded and labeled. Trigger nodes show the event type and configuration (glob patterns, schedule times, etc.), while agent nodes show the provider type. Pipelines from all agents are displayed together so you can see cross-agent relationships at a glance.

A connection is marked **Paused** when its subscription is switched off (`enabled: false`), and **Auto Run** when it starts an Auto Run instead of sending a prompt. Hover over the Auto Run mark to see its documents. The graph shows both but does not edit them.

In the **All Pipelines** view, pipelines are grouped by the agent that owns them, with a labeled box around each agent's group. A pipeline can involve several agents but sits in only one place on the map: its home is the agent whose `cue.yaml` declares it (or, for an unsaved pipeline, its first agent).

### Picking What to Show

The selector in the top bar is one filterable list with two sections. Type to narrow both at once:

- **Pipelines** - opens that one pipeline for editing.
- **Agents** - narrows All Pipelines to every pipeline that agent belongs to, including ones that live in another agent's group. The narrowed view packs those pipelines together, in the same grouping and order they have in All Pipelines, so nothing floats in empty space where the hidden pipelines were.

Press <kbd>Enter</kbd> to take the first match, <kbd>Esc</kbd> once to clear the filter and again to close the list.

A pipeline can contain **multiple trigger lines** - for example, a daily scan and a weekly review grouped under a single "Monitoring" pipeline. Use the `# Pipeline:` comment and `-chain-N` naming convention in your YAML to group subscriptions. See [Pipelines](./maestro-cue-configuration#pipelines) in the Configuration Reference for details.

### Inspecting a Pipeline

Pick a pipeline from the selector in the top bar, or click its name in the legend, to drill into a single pipeline. The **Triggers** drawer (left) and **Agents** drawer (right) toggle from the toolbar and show full configuration details. Selecting a node reveals its details inline at the bottom - including the prompt text for an agent node.

![Pipeline Detail](./screenshots/cue-pipeline.png)

The Triggers drawer lists all event types with their configurations (filter patterns, poll intervals, etc.). The Agents drawer shows all available agents by Left Bar group, and marks the ones that are already on the canvas.

Use the **Switch to Agent** link to jump directly to that agent's workspace.

Two layout buttons in the top-right corner clean up a messy canvas. Both snap nodes onto left-to-right columns by data-flow depth:

- **Tidy** keeps each column's current top-to-bottom order, so it only aligns what you already have and leaves any crossing edges as-is.
- **Arrange** additionally reorders nodes within each column to untangle crossing edges. Reach for it after importing a pipeline or whenever the wiring looks tangled.

In the **All Pipelines** view there are no edges between pipeline cards to cross, so only **Arrange** appears there: it groups the cards by agent and packs each group, then the groups, into a balanced grid. An agent-narrowed view is laid out on the fly and never saved, so it shows neither button and nothing done there changes the All Pipelines layout. Either button previews as a confirmation first, and the result can be undone with **Discard** before you save.

### Sending a Slash Command to a New Agent Tab

Add a command node, choose **Agent message**, and select the target agent. Enter the message or slash command, for example `/triage {{CUE_GH_NUMBER}}`, then enable **Run in a new agent tab** and connect the trigger. Every dispatch creates a fresh AI tab in that agent without changing your current view. Existing custom and project/provider prompt commands expand with their arguments as they do in the composer; the command must already exist for the target agent.

The desktop app must be running. The command node completes when the message is delivered, so a downstream node starts after delivery rather than waiting for the AI's answer. See [Command Nodes](./maestro-cue-advanced#command-nodes) for the YAML equivalent.

## Pipeline List

The Pipeline List tab is the same pipelines read as text rather than drawn as a graph. Once you have more than a handful, a canvas is good at showing how one pipeline is wired and bad at answering "what do all of these do, and is anything broken?" That is what this tab is for.

Each row collapses to a one-line overview:

- **What it does** - a small pipeline shows its literal flow: `Scheduled (09:00) → rc → Maestro`, following the edges rather than the order nodes happen to sit in the file. A pipeline with many triggers or steps shows counts instead: `39 triggers (Scheduled, File Change) → 39 agents`. That is not just brevity - a pipeline like that is usually 39 _independent_ chains grouped under one name, so chaining their names with arrows would describe a sequence that does not exist.
- **How it is doing** - a health badge, the outcome and age of the last run, how many recent runs there were and how many of those failed, and the number of steps.
- **What is wrong** - any configuration problems, spelled out verbatim (a trigger with no schedule, an agent with no prompt, a node pointing at an agent that no longer exists). These stay visible while collapsed; a broken pipeline should not need a click to admit it.

Click a row (or focus it and press `Enter` / `Space`) to expand it into two columns: every **Trigger** with its configuration and underlying subscription name, and every **Step** with its agent name or command body. Several rows can be open at once, which is the point - expanding two pipelines side by side is the usual reason to expand at all.

**Prompts.** Each step shows the prompt it receives on one clipped line beneath its name, and hovering reveals the full text with its original line breaks. This is usually the only thing that tells two steps apart: a fan-out pipeline renders the same agent name six times, and the prompt is what says which of the six does what. The inline line is clipped by the column width rather than cut to a fixed word count, so a wider window simply shows more of it. A step fed by several different prompts (an agent wired to more than one trigger) carries an `×N` badge, and the hover card says how many others there are.

Prompts are searchable, so `unusual volume` finds the pipeline containing that instruction even when every agent in it shares a name. Prompts written with `prompt_file` show their resolved file contents, not the filename.

The prompt appears on the step rather than the trigger on purpose: a trigger's outgoing edge and its target's incoming edge are the same edge, so showing it in both columns would print everything twice, and a fan-out trigger has one prompt per target rather than one of its own.

Health is derived, not stored. The badge is one of:

| Badge               | Meaning                                                                          |
| ------------------- | -------------------------------------------------------------------------------- |
| **Running**         | A run for this pipeline is in flight right now                                   |
| **Needs attention** | The configuration is broken, or a node references an agent that no longer exists |
| **Suspended**       | Every subscription behind this pipeline is switched off in `cue.yaml`            |
| **Failing**         | The most recent finished run failed, timed out, or was stopped                   |
| **Healthy**         | The most recent finished run completed                                           |
| **No recent runs**  | Nothing for this pipeline in the recent activity window                          |

"No recent runs" is deliberately not "never run" - the activity log is a bounded window, so a pipeline that ran successfully a long time ago lands here too.

### Suspending and resuming pipelines

Every row with subscriptions on disk carries a **Suspend** button. Suspending switches `enabled: false` onto every subscription of that pipeline, in every agent's `cue.yaml` it spans, without deleting anything. The badge turns **Suspended** and the button becomes **Resume**, which switches them all back on. A pipeline with some subscriptions already off still shows **Suspend**, and its tooltip says how many are still on.

To suspend many at once, group the list with the **Flat / By agent / By group** control. **By agent** files each pipeline under the agent that owns it (the one whose `cue.yaml` declares most of its subscriptions); **By group** files it under that agent's Left Bar group, with ungrouped agents last. Each section header has **Suspend all** and **Resume all**. They act only on the rows the section shows, so with a search or a filter active, hidden pipelines are left alone.

Resume turns every subscription back on, including one you had switched off by hand before the suspend. To put a single one back off, run `maestro-cli cue disable <subscription>` while Maestro is open.

The same switch is on the CLI, so an agent can do it for you:

```bash
maestro-cli cue pipelines --group "Web"          # owner, group, and state of each pipeline
maestro-cli cue suspend --agent "Checkout UI"     # every pipeline Checkout UI owns
maestro-cli cue suspend --group "Web" --dry-run  # what would change, without writing
maestro-cli cue resume "Daily Digest"             # one pipeline by name
```

The CLI writes the `cue.yaml` files directly, so it works with the app closed; the engine picks the change up when it next reads them.

### Searching, filtering, and sorting

The toolbar narrows the list three ways. All three combine.

**Search** matches the pipeline name, the trigger labels and their configuration, every agent and command name, and the health label - so `09:00`, `rc`, and `failing` are all valid queries.

**Filter** by health:

| Filter        | Shows                                                   |
| ------------- | ------------------------------------------------------- |
| **All**       | Every pipeline (default)                                |
| **Attention** | Needs attention or Failing - the rows that want a human |
| **Running**   | Pipelines with a run in flight right now                |
| **Quiet**     | Disabled, or nothing in the recent activity window      |

**Sort** by:

| Sort         | Orders by                                                                         |
| ------------ | --------------------------------------------------------------------------------- |
| **Creation** | Most recently created first (default)                                             |
| **Health**   | Worst first: Needs attention, Failing, Running, No recent runs, Disabled, Healthy |
| **Name**     | Alphabetical, ignoring any leading emoji                                          |
| **Last run** | Most recently finished first; pipelines that have not run land at the bottom      |

Creation is the default because the pipeline you just built is the one you are most likely to be debugging. `cue.yaml` holds no creation date, so Maestro records when it first loads each pipeline. For pipelines that are older than that record, it uses the first recorded run or the last change to the file, whichever is earlier. A rename keeps the date. `maestro-cli cue pipelines --sort creation` prints the same order.

To find what needs a human, sort by **Health** or filter by **Attention**.

### Row actions

**Run now** fires the pipeline on demand. It appears only when the pipeline has exactly one trigger subscription. With several triggers the button would be ambiguous (which event is being simulated? each trigger carries its own prompt) and dangerous - a 39-trigger pipeline would dispatch 39 agent runs on one click. Multi-trigger pipelines instead get a **Run** button next to each trigger in the expanded detail, so you fire exactly the one you meant.

**Graph** jumps to the Pipeline Graph tab with that pipeline selected.

**Rename** is the pencil beside the pipeline name. Click it (or the name's pencil on hover), type, and press `Enter` to commit or `Escape` to cancel; clicking away also commits, since clicking away from text you just typed reads as "keep it". While a rename is open, `Escape` cancels it rather than closing the Cue modal - a second `Escape` closes the modal as usual. A blank name, or one another pipeline already uses, is refused in the field rather than after a round-trip, so your text stays put and you can fix it. Changing only the capitalization of the current name is allowed.

A rename rewrites `pipeline_name` on every subscription in the pipeline, across every `cue.yaml` it spans - a cross-agent pipeline is physically several files and all of them are updated together. What it deliberately does not touch:

- **Subscription names** stay exactly as they were. They are stable identities: saved node positions and `source_sub` chain references point at them, and renaming them would strand both. This means a pipeline renamed from `Old` to `New` keeps subscriptions called `Old`, `Old-chain-2`, and so on. That is correct, not a bug - `pipeline_name` is what determines pipeline membership.
- **Prompt files** under `.maestro/prompts/` are keyed by subscription name, so their paths stay valid.

Two side effects worth knowing. Saved node positions move with the pipeline automatically. And because past runs recorded the name they ran under, the renamed pipeline's **recent run history reads as empty** until it next runs - the old runs are still in the Activity Log under the previous name.

Apart from the rename, the list is read-only. Editing the wiring stays on the graph.

## Activity Log

The Activity Log tab is a chronological record of every completed, failed, timed-out, or stopped run. The header offers a search box, an **Expand all / Collapse all** toggle, and a **Keep** menu that sets how long the log is kept.

![Cue Activity Log](./screenshots/cue-activity-log.png)

Each entry shows:

- Timestamp (just the time for today's runs, full date for older)
- Subscription name, with a pipeline color dot when the subscription is named after its pipeline, or a bolt when it is not
- Trigger type (e.g. `(file.changed)`, `(github.pull_request)`)
- Status (completed in N seconds, failed, timeout, stopped) with a duration

Click any row - or use **Expand all** - to reveal the full event data: payload fields, run ID, exit code, and any captured stdout/stderr. The search box matches against subscription name, pipeline, file paths, PR titles, and the body of run output.

![Activity Log Detail](./screenshots/cue-activity-log-detail.png)

For `file.changed` events the payload includes the path, filename, directory, extension, and change type. For GitHub triggers it includes the PR/issue number, title, author, URL, and body.

## Battery

What each subscription does while this computer is on battery, grouped by pipeline and agent, with the reason and its run time over the last 7 days. The list is the same plugged in, so you can check it before you turn on **Save battery**, which is at the top of the tab. Filter it to what waits, what keeps running, or the commands that still start agents, and change a subscription's **On battery** choice in place. See [Save battery](./maestro-cue-advanced#saving-battery).

## YAML Editor

On the **Pipeline List** tab, group **By agent** and click **Edit YAML** on an agent to open the inline editor. The left column offers **pattern templates** (Startup, Heartbeat, Scheduled, Reactive, Sequential Chain, PR Review, Issue Triage, Task Queue, and more) - click one to insert a pre-configured subscription block. An **AI Assist** panel below lets you describe what you want in plain English and have the agent edit the config for you.

![Cue YAML Editor](./screenshots/cue-yaml-editor.png)

The right side shows your YAML with real-time validation - a green **Valid YAML** indicator appears at the bottom when the config parses correctly. Click **Save** to write the file; the engine hot-reloads automatically.

### AI Assist

Type a plain-English description of the subscription you want to add or change, and the agent edits the YAML for you. Useful for quickly scaffolding a new trigger without remembering field names.

![AI Assist](./screenshots/cue-yaml-editor-ai.png)

## Help

The header **?** button opens a built-in quick-reference guide covering Cue's purpose, getting started, the full event type list, template variables, and advanced patterns. Use it as an in-app cheat sheet; for the full schema and examples, see [Configuration Reference](./maestro-cue-configuration), [Event Types](./maestro-cue-events), and [Advanced Patterns](./maestro-cue-advanced).

![Cue Help](./screenshots/cue-help.png)

## Configuration File

Cue is configured via a `.maestro/cue.yaml` file placed inside the `.maestro/` directory at your project root. Each agent has its **own** cue.yaml under its **own** project root - the engine reads only that file (no parent-directory walk, no shared workspace file). For pipelines that span agents at different roots, see [Multi-root pipelines](./maestro-cue-configuration#multi-root-pipelines-agents-in-different-project-roots) in the Configuration Reference. See the [Configuration Reference](./maestro-cue-configuration) for the complete YAML schema.

## Event Types

Cue supports seventeen event types that trigger subscriptions:

| Event Type            | Trigger                                  | Key Fields                               |
| --------------------- | ---------------------------------------- | ---------------------------------------- |
| `app.startup`         | Maestro launches                         | -                                        |
| `time.heartbeat`      | Periodic timer ("every N minutes")       | `interval_minutes`                       |
| `time.scheduled`      | Specific times and days of the week      | `schedule_times`, `schedule_days`        |
| `time.once`           | One moment, then the task deletes itself | `fire_at`                                |
| `file.changed`        | File created, modified, or deleted       | `watch` (glob pattern)                   |
| `agent.completed`     | Another agent finishes a task            | `source_session`                         |
| `autorun.completed`   | An agent's Auto Run ends                 | `source_session` or `source_session_ids` |
| `task.pending`        | Unchecked markdown tasks found           | `watch` (glob pattern)                   |
| `github.pull_request` | New PR opened on GitHub                  | `repo` (optional)                        |
| `github.issue`        | New issue opened on GitHub               | `repo` (optional)                        |
| `github.label`        | A label lands on a PR or issue           | `gh_label_target`, `gh_labels`           |
| `cli.trigger`         | Manual trigger via `maestro-cli`         | -                                        |
| `presence.return`     | You come back to the machine             | `away_minutes`, `settle_minutes`         |
| `presence.leave`      | You step away from the machine           | `away_minutes`                           |
| `power.battery`       | This computer switches to battery        | -                                        |
| `power.ac`            | This computer is back on mains power     | -                                        |
| `system.wake`         | This computer wakes from sleep           | `min_sleep_minutes`                      |
| `agent.idle`          | The agent has nothing left to do         | `idle_minutes`                           |
| `webhook.received`    | An HTTP POST reaches Cue's listener      | `webhook`                                |

See [Event Types](./maestro-cue-events) for detailed documentation and examples for each type.

## Template Variables

Prompts support `{{VARIABLE}}` syntax for injecting event data. When Cue fires a subscription, it replaces template variables with the actual event payload before sending the prompt to the agent.

```yaml
prompt: |
  A new PR was opened: {{CUE_GH_TITLE}} (#{{CUE_GH_NUMBER}})
  Author: {{CUE_GH_AUTHOR}}
  Branch: {{CUE_GH_BRANCH}} -> {{CUE_GH_BASE_BRANCH}}
  URL: {{CUE_GH_URL}}

  Please review this PR and provide feedback.
```

See [Advanced Patterns](./maestro-cue-advanced) for the complete template variable reference.

## Advanced Features

Cue supports sophisticated automation patterns beyond simple trigger-prompt pairings:

- **[Fan-out](./maestro-cue-advanced#fan-out)** - One trigger fires against multiple target agents simultaneously
- **[Fan-in](./maestro-cue-advanced#fan-in)** - Wait for multiple agents to complete before triggering
- **[Payload filtering](./maestro-cue-advanced#filtering)** - Conditionally trigger based on event data (glob matching, comparisons, negation)
- **[Agent chaining](./maestro-cue-advanced#agent-chaining)** - Build multi-step pipelines where each agent's output feeds the next
- **[Concurrency control](./maestro-cue-advanced#concurrency-control)** - Limit simultaneous runs and queue overflow events
- **[Safety and limits](./maestro-cue-safety)** - Presets, run and spend limits, approvals for risky settings, and prompt-injection screening

See [Advanced Patterns](./maestro-cue-advanced) for full documentation.

## Keyboard Shortcuts

| Shortcut                                  | Action                                                            |
| ----------------------------------------- | ----------------------------------------------------------------- |
| `Option+Q` / `Alt+Q`                      | Open Cue Modal                                                    |
| `Opt+Cmd+Shift+S` / `Alt+Ctrl+Shift+S`    | Open Cue Modal on the Safety tab                                  |
| `Cmd+Shift+[` / `]`, `Ctrl+Shift+[` / `]` | Previous / next tab                                               |
| `Esc`                                     | Clear the Activity Log or Safety History search, then close modal |

## History Integration

Cue-triggered runs appear in the History panel with a teal **CUE** badge. Each entry records:

- The subscription name that triggered it
- The event type
- The source session (for agent completion chains)

Filter by CUE entries in the History panel or in Director's Notes (when both Encore Features are enabled) to isolate automated activity from manual work.

## Requirements

- **GitHub CLI (`gh`)** - Required only for `github.pull_request` and `github.issue` events. Must be installed and authenticated (`gh auth login`).
- **File watching** - `file.changed` and `task.pending` events use filesystem watchers. No additional dependencies required.
- **CLI triggers** - `cli.trigger` events require `maestro-cli` to be installed. See the [CLI documentation](./cli#cue-automation) for setup.

## Tips

- **Start simple** - Begin with a single `file.changed` or `time.heartbeat` subscription before building complex chains
- **Use the YAML editor** - The inline editor validates your config in real-time, catching errors before they reach the engine
- **Check the Activity Log** - If a subscription isn't firing, the activity log shows failures with error details
- **Check the top of the Dashboard** - A job can wait for full access, or a GitHub or webhook text can be held. See [Cue Safety and Limits](./maestro-cue-safety)
- **Prompt files vs inline** - For complex prompts, point the `prompt` field at a `.md` file instead of inlining YAML
- **Hot reload** - The engine watches `.maestro/cue.yaml` for changes and reloads automatically - no need to restart Maestro
- **Template variables** - Use `{{CUE_TRIGGER_NAME}}` in prompts so the agent knows which automation triggered it
- **Standing instructions** - Every Cue run starts a new provider session, so the target agent's New Session Message is prefixed to each run's prompt. Its Nudge Message is not sent. See [When Each Message Is Sent](./general-usage#when-each-message-is-sent)
