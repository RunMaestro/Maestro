---
title: Maestro Crew
description: Visualize live Crew FlashMob workflows with deterministic UML diagrams, browse audited persona dossiers with 5-horizon contribution spotlights, and install or validate Crew in one click.
icon: users
---

**Maestro Crew** is a first-party [Encore Feature](/encore-features) (`com.maestro.crew`, off by default) that turns Maestro into a live control room for Crew and CrewFlashMob multi-persona workflows.

While disabled, Maestro Crew leaves zero footprint: no file watchers, no background timers, no open SQLite handles, no shortcuts or menu items, and `maestro-cli crew` stays hidden from `--help`.

## Enabling Maestro Crew

1. Open **Settings** (`Cmd+,` / `Ctrl+,`) and open **Encore** (or **Plugins**).
2. Enable **Maestro Crew**.

### Automatic Missing-Component Detection & One-Click Install

Flipping Maestro Crew on **never** silently downloads repositories or modifies `~/.claude`, `~/.codex`, or `~/.gemini`. Instead, Maestro immediately runs a fast, read-only `checkReadiness()` probe and displays the **Crew Setup Card** (both inside **Settings -> Encore -> Maestro Crew** and as a collapsible top banner in **Crew HQ** whenever setup is incomplete).

The probe inspects:

- Local prerequisites (`git`, `node >= 18`)
- `crew-flashmob` CLI shim and local `CrewFlashMob` repository checkout
- `$CREW_CONFIG_DIR/registry.json` and installed personas (Founding 5 and all 15 public personas)
- Harness skill sync across your detected Maestro providers (`claude`, `codex`, `antigravity`, `opencode`, `grok`, `copilot`, `pi`, `gemini`)
- **Antigravity 1x skills-only compliance** (detects legacy `4x` custom-agent drift under `~/.gemini/antigravity/agents`)
- Optional Crew Desktop `ledger.db` availability (informational only; never blocks readiness)

If anything is missing, Maestro lists every missing component and offers:

- **One-Click Install** (or **Install Missing Components**): streams live phased progress (`Checking -> Downloading CrewFlashMob -> Installing Personas -> Configuring Harnesses -> Validating`) with a bounded log drawer and a **Cancel** button.
- **Customize & Preview**: pick a persona preset from `CREW_SETUP_PRESETS` (`all` / `All 15 Personas (Default)`, `founding-5` / `Founding 5`, `executive` / `Executive`, `build` / `Build`, `ops` / `Ops`, `growth` / `Growth`, or `custom` / `Custom`), choose target harnesses, toggle **Antigravity 1x skills-only** (`skills` default vs. explicit `agents`), and click **Preview Plan (`--dry-run`)** to inspect exact targets before touching disk.
- **Verified Ready Receipt**: once installation finishes, Maestro automatically runs `crew-flashmob doctor --json`, `crew-flashmob status --json`, a deterministic `crew-flashmob plan --json --dry-run` smoke check, and Maestro's `chaos-drill`, then collapses the setup card into a compact green **Crew Ready** receipt with **Re-validate** and **Update Crew** actions (plus a recoverable **Hide** / **Show Setup** toggle).

<Note>
All installer commands run directly via host-owned `execFile` with `shell: false`, fixed `argv` arrays, strict runtime allowlist validation (`validateCrewSetupPreset` / `validateCrewAntigravityMode`), a strictly allowlisted child environment, a hardcoded HTTPS origin allowlist (`https://github.com/openasocket/CrewFlashMob.git`), full-segment symlink-safe `--repos-dir` validation, and a single-flight mutex. Setup mutation/preview IPC channels (`setupPreview`, `setupInstall`, `setupUpdate`, `setupCancel`) and path overrides (`configDirOverride`, `reposDirOverride`) are strictly desktop-only and refused from web-desktop or agent-spawned CLI callers. Maestro never pipes remote scripts into a shell.
</Note>

## Opening & Closing Crew HQ

Once enabled, Crew HQ follows Maestro's Three Ways In / Two Ways Out model:

- **Hotkey**: `Ctrl+Cmd+C` (`Control+Meta+c`) toggles Crew HQ without intercepting copy (`Cmd+C` / `Ctrl+C`).
- **Command Palette**: `Cmd+K` / `Ctrl+K`, then pick any entry in the contiguous `Crew:` family (`Crew: Open Crew HQ`, `Crew: Live Stage`, `Crew: Team Roster & Dossiers`, `Crew: Watercooler`, `Crew: Shift Handoff Standup`, `Crew: Executive Review & Yearbook`, `Crew: Toggle Floating Stage`, `Crew: Run Chaos Drill`).
- **Left Bar**: click **Maestro Crew** in the hamburger menu, or click the optional live-status footer chip when a FlashMob is active.
- **CLI Deep-Link**: `maestro-cli open crew --tab <stage|roster|watercooler> --persona <id>`.

Press `Escape` (or the **ESC** button in the header) to park Crew HQ. Parking pauses live watcher pushes and SVG animations until you reopen or refocus the window.

## Live Stage

The **Live Stage** tab gives you an operational view of active and recent Crew FlashMob tasks in the current workspace (or across all workspaces when you explicitly opt into **All Workspaces**).

- **Hired / Engaged Roster Strip & Deterministic Persona Color System**: shows active personas with alter-ego labels, icon + text engagement pills (`engaged`, `verifying`, `blocked`, `hired`, `benched`), dual-polarity portraits or deterministic SVG monograms, and stable ordering-independent per-persona color tokens (`getCrewPersonaTokens`) that maintain WCAG AA (`>= 4.5:1`) contrast across all 20+ Maestro themes. Built-in personas hold fixed chromatic anchors while custom DomainCraft and plugin IDs hash deterministically via FNV-1a. In **Colorblind Mode**, Maestro uses an 8-color chromatic Wong/Okabe-Ito palette (excluding low-contrast gray and black) paired with deterministic geometric shape glyphs (`star`, `diamond`, `hex`, `square`, `triangle`, `spark`, `circle`, `ring`, `plus`, `bar`) across cards, badges, workload pills, and visual stage stations. Semantic status (`Working`, `Reviewing`, `Blocked`, `Done`, `Failed`) stays strictly separated from persona identity colors.
- **Transactions & Actions Stream (Color-Coded & 4-Tier Attributed)**: displays all live tool invocations and FlashMob board handoffs in one unified, deterministic stream (`All Crew` default) with 1-click persona filtering. Each row renders a full-height `3.5px` left persona-color rail, single-persona badge or dual-colored handoff pill (`[From] -> [To]`), semantic status icon, wire tag or tool verb, monospace target with tooltip, right-aligned `tabular-nums` timestamp or timeless `#post` index, and an expandable detail drawer. Shared-tab multi-persona runs attribute invocations via a strict 4-tier resolver: (1) `exact` subagent lineage (`parentToolUseId`), (2) `exact` `SKILL.md` / wire-envelope / `ownedPaths` match, (3) `inferred` chronological turn cursor, and (4) honest `Coordinator / Shared` fallback with zero cross-persona leakage.
- **Interactive Stacked Proportional Workload Distribution Strip**: sits directly above the Transactions & Actions feed, showing each active persona's proportional share of actions (with an optional **By Tokens / VV** toggle whenever real non-zero telemetry exists). Clicking any stacked bar segment or legend pill solos that persona across the visual stage and feed; clicking again clears back to `All Crew`.
- **4 Switchable Visual Choreography Layouts**: declarative pure-React `<svg>` stages (zero `dangerouslySetInnerHTML`, zero hardcoded hex colors) powered by one unified telemetry view-model with a **Time-Travel Replay Scrubber**, **Sample Run Preview** for empty sessions, and bidirectional hover/click sync with the Transactions & Actions feed. Your selected layout persists locally (`maestro.crew.txVisualLayout`, no session mutation or Federation conflict) and pauses all CSS/SVG animations automatically when Crew HQ is hidden, window-blurred, or under `prefers-reduced-motion: reduce`:
  - **Atelier Drafting Table**: architectural cutting mat where the Coordinator shears the master brief into color-banded slice tickets dispatched to specialist drafting desks, verified under an optical loupe, and stamped onto the shipping pedestal.
  - **Pneumatic Switchboard**: Braun-inspired dispatch console with a rotary huddle drum, vacuum tubes routing work capsules to specialist workbays, an optical verification gate with a red-ink divert loop on pushback, and a mechanical Solari split-flap status board.
  - **Living Score & Ribbon Loom**: musical staff view mapping each persona to a colored stave with chronological beat noteheads, handoff slur arcs, `D.C. al Revise` pushback loops, an expandable `Tacet / Bench` rail for `> 8` personas, and a `Recent 30 | All` window toggle for long runs.
  - **Crew Studio Diorama**: mathematically projected 2:1 isometric studio (`isoProject`, painter's-algorithm depth sorting, orthogonal Manhattan floor rails, clipped desk lamp cones, elevated pushback arcs, and flush-stacked mosaic cubes on the Assembly Pedestal) with a **Coordinator Idea Cloud** (thought dots + active prompt/task brief clear of the Task Monolith and `?!` revision callout), collision-free desk sub-slice breakout stacks, isometric floor zone labels (`PLANNING · HUDDLE PLAZA`, `WORKSHOP · EXECUTING`, east verification/shipping zone), a top-most Layer 5 HUD **Stage Banner** (`1 PLAN > 2 WORK > 3 VERIFY/SHIPPED`) and **Mezzanine Bench** (`N > 8` so foreground stations stay capped at `<= 9`), non-overlapping floor presets (`Solo`, `Boutique 2x2`, `Full Atelier`), and an interactive per-prompt run selector to scrub individual user prompts from live Maestro sessions.
- **Segmented Progress Bar & Audit Health Pills**: breaks down per-slice completion with an inline expand drawer, elapsed time, token burn, live 3-gate CrewFlashMob audit pills (`Disjoint Ownership`, `1:4 Verified`, `Idempotent Board`), and a Breach & Gate Ledger badge (`BULLETPROOF`, `FAULT`, or `UNVERIFIED`).
- **Dual-View Deterministic UML Diagram**: rendered strictly as declarative 5-layer React JSX `<svg>` (zero `dangerouslySetInnerHTML` or loose HTML injection). Switch between:
  - **Sequence View**: chronological lifelines and wire-envelope handoffs (`[RAINMAKER-TASK]`, `[PROPELLERHEAD-SPEC]`, `[EDGELORD-REPORT]`, `[CREW-PUSHBACK]`).
  - **Activity / Swimlane DAG**: parallel disjoint slices, `1:4` verifier gates, and critic-loop bottleneck indicators (`reviewRounds >= 2`).
  - **Overview Clustering & Hard Caps**: auto-clusters to `<= 9` visible nodes (`<= 12` connectors) in overview mode, enforces an expanded cap of `32` nodes / `64` edges with a `+N omitted` overflow cluster, supports fullscreen zoom, keyboard navigation, click-to-focus on Maestro AI tabs or Dossiers, and one-click `.svg` / `.mmd` export.
- **Time-Travel Replay Scrubber**: drag the replay slider (or pass `--at-step <n>` in the CLI) to step backward and forward through every board post and handoff deterministically.
- **Sanitized Live Board Stream**: tails `.crew/flashmob/<slug>/board.md` with persona filters while stripping raw HTML, external Markdown image URLs, and Unicode bidi overrides.
- **Interactive `[CREW-PUSHBACK]` Decision Cards**: signal-only cards appear above the UML diagram whenever a persona raises an open pushback (mirrored into Maestro's Notification Center). Approve or Override with a required reason (`<= 500` chars) via the single-writer Crew CLI bridge (`execFile`, `shell: false`, `--` separator, single-flight mutex) with append-only `crew_decision_journal` fallback when Crew CLI is absent. `hard-block` / `SafeGate` pushbacks lock and hide Override across both UI and backend. Agent-spawned CLI callers are strictly refused (`403 / POLICY_DENIED`).
- **Editable Rigor & Autonomy Posture**: compact header controls (`Boardroom | Strategic | Critical Only | Autopilot` and `Off | Lite | Full | Paranoid`) persist workspace and per-persona overrides into Maestro's local `crew-cache.sqlite` (keeping external Crew `ledger.db` strictly read-only) with inline confirmation on autonomy escalation or `rigor = off`.
- **Token Burn Anomaly & `INV-LLM-07` Watchdog (`[crew-meter]`)**: non-blocking live meter pill tracking billable tokens, optional USD cost (`null` when unpriced), `30d` statistical spikes (`p50 + 3 * effectiveIqr`, gated at `n >= 20` turns with `15m` + `>= 3` turn cooldown), and `INV-LLM-07` retry-churn alerts (`attemptCount > 3` or `> 20m` stuck) with per-run Snooze.
- **Save Completed DAG as Draft Playbook**: completed, passing Crew tasks expose **Save DAG as Draft Playbook**, converting the wave graph into a task-based Auto Run Markdown playbook with strict path containment (`realpathThroughAncestor`, `isPathWithin`, `O_NOFOLLOW`), HTML comment / `maestro:*` / `MAESTRO:*` marker stripping, embedded checkbox neutralization, and an `UNTRUSTED REPO SOURCE - REVIEW BEFORE RUNNING` banner. Exported playbooks always open in Draft review mode and never auto-run.
- **Hosted Remote Peer Mirror (`HOSTED`)**: when federated SSH Maestro hosts are connected, a compact `HOSTED` filter pill lets you inspect remote Crew activity over Maestro's authenticated SSH-forwarded WebSocket transport (`<= 256 KB` pre-parse cap, `<= 64` nodes / `<= 256` edges, `<= 1 Hz/peer`, `<= 4 Hz` aggregate, max `8` peers, memory-only with zero SSHFS mounts and zero local SQLite writes, strict regulated-enclave quarantine, desktop-only IPC, and explicit `Read-Only Mirror` badge disabling all remote mutations).
- **Floating Pop-Out Mode**: pop Crew HQ out into a free-positioned floating window so you can watch live handoffs and gate verdicts while typing in your agent tab beside it.

## Pre-Flight Squad Draft Picker & Diff Attribution

- **Pre-Flight Squad Draft Picker**: available in Maestro's prompt composer toolbar, mobile options sheet, Prompt Composer modal, and Batch Runner modal. Choose a curated preset (`Founding 5`, `Core Build`, `Fast Spike`, `Security Red-Team`, `Ops`, `Growth`, `Custom`) capped at `<= 8` validated persona slugs, review the **Estimated Relative Token Weight** (using `n >= 5` historical medians or static priors, never fabricated USD quotes), and insert a visible, host-templated `[CREW-DRAFT]` preamble directly into the prompt.
- **GitDiffViewer Diff-to-Persona Attribution Overlay**: opt-in sibling attribution pills beside `GitFilePathHeader` (`0px` layout shift) link changed files to owning personas using Tier 1 `Ledger Verified` (`commitSha` + path), Tier 2 `Board Slice`, or Tier 3 `Git Trailer (Unverified)` provenance with canonical repo-root realpath containment before preview open.

## Team Roster & Browseable Agent Dossiers

The **Team Roster** tab lists all 15 built-in public Crew personas plus any local `$CREW_CONFIG_DIR/registry/personas/*.json` or plugin drop-ins. Filter by squad (`All | Governance | Core Build | Ops | Growth`), search by name or role, toggle grid or table views, and **Hire** or **Bench** personas with one click.

Clicking any persona opens its **Agent Dossier**, which works completely standalone with zero Crew Desktop dependency by computing honest audited VV, spotlights, standup digests, and Diorama choreography directly from Maestro live sessions, workspace FlashMob boards and wave telemetry (Tier B), public Crew repos, and local `stats.db` / `crew-cache.sqlite` (Tier C). When an optional Crew Desktop `ledger.db` (Tier A) is present on disk, Maestro fuses it strictly read-only with hierarchical deduplication so tokens and cost are never double-counted.

### Audited KPI Strip (`INV-14` Honest Verified Value)

Dossiers present audited metrics in strict decision order:

1. **Audited VV**: strictly `0.0 VV` on failed gates, unaccepted work, retry churn, Go Fast runs, rejected/pending team contributions, and unverified Tier C Maestro turns.
2. **First-Pass Gate Rate (+95% Wilson CI)**: computed per unique slice with sample-size disclosure tiers (`Early Signal n<5`, `Developing n<20`, `Established n>=20`).
3. **VV/$ & VV/1M Billable Tokens**: cost efficiency with gross-token parity in tooltips and a disclosure pill whenever priced turn coverage drops below `80%`.
4. **Token Burn & Usage**: billable vs gross tokens, cache hit rate, raw turn latency distribution (`p50`, `IQR`, and `p95` gated at `n >= 20`), specialty impact counters, and `INV-LLM-07` retry-churn alerts.

Persona posture badges (**Rigor** and **Autonomy**) integrate directly with Crew's editable posture controls, alongside alter-ego switching, custom nicknames, 3 Non-Negotiable Gates, and an evidence-grounded **Trophy Case** (5 canonical receipt-backed personal records: `clean_sweep_streak`, `cache_whisperer`, `shield_wall`, `bloat_slayer`, and `personal_best_yield`, strictly Tier A audited VV with zero Go Fast or retry-churn gaming).

### Fleet Analytics (`$0` Local Quadrant & Chemistry Matrix)

Under **Team Roster**, switch between `Roster | Quadrant | Chemistry` (`<= 32` personas / `<= 200` scatter points, workspace-scoped by default with explicit enclave notice on All Workspaces):

- **Cost-to-VV Efficiency Quadrant**: declarative React `<svg>` scatter plot (with accessible Table toggle) plotting `VV/$` (falling back to `VV / 1M billable tokens` when priced turn coverage is `< 80%`) against First-Pass Gate Rate (`+95%` Wilson CI) with `sqrt(direct audited VV)` bubble area, `n >= 5` verified run gate + Low-Sample Bench tray, and four archetypes (`Surgical Aces`, `Heavy Lifters`, `Volatile Bargains`, `Retry Burners`).
- **Writer x Verifier Chemistry Matrix**: cross-family (`Writer != Verifier`) NxN grid (default `<= 16x16` UI with Table toggle) pre-aggregating per-slice costs without retry double-counting, showing early signal at `n >= 3`, ranking at `n >= 5`, and flagging `0%` rejection across `approvedSlices >= 15` as **Rubber-Stamp Alert** (when downstream defect receipts exist) or **Low-Friction / Check Rigor** (when unobserved).

## Model Efficacy

The top-level **Model Efficacy** tab (`Live Stage | Team Roster | Model Efficacy | Watercooler`) makes it effortless to see which AI models excel at which types of work, where they struggle, and which orchestration topology and cross-family verifier pairing perform best.

It runs `$0` locally with zero Crew Desktop `ledger.db` dependency, reading strictly read-only from `$CREW_CONFIG_DIR/telemetry/crew-hq.sqlite` (supporting both legacy 26-column and extended 37-column schemas, with JSON fallbacks `model-runs.json` and `sessions-cache.json`), `$CREW_CONFIG_DIR/model-profiles.json`, and workspace `.local/wave-telemetry.sqlite`.

### Lenses, Controls & Quick Pick

- **Work Domain Lens (Default)**: groups runs by human work discipline mapped naturally to Crew personas (`Software Dev`, `UI / UX`, `Security & QA`, `Architecture & Product`, `Marketing & Comms`, `Research & Strategy`, `Ops & Docs`, plus any custom open-string domains such as `domaincraft-quant`), with `Untagged` pinned rightmost behind a vertical divider when present.
- **Task Shape Lens**: switchable secondary lens grouping runs by granular `CrewFlashMob` `task_type` slices (`single-slice-bugfix`, `single-slice-feature`, `multi-slice-feature`, `security-audit`, `refactor`, `ux-polish`, `research`, `custom`).
- **Persistent Toolbar Controls**: toggle `Lens` (`Work Domain | Task Shape`), `Versions` (`Grouped` merges inconsistent version tags with expandable inline breakdowns vs. `Split` showing each version tag separately), time horizon (`1W | 1M | 1Q | 1Y | All`), and the on-demand **Tuning (N)** button opening the **Harness Profile Diff Drawer**.
- **Collapsible Quick Pick Bar**: select a Work Domain chip and priority (`Quality | Fastest | Value`) to surface a Recommended Worker, Cross-Family Verifier, Suggested Topology, Confidence pill, **Inspect Runs**, and **Diff Profile** shortcuts.

### 5 Model Efficacy Sub-Views

1. **Strengths & Weaknesses** _(Default Hero)_: pairs a declarative Multi-Model 7-Axis **Capability Radar** (overlay up to 3 model silhouettes with distinct dash patterns against the dashed Fleet Average) with a focused **Diverging "Good At vs. Weak At" Bar Chart** (delta vs. Fleet Average) and bottom **Model Capability Cards** featuring inline 7-bar domain profiles and `Good At` / `Weak At` badges. Clicking any capability card focuses that model across the Diverging Chart and Radar.
2. **By Work Type**: full-width `0 -> 100` dot-strip tracks per Work Domain or Task Shape with Risk (`< 50`) and Strong (`>= 80`) bands, distinct geometric provider shapes (`circle`, `diamond`, `square`, `triangle`, `hex`) for zero color-only encoding, a `Best` / `Caution` leader column, and an interactive **Model Zig-Zag Trace Polyline**.
3. **Matrix**: dense Model x Work-Type **Heatmap** (`>= 44px` hit targets) with a sortable **Table** toggle, expandable multi-version tag sub-rows when `Versions: Grouped` is active, small-sample visual grammar (`n=0` muted dot, `n=1..2` dashed border + `k/n` fraction + diagonal hatch in colorblind mode, `n=3..4` dotted border, `n>=5` solid border + column leader crown), **`Verified Pass %` default** (never raw check score), and a **`Check Score*` Timeout Guardrail** that marks any cell containing a timeout or failed run with `*` + warning badge and bars solid green styling.
4. **Efficiency**: declarative SVG **Pareto Frontier** scatter plot (switchable X-axis: `Cost / Pass | VVU / $ | Median Speed | VVU / 1M Tok`, Y-axis `Verified Pass %` or `1st-Pass %`) paired with the **Unpriced & Zero-Pass Bench** tray that quarantines `$0` unpriced harnesses (e.g., local Ollama/MLX or unpriced OAuth runs) and `0%`-pass timed-out models instead of plotting them dishonestly at `$0`.
5. **Orchestration & Pairings**: inner view switcher across:
   - **Topology & Slice Size**: dumbbell shootout comparing `Single` vs. `FlashMob-Lean` vs. `FlashMob-Guided` (or `Lean` vs. `Guided` prompt weight) beside a `1-2`, `3-4`, `5+` slice-size degradation grid annotated with each model's active `preferSingleBelowSlices` threshold from `model-profiles.json`.
   - **Cross-Family Verifiers**: Worker Model Family x Verifier Model Family heatmap with `-- Self N/A` diagonal markers, `RS!` rubber-stamp / correlated blind-spot detection, and a Cross-Family Lift callout.
   - **Persona Lanes & Volume**: sortable `Crew Persona x Lane x Model Family` table with deterministic persona glyphs plus a bottom **Live Multi-Harness Volume & Cache Savings** strip aggregated from `sessions_cache` with zero raw file paths or session IDs.

### Slide-Over Evidence & Harness Profile Diff Drawers

Press `Escape` to close either slide-over drawer cleanly:

- **Cell Evidence Drawer**: opens from any cell, track dot, or scatter point to show the 3-way outcome breakdown (`1st-Pass` / `Retried Pass` / `Fail-TO`), Wilson 95% CI, Retry Tax readout, Cost/Pass (with `priced/total` count), Median Speed, VVU, and DLP-scrubbed run receipts.
- **Harness Profile Diff Drawer (`model-profiles.json`)**: shows line-by-line JSON diffs against `$CREW_CONFIG_DIR/model-profiles.json`, supporting evidence and sample sizes (never recommending a `0%`-pass or timed-out topology as a winner), **Copy Patch**, and desktop-only **Apply** with an **Undo** toast.

## Shift Handoff Standup, Executive Review & Crew Yearbook

- **Shift Handoff / Crew Standup Digest**: renders a `$0` deterministic standup card inside **Director's Notes** (and a standalone drawer in Crew HQ) summarizing completed efforts, open `[CREW-PUSHBACK]` items, audited VV delta, watchdog flags, and queued next-up slices. Optional **Polish (AI)** runs fail-closed via `groomContext({ requireDisabledTools: true, disableTools: true, projectRoot: emptyIsolatedTmpDir })` with closing-tag-escaped `<untrusted_event_data>` and DLP scrubbing.
- **Executive Impact Review & Crew Yearbook (`1W | 1M | 1Q | 1Y`)**: open from Crew HQ or Command Palette (`Crew: Executive Review & Yearbook`) to export audited Markdown/JSON Executive Reviews or single-page XML-safe SVG/Markdown/JSON Yearbook Cards:
  - Period-over-period / QoQ deltas require `scoredSlices >= 5` in BOTH periods (otherwise labeled `Insufficient Baseline`).
  - Audited Hall of Fame (_Team MVP_, _Most Important Contribution_, _Biggest Scope Cut_, _Most Brutal Save_ excluding `go_fast`) stays strictly separated from the factual **Blooper Award**, which is always badged `Watercooler · Non-VV` (`INV-CREW-FUN-01`).
  - Yearbook exports default to `--sanitized` with deterministic codenames, regulated enclave exclusion, and `REDACTION VERIFIED` watermark.

## Tier-0 Community Persona Flavor Packs (`HOST_API_VERSION 1.32.0`)

Community plugins (`tier: 0`, zero code execution, zero capabilities) can declare `contributes.crewPersonaPacks` to add custom persona badges and optional plain-text banter templates:

- **Explicit Opt-In Gate & Provenance**: unsigned or untrusted Tier-0 plugins declaring `crewPersonaPacks` never auto-enable into Crew Composer or banter. Review the host-owned `<svg><path d="..." /></svg>` preview in **Settings -> Encore -> Extensions** (badged `Community / Unverified` and `Built-In Precedence Locked`) and toggle **Opt In**, or manage via `maestro-cli crew packs list|opt-in|opt-out`.
- **Hard Containment Caps**: built-in and `$CREW_CONFIG_DIR` personas always win; all 15 built-in Crew slugs are permanently reserved (no shadowing or flavor overlays on built-ins); strict caps enforce `<= 64 KB` manifest, `<= 24` personas/pack, `<= 16` banter templates/persona, SVG `d` `<= 2048` bytes / `<= 128` commands / `<= 8` arcs / bounded positive `viewBox` (`max(|v|) <= 4096`), `#rrggbb` colors only, plain-text banter `<= 280` chars (`{persona}`, `{count}`, `{streak}` placeholders only), and hard rejection of any `prompt`, `systemPrompt`, `skill`, `command`, `vv`, or forged badge fields.

### 5-Horizon Most Important Contribution Spotlights

Every Dossier includes a **Most Important Contribution Spotlight** across five time horizons:

- **Horizons**: `1D` (Day), `1W` (Week), `1M` (Month), `1Q` (Quarter), and `1Y` (Year)
- **Window Modes**: `Rolling` (default `1d/7d/30d/90d/365d`) or local-timezone `Calendar`
- **Monotonic Bounded `CIS` (`0..100`)**: evaluates both `standard_delivery` and `gate_specialist` profiles and takes `Math.max(CIS_standard, CIS_gate)` with saturating anti-farming leverage so additional Verified Value never lowers a candidate's score.
- **Verifiable Receipts & Runners-Up**: every winning spotlight expands to show its `INV-13` evidence receipt (effort title, basename workspace label, run/stat/board post reference, VV awarded, billable tokens, cost), plus expandable `#2` and `#3` runners-up and a non-VV-altering **Pin as Top** override.
- **Honest Empty States**: windows with no verified runs report `No Verified Activity` or `Unverified Activity Only` (pointing to the nearest verified horizon) rather than fabricating a highlight.
- **`$0` Deterministic Default + Opt-In AI Polish**: Stage 1 summaries burn zero tokens. Clicking **Polish Summary (AI)** (or passing `--refresh --ai`) runs a cached, fail-closed zero-tool synthesis inside an isolated empty `os.tmpdir()` directory with `<untrusted_event_data>` fencing and strict numeric fidelity verification against the Stage 1 receipt. Providers that do not support tool-less execution (`noToolsArgs`) fall back cleanly to Stage 1.

## Team Management & Watercooler Banter

The **Watercooler** tab adds lightweight, work-safe studio personality strictly isolated from audited VV (`INV-CREW-FUN-01`):

- **Banter Level**: `Off | Playful | Unhinged-Lite` (configurable globally or per persona; `$0` deterministic templates by default; automatically suppressed during active errors or `[CREW-PUSHBACK]` decisions).
- **Playful Interactions**: **Desk Poke / Vibe Check**, **Roast My Diff / Roast a Teammate**, **Mock 1-on-1 PIP Card**, **Coffee Run / Pep Talk**, and **Manager Stamp & Kudos** (`MVP`, `Needs Coffee`, `On Watch`, `Promoted` + sticky note and optional linked task).
- **Reward Reinforcement Bridge**: when a Manager Award / Kudos is linked to a task, Maestro forwards a non-blocking reinforcement signal to the persona's existing local self-learning engine (`<reposDir>/<Persona>/hooks/memory.js` GRPO + `verified-human` memory, or `engine/memory.js` enclave pin for security personas) without ever mutating VV, CIS, or audited run metrics (`INV-CREW-FUN-01`). Reinforcement runs inside an async isolated `node` child process (`execFile`, `shell: false`, `4s` timeout) with a strictly allowlisted child environment, full-segment symlink containment (`validateSafeReposDir`), `O_NOFOLLOW` + SHA-256 TOCTOU digest verification before loading the persona module, and DLP-scrubbed receipts. If local Crew repos are absent, awards still succeed and report `not_installed`.
- Every Watercooler card and Manager Kudos entry carries a **Non-VV** badge and is excluded from executive dossier exports unless you explicitly pass `--include-banter`.

## Security, Privacy, `--sanitized` Share Cards & `chaos-drill`

Maestro Crew enforces five non-negotiable security and privacy floors:

- **Read-Only Crew WAL Access**: opens optional `ledger.db` and `$CREW_CONFIG_DIR/telemetry/crew-hq.sqlite` strictly `{ readonly: true, fileMustExist: true, timeout: 1500 }` with `PRAGMA query_only = ON`, `PRAGMA temp_store = MEMORY`, and bounded `LIMIT` queries, rejects symlinked DBs and `-wal`/`-shm` sidecars, never checkpoints or unlinks sidecars, and closes handles synchronously on disable.
- **Workspace Scoping & Enclave Wall**: defaults to **Current Workspace** (`All Workspaces` requires explicit opt-in, displaying the verbatim Enclave Notice whenever `All Workspaces` is selected). Regulated team compartments (`hipaa`, `cmmc`, `finsec`, `itar`, `cui`, `fedramp`, `airgap`, `govcloud`, `regulated_custom`, or any non-empty `enclave_id`) are strictly isolated from commercial rollups. `workspace_root_canonical` is never selected or emitted in any IPC/CLI DTO.
- **Desktop-Only Trust Boundaries & Agent Mutation Floor**: path overrides (`configDirOverride`, `reposDirOverride`), installer channels (`setupPreview`, `setupInstall`, `setupUpdate`, `setupCancel`), and harness profile writes (`crew:model-profile-update`, `crew:model-profile-reset`) are strictly desktop-only (`markDesktopOnlyChannel`, absent from web-desktop `bridgeDenyList`, and written atomically to `$CREW_CONFIG_DIR/model-profiles.json` with `O_NOFOLLOW`, `0o600` POSIX permissions, and strict allowlist validation). External child processes (installer, reward reinforcement, CLI bridges) run with `shell: false` and strictly allowlisted environments. Agent-spawned CLI callers are refused (`403 / POLICY_DENIED`) across mutation, setup, settings, roster, and harness profile actions (both over the WebSocket bridge and in offline CLI mode).
- **Shared DLP Redaction & `--sanitized` Share Cards**: every IPC response, CLI output, banter line, spotlight, standup, federation mirror, and export passes through Crew's DLP scrubber (stripping cloud keys, GitHub/Anthropic tokens, Luhn-valid payment cards, SSNs, emails, `CUI//`, `PHI:`, `ITAR` markers, and raw user home paths). Enabling **Sanitized Share Mode** (or `--sanitized`) replaces project labels with deterministic codenames (`Project-Cobalt`, `Project-Cedar`, etc.) and stamps exports with `REDACTION VERIFIED`.
- **Chaos Drill Self-Test**: run **Run Chaos Drill** in **Settings -> Encore -> Maestro Crew** (or `maestro-cli crew chaos-drill`) to execute an ephemeral in-memory/temp-dir adversarial suite verifying WAL read-only isolation, symlink rejection, DLP scrubbing, XSS neutralization, and zero-tool prompt-injection fencing (`BULLETPROOF` or `FAULT` receipt).

## CLI Reference (`maestro-cli crew`)

Every UI action is backed by the same Electron-free `CrewService` over the live WebSocket bridge (falling back cleanly to offline read/setup mode when Maestro Desktop is closed). Commands respect `--workspace <id>`, `--all-workspaces`, `--sanitized`, and `--json`.

### Setup, Validation & Diagnostics

```bash
# Check readiness and list any missing Crew components (read-only, zero network)
maestro-cli crew setup status --json

# Preview a One-Click Install without touching disk (Antigravity 1x skills-only default)
maestro-cli crew setup install --preset all --antigravity-mode skills --dry-run

# Install CrewFlashMob, personas, and sync detected harnesses
maestro-cli crew setup install --preset founding-5 --harness claude,codex,antigravity

# Fast-forward update local CrewFlashMob checkout and re-sync harnesses
maestro-cli crew setup update --all-harnesses --antigravity-mode skills

# Run doctor, status, deterministic plan smoke check, and Maestro chaos-drill
maestro-cli crew setup validate

# Cancel an in-flight setup install or update
maestro-cli crew setup cancel

# Run the standalone adversarial security self-test
maestro-cli crew chaos-drill
```

### Live Stage, UML Diagrams & Replay

```bash
# Overview status, readiness, and reconciled VV totals
maestro-cli crew status

# List discovered Crew / FlashMob tasks (active only)
maestro-cli crew tasks --active-only

# Export a Sequence or Activity UML diagram (with optional time-travel replay & Share Card sanitization)
maestro-cli crew diagram <task-id> --view sequence --at-step 6 --format svg --sanitized --output ./stage.svg
maestro-cli crew diagram <task-id> --view activity --format mermaid --output ./stage.mmd

# Deep-link straight into Crew HQ inside Maestro Desktop
maestro-cli open crew --tab stage
maestro-cli open crew --tab roster --persona edgelord
```

### Roster, Dossiers & 5-Horizon Spotlights

```bash
# List personas (filter by squad or locally installed only)
maestro-cli crew roster --squad build --installed-only

# Inspect an audited Agent Dossier and export a --sanitized Share Card
maestro-cli crew dossier edgelord --horizon month --mode rolling
maestro-cli crew dossier export edgelord --sanitized --output ./edgelord-share-card.md

# Query, refresh, or pin 5-horizon Most Important Contribution spotlights
maestro-cli crew highlight edgelord --horizon 1m --mode calendar
maestro-cli crew highlight edgelord --horizon week --refresh --ai
maestro-cli crew pin-highlight edgelord month <candidate-id>
maestro-cli crew pin-highlight edgelord month clear

# Manage roster state, alter-egos, and nicknames
maestro-cli crew hire propellerhead
maestro-cli crew bench growthhacker
maestro-cli crew alter-ego edgelord ruckus-ronica
maestro-cli crew nickname edgelord "Gatekeeper"
```

### Watercooler, Kudos & Settings

```bash
# Record Non-VV manager kudos with an optional stamp and task link (triggers local reward reinforcement)
maestro-cli crew kudos edgelord "Caught the WAL symlink attack before release" --stamp mvp --task TASK-42 --task-title "WAL symlink guard"

# Trigger in-character deterministic banter or read the Watercooler feed
maestro-cli crew banter edgelord --kind roast --target hipster
maestro-cli crew watercooler --limit 15
maestro-cli crew banter-level playful

# Inspect or update mutable Crew settings and force a fresh snapshot
maestro-cli crew settings get --json
maestro-cli crew settings set workspaceScope current
maestro-cli crew refresh
```

### Control Loop, Analytics, Exports, Federation Mirror & Packs

```bash
# Pre-flight Squad Draft & relative token weight estimate
maestro-cli crew draft --preset founding-5 --waves 3 --autonomy critical-only --json

# List and resolve [CREW-PUSHBACK] decision cards (SafeGate hard-blocks locked)
maestro-cli crew pushback list --json
maestro-cli crew pushback approve PB-01
maestro-cli crew pushback override PB-02 --reason "Approved hotfix exception"
maestro-cli crew pushback guidance PB-03 --reason "Keep read-only fallback when offline"

# Inspect or update Rigor & Autonomy posture overrides
maestro-cli crew posture get --json
maestro-cli crew posture set --rigor paranoid --autonomy strategic

# Inspect live [crew-meter] burn projections & acknowledge Watchdog alerts
maestro-cli crew meter --json
maestro-cli crew watchdog ack alert-01 --persona edgelord

# Resolve git diff-to-persona attribution provenance
maestro-cli crew diff-attribution --ref HEAD~1..HEAD --json

# $0 Local Quadrant, Chemistry Matrix & Trophy Case
maestro-cli crew analytics quadrant --horizon 1m --json
maestro-cli crew analytics chemistry --horizon 1q --json
maestro-cli crew trophies edgelord --json

# Shift Handoff Standup, DAG-to-Playbook Draft Export, Executive Review & Yearbook
maestro-cli crew standup --days 7 --sanitized
maestro-cli crew standup --days 7 --ai
maestro-cli crew export-playbook <task-id> --output ./draft-playbook.md --dry-run
maestro-cli crew export review --horizon 1q --format md --output ./q-review.md --sanitized
maestro-cli crew export yearbook --horizon 1q --format svg --output ./yearbook.svg --sanitized

# Read-only Hosted Remote Peer Crew Mirror
maestro-cli crew federation peers --json
maestro-cli crew status --remote studio-mac --json

# Tier-0 Community Persona Flavor Packs (explicit opt-in)
maestro-cli crew packs list --json
maestro-cli crew packs opt-in com.community.arcade/retro --json
maestro-cli crew packs opt-out com.community.arcade/retro --json
```

### Model Efficacy & Harness Profiles

`profile-set` and `profile-reset` are strictly desktop/human-CLI-only: web-desktop clients are refused (`CliOnlyAction`), and agent-spawned CLI callers are refused fail-closed (`403 / POLICY_DENIED`) both over the WebSocket bridge and in offline CLI mode.

```bash
# Inspect $0 local Model Efficacy summary (Work Domain lens by default, or --lens taskShape)
maestro-cli crew models
maestro-cli crew models summary --lens domain --horizon all --json
maestro-cli crew models summary --lens taskShape --horizon 1m --split-versions --all-workspaces --json

# Atomically update a harness tuning override in $CREW_CONFIG_DIR/model-profiles.json (human CLI only)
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

# Atomically remove a custom harness tuning override (human CLI only)
maestro-cli crew models profile-reset claude-sonnet-4-6 --json
```
