# Parked Transcripts

An idle hidden AI tab keeps its record in `maestro-sessions.json` (id, name, provider sessions, usage, star, unread, pins). Its `logs` live in a file of their own, and the tab carries a `parkedTranscript` marker in their place. The rows come back in full when anything needs them.

Why: `dispatch --new-tab` makes a hidden tab by default, and nothing unloaded one. On one install, 1,900 hidden tabs held 104 MB of a 160 MB sessions file, which was parsed at boot and held in both the main process and the renderer.

## Rules

1. **`logs: []` with a marker means "in the file", never "no conversation".** Ask `tabHasTranscript(tab)` for a blank tab, `isTranscriptParked(tab)` for a parked one, and `tabLastLogAt(tab)` / `tabFirstLogAt(tab)` for its dates.
2. **The whole transcript is the file's rows with `tab.logs` merged on top by id**, less `deletedEntryIds` (`withParkedRows()`). Code that appends a row therefore needs no change: it writes to `logs`, and the row merges on load.
3. **A failed read is an error, never an empty transcript.** The marker stays, the tab shows the reason with a Retry, and nothing can save the tab as empty. A marker this build does not know counts as a failed read.
4. **Files are never overwritten or deleted.** The name holds a hash of the contents, so a stored marker always reads the rows it was written for. There is no cleanup of superseded files yet.

## Modules

| Part                                                                           | Home                                                 |
| ------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Marker, merge rule, predicates (pure)                                          | `src/shared/parkedTranscript.ts`                     |
| Files: write, verify, read (desktop, CLI, headless host)                       | `src/shared/maestro-lib/store/parked-transcripts.ts` |
| Main process: folder, errors to Sentry, synchronous reads                      | `src/main/storage/parked-transcript-store.ts`        |
| IPC: `sessions:parkTranscript`, `sessions:readParkedTranscript` (desktop only) | `src/main/ipc/handlers/persistence.ts`               |
| Which tabs may park, and what makes one load (pure)                            | `src/renderer/utils/transcriptParking.ts`            |
| The sweep, the loader, and helpers for readers                                 | `src/renderer/services/parkedTranscripts.ts`         |

Files are at `<sync dir>/parked-transcripts/<agent id>/<tab id>.<hash>.json`, mode 0600. A Storage Location change copies them before the sessions file, and stops when it cannot. The web bridge path guard refuses the folder.

## Parking

1. The window that owns the agent picks an idle hidden tab (`canParkTranscript()`) and sends its rows to main.
2. Main refuses when a turn runs, a retry is pending, or a dispatch callback names the tab. Otherwise it writes the file (atomic, fsync), reads it back, checks the hash, and asks again.
3. The window swaps the rows for the marker, only if the tab still holds the very array it sent and is still idle.
4. The normal save carries the marker to the store.

A crash before step 4 leaves the rows in the store and an unused file on disk. There is no moment when neither copy exists.

A tab parks only when it is hidden, idle for 10 minutes, and not selected, tiled, queued, drafting, handing off, in error, retrying, in a consult, or holding an open row (a running shell command, a pending delegation). Consult and Quick Chat tabs, moved agents, and Pianola never park, except a Quick Chat daily tab older than yesterday. A feature that reads a hidden tab in place adds its marker to `isTranscriptReadInPlace()`; a tab of that kind that is already parked loads back.

**Migration.** Nothing runs at boot. The first sweep starts 3 minutes after launch and parks up to 25 tabs a minute, so 1,900 tabs take about 80 minutes of uptime.

## Loading

A store watcher loads a parked tab as soon as `transcriptHold()` names a reason: revealed, selected, queued, busy, given a draft or a new row. A failed load is not repeated until Retry. A loaded tab stays loaded for 10 minutes.

A reader in the renderer picks one of these:

- `ensureTabTranscript(sessionId, tabId)`: load it into the store. False means it could not be read.
- `withTabTranscript(session, tabId)` / `readTabTranscript(tab)`: a copy, the store untouched.

## Freeing the memory

Parking frees memory in the main process only when nothing keeps the old agent objects. One old tab is enough to do harm: its byte memo is a view into the buffer of a whole agent, so an old tab per sweep kept a buffer per sweep. Two holders of the document loaded at launch did that until a run on real data found them:

- **`onDidChange` on the sessions store.** conf keeps the value it read when you subscribed, until a `change` event that a deferred store never emits. `deferStoreWrites()` replaces it with one that keeps nothing and never calls back. To hear about writes, use `onStoreKeyWrite()` or `watchStoreValue()` in `src/main/stores/store-watch.ts`.
- **The document captured at boot.** `captureParsedDocument()` hands it to `deferStoreWrites()` once and lets go.

The renderer still holds the rows it loaded at launch until it reloads: closures of the Left Bar and of `App` keep the first `sessions` array. That does not grow, and a launch after parking never loads those rows.

## Readers of `tab.logs`

| Reader                                                    | With a parked tab                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Transcript view, select, reveal, wake from snooze         | The watcher loads it; the view shows loading, or the error with Retry           |
| Send, queue, steer, `dispatch --tab`                      | The tab becomes queued or busy, which loads it; the new row merges              |
| `dispatch --if-last-message`                              | Loads first; refuses when it cannot                                             |
| Turn exit, synopsis, provider handoff                     | The tab was busy, so it is loaded                                               |
| Compact, merge, send to agent, gist, `ask --with-context` | Read the rows first; fail with a message when they cannot                       |
| Fork, tab export                                          | Refuse until the tab is loaded (both act on an open tab)                        |
| Pins, delete a message (UI and CLI)                       | Load first                                                                      |
| `shell read` / `shell stop`                               | Search parked files one at a time, the store untouched                          |
| Transcript sync to windows and web clients                | Parked rows are not published as removed; a read answers all rows or nothing    |
| `sessions:getDeferredContent`, `sessions:getBootstrap`    | Main reads the file; the marker never reaches a client                          |
| `sessions:getAll` over the bridge (older clients)         | Whole rows, or one system row that says why not                                 |
| Three-way merge and recovery                              | `logs` and the marker are fields like any other; a client save keeps the marker |
| `session show`, `list sessions`, Pianola driver           | Main or the CLI reads the file; cursors come from the marker                    |
| CLI reading the sessions file directly                    | `src/cli/services/parked-transcripts.ts` reads the file                         |
| Move to Host, Come Home, headless host                    | Hidden tabs stay; a visible tab still parked refuses the move                   |
| Provider translation                                      | Reads whole transcripts from the file                                           |
| Backfill from the provider transcript, session import     | Skip a parked tab (it would repeat the rows)                                    |
| Blank-tab checks (reuse, close, starter tab)              | `tabHasTranscript()`                                                            |
| Lists that date a tab, unread, stuck tabs                 | The marker's dates; unread and star are on the record                           |
| Search (Recall)                                           | Reads visible tabs only, as before, so it never meets a parked one              |
| Usage diagnostics (row counts in memory)                  | Counts loaded rows, which is what it measures                                   |

## An older build

An older build keeps the marker (it saves fields it does not know) but does not read it. A parked hidden tab opens there with no messages, or with the rows it backfills from the provider's own transcript. The files stay. After the update the tab shows everything again, with anything added meanwhile. To go back for good, reveal the tabs you need first.

## Why not an existing store

The starred transcript mirror and the provider's own JSONL hold provider messages: other ids, no Maestro cards, nothing for an SSH agent or for a tab with no provider session (241 on the measured install). The session image store holds images only.

## Commonly-reimplemented functions: transcripts not in memory

These lines are part of the "Commonly-reimplemented functions" index in `CLAUDE.md`. They live here because `CLAUDE.md` is loaded into every session and has a size budget. The same rules apply: one line per entry, symbols and paths only, and the full entry under the same title in [CANONICAL-UTILITIES.md](CANONICAL-UTILITIES.md). `npm run docs:verify` checks these lines together with the `CLAUDE.md` index.

#### Main process: stores, persistence, platform

- **Reading a tab's transcript when its rows may be on disk:** `tabHasTranscript()`, `isTranscriptParked()`, `tabLastLogAt()` in `src/shared/parkedTranscript.ts`; `ensureTabTranscript()`, `withTabTranscript()` in `src/renderer/services/parkedTranscripts.ts`
- **Rows only Maestro has, kept for a reopened conversation (delegation pills, @mention answers):** `mergeHandoffRows()` in `src/shared/handoffRows.ts`; `persistHandoffRows()`, `forgetHandoffRows()`, `readHandoffRows()` in `src/renderer/services/handoffRows.ts`
- **Merging browser-deferred conversations:** `projectWebSession()`, `readDeferredContent()`, `mergeDeferredSessionContent()`, `keepHostTabLogs()` in `src/main/stores/deferred-session-content.ts`, over `mergeDeferredItems()`, `mergeDeferredLogs()`, `trimPersistedLogs()` in `src/shared/deferredSessionContent.ts`
