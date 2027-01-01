---
title: Maestro Crew
description: Watch Crew and CrewFlashMob multi-persona workflows live, read audited persona dossiers, compare how AI models perform by type of work, and install or validate Crew in one click.
icon: users
---

**Maestro Crew** is a built-in [Encore Feature](/encore-features) (plugin ID `com.maestro.crew`). It is off by default. It turns Maestro into a live control room for [Crew](https://github.com/openasocket/CrewFlashMob) and CrewFlashMob multi-persona workflows.

When Maestro Crew is off, it leaves no footprint: no file watchers, no background timers, no open database files, no shortcuts, no menu items, no Command Palette entries, and `maestro-cli crew` does not show in `--help`.

## Enabling Maestro Crew

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) and go to the **Plugins** tab.
2. Open the **Maestro Crew** card and turn on **Enable**.

The card's **Settings** tab holds all Crew options. See [Crew Settings](#crew-settings).

### Setup Check and One-Click Install

Turning Maestro Crew on **never** downloads anything and never changes `~/.claude`, `~/.codex`, or `~/.gemini`. Maestro runs a fast, read-only readiness check and shows the **Crew Setup Card**. The card is in the Maestro Crew settings, and it also shows as a banner at the top of **Crew HQ** while setup is not complete.

The check looks for:

- `git` and `node` 18 or later.
- The `crew-flashmob` CLI and a local `CrewFlashMob` checkout.
- `$CREW_CONFIG_DIR/registry.json` and the installed personas (the Founding 5 and all 15 public personas).
- Crew skills in each provider you have installed: `claude`, `codex`, `antigravity`, `opencode`, `grok`, `copilot`, `pi`, and `gemini`.
- Antigravity skills-only mode. The check warns when old custom agents are still in `~/.gemini/antigravity/agents`.

`$CREW_CONFIG_DIR` is the `CREW_CONFIG_DIR` environment variable when set, else `~/.config/crew` (on Windows, `%APPDATA%\crew` when that folder exists and `~/.config/crew` does not).

If a component is missing, the card lists it and offers:

- **One-Click Install** (or **Install Missing Components**). Progress shows in phases (`Checking`, `Downloading CrewFlashMob`, `Installing Personas`, `Configuring Harnesses`, `Validating`) with a log drawer and a **Cancel** button.
- **Customize & Preview**. Pick a persona preset (**All 15 Personas (Default)**, **Founding 5**, **Executive**, **Build**, **Ops**, **Growth**, or **Custom**), pick the providers to set up, and pick the Antigravity mode (`skills`, the default, or `agents`). Click **Preview Plan (`--dry-run`)** to see every target before anything is written.
- **Crew Ready receipt**. After an install, Maestro runs `crew-flashmob doctor`, `crew-flashmob status`, a `crew-flashmob plan --dry-run` smoke check, and the [Chaos Drill](#security-and-privacy). The card then becomes a small green **Crew Ready** receipt with **Re-validate** and **Update Crew** buttons. **Hide** removes the banner from Crew HQ; **Show Banner in Crew HQ** in settings brings it back.

<Note>
The installer runs commands without a shell, accepts only known presets and modes, passes a limited set of environment variables, clones only from `https://github.com/openasocket/CrewFlashMob.git`, refuses symlinked target folders, and runs one install at a time. Install, update, and path overrides work only from the desktop app and from `maestro-cli` run by a person. The browser (web-desktop) client and CLI calls made by an agent are refused.
</Note>

## Opening and Closing Crew HQ

When Maestro Crew is on, you can open **Crew HQ** in these ways:

- **Hotkey**: `Ctrl+Cmd+C` (macOS) or `Ctrl+Win+C` (Windows and Linux). It toggles Crew HQ. It does not take over copy (`Cmd+C` / `Ctrl+C`).
- **Command Palette** (`Cmd+K` / `Ctrl+K`): `Crew: Open Crew HQ`, `Crew: Live Stage`, `Crew: Team Roster & Dossiers`, `Crew: Watercooler`, `Crew: Shift Handoff Standup`, `Crew: Executive Review & Yearbook`, `Crew: Toggle Floating Stage`, or `Crew: Run Chaos Drill`.
- **Left Bar**: click **Crew HQ** in the hamburger menu. While a FlashMob runs, a count on its icon shows how many personas are engaged, and its tooltip adds how many tasks are active. You can also click the live Crew pill in the Left Bar footer (turn it off with **Ambient Crew Footer Trigger** in settings).
- **CLI**: `maestro-cli open crew --tab <stage|roster|models|watercooler> [--persona <id>]`. `--persona` opens that persona's dossier.

Two more shortcuts have no default keys. Bind them in **Settings > Shortcuts**: **Crew: Open Team Dossiers** and **Crew: Dock / Float Live Stage**.

The Crew HQ header has four tabs (**Live Stage**, **Team Roster**, **Model Efficacy**, **Watercooler**), a **Current Workspace** / **All Workspaces** switch, and buttons for the setup banner, the **Shift Handoff** standup, the **Executive Review & Yearbook**, **Refresh**, and **Pop out**.

**Escape** works in steps. Each press closes the top item first: an open drawer, then a filter, then a selection, then an open dossier. When nothing is left, Escape parks Crew HQ. The **ESC** button in the header parks it at once. A parked Crew HQ keeps its state, and stops live updates and animations until you open it again.

### Floating Pop-Out

Click **Pop out** in the header (or run `Crew: Toggle Floating Stage`) to turn Crew HQ into a floating panel that you can drag anywhere in the Maestro window. You can then type in your agent tab and still watch handoffs and gate results. Click **Dock** to put it back in the center. Maestro remembers the panel position.

## Live Stage

The **Live Stage** tab shows active and recent Crew FlashMob tasks in the current workspace. To see all workspaces, select **All Workspaces**. Maestro then shows an enclave notice.

At the top level, Live Stage has these tabs:

- **Sessions**: your Maestro sessions that use Crew, when there are any. Click a session to open its own tabs: **Team Roster**, **Agents & Tabs**, **Workflow & Gates**, and **Board Stream**.
- **Team Roster**: the personas on the current task and what each one does.
- **Workflow & Gates**: task progress, faults, open pushbacks, the watchdog, the UML diagram, and **Save DAG as Draft Playbook**.
- **Board Stream**: the live FlashMob board.

When there is no Crew data yet, click **Sample Run** to see a read-only preview. A sample run never writes to your stats.

### Roster Strip and Persona Colors

The roster strip shows the active personas with their alter-ego names, state pills (`engaged`, `verifying`, `blocked`, `hired`, `benched`), and portraits or monograms. Each persona has a stable color that meets WCAG AA contrast (`4.5:1` or more) in every theme. Built-in personas have fixed colors. Custom personas get a color from their name. In **Colorblind Mode**, Maestro uses an 8-color Okabe-Ito palette and adds a shape to each persona color. Status colors (`Working`, `Reviewing`, `Blocked`, `Done`, `Failed`) are separate from persona colors.

### Transactions and Actions Feed

The feed shows each tool call and each board handoff in one stream. The default filter is **All Crew**. Click a persona to show only that persona. Each row has a persona color bar, a persona badge or a `From -> To` handoff pill, a status icon, the tool or wire tag, the target, and the time. Click a row to see its details.

When several personas share one tab, Maestro finds the author of each tool call in this order:

1. The subagent that made the call.
2. A `SKILL.md`, wire envelope, or owned-path match.
3. The order of turns (marked as inferred).
4. **Coordinator / Shared**, when Maestro cannot tell. Maestro never guesses a persona.

### Workload Bar

A stacked bar above the feed shows each persona's share of the actions. When there is real token data, you can switch to **By Tokens / VV**. Click a segment or a legend pill to show only that persona in the stage and the feed. Click it again to show **All Crew**.

### Four Stage Layouts

The visual stage has four layouts. All four use the same data, a **Time-Travel Replay** slider, and hover and click links to the feed. Maestro remembers your layout. Animations stop when Crew HQ is parked, when the window is not focused, or when reduced motion is on.

- **Atelier** (drafting table): the Coordinator cuts the brief into colored slice tickets, sends them to specialist desks, checks them under a loupe, and stamps them on the shipping pedestal.
- **Switchboard**: a dispatch console with a huddle drum, tubes that carry work to each workbay, a verification gate with a red return loop for pushback, and a split-flap status board.
- **Score**: a musical staff with one colored line per persona, notes for each step, arcs for handoffs, and loops for pushback. More than 8 personas go to a **Tacet / Bench** rail. For long runs, switch between **Recent 30** and **All**.
- **Diorama**: an isometric studio with stations, floor zones (`PLANNING`, `EXECUTING`, verification and shipping), a stage banner (`1 PLAN > 2 WORK > 3 VERIFY/SHIPPED`), a bench for more than 8 personas, floor presets (`Solo`, `Boutique 2x2`, `Full Atelier`), and a selector to replay one user prompt at a time from a live Maestro session.

### Progress, Gates, and the UML Diagram

- **Progress bar and audit pills**: completion per slice, elapsed time, token use, the three CrewFlashMob gates (`Disjoint Ownership`, `1:4 Verified`, `Idempotent Board`), and a result badge (`BULLETPROOF`, `FAULT`, or `UNVERIFIED`).
- **UML diagram**: drawn as SVG with no raw HTML. Switch between **Sequence View** (lifelines and wire-envelope handoffs such as `[RAINMAKER-TASK]` and `[CREW-PUSHBACK]`) and **Activity / Swimlane DAG** (parallel slices, `1:4` verifier gates, and review loops of 2 or more rounds). The overview groups nodes to show at most 9 nodes and 12 connectors. The expanded view shows at most 32 nodes and 64 edges, plus a `+N omitted` node. You can zoom to full screen, move with the keyboard, click a node to open its Maestro tab or dossier, and export `.svg` or `.mmd`.
- **Time-Travel Replay**: drag the slider (or use `--at-step <n>` in the CLI) to step through each board post and handoff.
- **Turn cap reached**: when a persona runs out of turns, the FlashMob board records it, and the progress bar lists each one (persona, turns used against the cap, and the board post). `maestro-cli crew tasks` prints the same lines under the task table, and `--json` returns them as `turnCapAlerts`.
- **Board Stream**: shows `.crew/flashmob/<slug>/board.md` with persona filters. Maestro removes raw HTML, external image links, and hidden bidirectional text characters.

### Pushback Decisions

When a persona raises a `[CREW-PUSHBACK]`, a decision card shows above the diagram and in the Notification Center. Choose **Approve** or **Override**. Override needs a reason of 500 characters or fewer. Maestro sends the decision through the Crew CLI. When the Crew CLI is not installed, Maestro writes the decision to a local journal. You cannot override a `hard-block` or `SafeGate` pushback. CLI calls made by an agent cannot resolve pushbacks.

### Rigor and Autonomy

The header controls set **Autonomy** (`Boardroom`, `Strategic`, `Critical Only`, `Autopilot`) and **Rigor** (`Off`, `Lite`, `Full`, `Paranoid`) for the workspace or for one persona. Maestro saves them in its own `crew-cache.sqlite` and never changes Crew's own files. Maestro asks you to confirm when you raise autonomy or set rigor to `Off`.

### Token Meter and Watchdog

The `[crew-meter]` pill tracks billable tokens and, when the model has a price, the cost in USD (else it shows `Unpriced model`). The watchdog warns about:

- **Burn spikes**: token use far above your 30-day normal. This needs at least 20 earlier turns, and the alert has a cooldown.
- **Retry churn**: more than 3 attempts on one slice, or a slice stuck for more than 20 minutes.

Alerts do not block work. You can snooze them for each run.

### Save DAG as Draft Playbook

A completed task that passed its gates shows **Save DAG as Draft Playbook**. Maestro turns the wave graph into an Auto Run playbook. The file stays inside the repository, HTML comments and Auto Run markers are removed, checkboxes copied from the board are made inactive, and the document starts with an `UNTRUSTED REPO SOURCE - REVIEW BEFORE RUNNING` banner. The playbook opens for review and never runs by itself.

### Hosted Peers (Federation)

When [Federation](/federation) hosts are connected, a **HOSTED** pill lets you look at Crew activity on a remote host. Maestro reads it over the authenticated, SSH-forwarded Federation link. It keeps the data in memory only, with size and rate limits, and does not mount remote folders or write local databases. Regulated enclaves on the host stay hidden. The view has a **Read-Only Mirror** badge, and every action that would change something is turned off. The hosted view is available in the desktop app only.

## Squad Draft Picker and Diff Attribution

- **Squad Draft Picker**: in the composer toolbar, the phone composer options sheet, the Prompt Composer, and the Batch Runner. Pick a preset (**Auto (Crew Picks Team)**, **Fast Spike**, **Core Build**, **Founding 5**, **Security Red-Team**, **Ops Squad**, **Growth Squad**, **All Core (8)**) or pick up to 8 personas yourself. The picker shows an **Estimated Relative Token Weight**. It uses your own medians when there are 5 or more earlier runs, and fixed estimates when there are fewer. It never shows a made-up price. Maestro attaches a short `[CREW-DRAFT]` directive when you send. The directive is not pasted into your message. While Maestro is open, each agent keeps its squad selection for each working directory when you switch away and return.
- **Git Diff Persona Attribution**: in the Git diff viewer, a pill beside each file header shows which persona changed the file, and how Maestro knows: `Board Slice` (from the FlashMob plan or board) or `Git Trailer (Unverified)`. The pills do not move the layout.

## Team Roster and Dossiers

The **Team Roster** tab lists the 15 built-in Crew personas, plus local personas in `$CREW_CONFIG_DIR/registry/personas/*.json` and personas from plugins. Filter by squad (**All**, **Governance**, **Core Build**, **Ops**, **Growth**), search by name or role, switch between **Card Grid** and **Comparison Table**, and **Hire** or **Bench** a persona.

Click a persona to open its **Dossier**. A dossier needs no other Crew app. Maestro computes it from your live Maestro sessions, the FlashMob boards and wave telemetry in your workspaces, the public Crew repos, and Maestro's own `stats.db` and `crew-cache.sqlite`.

### Audited KPIs

A dossier shows these numbers, in this order:

1. **Audited VV** (Verified Value). It is `0.0` for failed gates, work that was not accepted, retry churn, Go Fast runs, team contributions that are rejected or pending, and Maestro turns that were not verified.
2. **First-Pass Gate Rate**, with a 95% Wilson confidence interval and a sample-size label (`Early Signal` below 5, `Developing` below 20, `Established` at 20 or more).
3. **VV/$** and **VV per 1M billable tokens**. A pill warns when fewer than 80% of turns have a price.
4. **Token use**: billable and gross tokens, cache hit rate, and turn latency (`p50`, `IQR`, and `p95` when there are 20 or more turns).

A dossier also shows the persona's **Rigor** and **Autonomy** badges, alter-ego switch, nickname, three non-negotiable gates, and a **Trophy Case** earned from the persona's FlashMob runs: `clean_sweep_streak` (10 slices in a row that passed their gates on the first try and were accepted) and `personal_best_yield` (the best single run's verified value per 1M billable tokens). Trophies count only audited VV, and never Go Fast runs or retry churn.

The **Export** button copies the dossier as Markdown to the clipboard. Watercooler banter and kudos are not included. Turn on **Sanitized Share Mode** in Crew settings (or run `maestro-cli crew settings set sanitizedShareMode true`) and the button becomes **Export Sanitized**: project names become codenames and secrets are removed. For a one-off sanitized share card, use `maestro-cli crew dossier export <persona> --sanitized`.

### Most Important Contribution Spotlight

Each dossier shows the persona's most important contribution for five time spans:

- **Spans**: `1D`, `1W`, `1M`, `1Q`, and `1Y`.
- **Window modes**: `Rolling` (the default: the last 1, 7, 30, 90, or 365 days) or `Calendar` (in your local time zone).
- **Score**: a contribution score from 0 to 100. More verified value never lowers a score.
- **Receipts**: the winning spotlight expands to show its evidence (effort title, workspace folder name, run or board reference, VV, billable tokens, and cost), and the second and third places. **Pin as Top** lets you choose a different winner. Pinning does not change any VV.
- **Honest empty states**: a span with no verified runs shows `No Verified Activity` or `Unverified Activity Only` and points to the nearest span that has verified work.
- **AI polish (opt-in)**: summaries are free and use no tokens by default. When **Opt-in AI Spotlight & Banter Polish** is on in settings, **Polish Summary (AI)** (or `--refresh --ai`) writes a summary with tools turned off, in an empty temporary folder. Maestro checks that the numbers match the receipt. Providers that cannot run without tools use the free summary.

### Quadrant and Chemistry

Under **Team Roster**, switch between **Roster**, **Quadrant**, and **Chemistry**. Both views are free, run locally, show at most 32 personas, and use the current workspace unless you select All Workspaces.

- **Quadrant**: a scatter plot (with a **Table** option) of `VV/$` against First-Pass Gate Rate. When fewer than 80% of turns have a price, it uses `VV per 1M billable tokens` instead. Bubble size is audited VV. Personas with fewer than 5 verified runs go to a **Low-Sample Bench**. The four corners are **Surgical Aces**, **Heavy Lifters**, **Volatile Bargains**, and **Retry Burners**.
- **Chemistry**: a grid of writer persona against verifier persona (a persona never verifies itself), up to 16 by 16, with a **Table** option. Cells show early signal at 3 slices and a rank at 5. When a verifier approved 15 or more slices and rejected none, the cell shows **Rubber-Stamp Alert** (when later defects exist) or **Low-Friction / Check Rigor**.

## Model Efficacy

The **Model Efficacy** tab shows which AI models do well at which kinds of work, where they are weak, and which team shape and verifier pairing work best. It is free and runs locally. It reads, and never writes:

- `$CREW_CONFIG_DIR/telemetry/crew-hq.sqlite` (with `model-runs.json` and `sessions-cache.json` as fallbacks).
- `$CREW_CONFIG_DIR/model-profiles.json`.
- Each workspace's `.local/wave-telemetry.sqlite`.
- Live FlashMob and Maestro session data. A **live** pill shows how many live runs are included. Runs still in progress do not count toward pass rates until they finish.

### Toolbar and Quick Pick

- **Lens**: **Work Domain** (the default) groups runs by kind of work: `Software Dev`, `UI / UX`, `Security & QA`, `Architecture & Product`, `Marketing & Comms`, `Research & Strategy`, `Ops & Docs`, and any custom domain. `Untagged` is always last. **Task Shape** groups runs by CrewFlashMob task type (`single-slice-bugfix`, `single-slice-feature`, `multi-slice-feature`, `security-audit`, `refactor`, `ux-polish`, `research`, `custom`).
- **Versions**: **Grouped** puts all version tags of a model on one row. **Split** shows each version on its own row.
- **Time span**: `1W`, `1M`, `1Q`, or `All`. The CLI also accepts `1y`.
- **Tuning (N)**: opens the **Harness Profile** drawer. `N` is the number of suggested changes.
- **Quick Pick**: pick a work domain and a priority (`Quality`, `Fastest`, or `Value`). Maestro suggests a worker model, a verifier from a different model family, a team shape, and a confidence level, with **Inspect Runs** and **Diff Profile** shortcuts.

### Five Views

1. **Strengths & Weaknesses** (the default): a 7-axis radar that overlays up to 3 models against the fleet average, a bar chart of how far each model is above or below the average, and a card for each model with **Good At** and **Weak At** badges. Click a card to focus that model.
2. **By Work Type**: one track from 0 to 100 for each domain or task shape, with a risk band (below 50) and a strong band (80 or more). Each provider has its own marker shape, so color is never the only cue. A column shows the **Best** and **Caution** model for each row.
3. **Matrix**: a model by work-type heatmap with a sortable **Table** option. The default value is **Verified Pass %**. The cell border shows the sample size (none, 1 to 2, 3 to 4, or 5 and more). A cell that includes a timeout or a failed run gets a `*` and a warning badge.
4. **Efficiency**: a Pareto frontier scatter plot. The X axis is `Cost / Pass`, `VVU / $`, `Median Speed`, or `VVU / 1M Tok`. The Y axis is `Verified Pass %` or `1st-Pass %`. Models with no price (for example local Ollama or MLX runs) and models with 0% pass go to a separate **Unpriced & Zero-Pass Bench** and are not plotted at `$0`.
5. **Orchestration & Pairings**:
   - **Topology & Slice Size**: compares a single agent with lean and guided FlashMobs, and shows how results change at 1-2, 3-4, and 5 or more slices.
   - **Cross-Family Verifiers**: a heatmap of worker model family against verifier model family. The diagonal is marked `Self N/A`. `RS!` marks a likely rubber stamp.
   - **Persona Lanes & Volume**: a table of persona, lane, and model family, plus a strip with run volume and cache savings for each provider. It shows no file paths or session IDs.

### Evidence and Harness Profile Drawers

Press **Escape** to close a drawer.

- **Evidence drawer**: click a cell, track dot, or scatter point to see first-pass, retried-pass, and failed or timed-out counts, the 95% confidence interval, the retry cost, cost per pass, median speed, VVU, and the run receipts (with secrets removed).
- **Harness Profile drawer**: shows a line-by-line diff for `$CREW_CONFIG_DIR/model-profiles.json`, with the evidence and sample size behind each change. It never suggests a setup with 0% pass or timeouts. Use **Copy Patch**, or **Apply Patch** (desktop app only) and then **Undo** from the toast.

A profile key can be `default`, a model family, or one model ID. When more than one matches, Maestro merges them: the model ID wins over the family, and the family wins over `default`. Prompt weight is `auto`, `lean`, `guided`, or `strict`.

## Shift Handoff, Executive Review, and Yearbook

- **Shift Handoff (Crew Standup)**: a free standup card in [Director's Notes](/director-notes) and in a drawer in Crew HQ (header button or `Crew: Shift Handoff Standup`). It lists completed work, open pushbacks, the change in audited VV, watchdog alerts, and the next slices in the queue. **Polish (AI)** is opt-in and runs with tools off, in an empty temporary folder, with secrets removed.
- **Executive Review & Yearbook** (`1W`, `1M`, `1Q`, `1Y`): open it from the Crew HQ header or `Crew: Executive Review & Yearbook`. Export an Executive Review as Markdown or JSON, or a one-page Yearbook card as SVG, Markdown, or JSON.
  - A period-over-period change needs at least 5 scored slices in both periods. Else it shows `Insufficient Baseline`.
  - The Hall of Fame (**Team MVP**, **Most Important Contribution**, **Biggest Scope Cut**, **Most Brutal Save**) counts only audited work and never Go Fast runs. The **Blooper Award** is separate and always marked `Watercooler · Non-VV`.
  - Yearbook exports are sanitized by default: project names become codenames, regulated enclaves are left out, and the card is stamped `REDACTION VERIFIED`. Clear **Sanitized Export** in the dialog (or pass `--unsanitized`) to keep real names for a local review.

## Watercooler

The **Watercooler** tab adds light, work-safe personality. Nothing here changes audited VV or contribution scores.

- **Banter level**: `Off`, `Playful`, or `Unhinged-Lite`, for all personas or for one. Banter uses free templates by default. It stops while there are active errors or open pushback decisions.
- **Interactions**: **Desk Poke / Vibe Check**, **Roast My Diff / Roast a Teammate**, **Mock 1-on-1 PIP Card**, **Coffee Run / Pep Talk**, and **Manager Stamp & Kudos** (`MVP`, `Needs Coffee`, `On Watch`, `Promoted`, with a note and an optional linked task).
- **Chat with a persona**: type a message, or pick a suggested question (**Introduce yourself**, **What triggers your pushback?**, **How to pass Round 1**, **Who do you clash with?**). The persona answers in character. From the CLI, use `crew banter <persona> --message "<text>"`.
- **Reward signal**: when kudos are linked to a task, Maestro sends a reward signal to the persona's own local learning hook in the Crew repos. This runs in a separate Node process without a shell, with a 4-second limit, a limited environment, and a check of the module before it loads. It never changes VV or scores. If the Crew repos are not installed, the kudos are still saved and the result is `not_installed`.
- Every Watercooler card and kudos entry has a **Non-VV** badge. Dossier exports leave them out unless you pass `--include-banter`.

## Crew-Compatible Auto Run Playbooks

When Maestro Crew is on, the playbook wizards can write playbooks that use Crew personas. Turn on **Crew-compatible Auto Run Playbook** in one of these places:

- The [Onboarding Wizard](/getting-started): on the directory step, and as the **Crew Playbook** pill on the conversation screen.
- The [Inline Wizard](/autorun-playbooks#inline-wizard) (`/wizard`): on the mode prompt, and as the **Crew Playbook** pill in the wizard's input area.

With the toggle on, the wizard asks about scope, risks, and the specialist areas involved. It then writes Auto Run documents with these phases:

1. **Crew Planning & Decomposition**: RainMaker sets the scope, PropellerHead splits the work into slices with separate file ownership, and Hipster writes UI specs when there is UI work. A task writes `.crew/flashmob/<slug>/plan.json` and starts `.crew/flashmob/<slug>/board.md`.
2. **Implementation waves**: tasks for the engineering personas (NeckBeard, Hipster, InfraSmith, CipherPunk, StoryTeller). Planning and review personas never change source code. Each task adds a post to the board so Crew HQ can show the run.
3. **Validation & Adversarial Verification**: EdgeLord, TinFoil, MeasureUp, and UserChamp check the work. A final gate task runs `crew-flashmob board audit` (when the CLI is installed) and the project's tests, type check, and lint.

Every step is a `- [ ]` task that an agent can do alone. Steps that need a person go in a separate **Manual Follow-Up** section that Auto Run does not run.

## Community Persona Packs

A community plugin with no code (`tier: 0`) can add persona badges and plain-text banter through `contributes.crewPersonaPacks`.

- **Opt in first**: a pack from an unsigned or untrusted plugin is never turned on by itself. Open the plugin's details in **Settings > Plugins**, check the preview (marked `Community / Unverified`), and click **Opt In**. Or use `maestro-cli crew packs list|opt-in|opt-out`.
- **Limits**: built-in personas and personas in `$CREW_CONFIG_DIR` always win, and a pack cannot replace or restyle any of the 15 built-in personas. A pack manifest is at most 64 KB, with at most 24 personas and 16 banter lines per persona. Colors must be `#rrggbb`. Banter is plain text of 280 characters or fewer and can use only `{persona}`, `{count}`, and `{streak}`. Maestro refuses packs that contain prompts, skills, commands, VV values, or badges that look official.

## Crew Settings

Open **Settings > Plugins > Maestro Crew > Settings**. The section holds:

- **Crew Setup Card**: readiness, install, update, validate, and **Show Banner in Crew HQ**. It also shows the Crew config folder (read-only).
- **Default Workspace Scope**: **Current Workspace** or **All Workspaces**.
- **Watercooler Banter Level**: **Off**, **Playful**, or **Unhinged-Lite**.
- **Opt-in AI Spotlight & Banter Polish**: off by default. When on, **Polish** buttons can call an AI provider with tools off.
- **Local Inference & AI Synthesis Provider**: send AI polish to a local server (**Local Inference ($0)**) or to a Maestro CLI agent (**CLI Agent**).
  - Local server: pick **Ollama** (default `http://127.0.0.1:11434`) or **OpenAI-Compatible** (default `http://127.0.0.1:1234`), set the endpoint and model, and click **Test & Detect Models**. Only loopback addresses (`127.0.0.1`, `localhost`, `[::1]`) are allowed.
  - CLI agent: **Auto (first zero-tool provider)**, **Claude Code**, **Antigravity**, **Pi**, or **Oh My Pi**. A provider that cannot run without tools falls back to the free templates.
- **Power User Mode (Crew Prompt Customization)**: edit the short directive that Crew adds when you send with a squad draft. The template is at most 3 lines, 320 characters, and about 85 tokens, and can use `{{personas}}`, `{{autonomy}}`, `{{verify}}`, `{{preset}}`, `{{waves}}`, and `{{mode}}`. Use **Save Directive** or **Reset Default**.
- **CrewFlashMob Runtime Controls**: edit the CrewFlashMob runtime files in `$CREW_CONFIG_DIR`, then click **Save CrewFlashMob Config**:
  - **Turn-Cap Policy** (`turn-cap.json`): **Stop and checkpoint on timeout** (stop cleanly instead of raising the cap), **Prompt timeout (s)** (1-600, default 60), **Raise step (turns)** (5-100, default 30), and **Max turn cap** (20-500, default 500).
  - **CLI & Persona Auto-Update** (`auto-update.json`): **Enable 8-hour CLI auto-update**, **Auto-update installed Crew personas**, and **Check interval (hours)** (1-168, default 8). These are blocked when `CREW_ENCLAVE` or an offline policy is set.
  - **User Style & Thinking Profile** (`user-style.json`): **Enable zero-token style directives**, **Max directive bytes** (160-1024, default 480), **Thinking scope**, **Voice scope**, **Depth** (`concise`, `balanced`, `deep`), **Skepticism** (`low`, `medium`, `high`), **Tone**, **Avoid phrases**, and switches for contractions, bullets, and emoji.

  Maestro keeps the status and learned fields in these files when it saves. `maestro-cli crew flashmob-config get` prints every control, and `maestro-cli crew flashmob-config set <key> <value>` changes one (for example `turnCap.maxCapTurns 300`; an unknown key lists every allowed key).

- **Sanitized Share Mode**: off by default. When on, the dossier **Export** button becomes **Export Sanitized**, which replaces project names with codenames and removes secrets. `maestro-cli crew settings set sanitizedShareMode true` does the same.
- **Ambient Crew Footer Trigger**: show the live Crew pill in the Left Bar footer while FlashMobs run (on by default).
- **Chaos Drill Security Self-Test**: **Run Chaos Drill**. See below.

## Security and Privacy

- **Read-only access to Crew data**: Maestro opens Crew's databases (such as `crew-hq.sqlite` and `wave-telemetry.sqlite`) read-only, with bounded queries. It refuses symlinked database files, never checkpoints or deletes `-wal` and `-shm` files, and closes every handle when you turn Crew off. Maestro writes only to its own `crew-cache.sqlite`, and to `model-profiles.json` and the CrewFlashMob runtime files when you save them.
- **Workspace scope and enclaves**: Crew shows the current workspace unless you select **All Workspaces**. Regulated team compartments (`hipaa`, `cmmc`, `finsec`, `itar`, `cui`, `fedramp`, `airgap`, `govcloud`, `regulated_custom`, or any other enclave ID) never mix into other totals. Responses and CLI output never include full workspace paths.
- **Desktop-only and person-only actions**: path overrides, installs, harness profile writes, and runtime config writes work only from the desktop app or a CLI run by a person. The browser client cannot do them. CLI calls made by an agent are refused with `POLICY_DENIED` for setup, settings, roster changes, pushbacks, posture, watchdog acknowledgements, playbook export, persona packs, harness profiles, runtime config, and the chaos drill, both through the running app and when the app is closed. Outside programs (the installer, the reward hook, the Crew CLI) run without a shell and with a limited environment. `model-profiles.json` is written atomically with owner-only permissions.
- **Secret removal and sanitized exports**: every response, CLI output, banter line, spotlight, standup, hosted mirror, and export passes through a scrubber. It removes cloud keys, GitHub and Anthropic tokens, payment card numbers, SSNs, email addresses, `CUI//`, `PHI:`, and `ITAR` markers, and home folder paths. `--sanitized` also replaces project names with codenames (`Project-Cobalt`, `Project-Cedar`, and so on) and stamps exports `REDACTION VERIFIED`.
- **Chaos Drill**: **Run Chaos Drill** in settings, `Crew: Run Chaos Drill`, or `maestro-cli crew chaos-drill` runs a short self-test in memory and a temporary folder. It checks read-only database access, symlink refusal, secret removal, HTML injection blocking, prompt-injection fencing, and graph limits, and reports `BULLETPROOF` or `FAULT`.

`maestro-cli crew chaos-drill` runs inside the desktop app when it is running, and on its own when the app is closed. The browser client cannot start it.

## CLI Reference (`maestro-cli crew`)

The CLI uses the same Crew backend as the app. When the desktop app is running, commands go through it. When it is closed, read and setup commands run on their own. Most commands accept `--workspace <id>`, `--all-workspaces`, `--sanitized`, and `--json`. For every flag, see the [CLI reference](/cli-reference).

### Setup and Diagnostics

```bash
# Check readiness and list missing components (read-only, no network)
maestro-cli crew setup status --json

# Preview an install without writing anything
maestro-cli crew setup install --preset all --antigravity-mode skills --dry-run

# Install CrewFlashMob and personas, and set up the named providers
maestro-cli crew setup install --preset founding-5 --harness claude,codex,antigravity

# Update the local CrewFlashMob checkout and set up the providers again
maestro-cli crew setup update --all-harnesses --antigravity-mode skills

# Run doctor, status, a plan smoke check, and the chaos drill
maestro-cli crew setup validate

# Stop an install or update that is running
maestro-cli crew setup cancel

# Run the security self-test (desktop app must be closed)
maestro-cli crew chaos-drill
```

### Live Stage, Diagrams, and Replay

```bash
# Status, readiness, and VV totals
maestro-cli crew status

# List Crew / FlashMob tasks that are still running
maestro-cli crew tasks --active-only

# Export a Sequence or Activity diagram (optionally at a replay step, sanitized)
maestro-cli crew diagram <task-id> --view sequence --at-step 6 --format svg --sanitized --output ./stage.svg
maestro-cli crew diagram <task-id> --view activity --format mermaid --output ./stage.mmd

# Open Crew HQ in the desktop app
maestro-cli open crew --tab stage
maestro-cli open crew --tab models
maestro-cli open crew --tab roster --persona edgelord
```

### Roster, Dossiers, and Spotlights

```bash
# List personas (by squad, or only installed ones)
maestro-cli crew roster --squad build --installed-only

# Show a dossier, and export a sanitized share card
maestro-cli crew dossier edgelord --horizon month --mode rolling
maestro-cli crew dossier export edgelord --sanitized --output ./edgelord-share-card.md

# Show, refresh, or pin a spotlight
maestro-cli crew highlight edgelord --horizon 1m --mode calendar
maestro-cli crew highlight edgelord --horizon week --refresh --ai
maestro-cli crew pin-highlight edgelord month <candidate-id>
maestro-cli crew pin-highlight edgelord month clear

# Hire, bench, alter-ego, and nickname
maestro-cli crew hire propellerhead
maestro-cli crew bench cloutchaser
maestro-cli crew alter-ego edgelord ruckus-ronica
maestro-cli crew nickname edgelord "Gatekeeper"
```

### Watercooler, Kudos, and Settings

```bash
# Give kudos with a stamp and a linked task (sends the reward signal)
maestro-cli crew kudos edgelord "Caught the WAL symlink attack before release" --stamp mvp --task TASK-42 --task-title "WAL symlink guard"

# Banter, chat with a persona, read the feed, set the banter level
maestro-cli crew banter edgelord --kind roast --target hipster
maestro-cli crew banter edgelord --message "What triggers your pushback?"
maestro-cli crew watercooler --limit 15
maestro-cli crew banter-level playful

# Read or change settings, and force a fresh snapshot
maestro-cli crew settings get --json
maestro-cli crew settings set workspaceScope current
maestro-cli crew settings set sanitizedShareMode true
maestro-cli crew refresh

# Read or change the CrewFlashMob runtime controls (turn cap, auto-update, writing style)
maestro-cli crew flashmob-config get --json
maestro-cli crew flashmob-config set turnCap.maxCapTurns 300
```

`crew settings set` accepts these keys: `workspaceScope`, `defaultWindowMode`, `defaultBanterLevel`, `banterMode`, `spotlightAiPolishEnabled`, `spotlightProvider`, `powerUserMode`, `customDraftDirectiveTemplate`, `localInference` (JSON), `localInference.enabled`, `localInference.protocol`, `localInference.endpoint`, `localInference.model`, `showLiveStatusBarChip`, `notifyOnGateRejection`, `sanitizedShareMode`, `configDirOverride`, and `reposDirOverride`. To change autonomy, use `crew posture set`.

`crew flashmob-config set` accepts `turnCap.default_quit`, `turnCap.promptTimeoutSeconds`, `turnCap.raiseStepTurns`, `turnCap.maxCapTurns`, `autoUpdate.enabled`, `autoUpdate.updatePersonas`, `autoUpdate.intervalHours`, `userStyle.enabled`, `userStyle.scope.thinking`, `userStyle.scope.voice`, `userStyle.maxDirectiveBytes`, `userStyle.thinkingStyle.depth`, `userStyle.thinkingStyle.skepticism`, `userStyle.writingVoice.tone`, `userStyle.writingVoice.avoid` (comma-separated), `userStyle.writingVoice.useContractions`, `userStyle.writingVoice.useBullets`, and `userStyle.writingVoice.useEmoji`. Values outside the ranges shown in settings are refused.

### Control Loop, Analytics, Exports, Hosted Peers, and Packs

```bash
# Squad draft and relative token weight
maestro-cli crew draft --preset founding-5 --waves 3 --autonomy critical-only --json

# List and resolve pushbacks
maestro-cli crew pushback list --json
maestro-cli crew pushback approve PB-01
maestro-cli crew pushback override PB-02 --reason "Approved hotfix exception"
maestro-cli crew pushback guidance PB-03 --reason "Keep read-only fallback when offline"

# Read or set Rigor and Autonomy
maestro-cli crew posture get --json
maestro-cli crew posture set --rigor paranoid --autonomy strategic

# Token meter (add --watch to follow it) and watchdog alerts
maestro-cli crew meter --json
maestro-cli crew watchdog ack alert-01 --persona edgelord

# Which persona changed which file
maestro-cli crew diff-attribution --ref HEAD~1..HEAD --json

# Quadrant, Chemistry, and Trophy Case
maestro-cli crew analytics quadrant --horizon 1m --json
maestro-cli crew analytics chemistry --horizon 1q --json
maestro-cli crew trophies edgelord --json

# Standup, draft playbook export, Executive Review, and Yearbook
maestro-cli crew standup --days 7 --sanitized
maestro-cli crew standup --days 7 --ai-polish
maestro-cli crew export-playbook <task-id> --output ./draft-playbook.md --dry-run
maestro-cli crew export review --horizon 1q --format md --output ./q-review.md --sanitized
maestro-cli crew export yearbook --horizon 1q --format svg --output ./yearbook.svg

# Hosted Crew on Federation peers (read-only)
maestro-cli crew federation peers --json
maestro-cli crew status --remote studio-mac --json

# Community persona packs
maestro-cli crew packs list --json
maestro-cli crew packs opt-in com.community.arcade/retro --json
maestro-cli crew packs opt-out com.community.arcade/retro --json
```

### Model Efficacy and Harness Profiles

`profile-set` and `profile-reset` work only from a CLI run by a person. The browser client and CLI calls made by an agent are refused with `POLICY_DENIED`.

```bash
# Model Efficacy summary (Work Domain lens by default)
maestro-cli crew models
maestro-cli crew models summary --lens domain --horizon all --json
maestro-cli crew models summary --lens taskShape --horizon 1m --split-versions --all-workspaces --json

# Set a harness profile in $CREW_CONFIG_DIR/model-profiles.json
# (the key is "default", a model family, or a model ID)
maestro-cli crew models profile-set claude-sonnet-4-6 \
  --prompt-weight lean \
  --prefer-single-below 3 \
  --board-ceremony minimal \
  --mcp-tools minimal \
  --verifier-ratio 4 \
  --preferred-verifier openai \
  --max-slices 6 \
  --effort high \
  --custom-guidance "Keep slices disjoint and verify cross-family" \
  --json

# Remove a harness profile
maestro-cli crew models profile-reset claude-sonnet-4-6 --json
```
