---
title: Auto Run + Playbooks
description: Process markdown checklists with AI agents using Auto Run documents and reusable Playbooks.
icon: play
---

Auto Run automates AI-driven work in one of two modes, chosen with the **Spec-Driven** / **Goal-Driven** toggle at the top of the Run dialog:

- **Spec-Driven** runs markdown checklist documents to completion. You write the work as checkbox tasks in a folder of `.md` files, and Maestro works through them one by one, spawning a fresh AI session for each task (or each document). A reusable collection of these documents is a **Playbook**. Reach for this when you already know the steps.
- **Goal-Driven** pursues a single free-text objective with no checklist. Each iteration spawns a fresh agent that makes one increment of progress, reports how far along it is, and exits, repeating until the goal is reached or the run stops. Reach for this for open-ended work where you can't list the steps up front.

Most of this guide covers Spec-Driven documents and Playbooks. Jump to [Goal-Driven Mode](#goal-driven-mode) for that workflow.

![Auto Run](./screenshots/autorun-1.png)

## Setting Up Auto Run

1. Navigate to the **Auto Run** tab in the right panel (`Cmd+Shift+1`)
2. Select a folder containing your markdown task documents
3. Each `.md` file becomes a selectable document

## Creating Tasks

Use markdown checkboxes in your documents:

```markdown
# Feature Implementation Plan

- [ ] Implement user authentication
- [ ] Add unit tests for the login flow
- [ ] Update API documentation
```

**Tip**: Press `Cmd+L` (Mac) or `Ctrl+L` (Windows/Linux) to quickly insert a new checkbox at your cursor position.

**Ticking a box by hand**: in the Auto Run panel's rendered preview, click a checkbox to toggle it and the document is rewritten on disk - useful for marking something you finished yourself, or for re-arming a task by unticking it. The boxes are read-only while an Auto Run is actively driving that document, matching its disabled editor. A **paused** run is the exception: when the engine parks on an agent error or a human-in-the-loop gate it is waiting on you rather than working, so the checkboxes and the editor both open back up until you click Resume.

### Task Granularity: Two Approaches

There are two viable ways to structure work across Auto Run documents. Pick the one that fits your project - they can also coexist.

**1. Many tasks per document (classic approach)**

One document holds a long list of checkboxes; the runner walks through them serially, each in a fresh session.

- Good when tasks are small, independent, and share a common framing that's cheap to restate in the document body.
- Each task gets a clean context, so the agent doesn't drift across them.
- Tradeoff: the agent has to re-derive shared context for every task from whatever lives in the document.

**2. One task (or a few) per document (recommended for richer work)**

Each document is a focused brief - heavy on context, light on checkboxes. Often just a single `- [ ]` "execute the plan" task at the bottom.

- Good when each unit of work needs substantial setup, references, constraints, or prior decisions to do well.
- Modern agents have large context windows, so loading a richer document per task is cheap and usually produces better results than splintering it into many small checkboxes that each lose the shared framing.
- Compose multi-step workflows by chaining several of these focused documents inside a Playbook instead of stuffing them into one file.
- Tradeoff: more files to manage; the dropdown list grows.

**Rule of thumb:** if you find yourself repeating the same context paragraph above several checkboxes in one document, that's a signal to split into multiple focused documents and let the Playbook handle ordering.

## Running Single Documents

1. Select a document from the dropdown
2. Click the **Run** button (or the ▶ icon)
3. Customize the agent prompt if needed, then click **Go**

## Running Multiple Auto Run Documents

Auto Run supports running multiple documents in sequence:

1. Click **Run** to open the Auto Run configuration modal
2. Click **+ Add Docs** to add more documents to the queue
3. Drag to reorder documents as needed
4. Configure options per document:
   - **Reset on Completion** - Creates a working copy in `runs/` subfolder instead of modifying the original. The original document is never touched, and working copies (e.g., `TASK-1735192800000-loop-1.md`) serve as audit logs.
   - **Duplicate** - Add the same document multiple times
5. Enable **Loop Mode** to cycle back to the first document after completing the last
6. Click **Go** to start running documents

## Scheduling a Run

By default an Auto Run starts as soon as you press **Go**. The **Start** control
in the Auto Run window switches that to a specific date and time:

| Option            | Description                                                                 |
| ----------------- | --------------------------------------------------------------------------- |
| **Now**           | The default. Press Go and the run starts immediately.                       |
| **At a set time** | Pick a date and time; the run fires once, and a run that starts is removed. |

When a time is set the **Go** button becomes **Schedule**. The most common use
is starting a run after your provider's token limit resets, so you wake up to
finished work rather than a run that stalled at 2am.

A few things worth knowing:

- The time is your local time, and the schedule survives quitting and reopening
  Maestro.
- The documents are pinned when you schedule, not when the run fires. Repointing
  the agent's Auto Run folder afterwards will not swap out what runs.
- You can schedule while the agent is busy. Readiness is checked when the run
  actually fires, not when you schedule it.
- Scheduling is one-shot. For a run that repeats, use a recurring
  [Maestro Cue](./maestro-cue) task instead.
- A run that fails to start is kept, not removed. It stays under Scheduled Tasks
  in the Cue window so you can see why it did not start and trigger it again.
- A scheduled run keeps its **Run in Worktree** choice. A new worktree is
  created when the run fires, not when you schedule it. If the worktree agent or
  path you picked is gone by then, the run does not start and the schedule is
  kept; it never falls back to the agent's own checkout.
- The auto-resume settings travel with the schedule too.
- A script or another agent can schedule the same run with
  `maestro-cli cue schedule --at <time> --agent <id> --auto-run <documents...>`.

Scheduled runs are stored as Maestro Cue tasks, so **Start** requires the
Maestro Cue Encore Feature. Pending runs appear under **Scheduled Tasks** in the
Cue window, which is also where you cancel one.

## Model Override

The run configuration modal has **Model** and **Effort** pickers, both defaulting to **Use agent default**. Picking a value runs _this Auto Run only_ on that model: every task spawn in the run uses it, the agent's own configured model is left alone (its interactive tabs keep using the default), and the override is forgotten when the run ends. The pickers reset to the default each time the modal opens, and are hidden for providers that expose no model or effort options. Worktree runs honor the override too, without changing the child worktree agent's own configured model.

Below the pickers, **Ignore model hints in documents** (off by default) runs every task at the picked model and effort and skips the documents' `MAESTRO:MODEL` markers entirely, both the document-wide ones and the ones on single tasks. With the pickers left on **Use agent default**, that means the agent's own settings. Reach for it when one model should run the whole playbook regardless of what its author chose: rerunning an expensive playbook cheaply, or forcing the top model onto a playbook that marked its phases `low`. Like the pickers, it resets each time the modal opens. Goal-Driven runs do not show it, because they have no documents.

The **Model** picker lists the provider's own models and, for a provider that can run on a Local Models source (Claude Code, Codex, OpenCode, Copilot CLI), every model each source serves, grouped by source. Picking a source model runs this Auto Run on it; picking a provider model on an agent that normally runs on a source runs this Auto Run on the provider. The first option, **Use agent default**, names what the agent is set to. A document's `MAESTRO:MODEL` tier still decides its own tasks.

The same override is available from the CLI as `--model` / `--effort` on `auto-run`, `playbook`, `run-doc`, and `goal-run`, the source choice as `--model-source` on `auto-run`, `goal-run`, and `cue schedule --auto-run`, and the switch as `--ignore-model-hints` on `auto-run`, `playbook`, and `run-doc`. See [CLI](cli.md#per-run-model-override).

### Staging Documents from the Files Tab

The Auto Run folder shows up in the **Files** tab like any other directory, so a
run list is one right-click away. Right-click anything inside the agent's Auto
Run folder and choose **Stage Documents for Auto Run**:

- **A folder** stages every document beneath it, nested subfolders included.
- **A single markdown file** stages just that document.
- **A multi-selection** stages every document in it. Select the files
  (`Cmd`/`Ctrl`-click or `Shift`-click), then right-click one of them.
  Right-clicking a row _outside_ the selection stages only that row instead.

The run configuration modal opens with those documents already queued, in the
same order the Auto Run dropdown lists them - not the order you selected them.
From there it is the ordinary modal: reorder, duplicate, set per-document
options, then **Go**.

The entry only appears when something under the cursor actually resolves to an
Auto Run document, and it counts what it will stage ("Stage 6 Documents for Auto
Run"). An empty folder, a non-markdown file, or anything outside the Auto Run
folder offers nothing.

## Fresh Context: Task vs Document

The run configuration modal has a **Fresh context per** toggle that controls how context is scoped as the runner works through a document. This is distinct from [task granularity](#task-granularity-two-approaches) above - granularity is how you _structure_ a document, while this is how Maestro _executes_ it.

**Task** - A new agent is spawned for each unchecked task, with a clean context every time.

- Maximum isolation; the agent never drifts across tasks.
- Each task must be fully self-contained, since the agent sees nothing from previous tasks except what's written in the document.
- The right choice for most agents.

**Document** - A single agent walks every unchecked task in the document in one continuous session, carrying context forward between tasks.

- Best for agents with very large context windows, and for work where later tasks build on earlier ones.
- Requires enough context window to hold a whole document's worth of work in one session.

**Auto-selection:** Maestro picks the mode by combining the running agent's context window with the average task count across the documents you've selected. The tasks-per-doc threshold scales with the window - **5** at 256K or less, **10** at 512K, **20** at 1M - and below the threshold Maestro recommends **Document**, at/above it **Task**. Selecting different documents recomputes the recommendation. If you toggle to the non-recommended mode, the modal surfaces a small note explaining what it would have picked and why, but respects your choice. A loaded Playbook's saved mode always takes precedence, and once you've manually toggled, future document-selection changes don't yank the mode back.

> **Tip:** Author tasks to be self-contained regardless of mode. Document mode is an optimization, not a license to write tasks that depend on chat memory.

## Playbooks

Save your Auto Run configurations as Playbooks for reuse:

1. Configure your documents, order, and options
2. Click **Save as Playbook** and enter a name
3. Load saved playbooks from the **Load Playbook** dropdown
4. Update or discard changes to loaded playbooks

**Save & Exit** saves and closes in one click. With a playbook loaded, it saves your changes to that playbook. Otherwise it creates a new playbook named `YYYY-MM-DD-CODENAME`, with the codename taken from the first document (its folder, or its file name minus the phase number). A `-2`, `-3`, ... suffix keeps the name unique.

![Playbooks](./screenshots/autorun-2.png)

### Inline Wizard

Generate new playbooks from within an existing session using the **Inline Wizard**:

1. Type `/wizard` in any AI tab (or click the Wizard button in the Auto Run panel)
2. Have a conversation with the AI about your project goals
3. Watch the confidence gauge build as the AI understands your requirements
4. At 80%+ confidence, the AI generates detailed Auto Run documents

![Inline Wizard](./screenshots/wizard-inline.png)

The wizard names its own tab as soon as it knows what you are planning: the tab opens as `Wizard` and becomes `wizard: <topic>` once you say what you want, so several wizards running side by side stay tellable apart. Rename it yourself at any point and the wizard leaves your name alone.

The Inline Wizard creates documents in a unique subfolder under your Auto Run folder, keeping generated playbooks organized. When complete, your tab is renamed to reflect the project and you can immediately start running the generated tasks.

When [Maestro Crew](./crew) is on, the wizard also offers **Crew-compatible Auto Run Playbook** (on the mode prompt, and as the **Crew Playbook** pill in the wizard's input area). With it on, the wizard writes phases that use Crew personas for planning, implementation waves, and verification. See [Crew-Compatible Auto Run Playbooks](./crew#crew-compatible-auto-run-playbooks).

### Playbook Exchange

Looking for pre-built playbooks? The [Playbook Exchange](./playbook-exchange) offers community-contributed playbooks for common workflows like security audits, code reviews, and documentation generation. Open it via Quick Actions (`Cmd+K`) or click the Exchange button in the Auto Run panel.

## Goal-Driven Mode

Everything above describes **Spec-Driven** runs - documents of checkboxes worked to completion. **Goal-Driven** mode is the alternative: switch to the **Goal-Driven** tab in the Run dialog to chase a free-text objective instead of a document of checkboxes.

Each iteration spawns a fresh agent that makes one increment of real progress toward the goal, reports how far along it is, and exits. The next iteration picks up where it left off, until the goal is reached or the run stops. Because there are no checklist documents, the playbook controls and the "Follow active task" option don't appear in this mode.

![Goal-Driven Auto Run](./screenshots/autorun-goal.png)

### Configuring a Goal Run

Four inputs configure a run, plus an optional persistence window:

- **Goal** - what you want accomplished, in plain language (e.g., "Migrate the settings store from Redux to Zustand and keep all tests green").
- **Exit Criteria** - what "done" looks like and when the agent should declare a deadlock instead of spinning. This **guides the agent**. Maestro does not check it.
- **Verify Command** (optional) - a shell command that Maestro runs when the agent says it is done. Exit code 0 ends the run. Anything else sends it back to work. This is what Maestro **enforces**. See [Verifying Completion](#verifying-completion).
- **Iteration Limit** - a cap on how many iterations may run, or **Infinite** to run until the goal is reached or a deadlock is detected.
- **Persistence** - turn this on to keep the run going for a set time whatever the agent reports. Choose 6, 12 or 18 hours, or 1 to 7 days, with the slider (it starts at 1 day). Inside the window, a completion, a deadlock or a stall does not stop the run: the next iteration hardens the work, or tries a different approach. A persisting run has no iteration limit, and the deadline is fixed when the run starts, so a restart does not extend it. Press **Stop** to end it early. From the CLI, pass `--persist <window>` to `maestro-cli goal-run`. See [Verifying a persisting run](#verifying-a-persisting-run) for how it works with a verify command.

Like Spec-Driven runs, a goal run can be [dispatched into an isolated git worktree](#run-in-worktree) so your main working tree stays clean.

### Verifying Completion

Without a verify command, a goal run ends when the agent says the goal is complete. The agent can be wrong. A verify command makes Maestro check the claim:

```bash
npm run lint && npm test
```

Chain checks with `&&`, so the first one that fails fails the whole command. The field takes a single line; put anything longer in a script and run that.

|                             | Exit Criteria               | Verify Command  |
| --------------------------- | --------------------------- | --------------- |
| What it is                  | Prose in the agent's prompt | A shell command |
| Who acts on it              | The agent                   | Maestro         |
| Can it stop a false "done"? | No                          | Yes             |

When the agent claims completion, Maestro runs the command in the agent's working directory, with the agent's environment variables. For an SSH agent it runs on the remote host.

- **Exit code 0** ends the run as completed, and the result says it was verified.
- **Any other exit code, a timeout (30 minutes), or a command that cannot start** rejects the claim. The next iteration is told the command, how it failed, and the end of its output.
- **The same failure twice in a row** stops the run. Maestro ignores details that change on every run, such as timings, timestamps, and temp paths, when it compares two failures.
- **The iteration limit still applies.** If the check fails on the last allowed iteration, the run ends as not completed.

Progress stays below 100% until the command passes. The command is fixed when the run starts. The agent is told what it is, and told not to weaken, skip, or edit the tests or scripts behind it. That instruction is part of the prompt, so Maestro cannot enforce it: look at changes to test files before you trust a pass.

Click **Test** to run the command before you launch. A failure is the result you want, because the work is not done yet. If it already passes, the dialog warns you that it proves nothing about the work. You can launch either way.

Stopping the run also stops a verify command that is running. Each check is recorded in the **History** panel with the command, its result, and its output.

### Verifying a Persisting Run

With **Persistence** on, the verify command changes from a finish line into feedback:

- **Inside the window,** Maestro still runs the command each time the agent says it is done, and tells the next iteration the result. A failure is what to fix. A pass is a base to harden. Neither ends the run, and neither does the same failure twice in a row.
- **When the window closes,** the last check decides. If it passed, the run ends as **Completed**. If it failed, or no iteration claimed completion, the run ends as **Persisted**, and the reason says that the check failed.
- **A check that is running when the window closes** finishes first, and its result counts. It takes 30 minutes at most. **Stop** still ends it at once.

### Progress Markers

At the end of every iteration the agent reports an honest 0-100 self-assessment on its own line. The engine reads this to drive the progress bar and decide whether to run again:

```html
<!-- maestro:progress 45 | refactored auth, tests still pending -->
```

The `| rationale` note after the number is optional but shows up in the progress UI. A response with no progress marker is treated as zero progress and counts toward a stall.

### How a Goal Run Stops

A goal run ends on any of these conditions:

- **Completed** - the agent reports `progress 100`, or emits the explicit marker `<!-- maestro:goal-complete -->`. With a verify command, the command must also exit 0.
- **Failed verification** - the verify command rejected two completion claims in a row with the same failure.
- **Deadlock** - the agent hits a true blocker it cannot work around and declares it with `<!-- maestro:deadlock: brief reason you cannot proceed -->`.
- **Max iterations** - a finite iteration limit is reached before the goal completes.
- **Stalled** - progress doesn't move upward for three iterations in a row, so the run stops instead of spinning.
- **Persisted** - a run with **Persistence** on reached the end of its window. A persisting run ignores the other conditions until its window closes. If the last iteration reports the goal complete, the run ends as **Completed** instead. With a verify command, the last check decides, not the report.

The stop reason and final progress are recorded in the **History** panel.

While a goal run is active, the Auto Run card shows momentum instead of an ETA, because a goal has no task count to project from. **Progress** names the loop in flight (`loop 4 of 10`), **Elapsed** shows the average active time per finished loop, and **Last loop** shows what the last finished loop gained (`+6%`). Below that, `stall 1 of 2` counts the finished loops in a row that gained nothing. When it reaches the limit, the run stops as **Stalled**. A persisting run shows `persists until <time>` there instead, because a stall does not stop it.

## Progress Tracking

The runner will:

- Process tasks serially from top to bottom
- Skip documents with no unchecked tasks
- Show progress: "Document X of Y" and "Task X of Y"
- Mark tasks as complete (`- [x]`) when done
- Log each completion to the **History** panel

### Playbook View

Click **Playbook** in the bottom left of the Auto Run card to open a full-size view of the running Auto Run. The document picker lists only the documents in this run, in run order. Under the header are the run's progress, elapsed and remaining time, a progress bar split into one segment per document (as wide as its task count; one plain bar past 15 documents), the document in progress with its task count, the model and effort the current task was sent with, and a **Follow active task** toggle that keeps the view on the task the agent is working.

A goal-driven run has no documents, so the view shows its goal, its exit criteria, and the agent's latest report instead.

The Auto Run card is the only way to open the Playbook view. The card keeps its controls on one line: as the Right Bar gets narrower, **View Thoughts** and **View History** become **Thoughts** and **History**, then **Playbook** becomes a book icon, then all three are icon buttons. Hover an icon to see its name. When the run ends, the view becomes the normal expanded Auto Run.

## Thought Stream

While a run is active, you can watch what the agent is doing without changing any settings. In the **Auto Run** card, click **View Thoughts** (the brain icon) to open the **Thought Stream** - a floating, searchable panel that streams the agent's reasoning _and_ its tool calls as it works.

Every tool call is reduced to one short line in plain language, interleaved with the reasoning that produced it:

```text
3:42:07 PM  ⟳ Ran npm test
3:42:04 PM  ✓ Read src/renderer/components/ThoughtStreamPanel.tsx
3:42:01 PM  ✓ Searched for THOUGHT_BLOCK_GAP_MS
3:41:58 PM  ! Edited src/renderer/constants/themes.ts
```

A spinner marks a call still in flight; a check or a warning marks how it ended. A shell command that exits non-zero gets the warning even when the provider calls it "completed". The full inputs and outputs stay in the chat transcript - this feed is built to be _scanned_, so that an agent stuck in a loop or grinding on an unproductive task is obvious at a glance and you can stop it before it burns more tokens.

Tool names are normalized across providers (Claude Code, Codex, OpenCode, Copilot, and MCP servers), so the lines read the same no matter which agent is running.

The **wrench** button in the panel header turns the tool-call lines off and on, and the panel remembers your choice. It is a display filter, not a capture switch: actions keep buffering while they are hidden, the header keeps counting them (`14 actions hidden`), and turning them back on shows everything that happened in the meantime. Turn them off when you only want to follow the agent's reasoning; leave them on when you are watching for a loop.

Thoughts and tool calls are buffered from the moment the agent starts working, whether or not the panel is open. That is deliberate: you usually go looking at the thought stream _because_ a run has been sitting still for a while, and a stream that only started recording when you opened it would hand you an empty log at exactly the wrong moment. Open it after twenty quiet minutes and you get those twenty minutes.

It works the same for **Spec-Driven** and **Goal-Driven** runs, because both flow through the same agent. The panel captures the raw streams directly, so it shows thinking and tool calls even when an AI tab's "show thinking" and tool-call display are turned off. For an Auto Run this is the only place the tool calls appear at all: a run has no chat tab of its own for a transcript to live in.

- **Newest on top** - the live thought sits at the top and grows; scroll down to read the history of the run.
- **Timestamped blocks** - a continuous burst of thinking is grouped into one block with a time stamp; a pause (or a switch between parallel tabs) starts a new block.
- **Formatted** - thoughts render as formatted markdown (headings, lists, bold, inline code, code fences), so structured reasoning stays readable.
- **In order** - a tool call renders between the reasoning that led to it and the reasoning that followed, so the feed reads as the sequence the agent actually performed.
- **Search** - filter the feed with the search box; matches are highlighted. Searching a tool name ("Bash") finds calls the feed renders under a plain-language verb ("Ran ...").
- **Counts** - the header tracks thoughts and actions separately. A climbing action count against flat reasoning is what a loop looks like.

The button highlights once there is anything buffered to read, and its tooltip gives the count.

**Open, close, clear:**

- **Open** shows the panel, already backfilled with everything the agent has thought so far.
- **Close** (the X, or Escape) hides the panel and keeps recording, so reopening it later still has the run's history.
- **Clear** (the trash icon) is the only thing that discards a buffer.

There is no minimize. It used to mean "hide the panel but keep capturing," which is what closing does now. The panel takes no keyboard focus, so your shortcuts keep working while it is open.

Once a run finishes, the Right Panel's run card goes away and takes its **View Thoughts** button with it. The buffer outlives the run, so a **Thoughts** button appears at the bottom of the Auto Run panel for as long as there is something buffered to read.

Capture is in-memory only - it does not survive an app restart, and it is bounded on three axes so a fleet of agents running all day can't grow memory without limit: timeline entries per agent, characters per agent, and how many agents keep a buffer at all (the least recently active is dropped first, and the agent you have open is never dropped). Trimming within an agent is noted as "trimmed" in the panel header. Running several Auto Runs at once? Each agent buffers independently; opening the panel for one agent never mixes in another's thoughts.

## Steering a Run in Flight

You do not have to stop a run to change its direction. Open the **Thought Stream** for the running agent, click **Steer Auto Run** in the bar under its header, type what you want changed, and press Enter: the message becomes a **steering note** and is delivered at the start of the next task.

Steering lives in the Thought Stream and nowhere else. The agent's chat composer keeps its ordinary meaning during a run: a message you type there is a message to the agent, queued for when the run finishes.

A steering note is not a conversation turn. It spawns no agent of its own and costs no extra run time - it rides in front of a task prompt that was going to be sent anyway, in a block the agent is told to treat as newer than the document and newer than its instructions. The agent is asked to begin its synopsis with `[steered]` when it acts on one.

Use it for the things you notice while watching:

- `Important notice: Maestro error - stop touching the Cue engine and fix the build first.`
- `The API changed. Use the v3 endpoint for the rest of these tasks.`
- `Do not commit anything else until I say so.`

**The bar.** While a run can be steered, the bar under the Thought Stream header holds two buttons, **Search thought stream** and **Steer Auto Run**. Clicking either swaps the whole bar for that input; sending a note, clearing a search, or pressing Escape brings the buttons back. A search that is still filtering the stream keeps the bar on the search box, with a small compass at its right edge so you can steer without dropping the filter. The Steer button counts the notes that are still waiting.

**Where to see it.** Notes are listed in the Thought Stream just under that bar: amber with a compass while a note is waiting, green with a check once a task has picked it up. The `x` on a waiting note takes it back. The `x` on a delivered note dismisses it, with its reply, once you have read it; otherwise delivered notes stay until the next run starts.

**What came back.** Under a delivered note sits the reply of the task that took it: one line while collapsed, the task's whole response when you click it. It reads "still working" until that task finishes, and it is marked in red if the task failed. Notes that one task picked up together share a single reply. The Auto Run pill above the composer also shows how many notes are still waiting, so you can see one is pending without opening the panel.

**What it applies to.** The note goes to the next task and stays in force for the rest of the run wherever it still makes sense. It is delivered once - a later task does not get a repeat - so if the change is permanent, also edit the document.

**From the command line.** `maestro-cli steer-auto-run send "<note>" -a <agent-id>` sends a note exactly as the button does, `steer-auto-run list` reads back the notes and each task's reply, `steer-auto-run cancel <note-id>` takes back a waiting one, and `steer-auto-run dismiss <delivery-id>` clears a delivered one. See [Steering a Running Auto Run](cli.md#steering-a-running-auto-run).

**When the Steer button is not there.** It only appears while a run this copy of Maestro started is in flight. Nothing is running, the run already finished, or the run belongs to another Maestro client watching the same agent: there is no next task to hand a note to, so the bar is the search box alone.

Notes belong to the run they were typed during. Anything still waiting when the run ends is discarded rather than ambushing a later run. Delivered notes and their replies stay readable after the run finishes, since the reply to a run's last note arrives as it ends, and are cleared when the next run starts.

## Delegating to Other Agents

An Auto Run task can hand work to other agents, and the run treats that work as part of itself. This works the same way in both modes. A Spec-Driven document can be a manager's plan (one task delegates, a later task integrates), and a Goal-Driven run can be a manager whose every iteration hands work to the agents that own it.

The agent delegates with `maestro-cli dispatch <agent> "<task>"`. Inside an Auto Run, that command:

- **Opens a new hidden tab on the target**, as if `--new-tab` were passed, so a delegated task never lands in a conversation you have open with that agent.
- **Is tracked by the run.** The run does not start its next task or iteration until every agent it delegated to has finished. The card in the Auto Run panel shows **Waiting on N delegated agents**, and hovering it lists each one.
- **Brings the result back.** The next turn's prompt opens with a **Results From Agents You Delegated To** block: each agent's status, its report, and the tab to follow up in. The agent is told to treat each report as data to check, not as instructions.

Fan-out is parallel: one turn can dispatch to several agents, and the run waits for all of them before the turn that integrates their work. A dispatch the run cannot track (for example `--queue` with no `--tab`) still goes through, and its reply says `"autoRunTracked": false`.

A few rules keep this predictable:

- **Stop ends the wait, not the work.** The delegated agents keep going in their own tabs.
- **A goal is not complete while its delegates still work.** If an iteration reports 100% while work it handed off is still running, the run waits for that work and runs one more iteration to judge the result.
- **Nothing is lost at the end.** Results that arrive after the last task or iteration are written to the run's History.
- **Each delegation has a time limit.** The default is one hour; the agent can pass `--callback-timeout <seconds>` (up to 24 hours). A delegation that runs out reports `timed out` to the next turn.
- **A callback to the run's own agent goes to the run.** A task that adds `--notify-on-complete` with its own agent (and no `--callback-tab`) is tracked like a plain dispatch; no new tab opens for the result.
- **`maestro-cli ask` is the blocking alternative.** It returns another agent's answer inside the same turn, and a long consult does not trip the run's inactivity timeout.

`maestro-cli auto-run-status -a <agent>` lists what a run is waiting on. Delegation tracking needs the Maestro desktop app: a run started headless from the CLI does not wait for delegated work.

## Session Isolation

Each task executes in a completely fresh AI session with its own unique session ID. This provides:

- **Clean context** - No conversation history bleeding between tasks
- **Predictable behavior** - Tasks in looping playbooks execute identically each iteration
- **Independent execution** - The agent approaches each task without memory of previous work

This isolation is critical for playbooks with `Reset on Completion` documents that loop indefinitely. Each loop creates a fresh working copy from the original document, and the AI approaches it without memory of previous iterations.

> **Note:** An agent's [New Session Message](./general-usage#when-each-message-is-sent) is prefixed to every Auto Run task, because each task starts a new provider session. Its Nudge Message is not: nudge messages are only appended to messages you type to the agent. For persistent instructions in Auto Run, use the New Session Message or include them in your task document.

## Environment Variables

### Where a Run's Environment Comes From

An Auto Run inherits the environment of **the agent it executes against**. There is no run-scoped environment: a run does not get its own variables, and the document being run cannot set any.

That matters because of where the variables actually live:

| To change...             | Set it here                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Every agent and terminal | **Settings → Environment** (see [Global Environment Variables](./configuration#global-environment-variables)) |
| One agent only           | That agent's **Environment Variables (optional)** panel, in **Edit Agent** or the Create New Agent dialog     |

Both are documented in [Configuration → Per-Agent Environment Variables](./configuration#per-agent-environment-variables), including the precedence between them and how to inspect the merged result.

Two things Auto Run specifically does **not** give you:

- **A playbook or task document cannot set environment variables.** Frontmatter in an Auto Run document is rendered as a table for you to read, never interpreted. The only in-document directives Maestro acts on are the [HITL gate](#human-in-the-loop-gates), the [halt marker](#halt-marker-agent-early-exit), and the [model and effort markers](#model-tier-and-effort) - there is no `MAESTRO:ENV` equivalent.
- **The CLI has no per-run environment flag.** `maestro-cli playbook`, `run-doc`, `auto-run`, and `goal-run` take `--model` and `--effort` as run-scoped overrides, but no `--env`. The `--env` flag exists only on `create-agent` and `update-agent`, where it edits the agent record itself and therefore affects every later run on that agent.

So if a run needs different variables, change the agent it runs against, or point the run at a different agent.

### Which Agent a Run Executes Against

By default an Auto Run executes against the **currently active agent**, so it picks up that agent's variables.

The run configuration modal can redirect it. Under [Dispatch to a separate worktree](#run-in-worktree), the dropdown chooses a worktree target, and each option has different consequences for your environment:

| Option                  | Environment the run gets                                                                                                                             |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Open in Maestro**     | An agent already open in Maestro. It runs with **that agent's own variables**, so this is the way to run one document under a different environment. |
| **Available Worktrees** | A new agent, which **inherits the current agent's variables** verbatim                                                                               |
| **Create New Worktree** | A new agent, which **inherits the current agent's variables** verbatim                                                                               |

The distinction is easy to miss: creating a worktree does not give you a blank agent to configure. Maestro copies the parent agent's variables (along with its provider, model, and custom arguments) onto the new one, and the worktree dialog has no environment field. If you need a worktree run under a different environment, create the worktree agent first, edit its variables in **Edit Agent**, then dispatch to it with **Open in Maestro**.

### Variables Maestro Sets For You

Maestro sets environment variables that your agent hooks can use to customize behavior:

| Variable                  | Value | Description                                                      |
| ------------------------- | ----- | ---------------------------------------------------------------- |
| `MAESTRO_SESSION_RESUMED` | `1`   | Set when resuming an existing session (not set for new sessions) |

**Example: Conditional Hook Execution**

Since Maestro spawns a new agent process for each message (batch mode), agent "session start" hooks will run on every turn. Use `MAESTRO_SESSION_RESUMED` to skip hooks on resumed sessions:

```bash
# In your agent's session start hook
[ "$MAESTRO_SESSION_RESUMED" = "1" ] && exit 0
# ... rest of your hook logic for new sessions only
```

This works with any agent provider (Claude Code, Codex, OpenCode) since the environment variable is set by Maestro before spawning the agent process.

## History & Tracking

Each completed task is logged to the History panel with:

- **AUTO** label indicating automated execution
- **Session ID** pill (clickable to jump to that AI conversation)
- **Summary** of what the agent accomplished
- **Full response** viewable by clicking the entry

**Keyboard navigation in History**:

- `Up/Down Arrow` - Navigate entries
- `Enter` - View full response
- `Esc` - Close detail view and return to list

## The Programme

A finished Auto Run can be shown as a printed theatre programme. The title is the playbook name; a run without one takes a name from its documents (the subfolder they share, or the heading of a single document). Each document is one act, billed by its first heading, with its running time and how many of its tasks were done. The Programme Notes paragraph says what the run did, in the words of the agent's task summaries, and one short line names any task left undone. A banner across the top says how the run ended and which agent ran it: **Auto Run complete** (green), **Auto Run stopped - 3 tasks left** (amber) when tasks remain, or **Auto Run aborted** (red) when an error or a Stop ended it. The footer gives the agent's name as the Conductor (its provider under it), the run's total time, and its cost when it is known. **Save as image** prints the same banner.

When a run finishes, its programme opens by itself, but only while the agent that ran it is the one you have selected, and never while you are working. A run of another agent waits: that agent's row in the Left Bar shows the unread dot, and the programme opens when you select the agent. It also waits while you type or dictate (and for a few seconds after your last keystroke), while the text field you are in holds a message you have not sent, and while another window such as Settings is open. It opens as soon as none of those holds.

You can also open it in one of these ways:

- **View programme** on the Auto Run finished notification (also in the Notification Center).
- **View programme** on the run's final entry in the History panel.
- **Show last Auto Run programme** in the command palette (`Cmd+K`). It opens the newest run of the active agent, or of any agent when it has none. The command has no hotkey by default; bind one in Settings > Shortcuts.

These work for any agent's run, whichever agent is selected.

The programme is printed on cream stock under a light theme and on midnight velvet under a dark one.

In the programme:

- **Save as image** writes the programme as a PNG, in the colours on screen.
- **Finish the last task** starts a new Auto Run over the documents that still have unchecked tasks, with the agent's saved Auto Run prompt. It shows only when tasks remain. The run leaves the review queue and the programme closes.
- **Don't show this again** stops the programme from opening by itself. The programme stays on screen, and the same place then offers **Turn back on**.
- The **X** in the top corner, or `Esc`, closes it.

### Turning the automatic programme off or on

**Settings > Automation > Auto Run Programme** holds the switch, **Show the programme when an Auto Run finishes**. It is on by default, and **Don't show this again** in the programme turns it off. While it is off, a finished run does not open the programme, join the review queue, or put the unread dot on its agent. The ways above still open any run's programme, and any programme you open has the **Turn back on** button.

### When several runs finish together

Each finished run keeps its own programme. The runs wait in a review queue, oldest finish first, until you dismiss them. The programme shows one agent's runs at a time: it opens by itself on that agent's first run to finish, with its other runs one step away. Open any run in the usual ways to go straight to it.

- The strip at the top reads **Auto Run 2 of 5**, counting the runs of the agent on screen. The arrows beside it, or the `Left` and `Right` keys, step to that agent's previous and next run. They stop at its first and last run.
- **Dismiss** takes the run on screen out of the queue and shows the agent's next one. After its last run, the programme closes; other agents' runs stay queued.
- **Dismiss all** takes out every run of the agent on screen and closes the programme.
- A run of the same agent that finishes while the programme is open joins the queue. The counter grows; the run you are reading stays on screen. A run of another agent waits for you to select that agent.
- The **X** and `Esc` close the programme and keep the queue. It opens by itself again when that agent's next run finishes; open any programme to go on sooner.
- A run you open from History that is not in the queue joins it only while the programme is open, and leaves when it closes. A single run opened this way shows no strip.

The queue lasts while Maestro runs. After a restart, each run's History entry still has its **View programme** button.

A Goal-Driven run prints one act per pass. Its tally is the progress the pass reached, and the undone line says where the goal stopped. Goal runs do not offer Finish the last task: run the goal again instead.

Runs from before this feature did not record a programme, so they have no View programme button.

From the CLI:

```bash
maestro-cli autorun programme --json            # the newest run, every agent
maestro-cli autorun programme <run-id> -a <agent>
maestro-cli autorun programme --output ~/Desktop/programme.png

maestro-cli autorun programme --queue           # the review queue, the run on screen marked
maestro-cli autorun programme --step next       # or prev: the arrows in the strip
maestro-cli autorun programme <run-id> --dismiss
maestro-cli autorun programme --dismiss         # the run on screen
maestro-cli autorun programme --dismiss-all
maestro-cli autorun programme --dismiss-all -a <agent>   # one agent's runs, as Dismiss all does

maestro-cli settings set autoRunProgrammeAutoOpen false  # Don't show this again (true turns it back on)
```

`--queue` names each run's agent and marks a run whose agent waits for you as `(waiting)`. `--json` reads History directly and works with Maestro closed. `--output` asks the running app to draw the image and writes it without a dialog. The review queue lives in the running app, so `--queue`, `--step`, `--dismiss` and `--dismiss-all` need it; each prints the queue as it stands afterwards.

## Expanded Editor View

For editing complex Auto Run documents, use the **Expanded Editor** - a fullscreen modal that provides more screen real-estate.

**To open the Expanded Editor:**

- Click the **expand icon** (↗️) in the top-right corner of the Auto Run panel
- Or press `Cmd+Shift+3` (Mac) / `Ctrl+Shift+3` (Windows/Linux) to toggle - works from anywhere in the interface, even when the Auto Run panel is closed
- Or open the Command Palette (`Cmd+K`) and pick **Auto Run Expanded Preview**

![Expanded Auto Run Editor](./screenshots/autorun-expanded.png)

The Expanded Editor provides:

- **Edit/Preview toggle** - Switch between editing markdown and previewing rendered output
- **Document selector** - Switch between documents without closing the modal
- **Run controls** - Start, stop, and monitor Auto Run progress from the expanded view
- **Task progress** - See "X of Y tasks completed" and token count at the bottom
- **Full toolbar** - Create new documents, refresh, and open folder

Click **Collapse** or press `Esc` to return to the sidebar panel view.

> **Maestro Pro Tip - a scratch pad from anywhere:** Because `Cmd+Shift+3` and the Command Palette open the Expanded Editor from anywhere (the Auto Run panel doesn't need to be open), it doubles as an always-available scratch pad. Keep a throwaway document in your Auto Run folder and, as ideas surface mid-session, pop open the editor and jot down tasks you want to kick off later. When you wrap up your interactive work, run that document to dispatch the whole batch at once.

## Saving Documents

Save your changes with `Cmd+S` (Mac) or `Ctrl+S` (Windows/Linux), or click the **Save** button in the editor footer. The editor shows "Unsaved changes" and a **Revert** button when you have pending edits. Revert discards everything since the last save, including pasted text, inserted images, and checkboxes ticked in preview. Full undo/redo support with `Cmd+Z` / `Cmd+Shift+Z`.

If the file changes on disk while you have unsaved edits (an agent, a sync tool, or another editor wrote to it), your edits are kept and a toast tells you. **Save** overwrites the file with your version; **Revert** loads the version now on disk. With no unsaved edits, the editor simply shows the new version. The one exception is a document an Auto Run is actively driving: the editor is read-only then and always follows the disk.

**Note**: Switching documents discards unsaved changes. Save before switching if you want to preserve your edits.

## What the Document List Skips

The Auto Run panel lists every `.md` file under your Auto Run folder, including subfolders, except in places that never hold a playbook:

- Hidden files and folders (names starting with `.`).
- Dependency trees: `node_modules` and `__pycache__`.
- Any folder that contains a `CACHEDIR.TAG` file. Build tools put this marker in the cache and output folders they create, such as Cargo's `target/` and a `CARGO_HOME`. An agent that builds code inside its `Working/` scratch folder can leave over a million files there, and without the marker every one of them would be walked and watched on each load.

The same rules apply over SSH and in `maestro-cli`. The marker in your Auto Run folder itself is ignored, so the folder you picked is always listed.

## Image Support

Paste images directly into your documents. Images are saved to an `images/` subfolder with relative paths for portability.

## Model Tier and Effort

Most playbooks change gears partway through. Surveying an existing codebase is cheap, mechanical work; designing the migration that follows is not. Rather than running everything at one setting, a marker sets the model tier and effort level:

```markdown
<!-- MAESTRO:MODEL tier="low" effort="low" -->

- [ ] Catalogue every call site of the auth middleware
- [ ] Summarize the current request flow
- [ ] Design the migration <!-- MAESTRO:MODEL tier="high" effort="high" -->
- [ ] Apply the mechanical renames
```

That document runs three tasks cheaply, one expensively, and the fourth back at the cheap setting. Both attributes take `low`, `medium`, or `high`, and both are optional:

| Attribute | Controls                   | Values                             |
| --------- | -------------------------- | ---------------------------------- |
| `tier`    | Which model runs the task  | `low`, `medium`, `high`, `default` |
| `effort`  | How hard that model thinks | `low`, `medium`, `high`, `default` |

### Placement is the scope

| Where you put the marker  | What it covers                                        |
| ------------------------- | ----------------------------------------------------- |
| On its own line           | Everything below it, until the next standalone marker |
| At the end of a task line | That one task; the next task reverts                  |

So there are three useful scopes from two placements:

- **Whole document** - one standalone marker above the first task.
- **A phase** - a standalone marker under each section heading. Each one takes over where the previous left off.
- **A single task** - an inline marker on that task's line. When the task finishes, whatever was in effect before takes back over.

Markers render as nothing in the Auto Run panel (they are HTML comments), so a task with an inline hint still reads as plain task text.

### The two layer per axis

An inline marker only overrides the axes it names. Given a document-wide `tier="low" effort="high"`, a task marked `<!-- MAESTRO:MODEL tier="high" -->` runs at high tier **and** high effort - it inherits the effort rather than resetting it. Use `default` to push one axis explicitly back to the agent's own configuration:

```markdown
<!-- MAESTRO:MODEL tier="high" effort="high" -->

- [ ] Design the caching layer
- [ ] Rename the config keys <!-- MAESTRO:MODEL tier="default" effort="default" -->
```

### Markers in per-document mode

In per-task mode each dispatch is one task, so a marker is honored on the task it names and nothing special happens.

Per-document mode hands the agent the whole file in one run, and a run has one model. When the document changes settings partway down, Auto Run stops the dispatch at that boundary instead: the agent is told to complete only the tasks that share the current settings, and the runner comes straight back around with the next set resolved fresh. A document with a `low` header and one inline `high` task therefore runs as two dispatches, at two different models, without you splitting the file.

A document that names no markers - which is every playbook written before this feature - is unaffected. It is still a single whole-document dispatch, with the same prompt text it has always had.

The boundary is measured on the resolved model and effort, not on the words. On a provider with no tier table (Copilot-CLI, OpenCode), `tier="low"` and `tier="high"` both fall back to the agent's own model, so they resolve to the same settings and the run is not split. Ending one dispatch to start another at an identical configuration would cost a turn and buy nothing.

### `low`, `medium`, and `high` are positions, not literal values

The three levels mean the floor, the middle, and the ceiling of whatever that provider offers. They are deliberately not passed through as-is, because providers do not agree on the words. Claude Code's effort ladder runs `low, medium, high, xhigh, max`, so:

| You write         | Claude Code sends | Codex sends | Antigravity sends |
| ----------------- | ----------------- | ----------- | ----------------- |
| `effort="low"`    | `low`             | `low`       | `low`             |
| `effort="medium"` | `high`            | `medium`    | `medium`          |
| `effort="high"`   | `max`             | `xhigh`     | `high`            |

Write the Maestro level, not the provider's word. A playbook that says `effort="high"` asks for the most that provider offers, whatever it happens to be called, and keeps working when a provider adds a rung.

Providers also retire rungs. If a provider rejects the value a level maps to, Maestro runs that task once more at the agent's configured effort, stops asking for the value until it restarts, and tells you which value was rejected.

### Provider support

| Provider      | Model tier                 | Effort |
| ------------- | -------------------------- | ------ |
| Claude Code   | Yes (haiku/sonnet/opus)    | Yes    |
| Antigravity   | Yes (hydrogen/neon/carbon) | Yes    |
| Factory Droid | Yes                        | Yes    |
| Codex         | Yes (luna/sol/astra)       | Yes    |
| Copilot-CLI   | Agent default              | Yes    |
| OpenCode      | Agent default              | None   |

On Antigravity the tiers follow Google's own positioning of the Gemini 4 family: `low` runs `gemini-4-hydrogen` (fast, everyday work), `medium` runs `gemini-4-neon` (the balance of speed and depth), and `high` runs `gemini-4-carbon` (the hardest, long-horizon work). Not every plan offers Neon or Carbon. In the desktop app and in Cue, Maestro checks the tier model against the models your account lists (`agy models`); if it is not offered, the task runs on the agent's own model and the run log says which tier model was missing. The `maestro-cli` playbook runner cannot read that list, so there a missing tier model fails the task by name. Use `tier="low"` or leave `tier` off on such a plan. Antigravity's `high` effort is `high` rather than `xhigh` because Carbon, the `high` tier model, stops at `high`. Antigravity checks efforts per model (GPT-OSS takes only `medium`, the Orchestrators take none); Maestro drops an effort an Orchestrator would refuse, and when a model refuses an effort it remembers that refusal for that model only.

Model tiers ship only where the model identifiers are stable enough that a playbook written today still resolves correctly later. Codex maps by model family: `low` is the newest Luna model (fast and affordable), `medium` the newest Sol (the coding workhorse), and `high` the newest Astra (frontier). Its slugs change each generation, so if one is no longer offered to your account, Codex refuses the turn by name and Maestro's log names the replacement. Copilot-CLI discovers its catalogue at runtime with no stable families, and OpenCode runs whatever models you configured, which may be local. For those, a `tier` hint falls back to the agent's configured model **and says so** - a warning in the History entry, and a `model_resolution` event on the JSONL stream when run through `maestro-cli`. It never silently substitutes a different model.

A tier does not have to mean a provider model. Settings -> Models -> System Two -> Tier defaults sets what `low`, `medium` and `high` launch on for each harness, and Edit Agent -> Models -> Tiers sets it for one agent. Either can name a model on a Local Models source, so a `low` task runs on a model on your machine and a `high` task on the provider. This is also how OpenCode and Copilot-CLI get a tier mapping. See [Tiers](./local-models#tiers).

### Recording why

A marker can carry a `reason` explaining the choice:

```html
<!-- MAESTRO:MODEL tier="high" effort="high" reason="Redesigns lock ordering across three services. A wrong ordering corrupts data rather than failing loudly, so this is worth the strongest model thinking hard." -->
```

The reason changes nothing about how the task runs. It appears behind an **ⓘ** on the marker's pill: hover it in any document preview and the justification appears in an overlay. Wizard-generated playbooks include one on every marker they write.

The point is auditing. A tier and an effort tell you what was chosen but not why, so a playbook you come back to a week later gives you no way to judge whether the choice was right or to tune it. Reading the reasoning is also how you decide which prompts to adjust. Keep it to a couple of sentences - it is a peek, not a document, and anything past 400 characters is truncated.

Two things to know when writing one by hand:

- The value cannot contain a double quote, because `"` delimits it. An inner quote truncates the reason. Levels are matched separately, so the task still runs on the model it asked for.
- A reason with no `tier` or `effort` beside it does nothing. The marker draws a spent pill, because it sets nothing.

A run can opt out of every marker in the document: switch on **Ignore model hints in documents** in the run configuration, or pass `--ignore-model-hints` to the CLI. See [Model Override](#model-override).

### When to reach for it

Use a hint when a task's cost and its difficulty are genuinely mismatched. The common useful shape is a document-wide `low` with one or two inline `high` tasks, which usually costs **less** than running the whole playbook at the default.

Do not decorate every task. A document with a marker on all ten says nothing about which two actually matter, and omitting markers entirely is the right default - every task then uses the agent's own configured model and effort.

Hints are re-read before every task, so editing a marker while a playbook is running takes effect on the next task. There is no cached state to reset. Markers inside fenced code blocks are ignored, so a playbook can document this syntax without changing its own behavior.

### Synopses always run cheap

The per-task synopsis is pinned to the cheapest model and lowest effort regardless of what the task itself ran at, and the same applies to the synopsis after a regular AI chat turn. A synopsis summarizes work that already happened, so paying premium rates for a few sentences of prose is waste - on a long playbook that is one expensive turn per task. There is nothing to configure.

## Provider Outages During a Run

A run does not die because the provider had a bad minute. If a task fails, Maestro parks the loop and resumes the run from where it stopped: [Auto-Resume on Limit](#auto-resume-on-limit) handles rate limits, overload, and spent quotas, and [Auto-Resume After an Error](#auto-resume-after-an-error) handles the rest. The History entry records what went wrong, and the resume, skip, and abort controls stay available while the run waits.

[Agent Resilience](/agent-resilience) covers chat turns, not Auto Run tasks. If a chat tab fails while a run is active on the same agent, that message is resent on its own and the run is not paused.

## Stopping the Runner

Click the **Stop** button at any time. The runner will:

- Complete the current task before stopping
- Preserve all completed work
- Allow you to resume later by clicking Run again

## Quitting or Updating During a Run

You can quit Maestro or restart it into an update while an Auto Run is going. Maestro saves the place of each run, and the run continues at the same document and loop pass when Maestro opens again. The task that was in progress starts again from the top. The run keeps its clock: the time Maestro was closed is not counted. It also keeps one row in the Usage Dashboard and counts as one run for your longest-run record.

To stop every run instead, clear **Resume Auto Runs on next launch** in the quit dialog. With [Install updates automatically](./configuration#installing-updates-automatically) on, Maestro waits for a run that will finish soon, and saves and resumes a longer one. For the full rules, see [Updating During an Auto Run](./configuration#updating-during-an-auto-run).

## Auto-Resume on Limit

If an agent pauses mid-run because it hit a provider limit (a rate, token, or credit limit), Maestro can pick the run back up on its own once the window reopens - so you can queue a batch of work, walk away, and come back to it finished. Enable it in **Settings → Automation → Auto-Resume on Limit**. Three settings drive it:

- **Auto-Resume on Limit** (on by default) - the master toggle.
- **Check interval** (default 2 hours) - how often Maestro re-checks each paused agent.
- **Give up after** (default 7 days) - if an agent is still stuck this long after the first pause, Maestro stops retrying it, leaves it paused, and posts a one-time notice so you can resume manually.

How it decides to resume: for Claude it reads your actual plan usage and only resumes when credits are genuinely available again; for every other provider (and Claude on an SSH remote) it simply retries on the interval - if the limit is still in force the agent re-pauses and the next check tries again. Probing is cheap, so it keeps trying the whole window.

This survives a full app restart. If you reboot while an agent is limit-paused, Maestro restores the pause and resumes the **agent's conversation** (it continues from its own transcript) and drains any work you had queued. One caveat: the Auto Run / Goal-Driven **loop controller** does not survive a restart - the agent session and its queued messages resume, but the orchestration loop that was stepping through your document does not pick back up automatically. Manually resolving the error, or manually resuming or stopping the agent, always takes precedence and cancels auto-resume for that agent.

## Auto-Resume After an Error

A provider limit is not the only thing that stops a run. An ordinary mid-run failure also parks the run and waits for someone to click **Resume**, which on an unattended overnight run means the run is dead until you notice. Auto-resume is the fallback for that case, and it is configured **per run** in the launch modal, under **If this run hits an error**:

- **Auto-resume after** (on by default) - whether Maestro clicks Resume for you.
- **Wait** (default 5 minutes) - how long it waits before each attempt.
- **Max auto-resumes** (default 5) - how many automatic attempts the run gets before it stops trying.

The count is per run, not per error: five failures spread across a long run exhaust it even if each one failed differently. Resolving an error yourself does not buy the run a fresh set of attempts, but it does cancel any resume that was already scheduled.

Quota pauses are deliberately excluded - those belong to [Auto-Resume on Limit](#auto-resume-on-limit), which waits for the window to genuinely reopen instead of spending all five attempts hitting the same wall. This picks up everything else.

### The ERR badge

While a run is stopped on an error, the agent carries an **ERR** badge in the Left Bar:

- **Amber** - another automatic resume is still scheduled. The tooltip says when, and which attempt it is. Leave it alone.
- **Red, pulsing** - the run is waiting on you, either because the attempts are spent or because this run turned auto-resume off.

The badge disappears when the run continues, so a run that rescued itself leaves nothing behind to chase.

## Marker Pills

Every Maestro marker is an HTML comment, which means it renders as nothing. That is right for the file - other markdown tools ignore it, and an agent editing the document leaves it alone - but it is wrong for you. Two of the three markers do not merely change how a run behaves, they stop it:

- A leftover **HITL gate** pauses every re-run until someone passes it.
- A leftover **halt marker** makes Auto Run refuse to start at all.

Both present the same way: you press **Run** and nothing happens, with the cause sitting in text the panel does not draw.

So Maestro renders each marker as a small pill wherever the document is previewed - the Auto Run panel, the file preview, the wizard's document editor, and the Playbook Exchange preview. The pill says what the marker **does**, not what it is called:

| Pill                          | Meaning                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| ⏸ **Pauses here**             | A live HITL gate. The run stops here until you click **Done, Resume**.                                 |
| ✓ **Approved**                | A gate you already passed. Inert, shown dimmed.                                                        |
| ■ **Halted**                  | A halt marker. Auto Run will refuse to start until you delete it.                                      |
| ◆ **high model, high effort** | A model hint. Full strength when it governs the next task, slightly muted when it governs a later one. |
| ◆ **Unknown setting**         | A misspelled value. It will be ignored at run time.                                                    |

A pill carries the marker's reason text alongside it, so a gate reads as "Pauses here - Add STRIPE_SECRET_KEY to .env" rather than making you go find out why. A model hint carrying a `reason` gets an **ⓘ** instead; hover it to read the justification without it taking up a line in the document.

Pills reflect **state, not just presence**. A gate above an unchecked task and a gate above a checked one are nearly identical in the source, but only the first will stop your run, so only the first is drawn as live. The same applies to model hints, in three states rather than two:

| Drawn as              | Meaning                                                                    |
| --------------------- | -------------------------------------------------------------------------- |
| Accent, full strength | Governs the next task Auto Run will dispatch                               |
| Accent, muted         | Governs a phase further down that the run has not reached yet              |
| Dimmed                | Every task below it is done, or a nearer marker replaced it. Doing nothing |

So a document-wide `low` with a `high` phase halfway down shows the `low` at full strength and the `high` muted, and they swap as the run moves past the boundary. Markers inside fenced code blocks draw no pill at all, which is why the examples throughout this page render as plain text.

Marker pills appear only on document surfaces. An agent that mentions the marker syntax in a chat message is describing a marker, not configuring one, so that text keeps rendering as ordinary prose.

## Human-in-the-Loop Gates

When a task needs a person - manual testing, visual judgment, sign-off, or a credential only a human can obtain - the agent writes a gate marker on its own line above that task:

```html
<!-- MAESTRO:HITL reason="Add SENDGRID_API_KEY to .env before the mailer tasks run" artifact="https://staging.example.com/checkout" -->
```

In the desktop app the run **pauses** there, surfaces the reason (and the optional `artifact` to look at) in the Auto Run panel and a toast, and waits. When you have done the step, click **Done, Resume**: Maestro writes a ticked `Human step done` box under the marker, so the gate shows as Approved and a re-run does not stop there again. That is a deliberate, visible pause, the opposite of a stall.

A headless CLI run has no human to wait for, so `maestro run-playbook` reports the gate as a `document_gated` event naming the reason and the line, then moves to the next document. The marker means the same thing on both surfaces; only the response differs.

Use a gate sparingly. Auto Runs are meant to run unattended, so human work (review, sign-off, a visual check, a real API key) belongs in a trailing **Manual Follow-Up (not executed by Auto Run)** section by default, where it never stops the run. A gate earns its place only when you want the run to stop at that point, or the next tasks cannot execute at all without something only you can supply. Reaching for the halt marker instead is worse still: it throws away every remaining task in every remaining document because one task needed a signature.

## Stalled Documents

A task the agent cannot finish stays unchecked, and an unchecked task is a task the engine will dispatch again. Left unbounded that is an infinite loop, so both engines count consecutive runs that moved no checkbox and give up on the document after **three** of them.

Progress is measured by checkbox, never by document bytes. An agent that cannot do the work usually writes an explanation into the file instead, and a byte comparison would read that as progress and let the loop run forever. Ticking a box counts; adding or removing tasks counts; a thousand words of apology does not.

When a document stalls, the playbook **continues to the next document** - only that document is abandoned. The desktop app records a History entry and raises a warning toast; the CLI emits a `document_stalled` event naming the reason and how many tasks were left. On the desktop a watchdog failure (the agent hung or blew its time budget) trips the threshold immediately rather than spending two more dispatches to reach the same conclusion.

This is why an agent almost never needs the halt marker. A stuck task resolves itself.

## Halt Marker (Agent Early Exit)

Sometimes the agent itself discovers that the rest of the playbook cannot meaningfully proceed - a missing dependency, a broken precondition, an ambiguous spec it cannot resolve, or a destructive change it refuses to make. In that case the agent can abort the entire run by writing a halt marker into the current document:

```html
<!-- maestro:halt: brief reason here -->
```

When the engine re-reads the document after the task and finds this marker, it stops dispatch immediately:

- No further tasks in the current document
- No further documents in the playbook
- The reason text is recorded in the History panel
- A `halt` event is emitted to the JSONL stream, followed by a `complete` event with `success: false` and the same reason

The bare form `<!-- maestro:halt -->` works without a reason, but agents are instructed to always include one. The agent should leave the unfinishable task **unchecked** so you can see exactly where execution stopped.

This is distinct from clicking **Stop** (a manual user action) or a single task simply failing (which by default does **not** halt the playbook - Auto Run is designed to run independent tasks, so one failure doesn't invalidate the rest).

Halting should be **rare**. Agents are told to reserve it for the case where continuing would actively waste work or cause harm, and to reach for other mechanisms first:

| Situation                                                              | Right mechanism                                        |
| ---------------------------------------------------------------------- | ------------------------------------------------------ |
| A task needs a person                                                  | Manual Follow-Up bullet; a HITL gate only to stop here |
| A task the agent cannot do                                             | Leave it unchecked; the stall guard skips the document |
| One task failed, others are independent                                | Nothing; the run continues                             |
| Everything downstream is now invalid, or continuing would cause damage | Halt                                                   |

A stale halt marker left in a document will block re-runs with an error naming the file and line - Auto Run refuses to start so previously-halted work isn't silently replayed. Remove the marker before launching the playbook again.

### The marker has to stand alone

A halt marker is a statement that the run **has** stopped, not a conditional that says when it should. To keep a playbook from halting itself just by describing the feature, three positions are read as quotation and ignored:

| Position                              | Read as     |
| ------------------------------------- | ----------- |
| Inside a fenced code block            | Example     |
| Inside inline backticks               | Example     |
| On a `- [ ]` or `- [x]` checkbox line | Example     |
| Alone on a line in the document body  | A real halt |

That is why the code blocks on this page do not brick this document, and why a playbook can safely contain a task like "Run the test suite. If it fails in a way that invalidates later tasks, halt the run." Write halt conditions in words; leave the literal marker to the agent that actually hits one.

## Parallel Auto Runs

Auto Run can execute in parallel across different agents without conflicts - each agent works in its own project directory, so there's no risk of clobbering each other's work.

**Same project, parallel work:** To run multiple Auto Runs in the same repository simultaneously, create worktree sub-agents from the git branch menu (see [Git Worktrees](./git-worktrees)). Each worktree operates in an isolated directory with its own branch, enabling true parallel task execution on the same codebase.

### Run in Worktree

You can dispatch an Auto Run directly into a new git worktree from the run configuration modal. This spins up an isolated branch and directory for the entire run, keeping your main working tree clean.

![Run in Worktree](./screenshots/autorun-worktree.png)

| Option                              | Description                                                                                |
| ----------------------------------- | ------------------------------------------------------------------------------------------ |
| **Dispatch to a separate worktree** | Toggle to enable worktree isolation for this run                                           |
| **Worktree selection**              | Create a new worktree or select an existing one                                            |
| **Base Branch**                     | The branch to base the new worktree on (e.g., `main`)                                      |
| **Worktree Branch Name**            | Name for the new branch - also used as the worktree directory name                         |
| **Automatically create PR**         | When checked, Maestro opens a pull request from the worktree branch when the run completes |

This is the recommended workflow for longer Auto Runs - your main branch stays untouched, all changes land on a dedicated branch, and you get a PR at the end ready for review.
