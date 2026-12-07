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
- **Customize & Preview**: pick a persona preset (`All 15 Personas (Default)`, `Founding 5`, `Executive`, `Build`, `Ops`, `Growth`, or `Custom`), choose target harnesses, toggle **Antigravity 1x skills-only** (default on), and click **Preview Plan (`--dry-run`)** to inspect exact targets before touching disk.
- **Verified Ready Receipt**: once installation finishes, Maestro automatically runs `crew-flashmob doctor --json`, `crew-flashmob status --json`, a deterministic `crew-flashmob plan --json --dry-run` smoke check, and Maestro's `chaos-drill`, then collapses the setup card into a compact green **Crew Ready** receipt with **Re-validate** and **Update Crew** actions.

<Note>
All installer commands run directly via host-owned `execFile` with `shell: false`, fixed `argv` arrays, scrubbed child environments, a hardcoded HTTPS origin allowlist (`https://github.com/openasocket/CrewFlashMob.git`), symlink-safe `--repos-dir` validation, and a single-flight mutex. Maestro never pipes remote scripts into a shell.
</Note>

## Opening & Closing Crew HQ

Once enabled, Crew HQ follows Maestro's Three Ways In / Two Ways Out model:

- **Hotkey**: `Ctrl+Cmd+C` (`Control+Meta+c`) toggles Crew HQ without intercepting copy (`Cmd+C` / `Ctrl+C`).
- **Command Palette**: `Cmd+K` / `Ctrl+K`, then pick any entry in the contiguous `Crew:` family (`Crew: Open Crew HQ`, `Crew: Live Stage`, `Crew: Team Roster & Dossiers`, `Crew: Watercooler`, `Crew: Toggle Floating Stage`, `Crew: Run Chaos Drill`).
- **Left Bar**: click **Maestro Crew** in the hamburger menu, or click the optional live-status footer chip when a FlashMob is active.
- **CLI Deep-Link**: `maestro-cli open crew --tab <stage|roster|watercooler> --persona <id>`.

Press `Escape` (or the **ESC** button in the header) to park Crew HQ. Parking pauses live watcher pushes and SVG animations until you reopen or refocus the window.

## Live Stage

The **Live Stage** tab gives you an operational view of active and recent Crew FlashMob tasks in the current workspace (or across all workspaces when you explicitly opt into **All Workspaces**).

- **Hired / Engaged Roster Strip**: shows active personas with alter-ego labels, icon + text engagement pills (`engaged`, `verifying`, `blocked`, `hired`, `benched`), and dual-polarity portraits or deterministic SVG monograms. Click any persona to open its Dossier.
- **Segmented Progress Bar & Audit Health Pills**: breaks down per-slice completion with an inline expand drawer, elapsed time, token burn, live 3-gate CrewFlashMob audit pills (`Disjoint Ownership`, `1:4 Verified`, `Idempotent Board`), and a Breach & Gate Ledger badge (`BULLETPROOF`, `FAULT`, or `UNVERIFIED`).
- **Dual-View Deterministic UML Diagram**: rendered strictly as declarative 5-layer React JSX `<svg>` (zero `dangerouslySetInnerHTML` or loose HTML injection). Switch between:
  - **Sequence View**: chronological lifelines and wire-envelope handoffs (`[RAINMAKER-TASK]`, `[PROPELLERHEAD-SPEC]`, `[EDGELORD-REPORT]`, `[CREW-PUSHBACK]`).
  - **Activity / Swimlane DAG**: parallel disjoint slices, `1:4` verifier gates, and critic-loop bottleneck indicators (`reviewRounds >= 2`).
  - **Overview Clustering & Hard Caps**: auto-clusters to `<= 9` visible nodes (`<= 12` connectors) in overview mode, enforces an expanded cap of `32` nodes / `64` edges with a `+N omitted` overflow cluster, supports fullscreen zoom, keyboard navigation, click-to-focus on Maestro AI tabs or Dossiers, and one-click `.svg` / `.mmd` export.
- **Time-Travel Replay Scrubber**: drag the replay slider (or pass `--at-step <n>` in the CLI) to step backward and forward through every board post and handoff deterministically.
- **Sanitized Live Board Stream**: tails `.crew/flashmob/<slug>/board.md` with persona filters while stripping raw HTML, external Markdown image URLs, and Unicode bidi overrides.
- **Floating Pop-Out Mode**: pop Crew HQ out into a free-positioned floating window so you can watch live handoffs and gate verdicts while typing in your agent tab beside it.

## Team Roster & Browseable Agent Dossiers

The **Team Roster** tab lists all 15 built-in public Crew personas plus any local `$CREW_CONFIG_DIR/registry/personas/*.json` or plugin drop-ins. Filter by squad (`All | Governance | Core Build | Ops | Growth`), search by name or role, toggle grid or table views, and **Hire** or **Bench** personas with one click.

Clicking any persona opens its **Agent Dossier**, which fuses Crew's strictly read-only `ledger.db` (Tier A), workspace FlashMob boards and wave telemetry (Tier B), and Maestro's local `stats.db` (Tier C) with hierarchical deduplication so tokens and cost are never double-counted.

### Audited KPI Strip (`INV-14` Honest Verified Value)

Dossiers present audited metrics in strict decision order:

1. **Audited VV**: strictly `0.0 VV` on failed gates, unaccepted work, retry churn, Go Fast runs, rejected/pending team contributions, and unverified Tier C Maestro turns.
2. **First-Pass Gate Rate (+95% Wilson CI)**: computed per unique slice with sample-size disclosure tiers (`Early Signal n<5`, `Developing n<20`, `Established n>=20`).
3. **VV/$ & VV/1M Billable Tokens**: cost efficiency with gross-token parity in tooltips and a disclosure pill whenever priced turn coverage drops below `80%`.
4. **Token Burn & Usage**: billable vs gross tokens, cache hit rate, raw turn latency distribution (`p50`, `IQR`, and `p95` gated at `n >= 20`), specialty impact counters, and `INV-LLM-07` retry-churn alerts.

Persona posture badges (**Rigor** and **Autonomy**) display read-only current posture in MVP, alongside alter-ego switching, custom nicknames, and 3 Non-Negotiable Gates.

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
- **Playful Interactions**: **Desk Poke / Vibe Check**, **Roast My Diff / Roast a Teammate**, **Mock 1-on-1 PIP Card**, **Coffee Run / Pep Talk**, and **Manager Stamp & Kudos** (`MVP`, `Needs Coffee`, `On Watch`, `Promoted` + sticky note).
- Every Watercooler card and Manager Kudos entry carries a **Non-VV** badge and is excluded from executive dossier exports unless you explicitly pass `--include-banter`.

## Security, Privacy, `--sanitized` Share Cards & `chaos-drill`

Maestro Crew enforces five non-negotiable security and privacy floors:

- **Read-Only Crew WAL Access**: opens `ledger.db` strictly `{ readonly: true, fileMustExist: true, timeout: 1500 }` with `PRAGMA query_only = ON` and `PRAGMA temp_store = MEMORY`, rejects symlinked DBs and `-wal`/`-shm` sidecars, never checkpoints or unlinks sidecars, and closes handles synchronously on disable.
- **Workspace Scoping & Enclave Wall**: defaults to **Current Workspace** (`All Workspaces` requires explicit opt-in). Regulated team compartments (`hipaa`, `cmmc`, `finsec`, `regulated_custom`) are strictly isolated from commercial rollups. `workspace_root_canonical` is never selected or emitted in any IPC/CLI DTO.
- **Shared DLP Redaction & `--sanitized` Share Cards**: every IPC response, CLI output, banter line, spotlight, and export passes through Crew's DLP scrubber (stripping cloud keys, GitHub/Anthropic tokens, Luhn-valid payment cards, SSNs, emails, and raw user home paths). Enabling **Sanitized Share Mode** (or `--sanitized`) replaces project labels with deterministic codenames (`Project-Cobalt`, `Project-Cedar`, etc.) and stamps exports with `REDACTION VERIFIED`.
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
# Record Non-VV manager kudos with an optional stamp
maestro-cli crew kudos edgelord "Caught the WAL symlink attack before release" --stamp mvp

# Trigger in-character deterministic banter or read the Watercooler feed
maestro-cli crew banter edgelord --kind roast --target hipster
maestro-cli crew watercooler --limit 15
maestro-cli crew banter-level playful

# Inspect or update mutable Crew settings and force a fresh snapshot
maestro-cli crew settings get --json
maestro-cli crew settings set workspaceScope current
maestro-cli crew refresh
```
