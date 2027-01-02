---
title: Director's Notes
description: Aggregate history from all agents into a unified timeline with AI-powered synopsis generation.
icon: clapperboard
---

Director's Notes is your bird's-eye view of everything happening across all your AI agents. Instead of switching between tabs to check what each agent has been doing, Director's Notes aggregates all history entries into a single, searchable, filterable timeline - and can generate an AI-powered synopsis of recent activity.

<Note>
Director's Notes is an **Encore Feature** and is on by default. Turn it off in **Settings > Plugins** to remove the shortcut, menu entry, and command palette action.
The Settings tab is called **Plugins** in v0.18.x and later. On **v0.17.4** and earlier it is called **Encore Features**.
</Note>

![Encore Features settings panel](./screenshots/encore-features.png)

## Opening Director's Notes

**Keyboard shortcut:**

- macOS: `Cmd+Shift+O`
- Windows/Linux: `Ctrl+Shift+O`

**From Quick Actions:**

- Press `Cmd+K` / `Ctrl+K` and search for "Director's Notes"

## Tabs

Director's Notes has these tabs. **Computer History** shows only while that feature is on:

### Unified History

The primary view - a chronological list of all history entries from every agent, newest first.

![Director's Notes Unified History](./screenshots/directors-notes-history.png)

**Filtering:**

- **AUTO / USER** toggle buttons filter by entry type
- **Search** (`Cmd+F` / `Ctrl+F`) filters by summary text or agent name
- **Groups** (beside the search box) narrows the history, the stats, and the activity graph to one or more Left Bar groups. Each group you pick shows as a pill; a group includes the groups nested in it. Closing the search clears the selection
- **Activity Graph** shows entry distribution over time; right-click to change the lookback window (24 hours through all time)

**Stats Bar:**
A centered aggregate stats bar displays key metrics across the current dataset:

- Total queries, sessions, AUTO entries, USER entries, and total cost

**Entry Details:**
Each entry shows:

- **Agent name** - which Maestro agent produced the entry
- **Task name pill** - clickable link to the originating session
- **Type badge** (AUTO or USER)
- **Summary** of what was accomplished
- **Duration** and **cost** (when available)
- **Timestamp**

Click any entry to open the **Detail Modal** with full response text, token breakdown, and navigation controls (Prev/Next or arrow keys).

**Session Navigation:**
Click the session pill on any entry to jump directly to that agent's tab - Director's Notes closes and focuses the agent with the relevant session loaded.

**Infinite Scroll:**
Entries load progressively (100 at a time). Scroll to load more as needed.

**Work from other machines:**
Every tab reads two sources, and so does the AI synopsis:

- **This machine's agents**, including any whose process runs over SSH. A remote agent you drive from here is recorded here, so its runs are always covered.
- **Peer Maestro instances** that worked on the same project from a different machine, via [Cross-Host Shared History](/history#cross-host-shared-history). Their entries carry the originating hostname, and their agents appear in the list named `Agent (hostname)`.

The second source needs the **Share history in the project folder** toggle turned on, both on the SSH agent here and on the agent over there. Without them, Director's Notes sees only what this machine did.

### AI Overview

An AI-generated synopsis of recent activity across all agents. This tab uses a configurable AI provider to read history files and produce a structured report.

![Director's Notes AI Overview](./screenshots/directors-notes-ai-overview.png)

**Controls:**

- **Lookback slider** - Adjust from 1 to 90 days to control the analysis window
- **Rich / Plain toggle** - Switch between the Rich dashboard and the Plain markdown view (see [Reading modes](#reading-modes-rich-and-plain) below)
- **Refresh** - Regenerate the synopsis with current settings
- **Save** - Export the synopsis as a markdown file
- **Copy** - Copy the synopsis to the clipboard as readable markdown
- **Font zoom** - A circle in the top-right corner of the notes that expands to an **A- / A+** pill on hover or keyboard focus. It scales the reading text in both Rich Mode and Plain Mode, and Maestro remembers the size you picked. The stat cards and charts around the notes keep their own sizing: they are chrome, not reading text.

**Stats Bar:**
After generation, a stats bar shows:

- Number of history entries analyzed
- Number of agents with activity
- Generation time

**Synopsis Content:**
The AI produces a structured report organized by agent/project with sections for:

- **Accomplishments** - What was completed
- **Challenges** - Issues encountered or unresolved
- **Next Steps** - Recommended follow-up actions

#### Reading modes: Rich and Plain

The AI Overview renders the same synopsis two ways, switchable with the **Rich / Plain** toggle:

- **Rich** (default) is a dashboard. Deterministic widgets - stat cards, an activity timeline, success/failure and source breakdowns, and per-agent activity - are computed directly from your history (never inferred by the AI), and the Accomplishments / Challenges / Next Steps narrative renders as styled section cards beneath them.
- **Plain** is the classic reading view: the narrative as a clean markdown document, with no widgets.

**Copy** and **Save** always export the Plain markdown regardless of the mode you're viewing, so a copied or saved synopsis is the readable report - not the dashboard's underlying data.

You can set which mode opens by default in **Settings > Plugins > Director's Notes**; the in-tab toggle overrides it for the current session.

When [Maestro Crew](./crew) is enabled, Rich Mode also renders a `$0` deterministic **Crew Shift Handoff (Standup)** card summarizing recent Crew efforts, audited VV delta, watchdog flags, and open `[CREW-PUSHBACK]` items with one-click **Open in Crew HQ** navigation.

#### Jumping between sections

Both reading modes carry the same table of contents as the Markdown file preview, in the same place (the round button at the bottom right) with the same behavior:

- Toggle it with the **Table of Contents** shortcut (<kbd>Cmd</kbd>/<kbd>Ctrl</kbd> + <kbd>\\</kbd>) or by clicking the button.
- The first entry is focused when it opens, so <kbd>↑</kbd> / <kbd>↓</kbd> (plus <kbd>Home</kbd> / <kbd>End</kbd>) move through sections and scroll as you go.
- Clicking an entry scrolls to that section and leaves the panel open, so you can jump a few times in a row.
- **Top** and **Bottom** jump to the ends of the report.
- Clicking the heading count in the panel header lists fewer heading levels.
- <kbd>Esc</kbd> or a click outside dismisses it, leaving Director's Notes open.

Rich mode lists the dashboard widgets followed by the narrative sections; Plain mode lists the narrative headings.

#### When the AI's output cannot be parsed

The synopsis agent returns a structured narrative, and both reading modes render from it. If a run comes back malformed (cut off mid-response, or with formatting the parser rejects), Maestro salvages the readable portion and shows it with a banner saying what had to be recovered - a partial report is never presented as a complete one. When nothing usable survives, both modes show a parse-failure banner with the raw output preserved behind **View raw output**. Neither mode ever renders the raw structured output as if it were the report.

**Grouping:**
Inside each section the bullets are bucketed under a subheading so you are not re-deriving who did what on every line. An agent that belongs to a Left Bar group is filed under the group (emoji and all), and each bullet keeps a small pill naming which member did it. An agent with no group gets its own subheading, and the pill is dropped because it would only repeat the heading. A section whose bullets all share one owner stays a flat list.

The grouping comes from Maestro's own session and group state, not from the AI, so it always matches what the Left Bar shows. It applies to Rich Mode, Plain Mode, Copy, and Save alike.

**Provider Configuration:**
Choose who writes the synopsis in **Settings > Plugins** under Director's Notes, with **Written by**:

- **Agent** (the default): an installed provider agent (Claude Code, Codex, OpenCode, and others) reads each agent's history file with its own tools.
- **Local model**: any text model [Local Models](./local-models) can reach writes it: a model you downloaded, the Maestro model server, Ollama, LM Studio, or another OpenAI-compatible server. A local model has no file tools, so Maestro reads the history on this computer and hands it the summary line of each entry, newest first, as much as the model's context holds. When it cannot hold the whole window, the synopsis covers the newest entries and the model is told how many older ones were left out. Nothing leaves your computer unless the model you choose runs on a server somewhere else.

The default lookback window is also configurable there.

#### Ideal End State

An optional free-form description of where you are trying to get the fleet to: the projects in flight, which agents belong to each, and what finished looks like. Set it in **Settings > Plugins** under Director's Notes.

Leave it empty and the synopsis is generated exactly as described above. Fill it in and three things change:

- **Reading priority** - Sessions named in the end state are read first and in the most depth. Every session in the window is still covered; the detail budget just shifts toward what you said matters.
- **Framing** - Accomplishments, Challenges, and Next Steps favor items that bear on the end state, so Next Steps reads as "what moves us toward the target" rather than a generic backlog.
- **A fourth section** - **Progress Toward Ideal End State** is added after Next Steps, measuring how far the window moved you. It calls out what got closer, what saw no activity at all (flagged as a warning), what looks finished, and where current work appears to diverge from the target.

The field accepts up to 4,000 characters and applies to the CLI synopsis (`maestro-cli notes --ai`) as well as the desktop AI Overview.

<Note>
The AI Overview tab becomes available once the synopsis has finished generating. A spinning indicator on the tab shows generation is in progress. Results are cached for the session - switching tabs won't trigger a regeneration.
</Note>

#### Computer History

With [Computer History](./computer-history) on, the AI Overview can read its digests as well as your agents' history. History says what the agents did; the digests say what you did around it. The overview then knows:

- **What became of the work** - an agent's change that you reviewed, merged, or sent is reported that way.
- **What held you up** - waits on people, and problems you kept returning to.
- **What is still open** - open items from the digests join Next Steps, and follow-ups you already did are dropped.

Work that no agent did appears in the same sections, grouped under **Outside Maestro**.

It is off by default. Turn it on with the **Computer History** button beside **Regenerate**, then regenerate. The bar under the buttons shows how many digests went in. The switch is also in **Settings > Plugins** under Director's Notes.

<Warning>
Your synopsis provider reads the digests. If it is a cloud model, summaries of your screen activity leave this computer. Only the desktop app or `maestro-cli` on this computer can change the switch, and a synopsis requested from a web browser never uses the digests.
</Warning>

### Help

A built-in reference guide explaining all Director's Notes features, entry types, keyboard shortcuts, and workflows.

## Keyboard Shortcuts

### Modal

| Shortcut                       | Action                                |
| ------------------------------ | ------------------------------------- |
| `Cmd+Shift+O` / `Ctrl+Shift+O` | Open Director's Notes                 |
| `Cmd+Shift+[` / `Ctrl+Shift+[` | Previous tab                          |
| `Cmd+Shift+]` / `Ctrl+Shift+]` | Next tab                              |
| `Esc`                          | Close modal (or close search if open) |

### Unified History

| Shortcut           | Action                              |
| ------------------ | ----------------------------------- |
| `Cmd+F` / `Ctrl+F` | Open search filter                  |
| `Up` / `Down`      | Navigate between entries            |
| `Enter`            | Open detail view for selected entry |
| `Esc`              | Close search or close detail view   |

### Detail View

| Shortcut         | Action                          |
| ---------------- | ------------------------------- |
| `Left` / `Right` | Navigate to previous/next entry |
| `Esc`            | Close detail view               |

## Settings

Access Director's Notes settings via **Settings > Plugins**:

| Setting                              | Description                                                                                         |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| **Written by**                       | **Agent** (the default) or **Local model**. The settings below the toggle follow the choice         |
| **Synopsis model**                   | With **Local model**: which local model or model server writes the synopsis                         |
| **Use the first available provider** | On by default. Picks an installed provider each time the synopsis runs, so you never have to choose |
| **AI Provider**                      | Which agent generates the AI Overview synopsis. Only used when the setting above is off             |
| **Default Lookback**                 | Default number of days for the AI Overview lookback slider                                          |
| **Default Mode**                     | Whether the AI Overview opens in Rich or Plain mode                                                 |
| **Custom Path**                      | Optional custom binary path for the synopsis provider                                               |
| **Custom Args**                      | Optional custom arguments for the synopsis provider                                                 |
| **Ideal End State**                  | Optional goal description that prioritizes named projects and adds a Progress section to the notes  |

Auto-selection resolves at generation time against the providers actually installed, in this order: Claude Code, Codex, OpenCode, Factory Droid, Copilot-CLI. Turn it off to pin the synopsis to one agent - the picker, Custom Path, and Custom Args only apply to a pinned provider.

The **Synopsis model** is the **Director's Notes** row in **Settings > Models > System Two**, so changing it in either place changes both. From the CLI, `maestro-cli models assign directors-notes <source>` sets it (for example `local:<model-id>` or `endpoint:<endpoint-id>:<model>`). Until you choose a model it follows the **Agent model** of the [Model Map](./local-models#model-map), and only when that is a local model or a model server.

## Tips

- **Use AI Overview after an Auto Run session** to get a quick summary of everything that was accomplished across all agents
- **Search by agent name** in Unified History to isolate work from a specific project
- **Right-click the activity graph** to quickly change the time window without scrolling
- **Save or copy the synopsis** to include in standup notes, PRs, or project documentation
- **Session navigation** lets you jump directly from a history entry to the agent that produced it - great for resuming or reviewing work

## Pulling Notes from the CLI

The same unified history and AI synopsis are available from [`maestro-cli`](./cli#directors-notes), so you can pipe Director's Notes into shell scripts, cron jobs, or your own reporting tools without opening the app.

```bash
# Plain-text recap of the last 3 days
maestro-cli director-notes history -d 3

# Markdown recap of the last day, ready to paste into a doc or PR
maestro-cli director-notes history -f markdown -d 1

# Only the work you initiated (skip AUTO entries from Auto Run)
maestro-cli director-notes history --filter user -l 50

# One or more Left Bar groups, by name or ID
maestro-cli director-notes history --group infra research

# JSON for piping into jq, a dashboard, or your own tooling
maestro-cli director-notes history --json -d 7

# AI synopsis of the past day (requires the desktop app to be running)
maestro-cli director-notes synopsis -d 1
```

### Generating a weekly report

Combine `synopsis` with a redirect (or your favorite scheduler) to produce a self-serve weekly report:

```bash
# Write this week's synopsis to a dated markdown file
maestro-cli director-notes synopsis -d 7 -f markdown \
  > ~/Documents/maestro-weekly-$(date +%Y-%m-%d).md
```

Schedule it with `cron`, `launchd`, or [Maestro Cue](./maestro-cue) on a weekly interval to wake up to a fresh status report every Monday. Pair it with `maestro-cli notify toast --open-file <path>` if you want a clickable in-app reminder when the report lands.

<Note>
`history` reads directly from disk and works offline. `synopsis` needs the Maestro desktop app running because it dispatches the prompt through your configured AI provider.
</Note>
