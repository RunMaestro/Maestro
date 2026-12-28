---
title: Search design spec
description: Design record for Search (formerly Recall), the built-in search over every agent's conversations.
---

# Search (formerly Recall): design spec

Search is one search over the conversations of every agent. It shipped as an Encore Feature named Recall (`encoreFeatures.recall`, default off) and is now built in: always on, opened with Opt+Cmd+F, and named Search everywhere a user reads it. Internal names keep `recall` (modal id, shortcut id, files, the `recall_command` wire type) so stored bindings and scripts carry over; `maestro-cli recall` is an alias of `maestro-cli search`, and the persisted `encoreFeatures.recall` key is ignored. This file records what was decided and why; sections below that describe the Encore gate are history. The user guide is [Search](./search.md).

## Scope of phase 1

| In phase 1                                                      | Deferred to phase 2                                   |
| --------------------------------------------------------------- | ----------------------------------------------------- |
| Exact search (literal or regex, optional case sensitivity)      | Meaning search (embeddings), merged with exact by RRF |
| Every message Maestro holds in memory, for every live agent     | Full provider transcripts on disk (aged-out turns)    |
| Closed tabs that kept their messages                            | Closed tabs that kept only a provider session id      |
| Hosted (Federation) agents, through their mirrored tabs         | A per-host index that answers the query on the host   |
| Facet rail, results, preview, actions menu, jump to the message | Saved searches                                        |
| `maestro-cli recall search` and `maestro-cli recall open`       |                                                       |

## Decisions

### D1. Data source: live scan, no index (yet)

Recall scans what the renderer already holds: `Session.aiTabs[].logs` for every live agent, plus the AI entries of `unifiedClosedTabHistory` that still carry logs. It runs the existing pure core, `searchTabsMessages()` in `src/renderer/utils/crossTabSearch.ts`, once per agent. There is no second search engine.

Why:

- The corpus is already in memory. A scan of it costs milliseconds and needs no storage, no worker, no migration and no background work. A disabled feature therefore leaves zero footprint.
- The results are always current, including a turn that is still streaming. An index would lag.
- Cross-tab search (Opt+Cmd+F) already proved this core on one agent. Recall widens the corpus; it does not fork the matcher.

Cost: each tab persists at most `MAX_PERSISTED_SESSION_LOGS` (100) entries across a restart, so after a restart Recall sees the newest 100 messages per tab plus everything said since. Phase 2 adds a shared transcript index (`src/main/transcript-index/`, SQLite FTS5 plus binary-quantized vectors, the stack Pianola already ships) for the full on-disk history. Phase 2 merges its hits with the live scan, so phase 1 code stays.

### D2. Closed tabs and on-disk transcripts

- A closed AI tab whose entry still holds logs is searched like an open tab and labelled **Closed**. Enter reopens it through the same path as Cmd+Shift+T and `maestro-cli tab reopen` (`runRemoteClosedTabCommand()`), then jumps to the message. A hosted agent's closed tab reopens on its host through that same path.
- A closed tab that kept only its provider session id (its logs were dropped because the transcript can be read back) has no text in memory. Phase 1 does not read transcripts from disk; phase 2's index covers them. Its name is still searched (D6).

### D6. Tab names

Tab names are searched as their own hits, from three sources:

| Source           | Where it comes from                                                       | Badge   | Enter                                                              |
| ---------------- | ------------------------------------------------------------------------- | ------- | ------------------------------------------------------------------ |
| Open tabs        | `visibleAiTabs()`                                                         | Open    | Switch to the tab                                                  |
| Closed-tab stack | `unifiedClosedTabHistory`, with or without logs                           | Closed  | Reopen it (`runRemoteClosedTabCommand()`)                          |
| History          | `history:listTabNames`, one row per `agentSessionId` with a `sessionName` | History | Resume the provider session into a new tab (`handleResumeSession`) |

History is the only place a tab's name survives once it leaves the closed-tab stack, so it is what makes "every name a tab ever had" findable. The main process folds an agent's History into one row per conversation (`summarizeHistoryTabs()`: newest name, first and last activity, entry count, the first two and last two summaries), so the renderer never receives `fullResponse` bodies for this. A conversation an open or closed tab already holds is that tab, not a History row. Cue runs are skipped: a Cue run is not a tab the user named. The renderer reaches `handleResumeSession` through `services/sessionResumer.ts`, registered by App the way the Auto Run resumer is.

Tab hits and message hits share the facet rail and the time window. **Who said it** says nothing about a tab name, so it neither counts nor hides tab hits. A tab passes the time window when its activity span (first to last message) overlaps the window.

To keep many tab hits from burying the messages, the results have three scopes (chips: All, Messages, Tabs; Tab in the search box steps forward, Cmd+Shift+[ and Cmd+Shift+] cycle both ways, and Shift+Tab leaves the box for the filters). How to match (case, regex) persists between searches; the scope, filters and time window start fresh, so a search never opens already narrowed. In All, the tab hits are capped at three above the messages, with a "Show all N tabs" row that switches to Tabs. The preview of a tab shows its first two and last two turns with a gap row between, which expands in place when the tab's messages are in memory; a History tab shows History synopses, and its gap only counts.

### D7. Time window, not When buckets

The When facet (Today, Past 7 days, Past 30 days, Older) is replaced by a time strip across the top of the modal: bars per day (per week past 120 days, per month past 840), stacked by you, the agent and tab names, with a brush to pick a window. The bars count hits that pass every filter and the scope but ignore the window, so the hits outside it stay visible to drag back to. A drag snaps to whole bins; a click picks one bin. The CLI takes the same window as `--since` / `--until` (`parseTimeInput()`), and the `when` filter dimension is gone from the wire.

### D8. Before anything is typed

The empty modal used to draw the whole results layout with nothing in it. Now the search box spans the top in every state, and three views share the space under it:

| View       | When                                                            | Shows                                                                                         |
| ---------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Home       | The box is empty, and until the first search has run            | One centered column (`RecallHome`): the last 5 searches, then the 8 tabs with newest activity |
| No matches | The query matches nothing and no filter, scope or window is set | One line                                                                                      |
| Results    | Everything else                                                 | The time strip, filters, chips, results and preview, faded in                                 |

A search that comes up empty because it was narrowed stays in Results, so the controls that narrowed it are still there. Emptying the box is a new search: it resets the scope, filters and window, which would otherwise narrow the next query unseen.

The tab list leaves out the tab on screen and blank tabs. It is read when Home shows and again when History lands, not on every corpus rebuild, because working agents would reorder the rows under the pointer. Enter does nothing while typed text waits for its search, so a fast Enter never opens a recent tab. Recent searches live in `localStorage` (`recentSearches.ts`), per device. A Spotlight-style box that grows was rejected: it fights the remembered modal size.

### D3. SSH agents and Federation

- **Hosted (Federation) agents** are drawn as ordinary agents (`projectHostedSession()`), so their mirrored tabs are in the session store and Recall searches them with no extra code. A jump opens the hosted tab like any other.
- **Plain SSH agents** are searched too. Their conversation is held by this desktop, not by the remote, so scanning it costs nothing and reaches nothing over the network. The earlier decision "Federation hosts only" is about where a future index lives (phase 2: each host indexes its own transcripts and answers the query); it does not exclude text this machine already holds.
- The **Host** facet tells them apart: `Local`, the SSH remote name, or the Federation host.
- Federation decision ([FEDERATION.md](./agent-guides/FEDERATION.md)): **machine**. Recall is a read-only view of what this desktop holds. It stores nothing per agent, so there is nothing to share or sync.

### D4. Navigation

Enter on a result:

1. Reopens the tab first if it is closed.
2. Switches to the agent and the tab with `jumpToAgent(agentId, { tabId })`, which also dismisses a Document Graph or group chat and clears a file, terminal or browser selection that would hide the AI view.
3. Seeds that tab's Find bar with the query (and regex mode), and sets `pendingLogJump` so the transcript scrolls to the message and flashes it.

This is the same sequence cross-tab search uses for the active agent (`handleCrossTabSearchJump`), lifted into a service (`src/renderer/services/recall.ts`) that takes any agent.

### D5. What is not searched

- **Hidden consult tabs.** They hold agent-to-agent chatter, not the user's conversations. Recall follows `visibleAiTabs()`.
- **Dormant agents** (a switched-off Pianola). Recall reads `filterLiveAgents()`.
- **Cue runs.** A Cue run writes History, not a tab, so it never reaches the corpus.
- **Group chats.** They are not agent tabs. A later phase can add them as a source.

## Layout: O3 Facet rail

The design canvas offered three layouts. O3 won because Recall has many filter dimensions.

| Column    | Content                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top       | The search box (with regex and case toggles), then the time strip (D7), across all three columns.                                                                         |
| Left rail | Facets: Groups, Agents, Provider, Host, Who said it, Tab (Open, Closed, History). Each row shows its match count and cycles **include**, **exclude**, **clear** on click. |
| Center    | The scope chips (D6), then tab hits and message hits, newest first.                                                                                                       |
| Right     | Preview of the selected message, rendered as markdown the way the chat renders it, with every match highlighted; or a tab's first and last turns.                         |

- Facets combine as AND across dimensions. Inside one dimension, include rows OR together, and an exclude row removes its matches.
- A facet count is the number of matching messages with that value, after the other dimensions are applied. The count shows what a click would leave.
- **Who said it** values: You, Agent, Thinking, Tool, Error, Other.

## Actions menu

Cmd+Enter, or a right-click on a result, opens a menu with exactly four items:

1. Jump to message (the same as Enter); on a tab hit, Open tab
2. Copy message; on a tab hit, Copy tab name
3. Copy session ID (the tab's provider session id; disabled when the tab has none yet)
4. Copy deep link (`maestro://session/<agentId>/tab/<tabId>`; disabled for a History tab, which has no tab id yet)

"Open in new tab" and "only/exclude this agent" were rejected: the first adds nothing over a jump, and the second belongs to the facet rail.

## Ways in and out

| Way in              | Detail                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hotkey              | Opt+Cmd+F (`['Alt', 'Meta', 'f']`, id `recall`): the step up from Cmd+F (Find in this tab). It took the chord from the retired per-agent cross-tab search, which the Agents facet covers. Stored Recall defaults (Opt+Cmd+A, Opt+Cmd+Shift+A, Cmd+Shift+/) migrate to it. Not Cmd+Shift+/, which macOS reserves for "Show Help menu" and never delivers to the app. |
| Command palette     | "Search", always present; while the user types, a last row `Search for "<text>"` opens Search on that query                                                                                                                                                                                                                                                         |
| Hamburger menu      | "Search", always shown, in the Navigate section after Command Palette                                                                                                                                                                                                                                                                                               |
| Tab-bar search menu | "Search (all agents)"                                                                                                                                                                                                                                                                                                                                               |
| `UI_SURFACES`       | `search` (alias `recall`), so `maestro-cli open search` opens it                                                                                                                                                                                                                                                                                                    |

Out: Escape and the `EscCloseButton` pill in the header (`headerVariant="surface"`, the same header as Maestro Cue). The modal remembers its size (`resizeKey`). The left and right columns are resized by their inner edge (`PanelResizeHandle`) and remember their widths (`usePersistedPanelWidth`); `layoutRecallColumns()` fits them to the modal so the results list keeps at least 280 px. The modal first opens at 90% of the window, and until the user drags a column it takes a share of the modal: filters 20%, preview 48%, results the rest. It is click-driven, so its root is `select-none` and the preview pane is `select-text`.

While Recall was an Encore Feature, every entry point existed only while the flag was on. Search is built in, so every entry point is always there.

## CLI parity

| UI action                       | CLI                                                                                                                                                                                     |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Search                          | `maestro-cli search <query> [--regex] [--case-sensitive] [--agent <id>] [--filter/--exclude <dim=value>] [--in all\|messages\|tabs] [--since <t>] [--until <t>] [--limit <n>] [--json]` |
| Scope chips                     | `--in all\|messages\|tabs`                                                                                                                                                              |
| Time strip                      | `--since <t>` / `--until <t>`                                                                                                                                                           |
| Jump to a result                | `maestro-cli search open <agentId> <tabId> <logId> [--query <q>]` (reopens a closed tab first)                                                                                          |
| Open a tab hit                  | `maestro-cli search open <agentId> <tabId-or-sessionId>` (reopens a closed tab, resumes a History tab)                                                                                  |
| Recent searches and tabs, Clear | `maestro-cli search recent [--clear] [--json]`                                                                                                                                          |
| Open the modal                  | `maestro-cli open search`                                                                                                                                                               |

Both verbs reach the running desktop over the WebSocket bridge (`recall_command`) and run the same renderer service the modal uses, the same pattern as `maestro-cli tab closed` and `tab reopen`. The search runs where the corpus lives; the CLI never keeps a second copy.

## Files

| Part                                   | File                                                                                                |
| -------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Corpus, facets, filtering (pure)       | `src/renderer/utils/recallSearch.ts`                                                                |
| Gathering, jump, tab open, CLI handler | `src/renderer/services/recall.ts`                                                                   |
| History tab names (main, pure)         | `summarizeHistoryTabs()` in `src/shared/history.ts`, IPC `history:listTabNames`                     |
| Resume from outside App                | `src/renderer/services/sessionResumer.ts`                                                           |
| Time strip                             | `RecallTimeline.tsx`, `recallTimelineBins.ts` in `src/renderer/components/Recall/`                  |
| Tab preview                            | `src/renderer/components/Recall/RecallTabPreview.tsx`                                               |
| Before anything is typed               | `RecallHome.tsx`, `src/renderer/utils/recentSearches.ts`, `recentRecallTabs()` in `recallSearch.ts` |
| Wire types for the CLI round trip      | `src/shared/recallCommands.ts`                                                                      |
| Modal                                  | `src/renderer/components/Recall/RecallModal.tsx`                                                    |
| CLI verb                               | `src/cli/commands/recall.ts`                                                                        |
