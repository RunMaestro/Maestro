<!-- Audited 2026-12-28 against origin/main (a5d8c5c728), origin/rc (a39b4d9748), origin/acappella (877a65b8a6), open PRs, and org plugin repos -->

# Feature and Plugin Overlap Audit

Inventory of **user-facing feature overlaps** (not only code-level duplication) across Maestro core branches (`main`, `rc`, `acappella`), open pull requests, first-party Encore plugins (`src/shared/plugins/first-party.ts`), and external/subscriber plugins (`RunMaestro/Maestro-Backstage`, `RunMaestro/Maestro-Relay`, `RunMaestro/Maestro-Playbooks`, `examples/plugins/transcription-service/plugin.json`, and local `omp-power`).

Use this alongside [DEDUP-TRACKER.md](DEDUP-TRACKER.md) (code/component deduplication) and [CLI-UI-PARITY.md](CLI-UI-PARITY.md) before starting a new feature or approving an overlapping PR. See also open PR #2480 (branch `maestro-lib-feature-rule`), which proposes requiring new features to check `FIRST_PARTY_PLUGIN_DEFINITIONS` first and place shared feature engines in `src/shared/maestro-lib/`.

## Scope and Audit Snapshot

- **Branches inspected:** `main` (`a5d8c5c728`), `rc` (`a39b4d9748`), `acappella` (`877a65b8a6`).
- **Plugin surfaces inspected:** All 19 first-party plugins on `rc` plus 2 on `acappella` (`A Cappella`, `Sketch Book`) in `src/shared/plugins/first-party.ts`; `sh.maestro.relay` in `RunMaestro/Maestro-Backstage`; `RunMaestro/Maestro-Plugins` (scaffold only as of 2026-12-28); `examples/plugins/transcription-service/plugin.json`; and local installed plugin `omp-power`.
- **Contributors covered:** All active contributors across branches and open PRs (`pedramamini`, `jSydorowicz21`, `chr1syy`, `reachrazamair` / `Mair`, `openasocket`, `RyanDawson12`, `vladimiraerov`, `steph-query`, `billmccartney`, `stephanchenette`).

---

## High-Overlap User Jobs

### 1. Autonomous Turn-Driving and Auto-Approval

**User job:** Keep agents moving unattended from standing rules or instructions, auto-answer safe prompts, and escalate risky steps.

| Surface / PR                                                   | Owner / Repo                   | Where it lives                                                                            | Overlap / conflict                                                                                             |
| -------------------------------------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Pianola** (`com.maestro.pianola`)                            | `jSydorowicz21` (#2457-#2479)  | `src/shared/pianola/`, `src/main/pianola/`, `src/shared/maestro-lib/runtime/pianola.ts`   | Standing plain-English instructions + presets, turn reader, hard irreversible-step guard, headless host, stats |
| **Auto Drive**                                                 | `pedramamini` (`acappella`)    | `acappella` (`maestro-lib` auto-drive + renderer binding + Usage Dashboard counts)        | Same job per agent: standing instructions, starter examples, fast filters, hold-for-user, headless host, stats |
| **Auto-Privilege Cues** (`cueAutoGrantPrivileges`)             | `RyanDawson12` (open #2474)    | Permission Relay + Cue continuation                                                       | Third auto-continuation/auto-approval engine; default-on full privilege conflicts with Pianola and Cue safety  |
| **TTSR stream steering**                                       | `chr1syy` (open #1273)         | Project stream rules using native Steer                                                   | Automatically intercepts and steers mid-stream output by project rules                                         |
| **Goal Run persistence windows** (6h to 7d) & **Cue triggers** | `pedramamini`, `billmccartney` | Core Auto Run (`e2c413c1ae`), `com.maestro.cue` (`agent.idle`, `autorun.completed` #2396) | Adjacent unattended continuation triggers competing with Pianola and Auto Drive                                |

**Consolidation note:** `acappella` already needs explicit arbitration (`dispatch --unless-auto-drive` and Pianola yielding to Auto Drive). Unifying around one shared decision engine (such as `decideTurn` in `src/shared/pianola/turn/decide-turn.ts`) and one safety posture avoids maintaining three competing auto-reply loops.

---

### 2. Multi-Agent Boards, Subagents, Workers, and Orchestration

**User job:** Monitor child agents, background workers, and multi-agent task progress in one place.

| Surface / PR                                          | Owner / Repo                 | Scope                                                                                                                |
| ----------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Subagents Right Bar** (proposed first-party plugin) | `pedramamini` (open #2477)   | Claude Code and Grok subagent transcripts, Right Bar tab, Left Bar running badges, CLI                               |
| **Native Workbench** (`com.maestro.omp-workbench`)    | `jSydorowicz21` (#2315)      | "Background Jobs & Workers" drawer for OMP, Pi, Antigravity, Grok, Qwen, and Factory Droid                           |
| **omp-power** (third-party installed plugin)          | Local plugin (`omp-power`)   | `runFleet:provide` + `omp_fleet` projecting live OMP subagent tasks, tools, and tokens                               |
| **Maestro Crew** (`com.maestro.crew`)                 | `openasocket` (`560e14378f`) | Crew HQ live stage, UML handoff/sequence diagrams, FlashMob wave progress                                            |
| **Unified Task & Worker Board**                       | `chr1syy` (open #2006)       | Unified task workflow and worker management board                                                                    |
| **Kanban Board plugin (with Conductor agent)**        | `steph-query` (open #1854)   | Live Kanban board of AI tabs with its own conductor agent                                                            |
| **Core monitoring surfaces**                          | `pedramamini`                | Process Monitor table (`e1e740bea3`), Delegation summary cards (`a44cbb8a45`), Group Chat Stage Strip (`52102902e9`) |

**Conflict:** Monitoring child agents depends on harness and plugin (Claude/Grok transcripts in #2477 vs OMP/ACP live fleets in `omp-power` / `Native Workbench` vs persona waves in `Maestro Crew` vs Kanban boards in #2006 / #1854). Note in #2477: sandboxed plugins only receive metadata events by contract, so they cannot render full subagent prompts/steps without a host-owned seam.

---

### 3. "Waiting on You" Inbox and Calm Left Bar

**User job:** Immediately see which agents are blocked waiting for a human decision without visual noise.

| Surface / PR                                           | Owner                                                    | Behavior                                                                        |
| ------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------- |
| **Pianola "Only you" (`NeedsYou`) + Left Bar**         | `jSydorowicz21` (#2457)                                  | Single inbox and Left Bar count for escalated questions and permission prompts  |
| **Agent Modals Left Bar strip**                        | `pedramamini` (`884a179766`, `e9b393ef7a`, `0111c577b3`) | Separate Left Bar header counter and reopen list for `maestro-cli modal` asks   |
| **Studio calm Left Bar** (`com.maestro.studio`)        | `jSydorowicz21` (#2456)                                  | Reorders Left Bar rows to put waiting agents first                              |
| **Inbox-Zero Working drawer**                          | `jSydorowicz21` (open #2399)                             | Folds working agents into a collapsible drawer under the unread filter          |
| **Groups+** (`com.maestro.groups-plus`) + Station dots | Core + `chr1syy` (#2413)                                 | Folder hierarchy and station connectivity indicators in the same Left Bar space |

**Conflict:** Users now watch two separate "waiting on you" counters in the Left Bar (Agent Modals strip vs Pianola row) plus two competing sidebar-calming models (Studio vs #2399 drawer).

---

### 4. Agent-Generated Interactive UI and Floating Windows

**User job:** Let an agent present rich visual reports, forms, diagrams, or detached views instead of raw chat text.

- **Agent Modals** (`pedramamini`, `32bb3db5cf`, `52b8a54e08`): `maestro-cli modal` interactive reports and forms (also used by Cascade PR reports).
- **Concerto** (`com.maestro.concerto`): Agent-composed interactive views on the Concerto stage plus always-on-top cadenza HUD cards.
- **Sketch Book** (`com.maestro.sketch-book`, `pedramamini` on `acappella`): Collaborative Excalidraw whiteboard with Mermaid-to-shape tools.
- **Local HTML browser tabs** (`pedramamini`, `cca1ef0b06`): `maestro-cli open-browser` for `file://` HTML pages.
- **Detached / floating windows:** **Tab Windows** (`pedramamini` open #1858), **Quick Chat** (`com.maestro.quick-chat`, plus `reachrazamair` open #2485 moving routing to `maestro-lib`), **Throughput Gauge** (`com.maestro.throughput-gauge`, docked into Left Bar `9b6a533c1c`), and **omp-power** focus overlay.

---

### 5. Memory, Recall, History, and Preference Learning

**User job:** Search past agent work, inspect logs, and teach agents persistent user preferences.

- **Built-in Recall / Semantic Search (`Opt+Cmd+F`)** (`pedramamini`, `a41bd28202`, `8e890366c8`): cross-tab search with time strip, scope chips, and previews.
- **Director's Notes** (`com.maestro.director-notes`): unified cross-session searchable history + AI synopsis.
- **Computer History** (`com.maestro.computer-history`): OS-wide local accessibility recall indexed for agents.
- **Pianola Memory Bank + `pianola learn` + `draftLines`** (`jSydorowicz21`): crawls CLI transcripts into a preference corpus and drafts rules from human edits.
- **Provider Memory tools and generators:** **Memory Agent** (`vladimiraerov` open #2256), **Codex memory slash-command drafts** (`chr1syy` open #1949), **Hermes memory viewer** (`Mair` #2395), **Claude live project memory sharing** (`pedramamini` `eaa1fa3766`), and **Knowledge Packs** (`stephanchenette` `Maestro-Playbooks` #5).

---

### 6. Worktree, Git Review, PR Lifecycle, and Quick-Start Creation

- **Worktree and PR lifecycle:**
  - **Worktree PR status, manual merge, and desktop cleanup** (`chr1syy` open #2001) + **Worktree Checkpoints** (`pedramamini` open #1484).
  - **Studio** (`com.maestro.studio`, `jSydorowicz21` `058ae7739c`, `6ef277b030`): thread-scoped worktrees, diff review, and selective file commits.
  - **Maestro Symphony** (`com.maestro.symphony`): clone, branch, draft PR, status polling, and finalization for OSS issues.
  - **Cascade PR review/merge script** (`pedramamini`, `dd5eb641c4`).
- **Quick-start creation:**
  - **Streamlined Create New Agent** (`RyanDawson12` open #2474, auto workspace folder in `~/Maestro`).
  - **Studio first-run / thread-first flow** (`jSydorowicz21`, `065e669a31`, `058ae7739c`).
  - **Native Workbench `New Scratchpad Thread`** (`com.maestro.omp-workbench`).

---

### 7. Warm Harness Runtimes, Disk Sync, and Context Overhead

- **OpenCode Server** (`com.maestro.opencode-server`): shared warm `opencode serve` process for local interactive turns.
- **Native Workbench** (`com.maestro.omp-workbench`, `jSydorowicz21` #2315): warm persistent RPC/ACP sessions across OMP, Pi, Antigravity, Grok, Qwen, and Factory Droid, external CLI session import + live disk sync, and a toggle to skip bulky context/synopsis/tab-namer overhead.
- **omp-power** (installed plugin): launches its own local OMP RPC UI process.
- **Core OMP disk session refresh** (`pedramamini`, `f8f67e6882`): refreshes an OMP tab directly from its provider session on disk.
- **Token Proxy compression and Start Context footprint** (`pedramamini`, `3c47748586`, `5a1ed53363`): trims long tool output and measures per-session startup context overhead.

---

### 8. Markdown Tasks, Playbooks, Triggers, and Power Gating

- **Markdown checkbox tasks:** **Obsidian Tasks modal (`Opt+Cmd+K`)** (`pedramamini` `dd7b64fc05`, inside `Obsidian Compatibility`) vs core **Auto Run** markdown checkbox playbooks vs **Cue** markdown-task triggers (`com.maestro.cue`).
- **External / scheduled triggers:** **Maestro Cue** (`com.maestro.cue`, webhooks/cron/files/GitHub/battery) vs **Prompt Links** (`com.maestro.prompt-links`, `maestro://run` URLs) vs **MaestroRun** (`com.maestro.maestro-run`, macOS scheduled script FDA launcher) vs **Crew FlashMob playbooks** (`openasocket`, `560e14378f`).
- **Battery / power hold:** Implemented independently in **Maestro Cue** (`pedramamini` #2452, `0178c14a6b`) and **Maestro Pool / Computer History** (`pedramamini` #2448, `89675e88c3`).

---

### 9. Remote Control, Cross-Machine Compute, and Voice / UI Driving

- **Remote / mobile steering:**
  - Core **Phone web-desktop composer** (`Switch Agent`, `Next Unread`, `pedramamini` `a5d8c5c728`, open #2486) + **Web Login** (`com.maestro.web-login`) + **Maestro-Mobile** (`pedramamini` PR #14) + **Auto Dev Server Tunnel Proxy** (`RyanDawson12` open #2474).
  - **`sh.maestro.relay`** (`chr1syy` in `RunMaestro/Maestro-Backstage`): Discord bidirectional threads, Pianola outbound grants, read-only IMAP mail, unattended phone/web consent, plus standalone `RunMaestro/Maestro-Relay` (with its own 0din prompt-injection screening `#70`, overlapping Cue/Sketch Book local injection screening `825e0c8db3`).
- **Cross-machine compute:** **Zero-SSH Paired Stations + Federated Web Portal** (`jSydorowicz21` #2371, `chr1syy` #2402/#2413) vs **Maestro Pool** (`pedramamini` #2448, `42fc66146c`, sharing local model inference across machines).
- **Voice and UI driving:**
  - **A Cappella** (`com.maestro.acappella`) + **Quick Chat live voice bubble** (`pedramamini`, `4568493c64`) + **Host Dictation** vs **`examples/plugins/transcription-service/plugin.json`** (`maestro.audio.transcribe`) and **`sh.maestro.relay`** voice intake (`Maestro-Backstage` PR #21).
  - **Voice Operator window navigation** (`pedramamini`, `d849838bd4`, `877bffadef`) vs **Coworking** (`com.maestro.coworking`, agent browser/terminal driving) and **Vim/Deck keyboard navigation** (`steph-query` open #1869).

---

### 10. Metrics, Speed, and Analytics

- **Usage & Stats** (`com.maestro.usage-stats`): now hosts Refusal Stats (#2459), Start Context (`5a1ed53363`), Provider Usage (`e47f25c9e5`), Token Speed / Throughput Level cards (`4d690a1e0d`, `7246d755fa`), and `PianolaStats` (#2478).
- **Throughput Gauge** (`com.maestro.throughput-gauge`): live token/s gauge, recently docked into the Left Bar header (`9b6a533c1c`), overlapping Usage & Stats throughput/speed readouts.
- **Maestro Crew Dossiers** (`com.maestro.crew`): independent per-persona Verified Value, token burn, and 1D to 1Y spotlight metrics.

---

## Clean Consolidations (Good Precedents to Follow)

- **Obsidian features -> `Obsidian Compatibility` (`com.maestro.dataview`):** Renamed `Dataview` to `Obsidian Compatibility` (`c3b90cab41`) and extended the existing layers cleanly (`907321a30f`): note-embed resolution in `src/main/dataview/dataview-service.ts`, Open in Obsidian in `src/main/dataview/open-in-obsidian.ts`, hidden-comment parsing in `src/shared/obsidian/comments.ts`, and embed rendering in `src/renderer/components/Markdown/components/NoteEmbed.tsx`.
- **Refusal Stats, Start Context, Provider Usage, and Pianola Stats -> `Usage & Stats` (`com.maestro.usage-stats`):** Extended the existing dashboard and stats database instead of adding separate analytics windows.
- **Quick Chat parallel turns (`6fab95d419`) & proposed routing extraction (open #2485) -> `Quick Chat` (`com.maestro.quick-chat`):** Extended the existing plugin in place, with open #2485 proposing to move pure routing from `src/shared/quickChatRouting.ts` and `src/renderer/services/quickChatRouter.ts` into `src/shared/maestro-lib/`.
