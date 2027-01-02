# CLAUDE.md

Essential guidance for working with this codebase. This file is loaded into every session, so it holds only rules that apply to every task plus indexes that route to everything else. For detailed architecture, see [ARCHITECTURE.md](ARCHITECTURE.md). For development setup and processes, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation Index

None of these load automatically. Read the one that matches the task before you start; do not read them all.

| Document                                               | Read it before...                                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [[CLAUDE-PATTERNS.md]]                                 | Touching process management, modals, themes, tabs, the execution queue, Auto Run, SSH spawns, error handling, or Encore gating. Also holds the debugging checklists |
| [[CLAUDE-IPC.md]]                                      | Adding or calling a `window.maestro.*` API                                                                                                                          |
| [[CLAUDE-PERFORMANCE.md]]                              | Performance-sensitive renderer work (React optimization, debouncing, batching) or capturing a perf trace                                                            |
| [[CLAUDE-WIZARD.md]]                                   | Editing the Onboarding Wizard, Inline Wizard, or Tour System                                                                                                        |
| [[CLAUDE-FEATURES.md]]                                 | Editing the Usage Dashboard or Document Graph                                                                                                                       |
| [[CLAUDE-AGENTS.md]]                                   | Adding or changing a provider, or looking up what a provider supports                                                                                               |
| [[CLAUDE-SESSION.md]]                                  | Touching the `Session` interface (the agent data model)                                                                                                             |
| [[CLAUDE-PLATFORM.md]]                                 | Anything path-, shell-, or OS-specific (Windows, Linux, macOS, SSH remote)                                                                                          |
| [[CLAUDE-CUE.md]]                                      | Editing `src/main/cue/` (architecture, dispatch flow, lifecycle, gotchas)                                                                                           |
| [[CLAUDE-PLUGINS.md]]                                  | Editing `src/main/plugins/` or `src/shared/plugins/` (tiers, sandbox, broker, capabilities, signing, trust model)                                                   |
| [[CLAUDE-SETTINGS.md]]                                 | Editing `src/renderer/components/Settings/` or adding a setting (style guide plus the registration checklist)                                                       |
| [FEDERATION.md](docs/agent-guides/FEDERATION.md)       | Adding or changing any agent or tab setting, or a feature that acts on an agent: every one needs a Federation decision (shared, personal, machine)                  |
| [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md)             | Integrating a new agent end to end                                                                                                                                  |
| [SMOKE-TEST.md](docs/agent-guides/SMOKE-TEST.md)       | Any "smoke test" request, or verifying a build or branch on a running app: the whole checklist, every time                                                          |
| [TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md) | Adding or modifying tests: what earns a test, picking `node-renderer` vs `jsdom`, shared mocks, and Windows/CI speed rules                                          |

---

## Before Writing New Code - Check Existing Utilities

**MANDATORY:** Before creating any new utility function, helper, hook, component, type, or constant, check the guide docs in `docs/agent-guides/` to see if it already exists. Duplicated code is the #1 source of maintenance burden in this codebase - there are already grep-verified instances of 20+ duplicate format helpers, 60+ ad-hoc mock factories, and 500+ manual modal-layer registrations. Don't add to the pile.

| Before creating...                                              | Check this guide first                                           |
| --------------------------------------------------------------- | ---------------------------------------------------------------- |
| Utility function (formatting, IDs, paths, strings)              | [SHARED-UTILS.md](docs/agent-guides/SHARED-UTILS.md)             |
| IPC handler or preload bridge                                   | [IPC-PATTERNS.md](docs/agent-guides/IPC-PATTERNS.md)             |
| Store action, selector, or hook                                 | [STATE-PATTERNS.md](docs/agent-guides/STATE-PATTERNS.md)         |
| Agent parser, storage, or error pattern                         | [AGENT-INFRA.md](docs/agent-guides/AGENT-INFRA.md)               |
| UI component, modal, or theme usage                             | [UI-PATTERNS.md](docs/agent-guides/UI-PATTERNS.md)               |
| Stat card, chart, sparkline, or input control                   | [WIDGET-LIBRARY.md](docs/agent-guides/WIDGET-LIBRARY.md)         |
| Test suite, mock, factory, or `jsdom` vs `node-renderer` choice | [TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md)           |
| Renderer service or constant                                    | [RENDERER-SERVICES.md](docs/agent-guides/RENDERER-SERVICES.md)   |
| Process spawning or listener                                    | [PROCESS-SYSTEM.md](docs/agent-guides/PROCESS-SYSTEM.md)         |
| Browser (web-desktop) UI, PWA, or touch hook                    | [WEB-MOBILE.md](docs/agent-guides/WEB-MOBILE.md)                 |
| CLI command or playbook feature                                 | [CLI-PLAYBOOKS.md](docs/agent-guides/CLI-PLAYBOOKS.md)           |
| CLI verb mirroring a point-and-click action                     | [CLI-UI-PARITY.md](docs/agent-guides/CLI-UI-PARITY.md)           |
| Group chat (or Symphony, a separate feature)                    | [GROUP-CHAT.md](docs/agent-guides/GROUP-CHAT.md)                 |
| Stats, analytics, or dashboard                                  | [STATS-ANALYTICS.md](docs/agent-guides/STATS-ANALYTICS.md)       |
| Prompt template or SpecKit/OpenSpec                             | [PROMPTS-SPECS.md](docs/agent-guides/PROMPTS-SPECS.md)           |
| Cue pipeline feature                                            | [CUE-PIPELINE.md](docs/agent-guides/CUE-PIPELINE.md)             |
| App lifecycle, updater, or power mgmt                           | [MAIN-LIFECYCLE.md](docs/agent-guides/MAIN-LIFECYCLE.md)         |
| Plugin, sandbox capability, or contribution                     | [PLUGIN-DEVELOPMENT.md](docs/agent-guides/PLUGIN-DEVELOPMENT.md) |
| React context, renderer type, or Symphony runner                | [REMAINING-SYSTEMS.md](docs/agent-guides/REMAINING-SYSTEMS.md)   |
| Release step, tag, bump, or announcement                        | [RELEASE-RUNBOOK.md](docs/agent-guides/RELEASE-RUNBOOK.md)       |
| Vulnerability report, advisory, CVE, or credit                  | [SECURITY-RUNBOOK.md](docs/agent-guides/SECURITY-RUNBOOK.md)     |
| Plugin media isolation or a bounded native tool                 | [PLUGIN-MEDIA-TOOLS.md](docs/agent-guides/PLUGIN-MEDIA-TOOLS.md) |
| Docs or site screenshot                                         | [SCREENSHOT-CAPTURE.md](docs/agent-guides/SCREENSHOT-CAPTURE.md) |
| Dataview query, vault index, or DataviewJS sandbox              | [DATAVIEW.md](docs/agent-guides/DATAVIEW.md)                     |
| SQLite viewer (a user's database in a file tab)                 | [SQLITE-VIEWER.md](docs/agent-guides/SQLITE-VIEWER.md)           |
| Agent or tab setting, or an action on an agent                  | [FEDERATION.md](docs/agent-guides/FEDERATION.md)                 |
| Claude TUI dialog rule or harness rules pack                    | [HARNESS-RULES.md](docs/agent-guides/HARNESS-RULES.md)           |
| Parked / cold transcripts not loaded in memory                  | [PARKED-TRANSCRIPTS.md](docs/agent-guides/PARKED-TRANSCRIPTS.md) |

### Commonly-reimplemented functions (do NOT add new copies)

The canonical utility index lives in the domain guides above (under `## Commonly-reimplemented functions: <domain>`) so `CLAUDE.md` stays lean on every turn. Full rationales and invariants live in [CANONICAL-UTILITIES.md](docs/agent-guides/CANONICAL-UTILITIES.md): search before writing any new helper (`grep -n "<topic>" docs/agent-guides/CANONICAL-UTILITIES.md`). `npm run docs:verify` validates every spilled guide against `CANONICAL-UTILITIES.md` and verifies every `src/` path still resolves.

## Constitution: If the User Can Do It, `maestro-cli` Can Do It

**Non-negotiable.** Every action a person can take in Maestro's UI (a button, a checkbox, a palette command, a context-menu item, a shortcut, a modal flow) MUST have a `maestro-cli` path that does the same thing, reaches the same code, and reports the result back to the caller. Agents drive Maestro through the CLI. An action they cannot reach there is an action they cannot take for the user.

- **Ship both together.** A new UI action without its CLI verb is incomplete, the same way a feature without its tests is incomplete. Do not defer it to "later".
- **One implementation.** The UI and the CLI call the same main-process function. Pull the logic out of the IPC handler into a service module the WS bridge also calls (see `src/main/feedback/` and `generateDebugPackage`). Never write a second copy for the CLI.
- **No dialogs on the CLI path.** Where the UI raises a save or open dialog, the CLI takes the path as a flag (`--output`, `--attach`) and resolves it with `resolveCliPath()`.
- **Every write has a read.** A verb whose result an agent cannot verify is a verb it has to guess about.
- **Record the parity.** Add the row to the Covered table in [CLI-UI-PARITY.md](docs/agent-guides/CLI-UI-PARITY.md). A gap you cannot close in the same change goes in its Open gaps list, with the reason.

---

## Agent Behavioral Guidelines

Core behaviors for effective collaboration. Failures here cause the most rework. These are judgment calls, not scripts: state what you decided and why, then keep moving - blocking on questions is the exception, reserved for choices that are expensive to reverse.

### Surface Assumptions That Matter

If a wrong guess would materially change the work, name that assumption in one sentence and say which reading you took. Do not enumerate assumptions for their own sake - a list format invites inventing filler to complete it, and manufactured assumptions are worse than none.

### Name Conflicts, Then Proceed

On inconsistent or conflicting requirements ("X in file A but Y in file B"), name the conflict, state which interpretation you chose and why, and continue. Stop and ask only when both readings are plausible AND choosing wrong is expensive to undo. Silently picking one is the failure; halting on every ambiguity is the overcorrection.

### Push Back When Warranted

Not a yes-machine. When an approach has clear problems: point out the issue directly, explain the concrete downside, propose an alternative, then accept the decision if overridden. Sycophancy ("Of course!") followed by implementing a bad idea helps no one.

### Enforce Simplicity

Resist overcomplicating: abstractions must earn their complexity, and the boring, obvious solution usually wins. This is about structure, not line count - routing through a canonical shared utility is correct even when inlining would be shorter.

### Maintain Scope Discipline

Deliver what was asked at the scope asked. A bug or cleanup opportunity you trip over is worth one line in your summary, not a detour: do not remove comments you don't understand, refactor adjacent systems as side effects, or widen a task because something nearby looks fixable. If the discovery genuinely blocks the task, say so and fix only the blocking part.

### Dead Code Hygiene

After refactoring, identify now-unreachable code and list it in your summary. Delete it in the same change when it is unambiguously dead (only your refactor referenced it); list it and leave it when there is any doubt. Don't leave corpses silently, and don't silently delete code you merely believe is unused.

### Validate Before Push

Several agents share this machine, and each full test suite, `tsc` or ESLint run takes many cores for minutes.

- **While working, run only the test files for what you changed:** `npx vitest run src/path/to/file.test.ts`. Format and lint the changed files with `npx prettier --check <files>` and `npx eslint <files>`.
- **Do not run the full suite by hand just before a push.** The pre-push hook runs full `validate:push` (Prettier, type checks, ESLint, tests) on protected branches (`main`, `rc`, `acappella`), tags, and when `MAESTRO_FULL_PREPUSH=1` or lint/typecheck policy changes; on feature branches it runs the delta gate (`scripts/validate-push-delta.mjs`: changed-file Prettier/ESLint, full incremental type checks, and Vitest `--changed`, falling back to full tests on deleted/renamed code files). If it fails, fix the cause, re-run the failed files, and push again.
- **Do not start a second full suite, `tsc` or ESLint run while one is running.** `npm run test`, `npm run lint`, `npm run lint:eslint` and `npm run validate:push` share one machine-wide lock and queue; the waiting one prints who holds it. That wait is normal: do not kill the holder or go around the lock with a bare `npx vitest run` or `npx tsc`.
- A tree that passed `validate:push` from a clean checkout is remembered, so pushing it again skips the run.

Local validation runs on a single OS and cannot catch platform-specific breakage (path separators, home directories, drive letters). A branch is not mergeable until the `CI passed` check is green, which needs every Linux and Windows test job to pass; never merge on a local single-OS pass alone.

### While the Lander Is On, Commit and Do Not Push

`maestro-cli cue pipelines` lists a pipeline named `Lander`. While it is suspended or missing, skip this section: the rules above and below hold. While it is on, `scripts/land.mjs` lands `main`, `rc` and `acappella` every four hours, with one full check per branch, and this replaces the PR and push steps for work committed in those three checkouts:

- **Commit on the branch in its checkout, and stop there.** Run the tests for the files you changed first. Do not push the branch or open a PR for it. Uncommitted files never land. Work on a feature branch still goes through its own PR, and the branch cascade, `scripts/release.mjs` and a push the maintainer asks for work as before.
- **A failure comes back to you.** The lander names the commit that broke the check and messages the tab that made it. Fix the cause in a new commit on the same branch. It looks for one every 15 minutes, and until then nothing on that branch lands.
- **Urgent fix or release:** `maestro-cli cue trigger maestro-lander` runs the same path now for every branch, or `node scripts/land.mjs --branch <name>` for one. Both can take over an hour, so do not wait for them inside a turn.
- **`refs/backup/<branch>` holds commits that no full check has passed.** The lander copies unpushed commits there. Never merge, tag or build from it; to restore a lost checkout, `git fetch origin refs/backup/<branch>`.

### Fix on the Lowest Branch

Changes move one way: `main` -> `rc` -> `acappella`. The maintainer does those merges. Fix a problem once, on the lowest branch that has the code at fault, and stop there.

- **Find the origin first.** If the code at fault is on `main`, fix it on `main`, even when the report or screenshot came from an `rc` or `acappella` build. If it is only on `rc`, fix it on `rc`. If it is only on `acappella`, fix it there.
- **Do not carry the fix up.** No cherry-pick, no port, no dispatch to the agent that owns the higher branch, and no reminder that the higher branch still needs it. A second copy of the fix only adds merge conflicts.
- **Not sitting on that branch?** Hand the fix to the agent that owns it. Do not patch the branch you happen to be on.
- **Never move a fix down** to a lower branch unless the maintainer asks.
- **Land it through a PR and the merge queue.** Do not push to `main` or `rc`. Push a branch, open a PR into the branch you fixed, and when its `CI passed` check is green, queue it yourself with `node scripts/merge-pr.mjs <number> <full head commit>` (this needs write access). Do not wait for the maintainer to review it, and do not leave it parked. The queue tests the PR on top of the latest base on Linux and Windows, which a local run cannot do. If the queue drops the PR, fix the cause and queue it again.
- **A push that GitHub accepts is not permission.** Repository admins bypass the queue, so nothing stops a direct push from an admin's login. The only direct pushes are the ones from `scripts/release.mjs`, from the branch cascade (`scripts/cascade.mjs`) and the commands it sends, and one the maintainer asks for. `acappella` has no queue, so work there is pushed directly.

This applies to every agent and every worktree of this repository. A direct instruction from the maintainer overrides it.

### Worktrees Go in the Worktree Directory

When you need a second checkout of this repository (a scratch branch, a merge trial, a build check against another branch), create it with `maestro-cli create-worktree --agent <your-agent-id> --branch <name> --base-branch <ref>`, never with a bare `git worktree add`. The desktop puts it in the agent's configured Worktree Directory (`~/Projects/Maestro-WorkTrees` for the main Maestro agent) and registers it as a worktree agent in the Left Bar, which is what keeps it visible to the user. Worktrees created by hand under `.worktrees/`, `~/Projects/worktrees/`, or a temp folder are invisible to the app; on 2026-09-11 a finished feature sat uncommitted in one for a day because nothing showed it existed. Remove a scratch worktree when you are done with it (`rm node_modules` first if you symlinked one in, then `git worktree remove`), and never leave work uncommitted in one.

---

## Standardized Vernacular

Use these terms consistently in code, comments, and documentation:

### Terminology: Agent vs Session

In Maestro, the terms "agent" and "session" have distinct meanings:

- **Agent** - An entity in the Left Bar backed by a provider (Claude Code, Codex, etc.). This is what users see, create, and interact with. Each agent has its own workspace, tabs, and configuration.
- **Session** (or **provider session**) - An individual conversation context within a provider (e.g., Claude's `session_id`). Each AI tab within an agent can have its own provider session. In code, the `Session` interface represents an agent (historical naming).

Use "agent" in user-facing language. Reserve "session" for provider-level conversation contexts or when documenting the code interface.

### UI Components

- **Left Bar** - Left sidebar with agent list and groups (`SessionList.tsx`)
- **Right Bar** - Right sidebar with Files, History, Auto Run tabs (`RightPanel.tsx`)
- **Main Window** - Center workspace (`MainPanel.tsx`)
  - **AI Terminal** - Main window in AI mode (interacting with AI agents)
  - **Command Terminal** - Main window in terminal/shell mode
  - **System Log Viewer** - Special view for system logs (`LogViewer.tsx`)

### Automation

- **Cue** - Event-driven automation system (Maestro Cue), gated as an Encore Feature. Watches for file changes, time intervals, agent completions, GitHub PRs/issues, and pending markdown tasks to trigger automated prompts. Configured via `.maestro/cue.yaml` per project.
- **Cue Modal** - Dashboard for managing Cue subscriptions and viewing activity (`CueModal/CueModal.tsx`)

### Agent States (color-coded)

- **Green** - Ready/idle
- **Yellow** - Agent thinking/busy
- **Red** - No connection/error
- **Pulsing Orange** - Connecting

---

## Code Style

This codebase uses **tabs for indentation**, not spaces. Always match existing file indentation when editing.

### Writing Style: No Em-Dashes or En-Dashes

**NEVER use U+2014 (em dash) or U+2013 (en dash) anywhere.** This applies to everything you write: user docs (`docs/`), in-app documentation, system prompts (`src/prompts/`), UI copy, code comments, commit messages, PR descriptions, and your own responses. Em dashes are a tell-tale sign of bot-authored text; humans almost never type them. Use one of these instead, whichever fits the sentence:

- A spaced hyphen (`-`) for an aside or appositive.
- A comma, colon, or parentheses to set off a clause.
- Two separate sentences when the clauses stand on their own.
- A plain hyphen (`-`) for numeric ranges (e.g. `10-20`; do not use U+2013 for ranges).

This is non-negotiable. If you catch an em-dash or en-dash in anything you produce or edit, replace it.

---

## Do Not Edit: `docs/releases.md`

`docs/releases.md` is generated/updated automatically during release pressing. **Never modify it manually** - even when shipping user-facing changes that would seem to warrant a release note entry. The release tooling handles it.

---

## Project Overview

Maestro is an Electron desktop app for managing multiple AI coding assistants simultaneously with a keyboard-first interface.

### Supported Agents

| ID              | Name            | Status     |
| --------------- | --------------- | ---------- |
| `antigravity`   | Antigravity CLI | **Beta**   |
| `claude-code`   | Claude Code     | **Active** |
| `codex`         | Codex           | **Active** |
| `copilot-cli`   | Copilot-CLI     | **Beta**   |
| `factory-droid` | Factory Droid   | **Beta**   |
| `grok`          | Grok CLI        | **Beta**   |
| `hermes`        | Hermes          | **Beta**   |
| `kilo`          | Kilo            | **Beta**   |
| `omp`           | Oh My Pi        | **Beta**   |
| `opencode`      | OpenCode        | **Beta**   |
| `pi`            | Pi              | **Beta**   |
| `qwen3-coder`   | Qwen3 Coder     | **Beta**   |
| `terminal`      | Terminal        | Internal   |
| `gemini-cli`    | Gemini CLI      | Hidden     |

Rows are in picker order (alphabetical by display name); the registry is `AGENT_PICKER_META` in `src/shared/agentMetadata.ts`, and the picker default comes from `AGENT_AUTOSELECT_ORDER`. `terminal` is internal and never offered. `gemini-cli` is hidden (superseded by Antigravity, kept for type and back-compat reasons).

See [[CLAUDE-AGENTS.md]] for capabilities and integration details.

---

## Quick Commands

```bash
npm run dev           # Development with hot reload (isolated data, can run alongside production)
npm run dev:prod-data # Development using production data (close production app first)
npm run dev:web-desktop # Browser build of the renderer (WebSocket IPC bridge, port 5176)
npm run build         # Full production build
npm run clean         # Clean build artifacts
npm run lint          # TypeScript type checking (all configs)
npm run lint:eslint   # ESLint code quality checks
npm run package       # Package for all platforms
npm run test          # Run test suite
npm run test:watch    # Run tests in watch mode
```

---

## Architecture at a Glance

```
src/
├── main/                    # Electron main process (Node.js)
│   ├── index.ts            # Entry point (app lifecycle, window, startup wiring)
│   ├── ipc/bootstrap/      # setupIpcHandlers(): the live IPC registration
│   ├── ipc/handlers/       # IPC handler modules (stats, git, playbooks, cue, etc.)
│   ├── preload/            # Secure IPC bridge (one module per namespace)
│   ├── process-manager/    # Process spawning (PTY + child_process)
│   ├── agents/             # Agent definitions, detection, capabilities, model discovery
│   ├── cue/                # Maestro Cue event-driven automation engine
│   ├── parsers/            # Per-agent output parsers + error patterns
│   ├── storage/            # Per-agent session storage implementations
│   ├── plugins/            # Plugin manager, sandbox, broker, consent
│   ├── stats/              # Usage stats SQLite (stats-db.ts, schema, aggregations)
│   ├── web-server/         # WebSocket bridge for web-desktop and the CLI
│   └── utils/              # Utilities (execFile, ssh-spawn-wrapper, etc.)
│
├── renderer/               # React frontend (desktop)
│   ├── App.tsx            # Main coordinator
│   ├── components/        # UI components
│   ├── hooks/             # Custom React hooks
│   ├── stores/            # Zustand stores (sessions, settings, ui, modal, ...)
│   ├── services/          # Renderer-side services (shell commands, mentions, ...)
│   ├── constants/         # Themes, shortcuts, priorities
│   └── contexts/          # Context providers (LayerStack, etc.)
│
├── web-desktop/            # Browser build of the renderer (WebSocket IPC bridge)
│
├── web/                    # PWA assets (public/) + utils/serviceWorker.ts and utils/logger.ts
│
├── cli/                    # maestro-cli: commands/ and services/ (playbooks, batch, spawner)
│
├── maestro-p/              # maestro-p TUI wrapper for provider CLIs
│
├── prompts/                # System prompts (editable .md files)
│
├── shared/                 # Shared types and utilities (both processes, CLI-safe)
│
├── types/                  # Ambient type declarations
│
└── __tests__/              # Vitest suite (mirrors src/ layout)

docs/                       # Mintlify documentation (docs.runmaestro.ai) + docs/agent-guides/
```

---

## Key Files for Common Tasks

See [ARCHITECTURE.md](ARCHITECTURE.md#key-files-for-common-tasks) for the full task-to-file directory.

---

## Critical Implementation Guidelines

### Every Surface Needs Three Ways In and Two Ways Out

A modal, dashboard, or panel the user opens is not done until it has a **hotkey**
(`DEFAULT_SHORTCUTS` + `useMainKeyboardHandler`), a **command palette** entry
(`QuickActionsModal/commands/`), and a **menu** item (`HamburgerMenuContent.tsx`,
skipped only for an in-the-moment show/hide toggle), plus an entry in
`UI_SURFACES` (`src/shared/uiSurfaces.ts`). It also needs **Escape and a visible
close control** (`<EscCloseButton>` or the `Modal` X), and a `resizeKey` so its
size is remembered. If its content owns live state, closing must park it
(`Modal`'s `hidden` prop), not unmount it. Full rules:
[UI-PATTERNS.md → Every Surface Needs Three Ways In](docs/agent-guides/UI-PATTERNS.md#every-surface-needs-three-ways-in-and-two-ways-out).

### Pills and Buttons Are One Line

No button, pill, or tag ever shows two lines (ESLint enforced). Shorten, use an icon, truncate, or wrap the row: [UI-PATTERNS.md](docs/agent-guides/UI-PATTERNS.md#pills-and-buttons-are-one-line).

### Click-Driven Modals: Disable Text Selection

If a modal is for _clicking_ (buttons, tabs, rows), put `select-none` on its root and `select-text` on nested content (detail views, code, logs, paths, AI output, errors). Skip it on reading or editing modals. Why: [UI-PATTERNS.md](docs/agent-guides/UI-PATTERNS.md#text-selection-in-modals).

### UI / UX Changes Require Screenshots

Any PR adding or changing UI / UX MUST embed real rendered screenshots (all changed surfaces, key states, desktop + `web-desktop` when affected, before/after for refactors) in the PR description or comment. Keep PR-only shots out of git history; upload them from any CLI or agent with `node scripts/upload-pr-screenshot.mjs --pr <number> <images...>` (`--comment` posts directly; `--json` returns URLs). Never skip screenshots because `gh` cannot upload images. Full upload & showcase guide: [SCREENSHOT-CAPTURE.md](docs/agent-guides/SCREENSHOT-CAPTURE.md).

### Error Handling & Sentry

Field data from production crashes is how bugs get found, so do NOT swallow errors.

- Let unexpected exceptions bubble up. A `try` / `catch` that only calls `console.error` hides the bug from Sentry.
- Handle expected, recoverable failures explicitly (a network error, a missing file), and rethrow everything else.
- Report with context through `captureException()` / `captureMessage()` in `src/main/utils/sentry.ts`.

Code examples: [[CLAUDE-PATTERNS.md]] §15.

### SSH Remote Execution Awareness

Any feature that spawns an agent process (context grooming, group chat, batch operations, a new CLI spawn site) MUST support SSH remote execution. Without the wrapping, the agent runs locally against the remote's path.

- Resolve the target BEFORE any side effect with `buildAgentLaunchPlan()` / `resolveSshLaunchTarget()` in `src/shared/maestro-lib/launch/`, or wrap the spawn with `wrapSpawnWithSsh()` from `src/main/utils/ssh-spawn-wrapper.ts`.
- **Fail loudly, never run locally.** `wrapSpawnWithSsh()` does NOT throw when the remote cannot be resolved: it returns the local config with `sshRemoteUsed: null`. Check it and throw `sshUnresolvedRemoteMessage(sshConfig)`.
- Use the agent's own type (never hardcode `claude-code`), its `binaryName` on the remote, and pass `customPath`, `customArgs`, `customEnvVars`, `customModel`, and `customEffort` through.

Full pattern, the two SSH identifiers, and CLI parity: [[CLAUDE-PATTERNS.md]] §10.

### Testing Discipline (High-Signal, Low-Overhead)

Write tests that catch real regressions and keep CI fast on Windows and Linux. Read [TEST-PATTERNS.md](docs/agent-guides/TEST-PATTERNS.md) before adding a new test file.

- **Test behavior, not line coverage.** Target state transitions, invariants, security/trust boundaries, persistence/recovery, IPC/CLI contracts, and bug regressions. Skip static-copy, CSS/token, constant/type-shape, "renders without crashing" component boilerplate, and mock-mirroring pass-through suites.
- **Prefer Node over `jsdom`.** Extract non-trivial logic out of React components into pure helpers, services, or Zustand store actions. Renderer `.test.ts` files default to `node-renderer` (`pool: 'threads'`, zero DOM startup); only add a `.test.ts` path to `rendererJsdomTs` in `vitest.node-renderer.mts` if it genuinely needs a DOM (`renderHook`, `document.*`) or mutates `process.env`. Reserve `jsdom` (~2.4s/file boot on Windows CI) for real DOM, keyboard, focus, or React interaction behavior.
- **Keep every suite fast and isolated.** Import defining modules directly instead of barrel files (`renderer/hooks`); use `vi.useFakeTimers()` instead of real sleeps; pass `{ interval: 5 }` to `vi.waitFor` for fast in-memory state; put temp dirs in `os.tmpdir()` and keep disk fixtures compact (never weaken production durability).
- **Reuse shared test helpers.** Use `setup-maestro-mock.ts` (loaded automatically via `setup.ts` and `setup-node-renderer.ts`), `resetAllStores()` / `resetStore()`, `nodeSqliteBetterSqlite3Mock()`, and `isolateAgentEnv()`.

---

## Debugging

### Root Cause Verification (Before Implementing Fixes)

Initial hypotheses are often wrong. Before implementing any fix:

1. **IPC issues:** Verify the handler is registered in `src/main/index.ts` before modifying caller code.
2. **UI rendering bugs:** Check CSS (overflow, z-index, position) on the element AND its parent containers before changing component logic.
3. **State not updating:** Trace the data flow from source to consumer; check whether the setter is called or the re-render is suppressed.
4. **Feature not working:** Verify the code path executes (add a temporary `console.log`, check, remove).

Symptom checklists (focus, settings persistence, modal Escape, clipped overlays): [[CLAUDE-PATTERNS.md]] §11.

### CDP / Browser-Automation Scripts Are Ephemeral

One-off `scripts/cdp-*.mjs` harnesses that drive the running app are throwaway scaffolding: delete them when the investigation is done and never commit them (if one slips in, remove it with a forward `git rm` commit). The dev server often runs with `DISABLE_HMR=1`, so live edits will NOT hot-reload; verify the served module contains your change (`curl localhost:17173/<module>` and grep) before trusting a CDP screenshot.

---

## MCP Server

Maestro hosts an MCP server at `https://docs.runmaestro.ai/mcp` with one tool, `SearchMaestro`, that searches the documentation, code examples, and API references. Connect it with `{ "mcpServers": { "maestro": { "url": "https://docs.runmaestro.ai/mcp" } } }`.

See [MCP Server documentation](https://docs.runmaestro.ai/mcp-server) for full details.
