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
| [[CLAUDE-FEATURES.md]]                                 | Editing the Usage Dashboard, Document Graph, or Delegation Graph                                                                                                    |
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
| Local Models, the token proxy, System One, or voice             | [LOCAL-MODELS.md](docs/agent-guides/LOCAL-MODELS.md)             |
| Docs or site screenshot                                         | [SCREENSHOT-CAPTURE.md](docs/agent-guides/SCREENSHOT-CAPTURE.md) |
| Dataview query, vault index, or DataviewJS sandbox              | [DATAVIEW.md](docs/agent-guides/DATAVIEW.md)                     |
| SQLite viewer (a user's database in a file tab)                 | [SQLITE-VIEWER.md](docs/agent-guides/SQLITE-VIEWER.md)           |
| Agent or tab setting, or an action on an agent                  | [FEDERATION.md](docs/agent-guides/FEDERATION.md)                 |
| Claude TUI dialog rule or harness rules pack                    | [HARNESS-RULES.md](docs/agent-guides/HARNESS-RULES.md)           |

### Commonly-reimplemented functions (do NOT add new copies)

More than 1,000 canonical utilities are indexed. This file holds only the ones agents rewrite most often; the rest are one line each in the guides. **Search the index before you write a helper, hook, component, type, or constant:**

```bash
npm run -s utils:find -- toast            # every index line with this word
npm run -s utils:find -- remote path      # lines with all of these words
npm run -s utils:find -- --full modal layer  # the full entries: invariants, traps, what went wrong before
```

Search by what the code does and by the symbol name you would give it, and try a second word before you decide that nothing exists. If a line matches, import the canonical one. Read its `--full` entry before you extend it or work around it.

For more than a one-line change in a domain, read the index section of its guide (`## Commonly-reimplemented functions: <domain>`):

- Formatting, IDs, pricing, paths, files, strings: [SHARED-UTILS.md](docs/agent-guides/SHARED-UTILS.md)
- Main-process stores, persistence, platform: [MAIN-LIFECYCLE.md](docs/agent-guides/MAIN-LIFECYCLE.md)
- Spawning and stopping agents, processes, SSH, env, logs: [PROCESS-SYSTEM.md](docs/agent-guides/PROCESS-SYSTEM.md)
- Providers, accounts, auth, translation: [AGENT-INFRA.md](docs/agent-guides/AGENT-INFRA.md)
- Agents and tabs in the renderer: [STATE-PATTERNS.md](docs/agent-guides/STATE-PATTERNS.md)
- Composer, queue, transcript: [RENDERER-SERVICES.md](docs/agent-guides/RENDERER-SERVICES.md)
- Auto Run, Director's Notes, CLI verbs: [CLI-PLAYBOOKS.md](docs/agent-guides/CLI-PLAYBOOKS.md)
- UI components, notifications, modals, markdown, layout, shortcuts, settings forms: [UI-PATTERNS.md](docs/agent-guides/UI-PATTERNS.md)
- Others: Cue ([CUE-PIPELINE.md](docs/agent-guides/CUE-PIPELINE.md)), group chat ([GROUP-CHAT.md](docs/agent-guides/GROUP-CHAT.md)), stats and the Usage Dashboard ([STATS-ANALYTICS.md](docs/agent-guides/STATS-ANALYTICS.md)), Local Models and voice ([LOCAL-MODELS.md](docs/agent-guides/LOCAL-MODELS.md)), Federation ([FEDERATION.md](docs/agent-guides/FEDERATION.md)), peers ([PEER-AGENTS.md](docs/agent-guides/PEER-AGENTS.md)), Dataview ([DATAVIEW.md](docs/agent-guides/DATAVIEW.md)), the SQLite viewer ([SQLITE-VIEWER.md](docs/agent-guides/SQLITE-VIEWER.md)), transcripts not in memory ([PARKED-TRANSCRIPTS.md](docs/agent-guides/PARKED-TRANSCRIPTS.md)), phone and touch ([WEB-MOBILE.md](docs/agent-guides/WEB-MOBILE.md))

**The ones rewritten most often:**

- **ID generation:** `generateId()` in `src/renderer/utils/ids.ts`, `generateUUID()` in `src/shared/uuid.ts`
- **Format file size:** `formatSize()` in `src/shared/formatters.ts`
- **Format numbers:** `formatNumber()` (compact), `formatNumberWhole()` (compact, no decimal), `formatCount()` (exact), `formatCountNoun()` (exact count and its noun), `formatContextWindow()` (`128K`, `1M`) in `src/shared/formatters.ts`
- **Format tokens:** `formatTokens()`, `formatTokensCompact()`, `estimateTokenCount()`, `estimateTokensFromBytes()` in `src/shared/formatters.ts`
- **Humanized durations:** everything in `src/shared/duration.ts`: `humanizeDuration(ms, opts)` plus its presets (never another `Math.floor(ms / 86400000)` ladder)
- **Format relative time:** `formatRelativeTime()` in `src/shared/formatters.ts`
- **Format cost:** `formatCost()` in `src/shared/formatters.ts`
- **Path utilities:** `truncatePath()`, `getParentDir()`, `truncateCommand()`, `isAbsolutePath()`, `getBasename()`, `joinPath()` in `src/shared/formatters.ts`
- **Strip ANSI / collapse progress overwrites:** `stripAnsiCodes()`, `processCarriageReturns()` in `src/shared/stringUtils.ts`
- **An Error in a log entry or JSON payload:** `serializeError()`, `toLoggableData()` in `src/shared/serializeError.ts`
- **Platform detection:** `isWindows()`, `isMacOS()`, `isLinux()` in `src/shared/platformDetection.ts`; renderer-only `isWindowsPlatform()` and siblings in `src/renderer/utils/platformUtils.ts` (never `process.platform` in the renderer)
- **HTTP request from the main process:** `fetchWithTimeout()`, `fetchWithBodyTimeout()`, `isFetchTimeoutError()`, `isFetchUnreachableError()` in `src/main/utils/fetchWithTimeout.ts` (never a bare `fetch()`)
- **Shell escape:** `shellEscape()`, `shellEscapeArgs()`, `shellEscapeForDoubleQuotes()` in `src/main/utils/shell-escape.ts`
- **Launching an agent (env layers, prompt delivery, SSH target):** `buildAgentLaunchPlan()` in `src/shared/maestro-lib/launch/launch-plan.ts` (env in `launch/env.ts`, prompt in `launch/prompt-delivery.ts`, SSH target in `launch/ssh-remote-resolver.ts`)
- **Stopping a process (interrupt, terminate, kill the tree):** `stopProcess(target, options)` in `src/shared/maestro-lib/control/termination.ts` (never a bare `kill('SIGTERM')` + `setTimeout`)
- **Session lookup:** `selectActiveSession()`, `selectSessionById()` in `src/renderer/stores/sessionStore.ts`; `useActiveSession()` hook in `src/renderer/hooks/session/useActiveSession.ts`
- **Session mutation:** `updateSessionWith()`, `updateAiTab()`, `updateFileTab()`, `updateBrowserTab()` in `src/renderer/stores/sessionStore.ts` (never `setSessions(prev => prev.map(...))` for one agent or tab)
- **Making a tab the visible one:** `aiTabFocusFields()`, `fileTabFocusFields()`, `browserTabFocusFields()`, `sketchTabFocusFields()`, `terminalTabFocusFields()`, `standaloneFocusPatch(ref)` in `src/renderer/utils/tabHelpers/focusFields.ts` (never hand-roll the literal)
- **Any CLI verb that can move the Maestro view:** `resolveBackgroundFlag()` (CLI) / `readBackgroundField()` (handler) in `src/shared/focusPlacement.ts` (never `message.background !== false`)
- **Sending a prompt to an agent from outside the composer:** `enqueuePromptForTab()`, `buildQueuedMessageItem()`, `readQueuedTurn()` in `src/renderer/services/queuedPrompt.ts` (queue it, do not spawn it; `planMentions: false` for text the user did not write)
- **Toast notifications:** `notifyToast({ color, title, message, dismissible?, actions?, showWhenToastsOff? })` in `src/renderer/stores/notificationStore.ts` (async results, errors, sticky messages)
- **Center flash (rapid acks):** `notifyCenterFlash()` in `src/renderer/stores/centerFlashStore.ts`; `flashCopiedToClipboard()` in `src/renderer/utils/flashCopiedToClipboard.ts` (momentary acks; never a Toast for clipboard)
- **Modal layer and its Tab trap:** `useModalLayer()` in `src/renderer/hooks/ui/useModalLayer.ts` (do NOT use manual `registerLayer()` boilerplate); `trapTabKey()` in `src/renderer/utils/focusTrap.ts`
- **Modal / find-bar ESC pill:** `<EscCloseButton>` in `src/renderer/components/ui/EscCloseButton.tsx`
- **Opening a clicked link:** `openUrl(url, { ctrlKey })` in `src/renderer/utils/openUrl.ts`, over `parseUrlRoutingHint()` / `isWebUrl()` / `stripUrlRoutingHint()` in `src/shared/urlRoutingHint.ts`
- **A spinning loading icon:** `<Spinner>` in `src/renderer/components/ui/Spinner.tsx` (never `animate-spin` on an `<svg>`)
- **Color math and contrast:** `readableTextOn()`, `isReadableOn()`, `contrastRatio()`, `colorDistance()`, `blendColors()`, `transparentize()`, `adjustBrightness()`, `hexToRgb()` in `src/shared/colorContrast.ts`
- **Render markdown:** `<Markdown preset="chat | document | release-notes">` from `src/renderer/components/Markdown/`; document map `createMarkdownComponents()` in `src/renderer/utils/markdownConfig.ts`
- **Guarded `localStorage` access:** `safeLocalStorage()`, `safeSessionStorage()`, `writeStorageValue()`, `safeStorageGet()` / `safeStorageSet()` in `src/renderer/utils/safeLocalStorage.ts`
- **Focus after render:** `useFocusAfterRender()`, `useFocusOnMount()`, `useFocusOnClose(ref, isOpen)` in `src/renderer/hooks/utils/useFocusAfterRender.ts` (never `useEffect` + `setTimeout(() => ref.focus())`)
- **Event listeners:** `useEventListener()` in `src/renderer/hooks/utils/useEventListener.ts` (do NOT pair raw `addEventListener`/`removeEventListener` inside useEffect)
- **Debounce/throttle:** `useDebouncedValue()`, `useDebouncedCallback()`, `useThrottledCallback()` in `src/renderer/hooks/utils/useThrottle.ts` (filename is misleading - all three live here)
- **Data a surface fetches that must survive it unmounting:** `useCachedResource()`, `revalidateCachedResource()`, `readCachedResource()` in `src/renderer/hooks/utils/useCachedResource.ts`; `useDashboardResource()`, `useTokenUsage()` in `src/renderer/components/UsageDashboard/`

If your use case does NOT match an existing utility, prefer extending the canonical file over creating a new one. If you genuinely need something new, add the full entry to [CANONICAL-UTILITIES.md](docs/agent-guides/CANONICAL-UTILITIES.md) and a one-line index entry (name, symbols, home file; no rationale) under the same title in the guide of its domain, not here. `npm run docs:verify` fails when a line grows past one line, when an entry exists in only one place, or when this file passes its size budget (`MAX_INDEX_DOC_CHARS`).

The tracker at [DEDUP-TRACKER.md](docs/agent-guides/DEDUP-TRACKER.md) lists all known duplication findings.

---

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
- **Do not run the full suite by hand just before a push.** The pre-push hook runs all of it (`validate:push`: Prettier, type checks, ESLint, tests). If it fails, fix the cause, re-run the failed files, and push again.
- **Do not start a second full suite, `tsc` or ESLint run while one is running.** `npm run test`, `npm run lint`, `npm run lint:eslint` and `npm run validate:push` share one machine-wide lock and queue; the waiting one prints who holds it. That wait is normal: do not kill the holder or go around the lock with a bare `npx vitest run` or `npx tsc`.
- A tree that passed `validate:push` from a clean checkout is remembered, so pushing it again skips the run.

Local validation runs on a single OS and cannot catch platform-specific breakage (path separators, home directories, drive letters). A branch is not mergeable until both CI matrix legs, `test (ubuntu-latest)` and `test (windows-latest)`, are green; never merge on a local single-OS pass alone.

### Fix on the Lowest Branch

Changes move one way: `main` -> `rc` -> `acappella`. The maintainer does those merges. Fix a problem once, on the lowest branch that has the code at fault, and stop there.

- **Find the origin first.** If the code at fault is on `main`, fix it on `main`, even when the report or screenshot came from an `rc` or `acappella` build. If it is only on `rc`, fix it on `rc`. If it is only on `acappella`, fix it there.
- **Do not carry the fix up.** No cherry-pick, no port, no dispatch to the agent that owns the higher branch, and no reminder that the higher branch still needs it. A second copy of the fix only adds merge conflicts.
- **Not sitting on that branch?** Hand the fix to the agent that owns it. Do not patch the branch you happen to be on.
- **Never move a fix down** to a lower branch unless the maintainer asks.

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

### Voice

- **A Cappella** - The voice interface, gated as an Encore Feature and off by default. Speech in, routing to an agent and tab, spoken reply back. The session itself lives in the MAIN process (`src/main/acappella/voice-session-service.ts`); every renderer holds a projection of its event stream, never authority. Architecture: [docs/architecture/acappella/](docs/architecture/acappella/). User docs: [docs/voice-mode.md](docs/voice-mode.md).
- **Conductor** - The routing model that decides which agent and tab an utterance meant. It is a router, not a second assistant: it never answers a question itself.
- **Voice HUD** - The one on-screen surface for a session (`VoiceHud.tsx`), in a desktop floating widget (`acappella-voice`) or the browser's in-app panel. The originating app window publishes its projection; the widget mirrors it and sends controls back. Desktop minimize and close keep the session and return to the dock; browser close ENDS it.
- **Voice floor** - Which microphone currently holds the session. One floor app-wide, held locally or by a paired device.
- **Local Models** - The core service A Cappella CONSUMES for every model: the catalog, downloads, native runtimes, speech-to-text engines, and the assigned Brain (`src/shared/local-models/`, `src/main/local-models/`). It is not an Encore Feature and serves other features too (tab naming, AI command mode, semantic search, the Cue gate, dictation), so voice owns no model stack: see [LOCAL-MODELS.md](docs/agent-guides/LOCAL-MODELS.md#voice-owns-no-model-stack). Architecture: [docs/architecture/local-models.md](docs/architecture/local-models.md). User docs: [docs/local-models.md](docs/local-models.md).

Three invariants to know before touching it, each once a shipped bug:

1. **Nothing starts itself.** Enabling the feature opens no device, downloads nothing, and registers no hotkey. A session begins only from an explicit trigger. Voice Setup, the one surface that appears on its own, is a consent prompt: see [LOCAL-MODELS.md](docs/agent-guides/LOCAL-MODELS.md#voice-setup-is-consent-not-a-session).
2. **One session belongs to ONE window.** Voice events reach every renderer, so a surface that does not gate on `useOwnsVoiceSession()` appears in all of them at once.
3. **A missing capability is refused by name, never substituted.** The gate (`models/capability-gate.ts`) reports the specific slot and its recovery. It never swaps in a cloud provider for a local one that will not load: that spends the user's money and ships their microphone where they did not choose.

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

| Task                                | Primary Files                                                                                                                                                                 |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add IPC handler                     | `src/main/ipc/handlers/` (handler module), `src/main/ipc/bootstrap/index.ts` (`setupIpcHandlers`), `src/main/preload/` (one module per namespace)                             |
| Add UI component                    | `src/renderer/components/`                                                                                                                                                    |
| Add browser/mobile touch affordance | `src/renderer/components/`, `src/renderer/utils/touch.ts`, `src/renderer/hooks/utils/` (gate on `isCoarsePointer()`; PWA assets in `src/web/public/`)                         |
| Add keyboard shortcut               | `src/renderer/constants/shortcuts.ts`, `App.tsx`                                                                                                                              |
| Add theme                           | `src/renderer/constants/themes.ts`                                                                                                                                            |
| Add modal                           | Component + `src/renderer/constants/modalPriorities.ts`                                                                                                                       |
| Add tab overlay menu                | See Tab Hover Overlay Menu pattern in [[CLAUDE-PATTERNS.md]]                                                                                                                  |
| Add setting                         | `src/shared/settingsMetadata.ts`, `src/renderer/stores/settingsStore.ts`, `searchableSettings.ts` + a `data-setting-id` wrapper (checklist: [[CLAUDE-SETTINGS.md]] §9)        |
| Add template variable               | `src/shared/templateVariables.ts`, `src/renderer/utils/templateVariables.ts`                                                                                                  |
| Modify system prompts               | `src/prompts/*.md` (wizard, Auto Run, etc.) or edit via **Maestro Prompts** tab in Settings                                                                                   |
| Customize prompts                   | Use **Maestro Prompts** tab in Settings, or edit `userData/core-prompts-customizations.json`                                                                                  |
| Add new prompt                      | `src/prompts/*.md`, `src/shared/promptDefinitions.ts` (add to `CORE_PROMPTS` array and `PROMPT_IDS`)                                                                          |
| Add Spec-Kit command                | `src/prompts/speckit/`, `src/main/speckit-manager.ts`                                                                                                                         |
| Add OpenSpec command                | `src/prompts/openspec/`, `src/main/openspec-manager.ts`                                                                                                                       |
| Add CLI command                     | `src/cli/commands/`, `src/cli/index.ts`, and an example in `src/cli/command-examples.ts` (`src/__tests__/cli/command-tree.test.ts` fails a verb without one)                  |
| Add new agent                       | `src/shared/agentIds.ts`, `src/main/agents/definitions.ts`, `src/main/agents/capabilities.ts`, `src/shared/agentMetadata.ts` - see [PROVIDER-SUPPORT.md](PROVIDER-SUPPORT.md) |
| Add agent output parser             | `src/main/parsers/`, `src/main/parsers/index.ts`                                                                                                                              |
| Add parquet viewer feature          | `src/renderer/components/ParquetViewer/` (UI), `src/main/parquet/` (query engine), `src/shared/parquet/` (filter language + wire types)                                       |
| Add agent session storage           | `src/main/storage/` (extend `BaseSessionStorage`), `src/main/storage/index.ts`                                                                                                |
| Add agent error patterns            | `src/shared/agentErrorPatterns.ts`                                                                                                                                            |
| Add agent context window            | `src/shared/agentConstants.ts` (`DEFAULT_CONTEXT_WINDOWS`, `FALLBACK_CONTEXT_WINDOW`)                                                                                         |
| Add playbook feature                | `src/cli/services/playbooks.ts`                                                                                                                                               |
| Add marketplace playbook            | `src/main/ipc/handlers/marketplace.ts` (import from GitHub)                                                                                                                   |
| Playbook import/export              | `src/main/ipc/handlers/playbooks.ts` (ZIP handling with assets)                                                                                                               |
| Modify wizard flow                  | `src/renderer/components/Wizard/` (see [[CLAUDE-WIZARD.md]])                                                                                                                  |
| Add tour step                       | `src/renderer/components/Wizard/tour/tourSteps.tsx`                                                                                                                           |
| Modify file linking                 | `src/renderer/utils/remarkFileLinks.ts` (remark plugin for `[[wiki]]` and path links)                                                                                         |
| Add documentation page              | `docs/*.md`, `docs/docs.json` (navigation)                                                                                                                                    |
| Add documentation screenshot        | `docs/screenshots/` (PNG, kebab-case naming)                                                                                                                                  |
| MCP server integration              | See [MCP Server docs](https://docs.runmaestro.ai/mcp-server)                                                                                                                  |
| Add stats/analytics feature         | `src/main/stats/stats-db.ts`, `src/main/ipc/handlers/stats.ts`                                                                                                                |
| Add Usage Dashboard chart           | `src/renderer/components/UsageDashboard/`                                                                                                                                     |
| Add Document Graph feature          | `src/renderer/components/DocumentGraph/`, `src/main/ipc/handlers/documentGraph.ts`                                                                                            |
| Add colorblind palette              | `src/renderer/constants/colorblindPalettes.ts`                                                                                                                                |
| Add performance metrics             | `src/shared/performance-metrics.ts`                                                                                                                                           |
| Capture/analyze perf trace          | `src/main/profiling/` (Chromium contentTracing capture), `scripts/analyze-perf-trace.mjs` (offline analysis), `CLAUDE-PERFORMANCE.md` -> Field Performance Traces             |
| Add power management                | `src/main/power-manager.ts`, `src/main/ipc/handlers/system.ts`                                                                                                                |
| Spawn agent with SSH support        | `src/main/utils/ssh-spawn-wrapper.ts` (required for SSH remote execution)                                                                                                     |
| Modify file preview tabs            | `TabBar.tsx`, `FilePreview.tsx`, `MainPanel.tsx` (see ARCHITECTURE.md → File Preview Tab System)                                                                              |
| Add Director's Notes feature        | `src/renderer/components/DirectorNotes/`, `src/shared/directorNotesNarrative.ts`, `src/shared/directorNotesGrouping.ts`, `src/main/ipc/handlers/director-notes.ts`            |
| Add Encore Feature                  | `src/renderer/types/index.ts` (flag), `src/shared/plugins/first-party.ts` (tile + settings body), gating checklist in [[CLAUDE-PATTERNS.md]] §12                              |
| Modify history components           | `src/renderer/components/History/`                                                                                                                                            |
| Modify history activity graph       | `src/renderer/components/History/ActivityGraph.tsx`, `src/main/utils/history-bucket-cache.ts` (disk-cached aggregates), `src/main/utils/history-bucket-builder.ts`            |
| Modify Auto Run Thought Stream      | `src/renderer/stores/thoughtStreamStore.ts`, `ThoughtStreamPanel.tsx`, `useThoughtStream{Capture,Tool}Listener.ts`, `src/renderer/utils/toolActivityLabel.ts`                 |
| Add Cue event type                  | `src/main/cue/cue-types.ts`, `src/main/cue/cue-engine.ts`                                                                                                                     |
| Add Cue template variable           | `src/shared/templateVariables.ts`, `src/main/cue/cue-executor.ts`                                                                                                             |
| Modify Cue modal                    | `src/renderer/components/CueModal/`                                                                                                                                           |
| Configure Cue engine                | `src/main/cue/cue-engine.ts`, `src/main/ipc/handlers/cue.ts`                                                                                                                  |
| Add terminal feature                | `src/renderer/components/XTerminal.tsx`, `src/renderer/components/TerminalView.tsx`                                                                                           |
| Modify terminal tabs                | `src/renderer/utils/terminalTabHelpers.ts`, `src/renderer/stores/tabStore.ts`                                                                                                 |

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

Any PR that adds a new UI / UX component or changes existing UI / UX (modals, panels, layouts, controls, visual hierarchy, or interactive flows) MUST include rendered screenshots in the PR description or review comment before opening or requesting review.

- **Show the surface and the flow:** Capture every added or changed surface plus the key states of the user flow (for example initial state, active/in-progress interaction, and resulting state). Include both desktop and `web-desktop` views when both are affected, and before/after shots for visual refactors.
- **Capture real renders:** Photograph the live app or rendered Vite build (not ASCII mockups). For permanent documentation screenshots, follow [SCREENSHOT-CAPTURE.md](docs/agent-guides/SCREENSHOT-CAPTURE.md) and place them in `docs/screenshots/`; keep PR-only review screenshots out of git history (embed them in the PR description instead).

### Error Handling & Sentry

Field data from production crashes is how bugs get found, so do NOT swallow errors.

- Let unexpected exceptions bubble up. A `try` / `catch` that only calls `console.error` hides the bug from Sentry.
- Handle expected, recoverable failures explicitly (a network error, a missing file), and rethrow everything else.
- Report with context through `captureException()` / `captureMessage()` in `src/main/utils/sentry.ts`.

Code examples: [[CLAUDE-PATTERNS.md]] §15.

### Local Inference Goes Through `runLocalInference()`

**Non-negotiable.** `runLocalInference()` in `src/main/local-models/pool/pool-router.ts` is the one place that decides which of the user's computers runs a local model (the Maestro Pool). Every feature, plugin, and task that runs one MUST go through it.

- **Call a service or a task:** `generateText()`, `embedTexts()`, `classifyText()`, `transcribeSpeech()`, or the task router. They call it for you.
- **Never** open an engine, import an inference package, or call a hardcoded Ollama or LM Studio address from a feature. Never add a per-task pool switch.
- ESLint enforces this (`local-inference/no-local-inference-bypass`, in CI). Its `ALLOWED` list holds the few exceptions with reasons. Do not add a feature to it, and never disable the rule: extend a service instead.

Why, and what is exempt: [LOCAL-MODELS.md](docs/agent-guides/LOCAL-MODELS.md#all-local-inference-goes-through-one-function).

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
